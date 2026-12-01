/** @jest-environment node */
import { View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';

import { ScreenBackgroundContext } from '@/shared/ui/composed/ScreenFooterContext';
import { SkeletonContentCrossfade } from '@/shared/ui/composed/SkeletonContentCrossfade';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const requested: string[] = [];
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (token: string) => {
    requested.push(token);
    return 'theme-surface';
  },
}));
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: 'AnimatedView' },
  useReducedMotion: () => false,
  useSharedValue: (initial: number) => ({ get: () => initial, set: () => {} }),
  useAnimatedStyle: () => ({}),
  withTiming: () => 0,
  cancelAnimation: () => {},
  runOnJS: (fn: unknown) => fn,
  Easing: { inOut: () => () => 0, quad: () => 0 },
  ReduceMotion: { System: 'system' },
}));
jest.mock('@/shared/ui/composed/SkeletonExitShimmer', () => ({
  SkeletonLoadingShimmer: 'Shimmer',
}));

function render(loading: boolean, page: string | null = null) {
  requested.length = 0;
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(
      <ScreenBackgroundContext.Provider value={page}>
        <SkeletonContentCrossfade
          loading={loading}
          renderSkeleton={() => <View testID="sk" />}
          renderContent={() => <View testID="ct" />}
        />
      </ScreenBackgroundContext.Provider>
    );
  });
  return renderer;
}

describe('the skeleton crossfade wave colour', () => {
  it('paints the wave in the page background when the screen sets one', () => {
    const wave = render(true, 'page-bg').root.findByType('Shimmer' as never);
    expect(wave.props.highlightColor).toBe('page-bg');
  });

  it('falls back to the theme surface outside a screen', () => {
    const wave = render(true).root.findByType('Shimmer' as never);
    expect(wave.props.highlightColor).toBe('theme-surface');
  });

  it('reads no theme colour once content is showing and no wave is drawn', () => {
    render(false);
    expect(requested).toEqual([]);
  });
});
