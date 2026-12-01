import {
  Children,
  cloneElement,
  isValidElement,
  type ElementType,
  type ReactElement,
  type ReactNode,
} from 'react';

/** Bind the parts of one compound component. Only branches containing a part need fresh props. */
export function createPartInjector(...types: ElementType[]) {
  const unchanged = new WeakMap<ReactElement, ReactElement>();

  return function injectParts(children: ReactNode, props: object): ReactNode {
    let injections = 0;

    function visit(node: ReactNode): ReactNode {
      if (!isValidElement<{ children?: ReactNode }>(node)) return node;
      if (types.includes(node.type as ElementType)) {
        injections++;
        return cloneElement(node, props);
      }
      const nested = node.props.children;
      if (!Array.isArray(nested) && !isValidElement(nested)) return node;
      const cached = unchanged.get(node);
      if (cached) return cached;
      const before = injections;
      const result = cloneElement(node, undefined, mapSiblings(nested));
      if (before === injections) unchanged.set(node, result);
      return result;
    }

    // Keep React's sibling keys consistent when a child gains or loses a sibling.
    function mapSiblings(group: ReactNode): ReactNode {
      if (Array.isArray(group)) return Children.map(group, visit);
      return isValidElement(group) ? Children.map(group, visit)?.[0] : group;
    }

    return mapSiblings(children);
  };
}
