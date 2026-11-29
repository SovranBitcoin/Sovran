import React, { type ReactNode } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';

interface LogProps {
  /** Component name; a `…Screen` name becomes the container's testID. */
  name: string;
  children: ReactNode;
  /** Style for a wrapper View. Only renders a View when provided. */
  style?: StyleProp<ViewStyle>;
}

/**
 * Convert a `<Log name="...">` value to a screen-* testID. Returns
 * undefined when the name doesn't look like a screen — we don't want
 * to pollute the AX tree with `screen-background-view` etc. for the
 * non-screen Log usages.
 */
function deriveScreenTestID(name: string): string | undefined {
  if (!name.endsWith('Screen')) return undefined;
  const stem = name.slice(0, -'Screen'.length);
  if (stem.length === 0) return undefined;
  const kebab = stem
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .toLowerCase();
  return `screen-${kebab}`;
}

/**
 * Names a component's root. A `…Screen` name renders a View carrying the
 * derived testID (`flex: 1` unless `style` says otherwise); any other name
 * renders a View only when `style` is given, so it is layout-invisible inside
 * ScrollViews and other containers.
 */
export function Log({ name, children, style }: LogProps): React.ReactElement {
  const testID = deriveScreenTestID(name);
  if (testID) {
    return (
      <View testID={testID} accessible={false} style={style ?? { flex: 1 }}>
        {children}
      </View>
    );
  }
  return style ? <View style={style}>{children}</View> : <>{children}</>;
}
