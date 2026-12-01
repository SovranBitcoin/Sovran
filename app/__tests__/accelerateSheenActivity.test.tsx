import type React from 'react';
import { AppState } from 'react-native';
import { act, render } from '@testing-library/react-native';
import { NavigationContext } from 'expo-router/react-navigation';
import { cancelAnimation, withRepeat } from 'react-native-reanimated';

import { AccelerateSection } from '@/features/transactions/components/detail/AccelerateSection';

jest.mock('expo-router/react-navigation', () => ({
  NavigationContext: jest.requireActual('react').createContext(undefined),
}));
jest.mock('@/shared/ui/composed/Surface', () => ({
  Surface: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }));
jest.mock('react-native-reanimated', () => {
  const react = jest.requireActual<typeof import('react')>('react');
  return {
    __esModule: true,
    default: { View: 'AnimatedView' },
    useSharedValue: (initial: number) => {
      const ref = react.useRef<{ value: number; get: () => number; set: (n: number) => void }>(
        null
      );
      if (!ref.current) {
        const shared = {
          value: initial,
          get: () => shared.value,
          set: (next: number) => {
            shared.value = next;
          },
        };
        ref.current = shared;
      }
      return ref.current;
    },
    useAnimatedStyle: (factory: () => object) => factory(),
    cancelAnimation: jest.fn(),
    Easing: { inOut: () => jest.fn(), cubic: jest.fn() },
    interpolate: jest.fn(() => 0),
    withDelay: (_delay: number, value: number) => value,
    withRepeat: jest.fn((value: number) => value),
    withTiming: (value: number) => value,
  };
});

function renderSection() {
  let focused = true;
  const listeners = new Map<string, () => void>();
  const navigation = {
    isFocused: () => focused,
    addListener: (event: string, fn: () => void) => {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    },
  };
  render(
    // @ts-expect-error Deliberately minimal navigation provider for focus events.
    <NavigationContext.Provider value={navigation}>
      <AccelerateSection
        offer={{ totalSats: 1000, etaMinutes: 10 }}
        accelerating={false}
        onAccelerate={async () => {}}
      />
    </NavigationContext.Provider>
  );
  return {
    setFocused(next: boolean) {
      focused = next;
      act(() => listeners.get(next ? 'focus' : 'blur')?.());
    },
  };
}

describe('AccelerateSection sheen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    AppState.currentState = 'active';
    jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
  });

  it('sweeps while its screen is focused', () => {
    renderSection();
    expect(jest.mocked(withRepeat)).toHaveBeenCalledTimes(1);
  });

  it('does not start sweeping on a screen that is not in front, and stops when it leaves', () => {
    const screen = renderSection();
    const started = jest.mocked(withRepeat).mock.calls.length;
    const cancelled = jest.mocked(cancelAnimation).mock.calls.length;
    screen.setFocused(false);
    expect(jest.mocked(cancelAnimation).mock.calls.length).toBeGreaterThan(cancelled);
    screen.setFocused(true);
    expect(jest.mocked(withRepeat).mock.calls.length).toBe(started + 1);
  });
});
