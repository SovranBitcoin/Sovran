import * as React from 'react';
import { ViewStyle } from 'react-native';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import { Text } from './Text';
import { cn } from '@/shared/lib/classNames';
import Icon from 'assets/icons';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { withAlpha } from '@/shared/lib/color';

/** Shared by every variant; the variants differ only in the colours picked below. */
const BADGE_CLASS = 'rounded-full border';

type BadgeVariant = 'star' | 'primary' | 'secondary' | 'warning' | 'error' | 'success';

interface BadgeProps {
  /** Semantic register; drives the colour switches below. */
  variant?: BadgeVariant;
  /** Icon name for the badge (optional) */
  icon?: string;
  /** Size of the badge content in pixels (default: 12) */
  size?: number;
  /** Custom color override for text/icon */
  color?: string;
  /** Additional CSS classes */
  className?: string;
  /** Text content for the badge */
  children?: React.ReactNode;
}

function Badge({ className, variant, icon, size = 12, color, children }: BadgeProps) {
  const [
    foreground,
    defaultForeground,
    surfaceSecondary,
    surface,
    danger,
    success,
    warning,
    red500,
    green500,
  ] = useThemeColor([
    'foreground',
    'default-foreground',
    'surface-secondary',
    'surface',
    'danger',
    'success',
    'yellow-300',
    'red-500',
    'green-500',
  ] as const);

  const getVariantStyles = (): ViewStyle => {
    switch (variant) {
      case 'primary':
        return {
          backgroundColor: withAlpha(defaultForeground, 0.2),
          borderColor: 'transparent',
        };
      case 'secondary':
        return {
          backgroundColor: withAlpha(defaultForeground, 0.2),
          borderColor: 'transparent',
        };
      case 'warning':
        return {
          backgroundColor: withAlpha(danger, 0.2),
          borderColor: 'transparent',
        };
      case 'error':
        return {
          backgroundColor: withAlpha(danger, 0.2),
          borderColor: 'transparent',
        };
      case 'success':
        return {
          backgroundColor: withAlpha(green500, 0.2),
          borderColor: 'transparent',
        };
      case 'star':
        return {
          backgroundColor: withAlpha(warning, 0.2),
          borderColor: 'transparent',
        };
      default:
        return {
          backgroundColor: withAlpha(defaultForeground, 0.2),
          borderColor: 'transparent',
        };
    }
  };

  const getTextColor = () => {
    if (color) return color;

    switch (variant) {
      case 'primary':
        return foreground;
      case 'secondary':
        return surfaceSecondary;
      case 'warning':
        return red500;
      case 'error':
        return red500;
      case 'success':
        return success;
      case 'star':
        return warning;
      default:
        return surface;
    }
  };

  // Calculate styles and layout properties
  const variantStyles = getVariantStyles();
  const textColor = getTextColor();
  const isIconOnly = icon && !children;

  return (
    <HStack
      gap={isIconOnly ? 0 : 4}
      className={cn(BADGE_CLASS, className)}
      justify="center"
      align="center"
      blur
      colorBlur={withAlpha(textColor, 0.2)}
      style={{
        ...variantStyles,
        paddingHorizontal: isIconOnly ? 0 : 10, // px-2.5 equivalent
        paddingVertical: isIconOnly ? 0 : 2, // py-0.5 equivalent
        width: isIconOnly ? ((size + 4) as number) : null, // Make it square for icon-only
        height: isIconOnly ? ((size + 4) as number) : null,
      }}>
      {/* Render icon if provided */}
      {icon && <Icon name={icon} size={size} color={textColor} />}
      {/* Render text content if provided */}
      {children && (
        <Text size={size} bold color={textColor}>
          {children}
        </Text>
      )}
    </HStack>
  );
}

export { Badge };
