import { BlurTint, BlurView } from 'expo-blur';
import React from 'react';
import { View as RNView, ViewProps as RNViewProps, StyleSheet } from 'react-native';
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
 * A `View` that can draw a blur (and a colour) behind its children. Without
 * `blur` it is the host view and nothing else.
 */
const View = React.forwardRef<RNView, ViewProps>((props, ref) => {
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
});

View.displayName = 'View';

export { View };
