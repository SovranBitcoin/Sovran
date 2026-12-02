/**
 * Local ESLint plugin: `reanimated/shared-value-access`.
 *
 * Reanimated shared values are read with `.get()` and written with `.set()`,
 * never through `.value`. The React Compiler treats a hook's result as
 * immutable, and Reanimated's guidance for compiled code is `.get()`/`.set()`.
 *
 * Type-aware: `x.value` is flagged only when TypeScript resolves `value` to
 * the property declared on Reanimated's `SharedValue` (so `useSharedValue`,
 * `useDerivedValue`, `makeMutable`, `SharedValue<T>` props and library hooks
 * that return one all count), never an event's, ref's or form's `.value`.
 * Without type information the rule stays silent.
 */

const SHARED_VALUE_INTERFACES = new Set(['SharedValue', 'Mutable', 'DerivedValue']);

function isSharedValueProperty(declaration) {
  const owner = declaration.parent;
  return (
    owner !== undefined &&
    owner.name !== undefined &&
    SHARED_VALUE_INTERFACES.has(owner.name.text) &&
    declaration.getSourceFile().fileName.includes('/react-native-reanimated/')
  );
}

const sharedValueAccess = {
  meta: {
    type: 'problem',
    fixable: 'code',
    docs: {
      description: 'Read Reanimated shared values with `.get()` and write them with `.set()`.',
    },
    schema: [],
    messages: {
      read: 'Read the shared value `{{name}}` with `.get()`, not `.value`; the React Compiler needs `.get()`/`.set()`.',
      write:
        'Write the shared value `{{name}}` with `.set(…)`, not `.value =`; the React Compiler needs `.get()`/`.set()`.',
    },
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    if (!services || !services.program || !services.esTreeNodeToTSNodeMap) return {};
    const checker = services.program.getTypeChecker();
    const source = context.sourceCode;

    return {
      'MemberExpression[computed=false][property.name="value"]'(node) {
        const tsNode = services.esTreeNodeToTSNodeMap.get(node);
        const symbol = tsNode && tsNode.name && checker.getSymbolAtLocation(tsNode.name);
        if (!symbol || !(symbol.declarations || []).some(isSharedValueProperty)) return;

        const object = source.getText(node.object);
        const parent = node.parent;
        const isWrite =
          (parent.type === 'AssignmentExpression' && parent.left === node) ||
          (parent.type === 'UpdateExpression' && parent.argument === node);

        if (!isWrite) {
          context.report({
            node,
            messageId: 'read',
            data: { name: object },
            fix: (fixer) => fixer.replaceText(node, `${object}${node.optional ? '?.' : '.'}get()`),
          });
          return;
        }

        // Only a plain `x.value = y;` statement has a one-to-one rewrite;
        // `+=`, `++` and assignments used as values are left to a person.
        const fixable =
          parent.type === 'AssignmentExpression' &&
          parent.operator === '=' &&
          parent.parent.type === 'ExpressionStatement';
        context.report({
          node,
          messageId: 'write',
          data: { name: object },
          fix: fixable
            ? (fixer) => {
                const value = source.getText(parent.right);
                const arg = parent.right.type === 'SequenceExpression' ? `(${value})` : value;
                return fixer.replaceText(parent, `${object}.set(${arg})`);
              }
            : null,
        });
      },
    };
  },
};

module.exports = {
  rules: { 'shared-value-access': sharedValueAccess },
};
