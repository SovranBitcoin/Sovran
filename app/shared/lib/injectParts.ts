import { Children, cloneElement, isValidElement, type ElementType, type ReactNode } from 'react';

/**
 * Hands `props` to every element of one of `types` inside `children`,
 * searching nested children too, so a compound component's parts read their
 * parent's state without a context. React preserves sibling keys when it
 * maps the parts, including the implicit positions of static JSX children.
 */
export function injectParts(children: ReactNode, types: ElementType[], props: object): ReactNode {
  const visit = (node: ReactNode): ReactNode => {
    if (Array.isArray(node)) return Children.map(node, visit);
    if (!isValidElement(node)) return node;
    if (types.includes(node.type as ElementType)) return cloneElement(node, props);
    const nested = (node.props as { children?: ReactNode }).children;
    if (nested == null || typeof nested === 'function') return node;
    const next = visit(nested);
    return next === nested ? node : cloneElement(node, undefined, next);
  };
  return visit(children);
}
