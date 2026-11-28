/** @jest-environment node */
import TestRenderer, { act } from 'react-test-renderer';

import { AnimatedBackgroundView } from '@/shared/ui/composed/BackgroundView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mockShown = false;
const mockListeners = new Set<() => void>();
jest.mock('@/shared/lib/theme/backgroundBlur', () => {
  const { makeMutable } = jest.requireActual('react-native-reanimated');
  const values = {
    fullBlurOpacity: makeMutable(0),
    backgroundOpacity: makeMutable(1),
    backgroundColor: makeMutable(''),
  };
  return {
    getBackgroundValues: () => values,
    isFullBlurShown: () => mockShown,
    subscribeFullBlurShown: (listener: () => void) => {
      mockListeners.add(listener);
      return () => mockListeners.delete(listener);
    },
  };
});
jest.mock('expo-blur', () => ({ BlurView: 'BlurView' }));
jest.mock('expo-linear-gradient', () => ({ LinearGradient: () => null }));
jest.mock('expo-mesh-gradient', () => ({ MeshGradientView: () => null }));
jest.mock('@/shared/ui/composed/SpriteView', () => () => null);
jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: () => 'black' }));
jest.mock('@/shared/hooks/useVisualActivityEffect', () => ({
  useVisualActivityEffect: () => undefined,
}));
jest.mock('@/runtime/theme', () => ({ useTheme: () => ({ currentTheme: 'dark' }) }));
jest.mock('@/shared/lib/version', () => ({
  ...jest.requireActual('@/shared/lib/version'),
  supportsBlur: () => true,
}));

it('mounts the full-screen BlurView only while full blur is shown', () => {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(<AnimatedBackgroundView>{null}</AnimatedBackgroundView>);
  });
  const blurs = () => renderer.root.findAll((node) => (node.type as string) === 'BlurView').length;
  const show = (shown: boolean) =>
    act(() => {
      mockShown = shown;
      mockListeners.forEach((listener) => listener());
    });
  expect(blurs()).toBe(0);
  show(true);
  expect(blurs()).toBe(1);
  show(false);
  expect(blurs()).toBe(0);
  act(() => renderer.unmount());
});
