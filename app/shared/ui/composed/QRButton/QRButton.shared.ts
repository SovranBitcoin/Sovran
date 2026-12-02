import { useCallback, useEffect } from 'react';
import type Animated from 'react-native-reanimated';
import { useAnimatedRef } from 'react-native-reanimated';
import type { AnimatedRef } from 'react-native-reanimated';

import {
  publishQRButtonAnchor,
  registerQRButtonRemeasure,
  setQRButtonAnchor,
} from '@/shared/lib/qrButtonAnchor';
import { useStylePaint } from '@/shared/styles/appStyle';
import { qrButtonGeometry } from './qrButtonGeometry';
import { useQRButtonPressFeedback } from './useQRButtonPressFeedback';
import { useQRButtonReveal } from './useQRButtonReveal';

export interface QRButtonProps {
  onPress: () => void;
  size?: number;
  /** e2e selector for the press surface. Defaults to `qr-scan-button`. */
  testID?: string;
}

export const DEFAULT_SIZE = 64;

/**
 * Everything the two platform shells must agree on: theme colors, geometry,
 * the anchor ref, and the reveal/press-feedback animations. Only the press
 * surface and the anchor-measurement strategy stay platform-specific.
 *
 * Colours invert with the theme: on dark themes the base is the foreground
 * (white) with a soft white gradient and a dark icon; on light themes the base
 * is the foreground (black) with a soft black gradient and a light icon.
 */
export function useQRButtonChrome(size: number) {
  const paint = useStylePaint();
  // The scan control is the home's one filled control, so it wears the
  // style's primary paint: the foreground in a monochrome style, the accent in
  // an accent style. The glass style keeps its original foreground tile.
  const glassStyle = paint.style.surface === 'glass';
  const fill = paint.primary.container.backgroundColor;
  const foreground = glassStyle || typeof fill !== 'string' ? paint.text.primary : fill;
  const background = glassStyle ? paint.canvas : paint.primary.content;
  // The glass style keeps the original glossy tile and its glow. Every other
  // style draws a plain foreground fill in the style's own control radius.
  const glass = glassStyle;
  const { borderRadius, containerStyle, pressableStyle } = qrButtonGeometry(
    size,
    glass ? size * 0.18 : paint.style.radius.control,
    glass ? foreground : null
  );
  const animatedRef = useAnimatedRef<Animated.View>();
  const visibilityStyle = useQRButtonReveal();
  const pressFeedback = useQRButtonPressFeedback();
  return {
    foreground,
    background,
    glass,
    borderRadius,
    containerStyle,
    pressableStyle,
    animatedRef,
    visibilityStyle,
    pressFeedback,
  };
}

/** Publishes where the button rests, for the boot splash to dock on, until the button unmounts. */
export function useQRButtonAnchor(
  animatedRef: AnimatedRef<Animated.View>,
  borderRadius: number
): () => void {
  const publish = useCallback(() => {
    const node = animatedRef.current as unknown as Parameters<typeof publishQRButtonAnchor>[0];
    if (node) publishQRButtonAnchor(node, borderRadius);
  }, [animatedRef, borderRadius]);
  useEffect(() => {
    const unregister = registerQRButtonRemeasure(publish);
    return () => {
      unregister();
      setQRButtonAnchor(null);
    };
  }, [publish]);
  return publish;
}
