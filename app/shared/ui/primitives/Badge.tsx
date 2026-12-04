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

/** The two theme tokens each variant draws: the tint behind and the content on it. */
const VARIANT_TOKENS = {
  primary: { fill: 'default-foreground', content: 'foreground' },
  secondary: { fill: 'default-foreground', content: 'surface-secondary' },
  warning: { fill: 'danger', content: 'red-500' },
  error: { fill: 'danger', content: 'red-500' },
  success: { fill: 'green-500', content: 'success' },
  star: { fill: 'yellow-300', content: 'yellow-300' },
  default: { fill: 'default-foreground', content: 'surface' },
} as const;

function Badge({ className, variant, icon, size = 12, color, children }: BadgeProps) {
  const { fill, content } = VARIANT_TOKENS[variant ?? 'default'];
  const [fillColor, contentColor] = useThemeColor([fill, content] as const);

  const variantStyles: ViewStyle = {
    backgroundColor: withAlpha(fillColor, 0.2),
    borderColor: 'transparent',
  };
  // An empty override is no override.
  const textColor = color || contentColor;
  // Layout properties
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
      {children ? (
        <Text size={size} bold color={textColor}>
          {children}
        </Text>
      ) : null}
    </HStack>
  );
}

export { Badge };
