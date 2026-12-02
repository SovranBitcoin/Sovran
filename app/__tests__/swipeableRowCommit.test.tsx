import { act, create } from 'react-test-renderer';
import { SwipeableRow } from '@/features/transactions/components/SwipeableRow';

type PanEnd = (event: { translationX: number }, success: boolean) => void;
const mockPan: { onEnd?: PanEnd } = {};

jest.mock('react-native-gesture-handler', () => {
  const chain: Record<string, unknown> = {};
  for (const method of ['activeOffsetX', 'failOffsetY', 'enabled', 'onUpdate']) {
    chain[method] = () => chain;
  }
  chain.onEnd = (handler: PanEnd) => {
    mockPan.onEnd = handler;
    return chain;
  };
  return {
    Gesture: { Pan: () => chain },
    GestureDetector: ({ children }: { children: unknown }) => children,
  };
});
jest.mock('react-native-reanimated', () => {
  const View = jest.requireActual<typeof import('react-native')>('react-native').View;
  return {
    __esModule: true,
    default: { View },
    Extrapolation: { CLAMP: 'clamp' },
    interpolate: () => 0,
    runOnJS: (fn: () => void) => fn,
    useAnimatedStyle: () => ({}),
    useSharedValue: (initial: number) => {
      let value = initial;
      return { get: () => value, set: (next: number) => (value = next) };
    },
    withSpring: (to: number) => to,
  };
});
jest.mock('assets/icons', () => ({ __esModule: true, default: () => null }));
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: () => null }));
jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: () => ['red', 'white'] }));
jest.mock('@/shared/ui/primitives/Haptics', () => ({
  EnhancedHaptics: { buttonHaptic: jest.fn(), warningHaptic: jest.fn() },
}));

beforeAll(() => Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }));

async function renderRow() {
  const onCommit = jest.fn();
  let renderer!: ReturnType<typeof create>;
  await act(async () => {
    renderer = create(<SwipeableRow onCommit={onCommit}>{null}</SwipeableRow>);
  });
  return { onCommit, renderer };
}

it('cancels the send when the person releases past the threshold', async () => {
  const { onCommit, renderer } = await renderRow();
  mockPan.onEnd!({ translationX: 200 }, true);
  expect(onCommit).toHaveBeenCalledTimes(1);
  await act(async () => renderer.unmount());
});

it('does not cancel the send when the drag past the threshold is interrupted', async () => {
  const { onCommit, renderer } = await renderRow();
  mockPan.onEnd!({ translationX: 200 }, false);
  expect(onCommit).not.toHaveBeenCalled();
  await act(async () => renderer.unmount());
});

it('does not cancel the send when released short of the threshold', async () => {
  const { onCommit, renderer } = await renderRow();
  mockPan.onEnd!({ translationX: 100 }, true);
  expect(onCommit).not.toHaveBeenCalled();
  await act(async () => renderer.unmount());
});
