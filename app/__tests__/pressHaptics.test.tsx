/**
 * @jest-environment node
 *
 * Haptics come from the shared primitives, not from call sites: Pressable
 * fires a light impact on press-in by default, Button picks one from its
 * variant, and the status toast fires one outcome notification per terminal
 * state.
 *
 * Touches go through the rendered host with RNTL's `fireEvent`, which hands
 * the event to the nearest handler from the touched element up, as RN's
 * responder system grants one responder. (jest-expo/node renders through
 * react-native-web without a DOM, so the responder system itself cannot run.)
 */

import React from 'react';
import { AppState } from 'react-native';
import { act } from 'react-test-renderer';

import { fireEvent, render as renderScreen, screen } from '@testing-library/react-native';

import { Pressable } from '@/shared/ui/primitives/Pressable';
import {
  ROW_HAPTICS,
  SELECTION_HAPTICS,
  ScrollHapticsBoundary,
  outcomeHaptic,
} from '@/shared/ui/primitives/Haptics';
import { Button, buttonHaptics } from '@/shared/ui/primitives/Button';
import { createPaymentToastMachine } from '@/shared/lib/popup/paymentToastMachine';
import {
  announceOutcome,
  resetOutcomeAnnouncementsForTests,
} from '@/shared/lib/popup/outcomeAnnouncements';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockImpact = jest.fn(async (_style?: string) => {});
const mockSelection = jest.fn(async () => {});
const mockNotification = jest.fn(async (_type?: string) => {});

// eslint-disable-next-line no-restricted-syntax -- parseable theme fixture color
const mockHex = '#000000';
jest.mock('expo-haptics', () => ({
  impactAsync: (style?: string) => mockImpact(style),
  selectionAsync: () => mockSelection(),
  notificationAsync: (type?: string) => mockNotification(type),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning', Error: 'error' },
}));
jest.mock('@/shared/lib/logger', () => {
  const quiet = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { log: quiet, popupLog: quiet, storeLog: quiet, redactError: (error: unknown) => error };
});
jest.mock('react-native-reanimated', () => jest.requireActual('react-native-reanimated/mock'));
jest.mock('@/shared/lib/popup/useToastSurface', () => ({
  useToastSurface: () => ({ fg: 'white', bg: 'black' }),
}));
jest.mock('@/shared/lib/popup/ToastSlab', () => ({
  TINT_ALPHA: 0.3,
  OPAQUE_TINT_MIX: 0.45,
  SUCCESS_DARK_BG: 'green',
  DANGER_DARK_BG: 'red',
  WARNING_DARK_BG: 'orange',
  useToastFrosted: () => true,
  ToastSlab: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/shared/lib/color', () => ({
  ...jest.requireActual('@/shared/lib/color'),
  withAlpha: (color: string) => color,
  blend: (color: string) => color,
}));
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (tokens: string | string[]) =>
    Array.isArray(tokens) ? tokens.map(() => mockHex) : mockHex,
}));
jest.mock('@/shared/ui/primitives/PressScale', () => ({
  PressScale: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/shared/blocks/status', () => ({ LoadingIndicator: () => null }));
jest.mock('@/shared/ui/primitives/PillButton', () => ({ PillButton: () => null }));

/** A finger landing on the control with this label. */
function touchDown(label: string) {
  act(() => {
    fireEvent(screen.getByLabelText(label), 'pressIn');
  });
}

/** The finger lifting as a tap: the press lands (its async handler settles). */
async function tap(label: string) {
  await act(async () => {
    fireEvent.press(screen.getByLabelText(label));
  });
}

/** Every haptic the bridge received, in order, as `kind:style`. */
function haptics(): string[] {
  const calls = [
    ...mockImpact.mock.calls.map((call, i) => ({
      at: mockImpact.mock.invocationCallOrder[i]!,
      name: `impact:${call[0]}`,
    })),
    ...mockSelection.mock.calls.map((_call, i) => ({
      at: mockSelection.mock.invocationCallOrder[i]!,
      name: 'selection',
    })),
    ...mockNotification.mock.calls.map((call, i) => ({
      at: mockNotification.mock.invocationCallOrder[i]!,
      name: `notification:${call[0]}`,
    })),
  ];
  return calls.sort((a, b) => a.at - b.at).map((call) => call.name);
}

beforeEach(() => {
  mockImpact.mockClear();
  mockSelection.mockClear();
  mockNotification.mockClear();
});

describe('Pressable haptics inside a scroll container', () => {
  it('taps on release, so a scroll that starts on the control is silent', async () => {
    const onPress = jest.fn();
    renderScreen(
      <ScrollHapticsBoundary>
        <Pressable accessibilityLabel="p" onPress={onPress} />
      </ScrollHapticsBoundary>
    );
    touchDown('p');
    expect(haptics()).toEqual([]);
    await tap('p');
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(haptics()).toEqual(['impact:light']);
  });

  it('keeps a Button variant impact, moved to the release', async () => {
    renderScreen(
      <ScrollHapticsBoundary>
        <Button text="Go" variant="primary" onPress={jest.fn()} />
      </ScrollHapticsBoundary>
    );
    touchDown('Go');
    expect(haptics()).toEqual([]);
    await tap('Go');
    expect(haptics()).toEqual(['impact:medium']);
  });

  it('moves a selection tick to the release too, and honours haptics={false}', async () => {
    renderScreen(
      <ScrollHapticsBoundary>
        <Pressable accessibilityLabel="s" haptics={SELECTION_HAPTICS} onPress={jest.fn()} />
        <Pressable accessibilityLabel="n" haptics={false} onPress={jest.fn()} />
      </ScrollHapticsBoundary>
    );
    touchDown('s');
    expect(haptics()).toEqual([]);
    await tap('s');
    expect(haptics()).toEqual(['selection']);
    await tap('n');
    expect(haptics()).toEqual(['selection']);
  });

  it('lets a control ask for press-in explicitly', () => {
    renderScreen(
      <ScrollHapticsBoundary>
        <Pressable
          accessibilityLabel="p"
          haptics={{ onPressStart: true, onPressEnd: false }}
          onPress={jest.fn()}
        />
      </ScrollHapticsBoundary>
    );
    touchDown('p');
    expect(haptics()).toEqual(['impact:light']);
  });
});

describe('Pressable haptics', () => {
  it('fires one light impact on press-in by default, and none on release', async () => {
    const onPress = jest.fn();
    renderScreen(<Pressable accessibilityLabel="p" onPress={onPress} />);
    touchDown('p');
    expect(haptics()).toEqual(['impact:light']);
    await tap('p');
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(haptics()).toEqual(['impact:light']);
  });

  it('fires nothing with haptics={false}', async () => {
    renderScreen(<Pressable accessibilityLabel="p" haptics={false} onPress={jest.fn()} />);
    touchDown('p');
    await tap('p');
    expect(haptics()).toEqual([]);
  });

  it('fires nothing while disabled', () => {
    renderScreen(<Pressable accessibilityLabel="p" disabled onPress={jest.fn()} />);
    touchDown('p');
    expect(haptics()).toEqual([]);
  });

  it('fires nothing for a container with nothing to press', () => {
    renderScreen(<Pressable accessibilityLabel="p" onPressIn={jest.fn()} />);
    touchDown('p');
    expect(haptics()).toEqual([]);
  });

  it('maps the selection type to selectionAsync, not an impact', () => {
    renderScreen(
      <Pressable accessibilityLabel="p" haptics={SELECTION_HAPTICS} onPress={jest.fn()} />
    );
    touchDown('p');
    expect(haptics()).toEqual(['selection']);
  });

  it('row haptics wait for the release, so a scroll starting on a row is silent', async () => {
    renderScreen(<Pressable accessibilityLabel="p" haptics={ROW_HAPTICS} onPress={jest.fn()} />);
    touchDown('p');
    expect(haptics()).toEqual([]);
    await tap('p');
    expect(haptics()).toEqual(['impact:light']);
  });

  it('does not wait for the haptic before running the action', async () => {
    mockImpact.mockImplementationOnce(() => new Promise<void>(() => {}));
    const onPress = jest.fn();
    renderScreen(<Pressable accessibilityLabel="p" haptics={ROW_HAPTICS} onPress={onPress} />);
    await tap('p');
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('a row tapped inside a pressable card fires the row haptic once, not the card one', async () => {
    const card = jest.fn();
    const row = jest.fn();
    renderScreen(
      <Pressable accessibilityLabel="card" onPress={card}>
        <Pressable accessibilityLabel="row" haptics={ROW_HAPTICS} onPress={row} />
      </Pressable>
    );
    touchDown('row');
    expect(haptics()).toEqual([]);
    await tap('row');
    expect(haptics()).toEqual(['impact:light']);
    expect(row).toHaveBeenCalledTimes(1);
    expect(card).not.toHaveBeenCalled();
  });

  it('the card itself still taps on press-in', () => {
    renderScreen(
      <Pressable accessibilityLabel="card" onPress={jest.fn()}>
        <Pressable accessibilityLabel="row" haptics={ROW_HAPTICS} onPress={jest.fn()} />
      </Pressable>
    );
    touchDown('card');
    expect(haptics()).toEqual(['impact:light']);
  });
});

describe('Button variant haptics', () => {
  it.each([
    ['primary', ['impact:medium']],
    ['dangerous', ['notification:warning']],
    ['secondary', ['impact:light']],
    ['underline', ['impact:light']],
  ] as const)(
    'a %s Button fires %j on press-in and nothing on release',
    async (variant, expected) => {
      const onPress = jest.fn();
      renderScreen(<Button text="Go" variant={variant} onPress={onPress} />);
      touchDown('Go');
      expect(haptics()).toEqual(expected);
      await tap('Go');
      expect(onPress).toHaveBeenCalledTimes(1);
      expect(haptics()).toEqual(expected);
    }
  );

  it('a Button with haptics={false} fires nothing', async () => {
    renderScreen(<Button text="Go" variant="primary" haptics={false} onPress={jest.fn()} />);
    touchDown('Go');
    await tap('Go');
    expect(haptics()).toEqual([]);
  });

  it('an override layers on the variant default', () => {
    renderScreen(
      <Button text="Go" variant="primary" haptics={{ impactStyle: 'heavy' }} onPress={jest.fn()} />
    );
    touchDown('Go');
    expect(haptics()).toEqual(['impact:heavy']);
  });

  it('keeps the opt-out and layers overrides on the variant default', () => {
    expect(buttonHaptics('primary', false)).toBe(false);
    expect(buttonHaptics('primary', true)).toEqual({ type: 'impact', impactStyle: 'medium' });
  });
});

describe('outcome haptics', () => {
  it('maps severity to one notification, info to none', () => {
    outcomeHaptic('success');
    outcomeHaptic('warning');
    outcomeHaptic('error');
    outcomeHaptic('info');
    expect(mockNotification.mock.calls).toEqual([['success'], ['warning'], ['error']]);
  });
});

describe('payment outcome haptics', () => {
  let appState = 'active';
  beforeAll(() => {
    Object.defineProperty(AppState, 'currentState', { configurable: true, get: () => appState });
  });
  beforeEach(() => {
    resetOutcomeAnnouncementsForTests();
    appState = 'active';
  });

  it('fires once per payment and outcome, and again only for a correction', () => {
    announceOutcome('pay-1', 'error');
    announceOutcome('pay-1', 'error');
    announceOutcome('pay-1', 'success');
    announceOutcome('pay-2', 'success');
    expect(mockNotification.mock.calls).toEqual([['error'], ['success'], ['success']]);
  });

  it('a payment reported waiting, then settled, warns and then succeeds, once each', () => {
    const outcomes: string[] = [];
    const machine = createPaymentToastMachine<string>({
      onChange: () => {},
      onOutcome: ({ phase }) => outcomes.push(phase),
    });
    machine.start('redeem:a', 'a');
    machine.report('redeem:a', 'slow', 'a');
    machine.report('redeem:a', 'slow', 'b');
    machine.report('redeem:a', 'done', 'a');
    expect(outcomes).toEqual(['slow', 'done']);
    machine.dismissAll();
  });

  it('a spinner that only ran long does not buzz', () => {
    jest.useFakeTimers();
    try {
      const outcomes: string[] = [];
      const machine = createPaymentToastMachine<string>({
        onChange: () => {},
        onOutcome: ({ phase }) => outcomes.push(phase),
      });
      machine.start('melt:a', 'a');
      jest.advanceTimersByTime(3 * 60_000);
      expect(outcomes).toEqual([]);
      machine.dismissAll();
    } finally {
      jest.useRealTimers();
    }
  });

  it('an outcome reached while the app is not active never buzzes, then or later', () => {
    appState = 'background';
    announceOutcome('pay-3', 'success');
    appState = 'active';
    announceOutcome('pay-3', 'success');
    expect(mockNotification).not.toHaveBeenCalled();
  });

  it('is fired by the toast machine for a result whose toast is never drawn', () => {
    const outcomes: unknown[] = [];
    const machine = createPaymentToastMachine<string>({
      onChange: () => {},
      onOutcome: (outcome) => outcomes.push(outcome),
    });
    machine.setFocus({ token: 'screen', keys: [] });
    machine.start('pending:a', 'a', { fromFocus: true, unbound: { group: 'melt' } });
    expect(outcomes).toEqual([]);
    machine.report('melt:a', 'done', 'a', { holdForGroup: 'melt' });
    expect(outcomes).toEqual([]);
    machine.bind('pending:a', 'melt:a');
    expect(machine.views()).toEqual([]);
    expect(outcomes).toEqual([{ id: 'payment-toast-1', origin: 'pending:a', phase: 'done' }]);
    machine.report('melt:a', 'done', 'a');
    expect(outcomes).toHaveLength(1);
    machine.dismissAll();
  });

  it('is fired once when a result had a toast of its own before its flow was bound to it', () => {
    const outcomes: unknown[] = [];
    const machine = createPaymentToastMachine<string>({
      onChange: () => {},
      onOutcome: (outcome) => outcomes.push(outcome),
    });
    machine.start('pending:a', 'a');
    machine.report('melt:a', 'failed', 'a');
    machine.bind('pending:a', 'melt:a');
    expect(outcomes).toEqual([{ id: 'payment-toast-2', origin: 'melt:a', phase: 'failed' }]);
    machine.dismissAll();
  });
});
