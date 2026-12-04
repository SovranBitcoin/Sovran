/**
 * @jest-environment node
 *
 * The Liquid Glass capsule fires a synthesized tap (VoiceOver, HID automation)
 * from its touch responder once the gesture recognizer has stayed silent for a
 * beat. That late press must not land on a capsule that has since unmounted,
 * turned disabled or busy, or started a new touch.
 */

import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import { CapsuleButtonLiquid } from '@/shared/ui/composed/CapsuleButton/CapsuleButton.liquid';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

jest.mock('expo-glass-effect', () => ({ GlassView: 'GlassView' }));
jest.mock('react-native-gesture-handler', () => {
  const chain: Record<string, unknown> = {};
  const tap = new Proxy(chain, { get: () => () => tap });
  return {
    Gesture: { Tap: () => tap },
    GestureDetector: ({ children }: { children: React.ReactNode }) => children,
  };
});
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (tokens: readonly string[]) => tokens.map(() => 'rgb(128,128,128)'),
}));
jest.mock('@/shared/lib/color', () => ({ withAlpha: (color: string) => color }));
jest.mock('@/shared/ui/primitives/Haptics', () => ({ firePressHaptic: jest.fn() }));
jest.mock('@/shared/ui/composed/CapsuleButton/CapsuleButton.content', () => ({
  CapsuleButtonContent: () => null,
  DEFAULT_HEIGHT: 44,
  capsuleAccessibilityState: () => ({}),
  capsuleWidthStyle: () => ({}),
}));

const touch = { nativeEvent: { pageX: 0, pageY: 0 } };

function mount(props: { disabled?: boolean; busy?: boolean } = {}) {
  const onPress = jest.fn();
  let renderer!: TestRenderer.ReactTestRenderer;
  const element = (next: { disabled?: boolean; busy?: boolean }) => (
    <CapsuleButtonLiquid label="Send" testID="send" onPress={onPress} {...next} />
  );
  act(() => {
    renderer = TestRenderer.create(element(props));
  });
  const glass = () => renderer.root.findByType('GlassView' as never);
  const tap = () =>
    act(() => {
      glass().props.onTouchStart(touch);
      glass().props.onTouchEnd();
    });
  return {
    onPress,
    renderer,
    glass,
    tap,
    update: (next: object) => act(() => renderer.update(element(next))),
  };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

it('fires a synthesized tap after the fallback delay', async () => {
  const { onPress, tap } = mount();
  tap();
  await act(async () => jest.advanceTimersByTime(200));
  expect(onPress).toHaveBeenCalledTimes(1);
});

it('does not fire once the capsule has unmounted', async () => {
  const { onPress, renderer, tap } = mount();
  tap();
  act(() => renderer.unmount());
  await act(async () => jest.advanceTimersByTime(200));
  expect(onPress).not.toHaveBeenCalled();
});

it.each([{ disabled: true }, { busy: true }])(
  'does not fire once the capsule turned %o within the delay',
  async (state) => {
    const { onPress, tap, update } = mount();
    tap();
    update(state);
    await act(async () => jest.advanceTimersByTime(200));
    expect(onPress).not.toHaveBeenCalled();
  }
);

it('drops the pending tap when a new touch begins', async () => {
  const { onPress, glass, tap } = mount();
  tap();
  act(() => {
    glass().props.onTouchStart(touch);
  });
  await act(async () => jest.advanceTimersByTime(200));
  expect(onPress).not.toHaveBeenCalled();
});

/** Runs the clock from inside a commit, after layout effects and before
 *  passive ones: a timer that falls due just as React commits. */
function FireTimersInCommit() {
  React.useLayoutEffect(() => {
    jest.advanceTimersByTime(200);
  }, []);
  return null;
}

it.each([{ disabled: true }, { unmounted: true }])(
  'does not fire when the delay ends in the very commit that made the capsule %o',
  (change) => {
    const onPress = jest.fn();
    const draw = (next: { disabled?: boolean; unmounted?: boolean; fire?: boolean }) => (
      <>
        {next.unmounted ? null : (
          <CapsuleButtonLiquid
            label="Send"
            testID="send"
            onPress={onPress}
            disabled={next.disabled}
          />
        )}
        {next.fire ? <FireTimersInCommit /> : null}
      </>
    );
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(draw({}));
    });
    const glass = renderer.root.findByType('GlassView' as never);
    act(() => {
      glass.props.onTouchStart(touch);
      glass.props.onTouchEnd();
    });
    act(() => renderer.update(draw({ ...change, fire: true })));
    expect(onPress).not.toHaveBeenCalled();
  }
);
