/**
 * Local ESLint plugin: `jsx-render/no-numeric-and`.
 *
 * Bans `{count && <Row />}` when `count` can be a number. Zero is falsy, so
 * `&&` hands React the `0` itself and React renders it as text: a stray "0" in
 * a `<Text>`, and a thrown "Text strings must be rendered within a <Text>"
 * anywhere else on native. Compare the number (`count > 0`, `at != null`) or
 * use a ternary.
 *
 * Checked: an `&&` chain that is a JSX child, or one that ends in JSX wherever
 * it is written (`const badge = count && <Badge />`), unless its falsy value
 * is dropped first (`(count && <Row />) || null`). Every operand but the last
 * is looked up in the type checker, so the rule needs type information and
 * does nothing without it.
 */

const ts = require('typescript');

function unwrap(node) {
  let current = node;
  while (
    current &&
    (current.type === 'TSAsExpression' ||
      current.type === 'TSNonNullExpression' ||
      current.type === 'ChainExpression')
  ) {
    current = current.expression;
  }
  return current;
}

function rendersJsx(node) {
  const target = unwrap(node);
  if (!target) return false;
  switch (target.type) {
    case 'JSXElement':
    case 'JSXFragment':
      return true;
    case 'ConditionalExpression':
      return rendersJsx(target.consequent) || rendersJsx(target.alternate);
    case 'LogicalExpression':
      return rendersJsx(target.right);
    default:
      return false;
  }
}

/** The operands of an `&&` tree, left to right (flattening both sides). */
function andOperands(node) {
  const target = unwrap(node);
  if (target && target.type === 'LogicalExpression' && target.operator === '&&') {
    return [...andOperands(target.left), ...andOperands(target.right)];
  }
  return [target];
}

/** Whether the value of `node` can end up as a child of a JSX element. */
function isJsxChild(node) {
  let current = node;
  for (let parent = current.parent; parent; current = parent, parent = parent.parent) {
    switch (parent.type) {
      case 'JSXExpressionContainer':
        return parent.parent.type === 'JSXElement' || parent.parent.type === 'JSXFragment';
      case 'ConditionalExpression':
        if (parent.test === current) return false;
        break;
      case 'LogicalExpression':
      case 'TSAsExpression':
      case 'TSNonNullExpression':
      case 'ChainExpression':
        break;
      default:
        return false;
    }
  }
  return false;
}

/**
 * Whether a falsy value of `node` is dropped before React can see it: `||`
 * replaces a falsy left side, and a test or `!` only reads it. `??` keeps a zero.
 */
function falsyIsDropped(node) {
  let current = node;
  for (let parent = current.parent; parent; current = parent, parent = parent.parent) {
    switch (parent.type) {
      case 'LogicalExpression':
        if (parent.operator === '||' && parent.left === current) return true;
        break;
      case 'ConditionalExpression':
        if (parent.test === current) return true;
        break;
      case 'UnaryExpression':
        return parent.operator === '!';
      case 'TSAsExpression':
      case 'TSNonNullExpression':
      case 'ChainExpression':
        break;
      default:
        return false;
    }
  }
  return false;
}

/** Whether a value of this type can be the number (or bigint) zero. */
function canBeZero(checker, type) {
  const resolved = checker.getBaseConstraintOfType(type) ?? type;
  // A branded number (`number & { brand }`) is an intersection, and still a number.
  if (resolved.isUnionOrIntersection()) {
    return resolved.types.some((part) => canBeZero(checker, part));
  }
  if (resolved.isNumberLiteral()) return resolved.value === 0;
  if (resolved.flags & ts.TypeFlags.BigIntLiteral) return resolved.value.base10Value === '0';
  return (resolved.flags & (ts.TypeFlags.Number | ts.TypeFlags.BigInt)) !== 0;
}

const noNumericAnd = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Do not gate rendered JSX on a number with `&&`: a zero renders as text.',
    },
    schema: [],
    messages: {
      numeric:
        '`{{operand}}` can be the number 0, which `&&` passes on and React renders as text ' +
        '(a crash outside <Text> on native). Compare it (`> 0`, `!= null`) or use a ternary.',
    },
  },
  create(context) {
    const source = context.sourceCode || context.getSourceCode();
    const services = source.parserServices;
    if (!services || !services.program) return {};
    const checker = services.program.getTypeChecker();
    return {
      LogicalExpression(node) {
        if (node.operator !== '&&') return;
        // The outermost `&&` of a chain reports for the whole chain.
        const parent = node.parent;
        if (parent.type === 'LogicalExpression' && parent.operator === '&&') return;
        if (falsyIsDropped(node)) return;
        const operands = andOperands(node);
        if (!rendersJsx(operands[operands.length - 1]) && !isJsxChild(node)) return;
        for (const operand of operands.slice(0, -1)) {
          if (!canBeZero(checker, services.getTypeAtLocation(operand))) continue;
          context.report({
            node: operand,
            messageId: 'numeric',
            data: { operand: source.getText(operand) },
          });
        }
      },
    };
  },
};

module.exports = {
  rules: { 'no-numeric-and': noNumericAnd },
};
