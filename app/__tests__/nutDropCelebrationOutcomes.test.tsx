/**
 * The Nut Drop ceremony and the payment toast share each receive's outcome
 * haptic: the ceremony owns the success/warning of the tokens behind a live
 * strike, marks them announced when it plays them, and hands them back when
 * a strike fades or the radar closes, so each payment is announced once by
 * whichever owner gets there.
 */
import { act, renderHook } from '@testing-library/react-native';
import { AppState } from 'react-native';

import { useNutDropCelebration } from '@/features/nearPay/hooks/useNutDropCelebration';
import type { StrikeState } from '@/features/nearPay/lib/nutDropStrikeState';
import {
  announceOutcome,
  resetOutcomeAnnouncementsForTests,
} from '@/shared/lib/popup/outcomeAnnouncements';

const mockNotification = jest.fn(async (_type?: string) => {});
jest.mock('expo-haptics', () => ({
  impactAsync: jest.fn(async () => {}),
  selectionAsync: jest.fn(async () => {}),
  notificationAsync: (type?: string) => mockNotification(type),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning', Error: 'error' },
}));
jest.mock('react-native-reanimated', () => ({ useReducedMotion: () => false }));
jest.mock('@/features/nearPay/components/NutDropCelebrationOverlay', () => ({
  CELEBRATION_AWAITING_TIMEOUT_MS: 10_000,
  CELEBRATION_CENTERING_MS: 300,
  CELEBRATION_EXIT_MS: 400,
  CELEBRATION_HOLD_ABBREVIATED_MS: 600,
  CELEBRATION_HOLD_MS: 1200,
}));
jest.mock('@/shared/lib/logger', () => {
  const quiet = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { log: quiet, paymentLog: quiet, popupLog: quiet, redactError: (e: unknown) => e };
});

const strike = (status: StrikeState['status'], hashes: string[]): StrikeState => ({
  status,
  activatedAt: 0,
  entrance: 'strike',
  statusChangedAt: 0,
  tokenHashes: hashes,
  ...(status === 'success'
    ? { redeemed: [{ amount: 21, unit: 'sat' }], redeemedHashes: hashes }
    : {}),
});
const map = (state: StrikeState) => new Map([['peer-1', state]]);

function renderCeremony(initial: ReadonlyMap<string, StrikeState>) {
  return renderHook(
    ({ strikeMap }: { strikeMap: ReadonlyMap<string, StrikeState> }) =>
      useNutDropCelebration({ strikeMap, gated: false }),
    { initialProps: { strikeMap: initial } }
  );
}

beforeEach(() => {
  jest.useFakeTimers();
  resetOutcomeAnnouncementsForTests();
  mockNotification.mockClear();
  Object.defineProperty(AppState, 'currentState', { configurable: true, get: () => 'active' });
});
afterEach(() => {
  jest.useRealTimers();
});

it('a live strike owns its tokens; once it plays the success no toast replays it', () => {
  const hook = renderCeremony(map(strike('active', ['token-a'])));
  announceOutcome('token-a', 'success');
  expect(mockNotification).not.toHaveBeenCalled();

  act(() => hook.rerender({ strikeMap: map(strike('success', ['token-a'])) }));
  act(() => jest.runAllTimers());
  expect(mockNotification.mock.calls).toEqual([['success']]);

  // Leaving the radar now, or the result told again: it was spent.
  hook.unmount();
  announceOutcome('token-a', 'success');
  expect(mockNotification.mock.calls).toEqual([['success']]);
});

it('a waiting strike announces the warning; the success that follows is the toast’s', () => {
  const hook = renderCeremony(map(strike('active', ['token-a'])));
  act(() => hook.rerender({ strikeMap: map(strike('waiting', ['token-a'])) }));
  expect(mockNotification.mock.calls).toEqual([['warning']]);
  hook.unmount();
  announceOutcome('token-a', 'success');
  expect(mockNotification.mock.calls).toEqual([['warning'], ['success']]);
});

it('a strike that fades hands its tokens back: their success is announced then', () => {
  const hook = renderCeremony(map(strike('active', ['token-a'])));
  act(() => hook.rerender({ strikeMap: map(strike('fading', ['token-a'])) }));
  expect(mockNotification).not.toHaveBeenCalled();
  announceOutcome('token-a', 'success');
  expect(mockNotification.mock.calls).toEqual([['success']]);
});

it('closing the radar mid-strike announces the success it was holding', () => {
  const hook = renderCeremony(map(strike('active', ['token-a'])));
  announceOutcome('token-a', 'success');
  expect(mockNotification).not.toHaveBeenCalled();
  hook.unmount();
  expect(mockNotification.mock.calls).toEqual([['success']]);
});

it('never holds a failure, nor a receive with no strike', () => {
  renderCeremony(map(strike('active', ['token-a'])));
  announceOutcome('token-a', 'error');
  announceOutcome('token-b', 'success');
  expect(mockNotification.mock.calls).toEqual([['error'], ['success']]);
});

it('celebrates one sender’s amounts in different units apart, never summed', () => {
  const hook = renderCeremony(map(strike('active', ['token-a', 'token-b'])));
  const success: StrikeState = {
    ...strike('success', ['token-a', 'token-b']),
    redeemed: [
      { amount: 21, unit: 'sat' },
      { amount: 500, unit: 'usd' },
    ],
  };
  act(() => hook.rerender({ strikeMap: map(success) }));
  const { celebration } = hook.result.current;
  expect(celebration.current).toMatchObject({ peerID: 'peer-1', amount: 21, unit: 'sat' });
  expect(celebration.queue).toMatchObject([{ peerID: 'peer-1', amount: 500, unit: 'usd' }]);
});
