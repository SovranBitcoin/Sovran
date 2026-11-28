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
  observeOutcomeStatus,
  resetOutcomeAnnouncementsForTests,
  takeDueOutcome,
  useCeremonyOwnsOutcome,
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
  ...(status === 'success' ? { redeemedAmount: 21, unit: 'sat', redeemedHashes: hashes } : {}),
});
const map = (state: StrikeState) => new Map([['peer-1', state]]);

function renderCeremony(initial: ReadonlyMap<string, StrikeState>) {
  return renderHook(
    ({ strikeMap }: { strikeMap: ReadonlyMap<string, StrikeState> }) => ({
      ownsA: useCeremonyOwnsOutcome('token-a'),
      celebration: useNutDropCelebration({ strikeMap, gated: false }),
    }),
    { initialProps: { strikeMap: initial } }
  );
}

/** The toast's side: it saw the receive go from processing to confirmed. */
function toastSawConfirm(key: string) {
  observeOutcomeStatus(key, 'pending');
  observeOutcomeStatus(key, 'confirmed');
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
  expect(hook.result.current.ownsA).toBe(true);

  toastSawConfirm('token-a');
  act(() => hook.rerender({ strikeMap: map(strike('success', ['token-a'])) }));
  act(() => jest.runAllTimers());

  expect(mockNotification.mock.calls).toEqual([['success']]);
  expect(hook.result.current.ownsA).toBe(false);
  // Leaving the radar now: the toast's due success was spent by the ceremony.
  expect(takeDueOutcome('token-a', 'success')).toBe(false);
});

it('a waiting strike announces the warning for its tokens', () => {
  const hook = renderCeremony(map(strike('active', ['token-a'])));
  observeOutcomeStatus('token-a', 'pending');
  observeOutcomeStatus('token-a', 'warning');
  act(() => hook.rerender({ strikeMap: map(strike('waiting', ['token-a'])) }));
  expect(mockNotification.mock.calls).toEqual([['warning']]);
  expect(takeDueOutcome('token-a', 'warning')).toBe(false);
});

it('a strike that fades hands its tokens back to their toasts', () => {
  const hook = renderCeremony(map(strike('active', ['token-a'])));
  act(() => hook.rerender({ strikeMap: map(strike('fading', ['token-a'])) }));
  expect(hook.result.current.ownsA).toBe(false);
  expect(mockNotification).not.toHaveBeenCalled();
});

it('closing the radar mid-strike hands the receive back, unannounced', () => {
  const hook = renderCeremony(map(strike('active', ['token-a'])));
  toastSawConfirm('token-a');
  hook.unmount();
  const after = renderHook(() => useCeremonyOwnsOutcome('token-a'));
  expect(after.result.current).toBe(false);
  // The toast still holds the success it saw and announces it itself.
  expect(takeDueOutcome('token-a', 'success')).toBe(true);
});

it('a receive with no strike (a DM token on the radar) is never claimed', () => {
  const hook = renderCeremony(map(strike('active', ['token-b'])));
  expect(hook.result.current.ownsA).toBe(false);
});
