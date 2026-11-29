import React from 'react';
import { StyleSheet, View } from 'react-native';
import { withAlpha } from '@/shared/lib/color';
import { Pressable, type PressHaptics } from '@/shared/ui/primitives/Pressable';
import Icon from 'assets/icons';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { supportsLiquidGlass } from '@/shared/lib/version';
import { HeaderGlassCircle } from '@/shared/ui/composed/HeaderGlassCircle';
import { useControlChrome } from '@/shared/styles/appStyle';
import { alpha, headerButtonSize, hitSlop } from '@/shared/styles/tokens';

/**
 * Canonical header icon button (headerLeft / headerRight). One component so
 * every header action shares the mint-selector chrome on BOTH platforms:
 * a surface-secondary circle with a 1px `withAlpha(muted, 0.3)` border and a
 * slightly dimmed glyph — the flat analog of the liquid-glass circle, sized
 * to match the wallet mint selector (54 on Android; 44 on iOS, whose native
 * nav bars cap custom views). ≥44pt touch target everywhere.
 *
 * On liquid-glass devices (iOS 26+) the button renders inside the
 * app-owned HeaderGlassCircle: the system bar-item capsule is squat and
 * content-width (a pill, shorter than the mint selector), so we suppress
 * it (withGlassHeaderItems' hidesSharedBackground) and draw the same
 * glassEffect circle the rest of the design system uses, at
 * headerButtonSize — header buttons and the mint selector share one glass
 * geometry.
 */
/** Back and close glyphs: navigation chrome, silent like the system's own
 *  back button. Every other header action taps lightly. */
const NAVIGATION_GLYPHS = new Set([
  'material-symbols:arrow-back-rounded',
  'material-symbols:close-rounded',
]);

interface ScreenHeaderActionProps {
  icon?: string;
  /** Optional custom center content, used for loading indicators. */
  children?: React.ReactNode;
  /** Omit for status-only header chrome that should not behave like a button. */
  onPress?: () => void;
  testID?: string;
  accessibilityLabel?: string;
  color?: string;
  size?: number;
  disabled?: boolean;
  /** Optional accessory rendered over the glyph (e.g. an absolutely
   *  positioned count badge) — positioning is the accessory's concern. */
  accessory?: React.ReactNode;
  /** Press haptic, as on `Pressable`: light impact on press-in by default,
   *  none for a back or close glyph. */
  haptics?: PressHaptics;
}

export function ScreenHeaderAction({
  icon,
  children,
  onPress,
  testID,
  accessibilityLabel,
  color,
  size = 24,
  disabled,
  accessory,
  haptics: hapticsProp,
}: ScreenHeaderActionProps) {
  const haptics = hapticsProp ?? (icon && NAVIGATION_GLYPHS.has(icon) ? false : undefined);
  const chrome = useControlChrome();
  const foreground = useThemeColor('foreground');

  const content =
    children ??
    (icon ? (
      <Icon name={icon} size={size} color={color ?? withAlpha(foreground, alpha.prominent)} />
    ) : null);

  const circleStyle = React.useMemo(
    () => [styles.circle, chrome, { opacity: disabled ? 0.4 : 1 }],
    [disabled, chrome]
  );

  if (supportsLiquidGlass()) {
    return (
      <HeaderGlassCircle
        onPress={onPress}
        haptics={haptics}
        disabled={disabled}
        testID={testID}
        accessibilityLabel={accessibilityLabel}>
        {content}
        {accessory}
      </HeaderGlassCircle>
    );
  }

  if (!onPress) {
    return (
      <View
        style={circleStyle}
        testID={testID}
        accessible={!!accessibilityLabel}
        accessibilityRole={accessibilityLabel ? 'image' : undefined}
        accessibilityLabel={accessibilityLabel}>
        {content}
        {accessory}
      </View>
    );
  }

  return (
    <Pressable
      onPress={onPress}
      haptics={haptics}
      hitSlop={hitSlop.default}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      style={circleStyle}
      disabled={disabled}
      testID={testID}>
      {content}
      {accessory}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  circle: {
    width: headerButtonSize,
    height: headerButtonSize,
    borderRadius: headerButtonSize / 2,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
