import { useCallback, useEffect, useState } from 'react';
import { StyleSheet, View, type LayoutChangeEvent, useWindowDimensions } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';
import { LinearGradient } from 'expo-linear-gradient';
import { withAlpha } from '@/shared/lib/color';

import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { useVisualActivityEffect } from '@/shared/hooks/useVisualActivityEffect';
import { useScreenBackground } from '@/shared/ui/composed/ScreenFooterContext';

const AnimatedLinearGradient = Animated.createAnimatedComponent(LinearGradient);

/**
 * Width the shimmer sweeps across, plus the layout handler that measures it.
 *
 * The container's own width is authoritative once measured; the screen width is
 * the pre-measure stand-in so the very first frame still sweeps a sane
 * distance. Rounding plus the equality guard keeps sub-pixel layout jitter from
 * re-rendering the sweep.
 */
function useShimmerSweep(): {
  sweepWidth: number;
  handleLayout: (event: LayoutChangeEvent) => void;
} {
  const { width: screenWidth } = useWindowDimensions();
  const [containerWidth, setContainerWidth] = useState(0);
  const handleLayout = (event: LayoutChangeEvent) => {
    const w = Math.round(event.nativeEvent.layout.width);
    setContainerWidth((prev) => (prev === w ? prev : w));
  };
  return { sweepWidth: containerWidth > 0 ? containerWidth : screenWidth, handleLayout };
}

// Internal timing — not exported (only this module reads them).
const SKELETON_LOADING_SHIMMER_DURATION_MS = 2200;
const SKELETON_LOADING_SHIMMER_GAP_MS = 350;

const LOADING_HIGHLIGHT_WIDTH_RATIO = 1.1;
const GRADIENT_LOCATIONS = [0, 0.5, 1] as const;
const GRADIENT_START = { x: 0, y: 0.5 } as const;
const GRADIENT_END = { x: 1, y: 0.5 } as const;

function shimmerColors(
  highlightColor: string | undefined,
  fallbackHighlight: string
): readonly [string, string, string] {
  if (highlightColor)
    return [withAlpha(highlightColor, 0), highlightColor, withAlpha(highlightColor, 0)];
  return ['transparent', fallbackHighlight, 'transparent'];
}

function ShimmerGradient({ colors }: { colors: readonly [string, string, string] }) {
  return (
    <AnimatedLinearGradient
      colors={colors}
      locations={GRADIENT_LOCATIONS}
      start={GRADIENT_START}
      end={GRADIENT_END}
      style={StyleSheet.absoluteFill}
    />
  );
}

/**
 * Continuous single-shimmer overlay shown while the wrapped skeleton is in the
 * loading state. One bright highlight stripe sweeps left-to-right, pauses,
 * then repeats. Pure transform animation (native driver).
 */
export function SkeletonLoadingShimmer({
  active,
  highlightColor,
}: {
  active: boolean;
  highlightColor?: string;
}) {
  const themeBackground = useThemeColor('surface');
  const background = useScreenBackground() ?? themeBackground;
  const progress = useSharedValue(0);

  useEffect(() => {
    if (active) return;
    cancelAnimation(progress);
    progress.set(0);
  }, [active, progress]);
  // The endless sweep runs only while its screen is focused and the app is in
  // the foreground; a load that never settles under a modal or in the
  // background no longer loops on the UI thread.
  useVisualActivityEffect(
    useCallback(() => {
      progress.set(0);
      progress.set(
        withRepeat(
          withDelay(
            SKELETON_LOADING_SHIMMER_GAP_MS,
            withTiming(1, {
              duration: SKELETON_LOADING_SHIMMER_DURATION_MS,
              easing: Easing.inOut(Easing.cubic),
            })
          ),
          -1,
          false
        )
      );
      return () => {
        cancelAnimation(progress);
        progress.set(0);
      };
    }, [progress]),
    active
  );

  const { sweepWidth, handleLayout } = useShimmerSweep();
  const highlightWidth = Math.max(40, Math.round(sweepWidth * LOADING_HIGHLIGHT_WIDTH_RATIO));

  const shimmerStyle = useAnimatedStyle(() => {
    const translateX = interpolate(
      progress.get(),
      [0, 1],
      [-highlightWidth, sweepWidth + highlightWidth]
    );
    return { transform: [{ translateX }] };
  });

  const gradientColors = shimmerColors(highlightColor, withAlpha(background, 0.85));

  const shimmerBarStyle = [styles.shimmerBar, { width: highlightWidth }, shimmerStyle];

  if (!active)
    return (
      <View
        collapsable={false}
        onLayout={handleLayout}
        // An idle overlay covers its region: it must never take a tap meant
        // for what sits under it.
        pointerEvents="none"
        style={StyleSheet.absoluteFill}
      />
    );

  return (
    <View
      collapsable={false}
      onLayout={handleLayout}
      pointerEvents="none"
      style={styles.loadingContainer}>
      <Animated.View style={shimmerBarStyle} pointerEvents="none">
        <ShimmerGradient colors={gradientColors} />
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  loadingContainer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    overflow: 'hidden',
  },
  shimmerBar: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    overflow: 'hidden',
  },
});
