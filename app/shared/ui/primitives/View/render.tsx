// The render functions behind `View`, `VStack` and `HStack`. They live apart from
// `./View` because tests replace that module, and a stack must still render.
import { BlurTint, BlurView } from 'expo-blur';
import React from 'react';
import { FlexStyle, View as RNView, ViewProps as RNViewProps, StyleSheet } from 'react-native';
import { supportsBlur } from '@/shared/lib/version';
import { useColorScheme } from '@/shared/hooks/useColorScheme';

export interface ViewProps extends RNViewProps {
  /** Enable blur effect on the view */
  blur?: boolean;
  /** Custom color overlay for blur effect */
  colorBlur?: string;
  /** Intensity of the blur effect (0-100) */
  blurIntensity?: number;
  /** Tint color for the blur effect */
  blurTint?: BlurTint;
  /** Child components */
  children?: React.ReactNode;
  /** Tailwind CSS classes */
  className?: string;
}

/** Drops `bg-*` classes, which would paint over the blur. */
const stripBackgroundClasses = (className?: string): string =>
  className
    ? className
        .split(' ')
        .filter((cls) => !cls.startsWith('bg-'))
        .join(' ')
    : '';

const BLEED = { position: 'absolute', top: -1, left: -1, right: -1, bottom: -1 } as const;

type BackdropProps = Pick<ViewProps, 'colorBlur' | 'blurIntensity' | 'blurTint'>;

/**
 * The colour overlay and blur behind a blurred view's children. The theme lookup
 * lives here so that only views that draw blur subscribe to the theme.
 */
function BlurBackdrop({ colorBlur, blurIntensity = 70, blurTint }: BackdropProps) {
  // Default the tint to the current theme's scheme so frosted surfaces stay
  // legible on light themes. The app pins `userInterfaceStyle: 'dark'` at
  // the window level, so a vanilla `tint: 'light'` UIBlurView still captures
  // dark content underneath and reads as gray — `systemThickMaterialLight`
  // is the brightest named material Apple ships (designed for nav-bar
  // chrome) and looks near-white in this context. Callers can still pin a
  // specific tint via prop.
  const themeScheme = useColorScheme();
  const tint: BlurTint =
    blurTint ?? (themeScheme === 'light' ? 'systemThickMaterialLight' : 'dark');
  return (
    <>
      {colorBlur && <RNView style={{ ...BLEED, backgroundColor: colorBlur }} />}
      <BlurView intensity={blurIntensity} tint={tint} style={BLEED} />
    </>
  );
}

/**
 * Renders the host view, with the blur behind its children when asked. A
 * function rather than a component so `View` and the stacks each stay one
 * component over the host view, and the host view is the same element whether
 * or not it blurs: turning blur on does not remount it.
 */
export function renderView(props: ViewProps, ref: React.ForwardedRef<RNView>) {
  const { blur = false, blurIntensity, blurTint, colorBlur, ...host } = props;

  // Only enable blur if the device supports it
  if (!blur || !supportsBlur()) return <RNView ref={ref} {...host} />;

  const { style, className, children, ...rest } = host;
  const { backgroundColor: _backgroundColor, ...cleanStyle } = StyleSheet.flatten(style) || {};

  return (
    <RNView
      ref={ref}
      style={[cleanStyle, { overflow: 'hidden' }]}
      className={stripBackgroundClasses(className)}
      {...rest}>
      <BlurBackdrop colorBlur={colorBlur} blurIntensity={blurIntensity} blurTint={blurTint} />
      {children}
    </RNView>
  );
}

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
  const { gap, align: ownAlign, justify, flex, wrap, style, blur, className, ...rest } = props;
  const align = ownAlign ?? defaultAlign;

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

  const effectiveBlur = blur && supportsBlur();
  const cleanClassName = effectiveBlur ? className?.replace(/bg-\S+/g, '').trim() : className;

  return renderView(
    { ...rest, style: stackStyle, className: cleanClassName, blur: effectiveBlur },
    ref
  );
}
