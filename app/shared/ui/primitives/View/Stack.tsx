import React from 'react';
import { FlexStyle, StyleSheet, View as RNView } from 'react-native';
import { View, ViewProps } from './View';
import { supportsBlur } from '@/shared/lib/version';

export type StackProps = ViewProps & {
  gap?: number;
  align?: FlexStyle['alignItems'];
  justify?: FlexStyle['justifyContent'];
  flex?: number;
  wrap?: FlexStyle['flexWrap'];
};

/**
 * Shared implementation behind `HStack` / `VStack` — those modules own the
 * public defaults (and the rationale for them); this one owns the rendering.
 * It is a function they call, not a component they render, so a stack is one
 * component over the host view.
 *
 * Flex props are optional and deliberately undefaulted here: Yoga's own
 * defaults apply when a prop is absent, and a className can then take effect
 * (Uniwind renders `style={[classNameStyle, props.style]}`, later wins).
 */
export function renderStack(
  direction: 'row' | 'column',
  props: StackProps,
  ref: React.ForwardedRef<RNView>,
  defaultAlign?: FlexStyle['alignItems']
) {
  const {
    gap,
    align = defaultAlign,
    justify,
    flex,
    wrap,
    style,
    blur,
    blurIntensity,
    blurTint,
    colorBlur,
    ...rest
  } = props;

  // Only the properties the caller actually set are written. A key present with
  // an `undefined` value still wins: React Native's `flattenStyle` copies every
  // own key, and Uniwind renders `style={[classNameStyle, props.style]}`, so an
  // `undefined` here would blank out whatever the className resolved to.
  const stackStyle = StyleSheet.flatten([
    {
      flexDirection: direction,
      ...(align !== undefined && { alignItems: align }),
      ...(justify !== undefined && { justifyContent: justify }),
      ...(wrap !== undefined && { flexWrap: wrap }),
      ...(flex !== undefined && { flex }),
      ...(gap !== undefined && { gap }),
    },
    style,
  ]);

  if (!blur || !supportsBlur()) return <RNView ref={ref} style={stackStyle} {...rest} />;

  return (
    <View
      ref={ref}
      style={stackStyle}
      blur
      blurIntensity={blurIntensity}
      blurTint={blurTint}
      colorBlur={colorBlur}
      {...rest}
    />
  );
}
