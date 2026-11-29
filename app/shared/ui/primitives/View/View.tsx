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
const stripBackgroundClasses = (className?: string): string => {
  if (!className) return '';

  // Split classes and filter out background-related ones
  const classes = className.split(' ').filter((cls) => {
    // Remove background color classes
    if (cls.startsWith('bg-')) return false;
    // Remove background image classes
    if (cls.startsWith('bg-[') || cls.startsWith('bg-gradient-')) return false;
    return true;
  });

  return classes.join(' ');
};

/** A `View` that can draw a blur (and a colour) behind its children. */
const View = React.forwardRef<RNView, ViewProps>((props, ref) => {
  const {
    blur = false,
    blurIntensity = 70,
    blurTint: blurTintProp,
    colorBlur,
    style,
    children,
    className,
    ...rest
  } = props;

  const flattenedStyle = StyleSheet.flatten(style);
  const { backgroundColor: _backgroundColor, ...cleanStyle } = flattenedStyle || {};

  // Only enable blur if the device supports it
  const effectiveBlur = blur && supportsBlur();
  // Default the tint to the current theme's scheme so frosted surfaces stay
  // legible on light themes. The app pins `userInterfaceStyle: 'dark'` at
  // the window level, so a vanilla `tint: 'light'` UIBlurView still captures
  // dark content underneath and reads as gray — `systemThickMaterialLight`
  // is the brightest named material Apple ships (designed for nav-bar
  // chrome) and looks near-white in this context. Callers can still pin a
  // specific tint via prop.
  const themeScheme = useColorScheme();
  const blurTint: BlurTint =
    blurTintProp ?? (themeScheme === 'light' ? 'systemThickMaterialLight' : 'dark');

  if (!effectiveBlur) {
    // 🔁 Normal unwrapped View – no blur requested or not supported
    return (
      <RNView ref={ref} style={style} className={className} {...rest}>
        {children}
      </RNView>
    );
  }

  // 🧊 Blur-enhanced View - works with or without background image
  // Strip background classes when blur is enabled
  const cleanClassName = stripBackgroundClasses(className);

  return (
    <RNView
      ref={ref}
      style={[
        cleanStyle,
        {
          overflow: 'hidden',
        },
      ]}
      className={cleanClassName}
      {...rest}>
      {colorBlur && (
        <View
          style={{
            position: 'absolute',
            top: -1,
            left: -1,
            right: -1,
            bottom: -1,
            backgroundColor: colorBlur,
          }}
        />
      )}
      <BlurView
        intensity={blurIntensity}
        tint={blurTint}
        style={{
          position: 'absolute',
          top: -1,
          left: -1,
          right: -1,
          bottom: -1,
        }}
      />

      {children}
    </RNView>
  );
});

View.displayName = 'View';

export { View };
