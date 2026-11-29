/**
 * @jest-environment node
 *
 * The transaction toasts end to end: the payment flow's notifications and the
 * wallet's events go in, and what the toast stack draws (and where a tap
 * leads) comes out. Only the edges are replaced: the Coco manager, the router,
 * and the native leaves of the toast (blur, spinner, pill).
 *
 * Each case is a way the toasts used to go wrong (T1–T11 of the toast audit).
 */

import type { AppStateStatus } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';

import type { HistoryEntry } from '@cashu/coco-core';
import { useManagerContext } from '@cashu/coco-react';

import { createSovranNotifications } from '@/features/send/lib/sovranPaymentConfig';
import { guardedRouter } from '@/shared/hooks/useGuardedRouter';
import { usePaymentStatusListener } from '@/shared/hooks/usePaymentStatusListener';
import { paramPopup, staticPopup } from '@/shared/lib/popup';
import { showToast } from '@/shared/lib/popup/popups/bridge';
// The module that puts the payment toasts on the stack; the app's popup index loads it.
import { followAppState } from '@/shared/lib/popup/popups/payment';
import {
  focusTransaction,
  paymentToasts,
  toastKey,
} from '@/shared/stores/runtime/paymentStatusStore';
import { useSwapStatusStore } from '@/shared/stores/runtime/swapStatusStore';
import { useSwapTransactionsStore } from '@/shared/stores/profile/swapTransactionsStore';
import { transactionToastKeys } from '@/features/transactions/lib/useFocusedTransaction';
import { ToastHost } from '@/shared/ui/composed/ToastHost';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

jest.mock('react-native-reanimated', () => require('./helpers/sheetRuntimeMocks').reanimated);
jest.mock(
  'react-native-gesture-handler',
  () => require('./helpers/sheetRuntimeMocks').gestureHandler
);
jest.mock('react-native-screens', () => require('./helpers/sheetRuntimeMocks').screens);
jest.mock('react-native-worklets', () => require('./helpers/sheetRuntimeMocks').worklets);
jest.mock('react-native-safe-area-context', () => require('./helpers/sheetRuntimeMocks').safeArea);
jest.mock(
  'react-native-keyboard-controller',
  () => require('./helpers/sheetRuntimeMocks').keyboardController
);

jest.mock('@cashu/coco-react', () => ({ useManagerContext: jest.fn() }));
jest.mock('expo-router', () => ({
  router: { navigate: jest.fn(), replace: jest.fn(), dismiss: jest.fn() },
  useSegments: jest.fn(() => []),
  useFocusEffect: jest.fn(),
}));
jest.mock('expo-camera', () => ({ scanFromURLAsync: jest.fn() }));
jest.mock('expo-image-picker', () => ({ launchImageLibraryAsync: jest.fn() }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));
jest.mock('expo-blur', () => ({ BlurView: () => null }));
jest.mock('@/features/bitchat/hooks/useBitchatNickname', () => ({
  getBitchatNickname: jest.fn(() => 'Self Sender'),
}));
jest.mock('@/features/bitchat/lib/profileScope', () => ({
  getBitchatProfileScope: jest.fn(() => 'profile-scope'),
}));
jest.mock('@/shared/lib/logger', () => {
  const logger = { debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() };
  return {
    paymentLog: logger,
    popupLog: logger,
    storeLog: logger,
    cashuLog: logger,
    log: { ...logger, child: () => logger },
    mintUrlLogFields: jest.fn(() => ({})),
    redactError: (error: unknown) => error,
  };
});
jest.mock('@/shared/lib/cashu/utils', () => ({ buildReceiveHistoryEntry: jest.fn() }));
jest.mock('@/shared/lib/third-party/emoji', () => ({ decode: jest.fn(), isEncoded: jest.fn() }));
jest.mock('@/shared/lib/nfc', () => ({
  writeTokenToNFC: jest.fn(),
  NfcError: class NfcError extends Error {},
  isUserCancelError: jest.fn(() => false),
}));
jest.mock('@/shared/stores/profile/transactionAnnotationStore', () => ({
  setTransactionAnnotation: jest.fn(),
  linkTransactionAnnotation: jest.fn(),
  setDistributionAnnotation: jest.fn(),
}));
jest.mock('@/shared/lib/popup', () => ({
  copyPopup: jest.fn(),
  copyTokenAsEmoji: jest.fn(),
  nfcConnectionLostPopup: jest.fn(),
  nfcEcashSharedPopup: jest.fn(),
  nfcSendFailedPopup: jest.fn(),
  paymentCancelledPopup: jest.fn(),
  sendMemoPopup: jest.fn(),
  staticPopup: jest.fn(),
  paramPopup: jest.fn(),
}));
jest.mock('@/shared/lib/popup/popups/factory', () => ({
  makeStaticPopup: () => () => undefined,
  makeParamPopup: () => () => undefined,
}));
jest.mock('@/features/send/lib/paymentOptionPicker', () => ({
  choosePaymentOption: jest.fn(),
  chooseFallbackPaymentOption: jest.fn(),
}));
jest.mock('@/features/send/lib/proofSelectorPicker', () => ({ chooseProofs: jest.fn() }));
jest.mock('@/features/send/lib/sendFallbackPicker', () => ({ chooseSendFallback: jest.fn() }));
jest.mock('@/shared/hooks/useTransactionLocation', () => ({
  captureAndStoreLocation: jest.fn(),
}));
jest.mock('@/shared/stores/runtime/nearPayStore', () => {
  const state = { active: null, radarVisible: false };
  const useNearPaySessionStore = Object.assign(
    (selector: (s: typeof state) => unknown) => selector(state),
    { getState: () => state }
  );
  return { useNearPaySessionStore };
});
jest.mock('@/shared/stores/profile/mintStore', () => ({
  useMintStore: { getState: jest.fn(() => ({ selectedMint: null, standingQuotes: {} })) },
}));
jest.mock('@/shared/stores/profile/npcMintStore', () => ({
  useNpcMintStore: { getState: jest.fn(() => ({ getActiveMintUrl: jest.fn() })) },
}));
jest.mock('@/shared/lib/cashu/npc', () => ({ getNpcAddress: jest.fn() }));
jest.mock('@/shared/stores/global/settingsStore', () => {
  const state = { displayBtc: 2 };
  const useSettingsStore = Object.assign(
    (selector: (s: typeof state) => unknown) => selector(state),
    { getState: () => state }
  );
  return { useSettingsStore };
});
jest.mock('@/shared/stores/profile/scanHistoryStore', () => ({
  useScanHistoryStore: { getState: jest.fn(() => ({})) },
}));
jest.mock('@/shared/stores/profile/sendReachabilityStore', () => ({
  useSendReachabilityStore: {
    getState: jest.fn(() => ({ markChecking: jest.fn(), pruneOld: jest.fn() })),
  },
}));
jest.mock('@/shared/stores/profile/transactionDistributionStore', () => ({
  useTransactionDistributionStore: { getState: jest.fn(() => ({})) },
}));

// The native leaves of the toast; everything above them is real.
jest.mock('@/shared/blocks/status', () => ({ LoadingIndicator: () => null }));
jest.mock('@/shared/ui/capability', () => ({
  useCapabilities: () => ({ frostedSurface: false }),
}));
jest.mock('@/shared/lib/popup/useToastSurface', () => ({
  useToastSurface: () => ({ fg: 'white', bg: 'black' }),
}));
jest.mock('@/shared/lib/popup/E2EToastProbe', () => ({
  E2EPaymentToastRenderMarker: () => null,
  E2EStaticToastRenderMarker: () => null,
}));
jest.mock('@/shared/lib/popup/CompactToast', () => ({
  CompactToast: ({ label }: { label: string }) =>
    jest
      .requireActual<typeof import('react')>('react')
      .createElement('Toast', { testID: `toast-${label}` }),
}));
jest.mock('@/shared/ui/primitives/PillButton', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  const PillButton = Object.assign(
    (props: Record<string, unknown>) => ReactActual.createElement('PillButton', props),
    { Label: () => null }
  );
  return { PillButton };
});
jest.mock('@/shared/hooks/usePaymentCopyResolver', () => {
  const { createPaymentCopyResolver } = jest.requireActual('wallet');
  const resolver = createPaymentCopyResolver();
  return { usePaymentCopyResolver: () => resolver };
});
jest.mock('@/shared/hooks/useGuardedRouter', () => ({
  guardedRouter: { navigate: jest.fn(), push: jest.fn() },
}));
jest.mock('@/shared/hooks/useSingleFlight', () => ({
  useSingleFlight: (callback: (...args: unknown[]) => unknown) => callback,
}));

const mockHistory: Record<string, unknown>[] = [];
const mockMeltQuoteGet = jest.fn(async (): Promise<{ method: string } | null> => null);
jest.mock('@/shared/lib/cashu/manager', () => ({
  CocoManager: {
    isInitialized: () => true,
    getInstance: () => ({
      history: { getPaginatedHistory: jest.fn(async () => mockHistory) },
      quotes: { melt: { get: mockMeltQuoteGet } },
    }),
  },
}));

/** The phone's app state, as the payment toasts follow it. */
let appStateChange: ((state: AppStateStatus) => void) | undefined;
followAppState({
  currentState: 'active',
  addEventListener: (_event, listener) => {
    appStateChange = listener;
    return { remove: () => undefined };
  },
});
const appState = (state: AppStateStatus) => act(() => appStateChange!(state));

const MINT = 'https://mint.example';
const BASE = { mintUrl: MINT, amount: 200, unit: 'sat' };
const navigate = jest.mocked(guardedRouter.navigate);

type Handler = (payload: never) => void;
const handlers = new Map<string, Set<Handler>>();
const fakeManager = {
  on: (event: string, handler: Handler) => {
    const set = handlers.get(event) ?? new Set<Handler>();
    set.add(handler);
    handlers.set(event, set);
    return () => set.delete(handler);
  },
  quotes: { mint: { get: jest.fn() }, melt: { get: mockMeltQuoteGet } },
  mint: { getAllTrustedMints: jest.fn().mockResolvedValue([]) },
};

function emit(event: string, payload: unknown): void {
  act(() => {
    for (const handler of handlers.get(event) ?? []) handler(payload as never);
  });
}

function Listener(): null {
  usePaymentStatusListener();
  return null;
}

let renderer: TestRenderer.ReactTestRenderer;
let notifications: ReturnType<typeof createSovranNotifications>;

/** The app's tree: the listener always, the toast stack unless a test takes it away. */
const tree = (withStack: boolean) => (
  <>
    {withStack ? <ToastHost key="stack" /> : null}
    <Listener key="listener" />
  </>
);
const mountStack = (withStack: boolean) => act(() => renderer.update(tree(withStack)));

const advance = (ms: number) => act(() => void jest.advanceTimersByTime(ms));

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

/** A drawn (host) node's test id, on native or web. */
const testIdOf = (node: TestRenderer.ReactTestInstance): string | undefined =>
  typeof node.type === 'string'
    ? ((node.props['data-testid'] ?? node.props.testID) as string | undefined)
    : undefined;

/** The stages of every payment toast on screen, e.g. `melt-processing`. */
function stages(): string[] {
  return renderer.root
    .findAll((node) => {
      const id = testIdOf(node);
      return (
        !!id &&
        id.startsWith('payment-status-') &&
        !['payment-status-toast', 'payment-status-view'].includes(id)
      );
    })
    .map((node) => testIdOf(node)!.replace('payment-status-', ''));
}

/** The title drawn by the payment toast in `stage`. */
function titleOf(stage: string): string {
  const node = renderer.root.find((n) => testIdOf(n) === `payment-status-${stage}`);
  return [node.props.children].flat().join('');
}

/** Swipe up the toast at `index` on the stack (oldest first), as the person does. */
function swipe(index: number): void {
  const detectors = renderer.root.findAll((n) => (n.type as unknown) === 'GestureDetector');
  act(
    () => void detectors[index]!.props.gesture.handlers.onEnd({ translationY: -80, velocityY: 0 })
  );
}

async function pressView(): Promise<void> {
  const view = renderer.root.find(
    (n) => (n.type as unknown) === 'PillButton' && n.props.testID === 'payment-status-view'
  );
  await act(async () => {
    await view.props.onPress();
  });
  await settle();
}

const meltFinalized = (quoteId: string, method = 'bolt11') => ({
  mintUrl: MINT,
  operationId: `op-${quoteId}`,
  operation: { id: `op-${quoteId}`, quoteId, method, unit: 'sat', amount: 200 },
});

const meltEntry = (quoteId: string, state: string, extra: Record<string, unknown> = {}) => ({
  type: 'melt',
  id: `op-${quoteId}`,
  operationId: `op-${quoteId}`,
  quoteId,
  mintUrl: MINT,
  amount: 200,
  unit: 'sat',
  state,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  ...extra,
});

const requestEntry = (operationId: string, state = 'pending') => ({
  type: 'send',
  id: operationId,
  operationId,
  mintUrl: MINT,
  amount: 200,
  unit: 'sat',
  state,
  createdAt: Date.now(),
  metadata: { transportType: 'nostr' },
});

function resetToasts(): void {
  act(() => paymentToasts.dismissAll());
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  handlers.clear();
  mockHistory.length = 0;
  mockMeltQuoteGet.mockResolvedValue(null);
  resetToasts();
  useSwapStatusStore.setState({ active: null });
  jest
    .mocked(useManagerContext)
    .mockReturnValue(Object.assign(Object.create(null), { manager: fakeManager }));
  act(() => {
    renderer = TestRenderer.create(tree(true));
  });
  notifications = createSovranNotifications();
});

afterEach(() => {
  appState('active');
  act(() => paymentToasts.setFocus(null));
  act(() => renderer.unmount());
  // Toasts in flight hold timers: none may outlive its test.
  paymentToasts.dismissAll();
  jest.useRealTimers();
});

/** A history entry with only the fields a case needs. */
const historyEntry = (fields: Record<string, unknown>): HistoryEntry =>
  fields as unknown as HistoryEntry;

/**
 * The preview the payment flow is on. Every notification of one confirm
 * carries its id; `startMelt` and `startRequest` are each a new preview's.
 */
let preview = 0;
const flow = () => ({ ...BASE, previewId: `preview-${preview}` });
const nextPreview = () => void (preview += 1);

const startMelt = (quoteId?: string) =>
  act(() => {
    nextPreview();
    void notifications.onPaymentProcessing!({
      variant: 'melt',
      ...flow(),
      ...(quoteId ? { quoteId } : {}),
    });
  });
const startRequest = () =>
  act(() => {
    nextPreview();
    void notifications.onPaymentProcessing!({ variant: 'paymentRequest', ...flow() });
  });
const confirm = (variant: 'melt' | 'paymentRequest', entry: Record<string, unknown>) =>
  act(
    () =>
      void notifications.onPaymentConfirmed!({
        variant,
        ...flow(),
        historyEntry: JSON.stringify(entry),
      })
  );
const paidInvoice = (quoteId: string) =>
  emit('mint-quote:updated', {
    mintUrl: MINT,
    method: 'bolt11',
    quoteId,
    quote: { method: 'bolt11', state: 'PAID', amount: 21, unit: 'sat' },
  });
const mintFinalized = (quoteId: string, method = 'bolt11') =>
  emit('mint-op:finalized', {
    mintUrl: MINT,
    operationId: `mint-op-${quoteId}`,
    operation: { quoteId, method, unit: 'sat', amount: 21 },
  });

describe('overlapping payments (T1)', () => {
  it('gives a send and a receive in flight together a toast each, and leaves neither spinning', () => {
    startMelt('mq1');
    advance(1000);
    expect(stages()).toEqual(['melt-processing']);

    paidInvoice('q1');
    advance(1000);
    expect(stages().sort()).toEqual(['melt-processing', 'receive-processing']);

    mintFinalized('q1');
    advance(1000);
    expect(stages().sort()).toEqual(['melt-processing', 'receive-confirmed']);

    emit('melt-op:finalized', meltFinalized('mq1'));
    advance(1000);
    expect(stages()).toContain('melt-confirmed');
    expect(stages()).not.toContain('melt-processing');

    advance(10_000);
    expect(stages()).toEqual([]);
  });
});

describe('cancel (T2)', () => {
  it('closes the toast of a payment the person backed out of', () => {
    startMelt();
    advance(1000);
    expect(stages()).toEqual(['melt-processing']);
    act(() => void notifications.onPaymentCancelled!({ variant: 'melt', ...flow() }));
    advance(500);
    expect(stages()).toEqual([]);
  });
});

describe('View opens that transaction (T3)', () => {
  it('opens a Lightning send the app started itself, from history, as a history view', async () => {
    mockHistory.push(meltEntry('mq1', 'finalized'));
    startMelt('mq1');
    advance(1000);
    confirm('melt', meltEntry('mq1', 'PAID'));
    emit('melt-op:finalized', meltFinalized('mq1'));
    advance(1000);
    await pressView();

    expect(navigate).toHaveBeenCalledTimes(1);
    const { pathname, params } = navigate.mock.calls[0]![0] as {
      pathname: string;
      params: Record<string, string>;
    };
    expect(pathname).toBe('/lightningSend');
    expect(params.historyView).toBe('1');
    // The saved entry, not one made up from the toast.
    expect(JSON.parse(params.meltHistoryEntry!)).toEqual(mockHistory[0]);
  });

  it('opens an on-chain send on the on-chain screen', async () => {
    mockHistory.push(meltEntry('mq2', 'finalized'));
    mockMeltQuoteGet.mockResolvedValue({ method: 'onchain' });
    emit('melt-op:finalized', meltFinalized('mq2', 'onchain'));
    advance(1000);
    await pressView();

    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate.mock.calls[0]![0]).toMatchObject({
      pathname: '/onchainSend',
      params: { historyView: '1' },
    });
  });

  it('opens a payment request the app started itself', async () => {
    mockHistory.push(requestEntry('send-op-1', 'finalized'));
    startRequest();
    advance(1000);
    confirm('paymentRequest', requestEntry('send-op-1'));
    emit('send:finalized', {
      mintUrl: MINT,
      operationId: 'send-op-1',
      operation: { amount: 200, unit: 'sat' },
    });
    advance(1000);
    expect(stages()).toEqual(['payment-request-confirmed']);
    await pressView();

    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate.mock.calls[0]![0]).toMatchObject({
      pathname: '/sendToken',
      params: { historyView: '1' },
    });
    const params = (navigate.mock.calls[0]![0] as { params: Record<string, string> }).params;
    expect(JSON.parse(params.sendHistoryEntry!)).toMatchObject({ operationId: 'send-op-1' });
  });

  it('opens nothing when the transaction is not in history yet', async () => {
    startMelt('mq1');
    advance(1000);
    emit('melt-op:finalized', meltFinalized('mq1'));
    advance(1000);
    await pressView();
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('timing', () => {
  it('closes a result on time whatever other toasts come and go behind it (T4)', () => {
    act(() => showToast({ variant: 'success', label: 'Copied', durationMs: 'persistent' }));
    mintFinalized('deposit-1', 'onchain');
    advance(100);
    expect(stages()).toEqual(['receive-confirmed']);
    advance(2800);
    expect(stages()).toEqual(['receive-confirmed']);
    advance(200);
    // 3.1 s in front: gone, whatever sits behind it.
    expect(stages()).toEqual([]);
  });

  it('runs a failure’s time whatever comes after it: newer toasts cannot keep it up', () => {
    emit('melt-op:rolled-back', {
      mintUrl: MINT,
      operationId: 'op-mq9',
      operation: { id: 'op-mq9', quoteId: 'mq9', amount: 200, unit: 'sat', error: 'No route' },
    });
    advance(1000);
    act(() => showToast({ variant: 'success', label: 'Copied' }));
    advance(1000);
    act(() => showToast({ variant: 'success', label: 'Copied again' }));
    advance(900);
    expect(stages()).toEqual(['melt-failed']);
    advance(200);
    expect(stages()).toEqual([]);
  });

  it('shows no spinner for a payment that settles at once (T10)', () => {
    startMelt('mq1');
    expect(stages()).toEqual([]);
    advance(150);
    expect(stages()).toEqual([]);
    emit('melt-op:finalized', meltFinalized('mq1'));
    advance(50);
    expect(stages()).toEqual(['melt-confirmed']);
  });

  it('stops spinning once a payment request is delivered, and closes itself (T5)', () => {
    startRequest();
    advance(1000);
    expect(stages()).toEqual(['payment-request-processing']);
    confirm('paymentRequest', requestEntry('send-op-1'));
    advance(1000);
    expect(stages()).toEqual(['payment-request-delivered']);
    advance(10_000);
    expect(stages()).toEqual([]);
    // The claim, whenever it comes, is still told.
    emit('send:finalized', {
      mintUrl: MINT,
      operationId: 'send-op-1',
      operation: { amount: 200, unit: 'sat' },
    });
    advance(100);
    expect(stages()).toEqual(['payment-request-confirmed']);
  });

  it('does not pin a Lightning payment that is taking long (T6)', () => {
    startMelt('mq1');
    advance(1000);
    confirm('melt', meltEntry('mq1', 'PENDING'));
    advance(60_000);
    expect(stages()).toEqual(['melt-processing']);
    advance(61_000);
    expect(stages()).toEqual(['melt-warning']);
    advance(5000);
    expect(stages()).toEqual([]);
    emit('melt-op:finalized', meltFinalized('mq1'));
    advance(100);
    expect(stages()).toEqual(['melt-confirmed']);
  });
});

describe('timing follows the timeline', () => {
  it('turns slow when the timeline does: two minutes after the payment went out, not after the toast appeared', () => {
    startMelt('mq1');
    advance(1000);
    // The mint took the payment 90 s ago and has not settled it.
    confirm('melt', meltEntry('mq1', 'PENDING', { updatedAt: Date.now() - 90_000 }));
    advance(29_000);
    expect(stages()).toEqual(['melt-processing']);
    advance(1500);
    expect(stages()).toEqual(['melt-warning']);
  });
});

describe('wording', () => {
  it('does not say a payment was sent while it is still being sent (T7)', () => {
    startMelt('mq1');
    advance(1000);
    expect(titleOf('melt-processing')).not.toBe('Payment sent');
    emit('melt-op:finalized', meltFinalized('mq1'));
    advance(1000);
    expect(titleOf('melt-confirmed')).toBe('Payment sent');
  });

  it('does not show an unknown outcome as a failure, and tells the success that follows (T8)', () => {
    startMelt('mq1');
    advance(1000);
    act(
      () =>
        void notifications.onPaymentFailed!({
          variant: 'melt',
          ...flow(),
          message: 'The payment may still complete. Check your history before you pay again.',
          authored: true,
          outcomeUnknown: true,
        })
    );
    advance(1000);
    expect(stages()).toEqual(['melt-warning']);
    emit('melt-op:finalized', meltFinalized('mq1'));
    advance(1000);
    expect(stages()).toEqual(['melt-confirmed']);
  });

  it('lets a success that arrives after a failure correct the toast (T8)', () => {
    startMelt('mq1');
    advance(1000);
    act(
      () =>
        void notifications.onPaymentFailed!({ variant: 'melt', ...flow(), message: 'Route failed' })
    );
    advance(1000);
    expect(stages()).toEqual(['melt-failed']);
    emit('melt-op:finalized', meltFinalized('mq1'));
    advance(1000);
    expect(stages()).toEqual(['melt-confirmed']);
  });
});

describe('tapping the toast (T3)', () => {
  /** The toast's own body: the pressable row, not the View pill inside it. */
  const body = () =>
    renderer.root.find(
      (n) =>
        typeof n.type !== 'string' &&
        n.props?.accessibilityRole === 'button' &&
        typeof n.props.onPress === 'function' &&
        n.props.testID === undefined
    );

  it('opens that transaction from a tap anywhere, while it is still being paid', async () => {
    mockHistory.push(meltEntry('mq1', 'pending'));
    startMelt('mq1');
    advance(1000);
    expect(stages()).toEqual(['melt-processing']);
    await act(async () => {
      await body().props.onPress();
    });
    await settle();

    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate.mock.calls[0]![0]).toMatchObject({
      pathname: '/lightningSend',
      params: { historyView: '1' },
    });
    // Opened: the toast gets out of the way, and stays out of it when the
    // stack next changes.
    expect(stages()).toEqual([]);
    paidInvoice('q7');
    advance(1000);
    expect(stages()).toEqual(['receive-processing']);
    // Its result is still told.
    emit('melt-op:finalized', meltFinalized('mq1'));
    advance(100);
    expect(stages().sort()).toEqual(['melt-confirmed', 'receive-processing']);
  });

  it('offers nothing to tap before the wallet has issued an id for the payment', () => {
    startRequest();
    advance(1000);
    expect(stages()).toEqual(['payment-request-processing']);
    expect(() => body()).toThrow();
  });
});

describe('the transaction screen in front (T11)', () => {
  it('shows no toast for the invoice whose screen is open, and shows it once the screen is left', () => {
    let blur: () => void = () => undefined;
    act(() => {
      blur = focusTransaction('screen-1', [toastKey.mint(MINT, 'q1')]);
    });
    paidInvoice('q1');
    advance(1000);
    expect(stages()).toEqual([]);
    mintFinalized('q1');
    advance(1000);
    expect(stages()).toEqual([]);

    // Another payment is still told while that screen is up.
    emit('melt-op:finalized', meltFinalized('mq9'));
    advance(100);
    expect(stages()).toEqual(['melt-confirmed']);

    // Shown once the screen is left, with what was left of its time.
    advance(1000);
    act(() => blur());
    expect(stages().sort()).toEqual(['melt-confirmed', 'receive-confirmed']);
  });

  it('shows no toast for a payment started from the screen in front, before it has an id', () => {
    let blur: () => void = () => undefined;
    act(() => {
      blur = focusTransaction('screen-1', []);
    });
    startRequest();
    advance(1000);
    expect(stages()).toEqual([]);
    // The preview becomes the payment's own entry: same screen, new ids, still quiet.
    act(() => {
      blur = focusTransaction('screen-1', [toastKey.send(MINT, 'send-op-1')]);
    });
    expect(stages()).toEqual([]);
    act(() => blur());
    expect(stages()).toEqual(['payment-request-processing']);
  });

  it('is not cleared by a screen that is no longer the one in front', () => {
    let blurFirst: () => void = () => undefined;
    act(() => {
      blurFirst = focusTransaction('screen-1', [toastKey.mint(MINT, 'q0')]);
      focusTransaction('screen-2', [toastKey.mint(MINT, 'q1')]);
    });
    paidInvoice('q1');
    advance(1000);
    // The first screen's late blur must not un-quiet the second's transaction.
    act(() => blurFirst());
    expect(stages()).toEqual([]);
  });

  it('claims for a transaction screen exactly the keys its own toast can have', () => {
    const entry = (fields: Record<string, unknown>) => historyEntry({ mintUrl: MINT, ...fields });
    // A mint entry: its invoice's key, and its own deposit's. Not its quote's other deposits.
    expect(
      transactionToastKeys(entry({ type: 'mint', quoteId: 'q', operationId: 'op-a' }))
    ).toEqual([toastKey.mint(MINT, 'q'), toastKey.deposit(MINT, 'q', 'op-a')]);
    expect(transactionToastKeys(entry({ type: 'melt', id: 'op', quoteId: 'mq' }))).toEqual([
      toastKey.melt(MINT, 'mq'),
    ]);
    expect(
      transactionToastKeys(entry({ type: 'send', id: 'x', metadata: { operationId: 'op-2' } }))
    ).toEqual([toastKey.send(MINT, 'op-2')]);
    expect(transactionToastKeys(entry({ type: 'receive', operationId: 'rop' }))).toEqual([
      toastKey.receive(MINT, 'rop'),
    ]);
    // A preview has no id the wallet issued: it claims nothing by key.
    expect(transactionToastKeys(entry({ type: 'melt', id: 'preview', quoteId: '' }))).toEqual([]);
    expect(transactionToastKeys(undefined)).toEqual([]);
  });

  // Scenario 2: the screen of one deposit says nothing about another.
  describe('another payment that shares an id with the one in front', () => {
    const deposit = (operationId: string, amount: number) =>
      emit('mint-op:finalized', {
        mintUrl: MINT,
        operationId,
        operation: { quoteId: 'q-address', method: 'onchain', unit: 'sat', amount },
      });
    const mintEntry = (quoteId: string, operationId: string) =>
      historyEntry({
        type: 'mint',
        mintUrl: MINT,
        quoteId,
        operationId,
        id: `mint:${operationId}`,
      });

    it('shows a second deposit to the reusable quote whose first deposit is on screen', () => {
      deposit('op-a', 500);
      advance(4000);
      expect(stages()).toEqual([]);
      act(
        () =>
          void focusTransaction('screen-a', transactionToastKeys(mintEntry('q-address', 'op-a')))
      );

      deposit('op-b', 700);
      advance(100);
      expect(stages()).toEqual(['receive-confirmed']);
      expect(paymentToasts.views().map((view) => view.key)).toEqual([
        toastKey.deposit(MINT, 'q-address', 'op-b'),
      ]);
    });

    it('shows the other quote of a batch whose first quote is on screen (they share the batch’s operation id)', () => {
      act(
        () => void focusTransaction('screen-a', transactionToastKeys(mintEntry('q-a', 'batch-1')))
      );
      emit('batch-mint-op:finalized', {
        mintUrl: MINT,
        operationId: 'batch-1',
        operation: {
          id: 'batch-1',
          method: 'onchain',
          unit: 'sat',
          state: 'finalized',
          members: [
            { ordinal: 0, quoteId: 'q-a', amount: 500 },
            { ordinal: 1, quoteId: 'q-b', amount: 700 },
          ],
        },
      });
      advance(100);
      // `q-a` is the one in front; `q-b` is another payment.
      expect(paymentToasts.views().map((view) => view.key)).toEqual([
        toastKey.deposit(MINT, 'q-b', 'batch-1'),
      ]);
    });

    it('is not quietened by the same quote id at another mint', () => {
      act(
        () =>
          void focusTransaction(
            'screen-a',
            transactionToastKeys(
              historyEntry({ type: 'mint', mintUrl: 'https://other.example', quoteId: 'q1' })
            )
          )
      );
      paidInvoice('q1');
      advance(1000);
      expect(stages()).toEqual(['receive-processing']);
    });
  });
});

const startRedeem = (id: string, operationId?: string) =>
  act(() => {
    void notifications.onReceiveProcessing!({ id, ...BASE });
    if (operationId) void notifications.onReceivePrepared!({ id, operationId });
  });
const receiveFinalized = (operationId: string, source?: Record<string, unknown>) => {
  emit('receive-op:finalized', {
    mintUrl: MINT,
    operationId,
    operation: { id: operationId, amount: 200, unit: 'sat', ...(source ? { source } : {}) },
  });
  emit('history:updated', {
    mintUrl: MINT,
    entry: {
      type: 'receive',
      state: 'finalized',
      id: `receive:${operationId}`,
      operationId,
      amount: 200,
    },
  });
};

describe('a receipt confirms only its own redeem (R1)', () => {
  it('leaves a redeem in flight alone when another receipt of the same amount arrives at the same mint', () => {
    startRedeem('token-a', 'rop-a');
    advance(1000);
    expect(stages()).toEqual(['receive-processing']);

    // A payment-request claim B: same mint, same amount, another operation.
    receiveFinalized('rop-b', { type: 'payment-request', requestOperationId: 'req-1' });
    advance(1000);
    // B has a toast of its own; A is still being redeemed.
    expect(stages().sort()).toEqual(['receive-confirmed', 'receive-processing']);

    // A then fails: it was never shown as received.
    act(
      () => void notifications.onReceiveFailed!({ id: 'token-a', ...BASE, message: 'Token spent' })
    );
    advance(1000);
    expect(stages().sort()).toEqual(['receive-confirmed', 'receive-failed']);
  });

  it('opens the redeem’s own transaction, not the other receipt’s', async () => {
    mockHistory.push(
      { type: 'receive', id: 'receive:rop-b', operationId: 'rop-b', mintUrl: MINT, amount: 200 },
      { type: 'receive', id: 'receive:rop-a', operationId: 'rop-a', mintUrl: MINT, amount: 200 }
    );
    startRedeem('token-a', 'rop-a');
    advance(1000);
    receiveFinalized('rop-b', { type: 'payment-request', requestOperationId: 'req-1' });
    advance(4000);
    expect(stages()).toEqual(['receive-processing']);

    receiveFinalized('rop-a');
    advance(1000);
    expect(stages()).toEqual(['receive-confirmed']);
    await pressView();
    const { params } = navigate.mock.calls[0]![0] as { params: Record<string, string> };
    expect(JSON.parse(params.receiveHistoryEntry!).operationId).toBe('rop-a');
  });

  it('gives two redeems of the same amount in flight together a result each', () => {
    startRedeem('token-a', 'rop-a');
    startRedeem('token-c', 'rop-c');
    advance(1000);
    expect(stages()).toEqual(['receive-processing', 'receive-processing']);

    receiveFinalized('rop-c');
    advance(1000);
    expect(stages().sort()).toEqual(['receive-confirmed', 'receive-processing']);
    expect(paymentToasts.get(toastKey.receive(MINT, 'rop-a'))?.phase).toBe('working');
    expect(paymentToasts.get(toastKey.receive(MINT, 'rop-c'))?.phase).toBe('done');
  });
});

describe('deposits to a reusable quote (R3)', () => {
  const deposit = (operationId: string, amount: number) =>
    emit('mint-op:finalized', {
      mintUrl: MINT,
      operationId,
      operation: { quoteId: 'q-address', method: 'onchain', unit: 'sat', amount },
    });
  /** The amounts the receive results on screen say were received. */
  const receivedAmounts = () =>
    renderer.root
      .findAll((node) => typeof node.type === 'string')
      .flatMap((node) => [node.props.children].flat())
      .filter(
        (child): child is string => typeof child === 'string' && /^\d[\d,]* sats$/.test(child)
      );

  it('shows a second deposit after the first result has closed', () => {
    deposit('op-1', 500);
    advance(1000);
    expect(stages()).toEqual(['receive-confirmed']);
    advance(5000);
    expect(stages()).toEqual([]);

    deposit('op-2', 700);
    advance(1000);
    expect(stages()).toEqual(['receive-confirmed']);
    expect(paymentToasts.get(toastKey.deposit(MINT, 'q-address', 'op-2'))?.content).toMatchObject({
      amount: 700,
    });
  });

  it('shows a second deposit beside the first, each with its own amount', () => {
    deposit('op-1', 500);
    advance(1000);
    deposit('op-2', 700);
    advance(1000);
    expect(stages()).toEqual(['receive-confirmed', 'receive-confirmed']);
    expect(receivedAmounts().sort()).toEqual(['500 sats', '700 sats']);
  });
});

describe('a failure after the wait was told (R4)', () => {
  it('shows the failure of a pending redeem that recovery rolled back, after its toast had closed', () => {
    startRedeem('token-a', 'rop-a');
    act(
      () =>
        void notifications.onReceivePending!({
          id: 'token-a',
          ...BASE,
          operationId: 'rop-a',
          pendingReason: 'network',
          historyEntry: '{}',
        })
    );
    advance(1000);
    expect(stages()).toEqual(['receive-warning']);
    advance(10_000);
    expect(stages()).toEqual([]);

    emit('receive-op:rolled-back', {
      mintUrl: MINT,
      operationId: 'rop-a',
      operation: { id: 'rop-a', amount: 200, unit: 'sat', error: 'Token already spent' },
    });
    advance(100);
    expect(stages()).toEqual(['receive-failed']);
    advance(10_000);
    expect(stages()).toEqual([]);
  });

  it('shows the failure of a paid invoice whose mint operation failed, instead of spinning out', () => {
    paidInvoice('q1');
    advance(1000);
    expect(stages()).toEqual(['receive-processing']);

    emit('mint-op:failed', {
      mintUrl: MINT,
      operationId: 'mint-op-q1',
      operation: { quoteId: 'q1', method: 'bolt11', unit: 'sat', amount: 21, error: 'Refused' },
    });
    advance(1000);
    expect(stages()).toEqual(['receive-failed']);
  });

  // Nothing was up for it (a claim arrives with no gesture), and it is this session's.
  it('shows a payment-request claim the mint refuses, whatever Coco’s recovery is doing', () => {
    emit('receive-op:rolled-back', {
      mintUrl: MINT,
      operation: {
        id: 'rop-claim',
        amount: 200,
        unit: 'sat',
        error: 'Token already spent',
        createdAt: Date.now(),
        source: { type: 'payment-request' },
      },
    });
    advance(100);
    expect(stages()).toEqual(['receive-failed']);
  });

  it('shows nothing for the failure of a receive an earlier session left behind', () => {
    emit('receive-op:rolled-back', {
      mintUrl: MINT,
      operation: { id: 'rop-old', amount: 200, unit: 'sat', error: 'Recovered', createdAt: 1 },
    });
    advance(100);
    expect(stages()).toEqual([]);
  });

  it('does not pop up a second failure when the redeem’s own flow reports the same rollback', () => {
    startRedeem('token-a', 'rop-a');
    advance(1000);
    emit('receive-op:rolled-back', {
      mintUrl: MINT,
      operationId: 'rop-a',
      operation: { id: 'rop-a', amount: 200, unit: 'sat', error: 'Token already spent' },
    });
    act(
      () =>
        void notifications.onReceiveFailed!({
          id: 'token-a',
          ...BASE,
          message: 'Token already spent',
        })
    );
    advance(1000);
    expect(stages()).toEqual(['receive-failed']);
    expect(jest.mocked(staticPopup)).not.toHaveBeenCalled();
  });
});

describe('more payments than the stack holds (R5)', () => {
  const depositKey = (operationId: string) => toastKey.deposit(MINT, 'q-address', operationId);
  const deposit = (operationId: string, amount = 500) =>
    emit('mint-op:finalized', {
      mintUrl: MINT,
      operationId,
      operation: { quoteId: 'q-address', method: 'onchain', unit: 'sat', amount },
    });
  /** How many payment toasts the stack is drawing. */
  const drawnToasts = () =>
    renderer.root.findAll((node) => testIdOf(node) === 'payment-status-toast').length;
  const onScreen = () => paymentToasts.views().map((view) => view.key);
  const waiting = () =>
    paymentToasts
      .tracked()
      .map((toast) => toast.key)
      .filter((key) => !onScreen().includes(key));
  let failures = 0;
  /** A melt that rolls back with no toast of its own: a failed toast under its quote. */
  const failMelt = () => {
    failures += 1;
    const quoteId = `failed-mq-${failures}`;
    emit('melt-op:rolled-back', {
      mintUrl: MINT,
      operationId: `op-${quoteId}`,
      operation: { id: `op-${quoteId}`, quoteId, amount: 200, unit: 'sat', error: 'No route' },
    });
    return toastKey.melt(MINT, quoteId);
  };

  it('shows three results, keeps a fourth waiting until one has had its time, and tells them all', () => {
    for (let i = 1; i <= 4; i += 1) {
      deposit(`op-${i}`);
      advance(100);
    }
    expect(onScreen()).toEqual(['op-1', 'op-2', 'op-3'].map(depositKey));
    expect(waiting()).toEqual([depositKey('op-4')]);
    expect(drawnToasts()).toBe(3);

    advance(2600);
    // `op-1` has had its three seconds: `op-4` takes the place it left.
    expect(onScreen()).toEqual(['op-2', 'op-3', 'op-4'].map(depositKey));
    expect(drawnToasts()).toBe(3);

    advance(20_000);
    // Nothing outlives the machine's records: no copy is left on the stack.
    expect(paymentToasts.tracked()).toEqual([]);
    expect(stages()).toEqual([]);
    expect(drawnToasts()).toBe(0);
  });

  it('keeps only the newest few of a long run of successes waiting: the rest are in history', () => {
    for (let i = 1; i <= 8; i += 1) deposit(`op-${i}`);
    expect(onScreen()).toEqual(['op-1', 'op-2', 'op-3'].map(depositKey));
    expect(waiting()).toEqual(['op-6', 'op-7', 'op-8'].map(depositKey));

    advance(3100);
    expect(onScreen()).toEqual(['op-6', 'op-7', 'op-8'].map(depositKey));
    expect(drawnToasts()).toBe(3);
    advance(20_000);
    expect(paymentToasts.tracked()).toEqual([]);
    expect(drawnToasts()).toBe(0);
  });

  it('never takes a failure off the screen to make room: the next result waits its turn', () => {
    const [first, second, third] = [failMelt(), failMelt(), failMelt()];
    advance(500);
    expect(stages()).toEqual(['melt-failed', 'melt-failed', 'melt-failed']);

    deposit('op-1');
    advance(2400);
    // The three failures are still up; the deposit waits.
    expect(onScreen()).toEqual([first, second, third]);
    expect(waiting()).toEqual([depositKey('op-1')]);

    advance(200);
    // Each failure has had its three seconds on screen: the deposit comes up.
    expect(onScreen()).toEqual([depositKey('op-1')]);
    advance(2800);
    // And the deposit, which waited, still gets its own full time.
    expect(onScreen()).toEqual([depositKey('op-1')]);
    advance(200);
    expect(onScreen()).toEqual([]);
  });

  it('lets the person swipe away any toast on screen, not only the newest', () => {
    const [first, second] = [failMelt(), failMelt()];
    advance(500);
    swipe(0);
    expect(onScreen()).toEqual([second]);
    expect(paymentToasts.get(first)).toBeUndefined();
    expect(drawnToasts()).toBe(1);
  });

  // Scenario 5 (and Rule D's hard limit): failures queue rather than exceed three.
  it('queues a fourth failure, and one that comes out from behind its own screen', () => {
    const behind = toastKey.melt(MINT, 'mq-front');
    act(() => void focusTransaction('screen-1', [behind]));
    emit('melt-op:rolled-back', {
      mintUrl: MINT,
      operationId: 'op-mq-front',
      operation: { id: 'op-mq-front', quoteId: 'mq-front', amount: 200, unit: 'sat', error: 'x' },
    });
    const up = [failMelt(), failMelt(), failMelt()];
    const fifth = failMelt();
    advance(100);
    expect(onScreen()).toEqual(up);
    expect(drawnToasts()).toBe(3);

    // Leaving the detail screen brings its failure into the queue, not onto a full screen.
    act(() => paymentToasts.setFocus(null));
    expect(onScreen()).toEqual(up);
    expect(drawnToasts()).toBe(3);
    expect(waiting()).toEqual([behind, fifth]);

    advance(3000);
    // The three had their time: the two that waited come up, in the order they failed.
    expect(onScreen()).toEqual([behind, fifth]);
    expect(drawnToasts()).toBe(2);
    advance(30_000);
    expect(paymentToasts.tracked()).toEqual([]);
  });

  it('puts the oldest spinner aside for a result, and still tells that payment’s own result', () => {
    startMelt('mq1');
    startMelt('mq2');
    startMelt('mq3');
    advance(1000);
    expect(stages()).toEqual(['melt-processing', 'melt-processing', 'melt-processing']);

    deposit('op-1');
    advance(100);
    expect(stages().sort()).toEqual(['melt-processing', 'melt-processing', 'receive-confirmed']);
    expect(paymentToasts.get(toastKey.melt(MINT, 'mq1'))?.phase).toBe('working');

    emit('melt-op:rolled-back', {
      mintUrl: MINT,
      operationId: 'op-mq1',
      operation: { id: 'op-mq1', quoteId: 'mq1', amount: 200, unit: 'sat', error: 'No route' },
    });
    advance(100);
    expect(stages()).toContain('melt-failed');
    expect(stages()).toHaveLength(3);
  });

  it('lets a passing notice give way when the stack is full, never a payment toast', () => {
    deposit('op-1');
    deposit('op-2');
    act(() => showToast({ variant: 'success', label: 'Copied' }));
    advance(100);
    deposit('op-3');
    advance(100);
    // The stack takes down only what its owner did not ask it to keep.
    expect(onScreen()).toEqual(['op-1', 'op-2', 'op-3'].map(depositKey));
    expect(drawnToasts()).toBe(3);
    expect(renderer.root.findAll((node) => testIdOf(node) === 'toast-Copied')).toHaveLength(0);
  });

  it('does not let a passing notice push a failure or a payment in flight off the stack', () => {
    failMelt();
    startMelt('mq2');
    startMelt('mq3');
    advance(1000);
    expect(stages().sort()).toEqual(['melt-failed', 'melt-processing', 'melt-processing']);

    act(() => showToast({ variant: 'success', label: 'Copied' }));
    advance(100);
    expect(stages().sort()).toEqual(['melt-failed', 'melt-processing', 'melt-processing']);
    expect(renderer.root.findAll((node) => testIdOf(node) === 'toast-Copied')).toHaveLength(1);
  });
});

// A dismissal is of what was drawn when the person swiped.
describe('swiping a spinner whose payment has already ended', () => {
  const key = toastKey.melt(MINT, 'mq1');
  const spin = () => {
    startMelt('mq1');
    advance(400);
    expect(stages()).toEqual(['melt-processing']);
  };

  it('shows the failure that arrived during the spinner’s minimum time, for its full time', () => {
    spin();
    emit('melt-op:rolled-back', {
      mintUrl: MINT,
      operationId: 'op-mq1',
      operation: { id: 'op-mq1', quoteId: 'mq1', amount: 200, unit: 'sat', error: 'No route' },
    });
    // The payment is known to have failed; the spinner is what is drawn.
    expect(stages()).toEqual(['melt-processing']);
    expect(paymentToasts.get(key)?.phase).toBe('failed');

    swipe(0);
    expect(stages()).toEqual(['melt-failed']);
    advance(2900);
    expect(stages()).toEqual(['melt-failed']);
    advance(200);
    expect(stages()).toEqual([]);
  });

  it('lets a failure that was drawn be swiped away for good', () => {
    spin();
    emit('melt-op:rolled-back', {
      mintUrl: MINT,
      operationId: 'op-mq1',
      operation: { id: 'op-mq1', quoteId: 'mq1', amount: 200, unit: 'sat', error: 'No route' },
    });
    advance(600);
    expect(stages()).toEqual(['melt-failed']);
    swipe(0);
    advance(1000);
    expect(stages()).toEqual([]);
    expect(paymentToasts.get(key)).toBeUndefined();
  });

  it('drops a success that arrived the same way: the person dismissed that payment’s toast', () => {
    spin();
    emit('melt-op:finalized', meltFinalized('mq1'));
    swipe(0);
    advance(1000);
    expect(stages()).toEqual([]);
    expect(paymentToasts.get(key)).toBeUndefined();
  });
});

// Scenario 6 (Rule E): the stack going away dismisses nothing.
describe('the toast stack being unmounted and mounted again', () => {
  const onScreen = () => paymentToasts.views().map((view) => view.key);
  const drawnToasts = () =>
    renderer.root.findAll((node) => testIdOf(node) === 'payment-status-toast').length;
  const failMelt = (quoteId: string) => {
    emit('melt-op:rolled-back', {
      mintUrl: MINT,
      operationId: `op-${quoteId}`,
      operation: { id: `op-${quoteId}`, quoteId, amount: 200, unit: 'sat', error: 'No route' },
    });
    return toastKey.melt(MINT, quoteId);
  };

  it('keeps every failure, on screen and waiting, and shows them again', () => {
    const keys = ['mq-1', 'mq-2', 'mq-3', 'mq-4'].map(failMelt);
    advance(1000);
    expect(drawnToasts()).toBe(3);

    mountStack(false);
    expect(drawnToasts()).toBe(0);
    // Not one was dismissed: all four are still the machine's.
    expect(paymentToasts.tracked().map((toast) => `${toast.key}:${toast.phase}`)).toEqual(
      keys.map((key) => `${key}:failed`)
    );
    // And no time passes for a toast nobody can see.
    advance(60_000);
    expect(paymentToasts.tracked()).toHaveLength(4);

    mountStack(true);
    expect(onScreen()).toEqual(keys.slice(0, 3));
    expect(stages()).toEqual(['melt-failed', 'melt-failed', 'melt-failed']);
    // Each had been seen for a second: two more, then the fourth has its turn.
    advance(1900);
    expect(onScreen()).toEqual(keys.slice(0, 3));
    advance(200);
    expect(onScreen()).toEqual([keys[3]]);
    advance(30_000);
    expect(paymentToasts.tracked()).toEqual([]);
  });

  it('still counts a swipe as the person’s own dismissal', () => {
    const key = failMelt('mq-1');
    advance(100);
    const id = paymentToasts.views()[0]!.id;
    act(() => paymentToasts.userDismissed(id));
    mountStack(false);
    mountStack(true);
    expect(onScreen()).toEqual([]);
    expect(paymentToasts.get(key)).toBeUndefined();
  });
});

// Rules A, B and C for payments that fail: one toast per failure, under the
// payment's own identity, whichever of the wallet and the flow reports first.
describe('a payment that fails (round two)', () => {
  const rolledBack = (quoteId: string, error = 'Execute failed') =>
    emit('melt-op:rolled-back', {
      mintUrl: MINT,
      operationId: `op-${quoteId}`,
      operation: { id: `op-${quoteId}`, quoteId, amount: 200, unit: 'sat', error },
    });
  const subtitleOf = (key: string) => {
    const content = paymentToasts.get(key)?.content;
    return content?.kind === 'payment' ? content.subtitle : undefined;
  };

  // Scenario 1.
  it('shows both failures when two melts of the same amount at the same mint roll back with no toast', () => {
    rolledBack('mq-a');
    rolledBack('mq-b');
    advance(100);
    expect(stages()).toEqual(['melt-failed', 'melt-failed']);
    expect(paymentToasts.views().map((view) => view.key)).toEqual([
      toastKey.melt(MINT, 'mq-a'),
      toastKey.melt(MINT, 'mq-b'),
    ]);
  });

  // Scenario 4: no processing toast (on-chain), the rescue's rollback first,
  // then the flow's own failure.
  it('shows one failure for an on-chain send that fails before it is submitted', () => {
    act(
      () =>
        void notifications.onPaymentProcessing!({
          variant: 'melt',
          ...flow(),
          method: 'onchain',
          quoteId: 'mq-chain',
        })
    );
    advance(1000);
    expect(stages()).toEqual([]);

    rolledBack('mq-chain');
    act(
      () =>
        void notifications.onPaymentFailed!({
          variant: 'melt',
          ...flow(),
          message: 'The mint refused the transaction',
          authored: true,
          quoteId: 'mq-chain',
          operationId: 'op-mq-chain',
        })
    );
    advance(100);
    expect(stages()).toEqual(['melt-failed']);
    expect(paymentToasts.tracked()).toHaveLength(1);
    // The flow's reason, on the toast the wallet's event put up.
    expect(subtitleOf(toastKey.melt(MINT, 'mq-chain'))).toBe('The mint refused the transaction');
  });

  it('shows one failure when the flow reports before the wallet’s rollback event', () => {
    act(
      () =>
        void notifications.onPaymentFailed!({
          variant: 'melt',
          ...flow(),
          message: 'The mint refused the transaction',
          authored: true,
          quoteId: 'mq-chain',
          operationId: 'op-mq-chain',
        })
    );
    rolledBack('mq-chain');
    advance(100);
    expect(stages()).toEqual(['melt-failed']);
    expect(paymentToasts.tracked()).toHaveLength(1);
    expect(subtitleOf(toastKey.melt(MINT, 'mq-chain'))).toBe('The mint refused the transaction');
  });

  // One notification handler serves every preview: only the preview's id says whose a callback is.
  it('shows the failure of a second preview of the same amount that never began paying, beside the first one’s success', () => {
    startMelt('mq1');
    advance(1000);
    emit('melt-op:finalized', meltFinalized('mq1'));
    advance(700);
    expect(stages()).toEqual(['melt-confirmed']);

    // Another preview, same mint, amount and unit: its expired quote could
    // not be refreshed, so no payment was started for it.
    nextPreview();
    act(
      () =>
        void notifications.onPaymentFailed!({
          variant: 'melt',
          ...flow(),
          message: 'The quote expired',
          authored: true,
        })
    );
    advance(100);
    expect(stages().sort()).toEqual(['melt-confirmed', 'melt-failed']);
  });

  it('does not let a late callback of one preview cancel or fail another preview’s payment', () => {
    startMelt('mq1');
    const first = flow();
    startMelt('mq2');
    advance(1000);
    act(() => void notifications.onPaymentCancelled!({ variant: 'melt', ...first }));
    expect(paymentToasts.get(toastKey.melt(MINT, 'mq1'))).toBeUndefined();
    expect(paymentToasts.get(toastKey.melt(MINT, 'mq2'))?.phase).toBe('working');
  });

  // A toast bound to its payment can open it, whoever reported first.
  it('opens a failure the flow reported first, though its toast began without the payment’s id', async () => {
    mockHistory.push(meltEntry('mq-late', 'rolled_back'));
    startMelt();
    advance(1000);
    act(
      () =>
        void notifications.onPaymentFailed!({
          variant: 'melt',
          ...flow(),
          message: 'The mint refused the transaction',
          authored: true,
          quoteId: 'mq-late',
          operationId: 'op-mq-late',
        })
    );
    rolledBack('mq-late');
    advance(700);
    expect(stages()).toEqual(['melt-failed']);
    expect(paymentToasts.get(toastKey.melt(MINT, 'mq-late'))?.content).toMatchObject({
      target: { type: 'melt', quoteId: 'mq-late' },
    });
    const body = renderer.root.find(
      (n) =>
        typeof n.type !== 'string' &&
        n.props?.accessibilityRole === 'button' &&
        typeof n.props.onPress === 'function' &&
        n.props.testID === undefined
    );
    await act(async () => {
      await body.props.onPress();
    });
    await settle();
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('lets a redeem be opened from the moment it is bound to its operation, also when its own flow fails it first', () => {
    startRedeem('token-a', 'rop-a');
    advance(1000);
    const target = { target: { type: 'receive', operationId: 'rop-a' } };
    expect(paymentToasts.get(toastKey.receive(MINT, 'rop-a'))?.content).toMatchObject(target);
    act(
      () =>
        void notifications.onReceiveFailed!({
          id: 'token-a',
          ...BASE,
          message: 'Token already spent',
        })
    );
    expect(paymentToasts.get(toastKey.receive(MINT, 'rop-a'))).toMatchObject({
      phase: 'failed',
      content: target,
    });
  });

  it('opens the failed send from its one toast', async () => {
    mockHistory.push(meltEntry('mq-chain', 'rolled_back'));
    rolledBack('mq-chain');
    advance(100);
    const body = renderer.root.find(
      (n) =>
        typeof n.type !== 'string' &&
        n.props?.accessibilityRole === 'button' &&
        typeof n.props.onPress === 'function' &&
        n.props.testID === undefined
    );
    await act(async () => {
      await body.props.onPress();
    });
    await settle();
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('lands the rollback of a Lightning send on the flow’s own toast when it did not know its quote yet', () => {
    startMelt();
    advance(1000);
    expect(stages()).toEqual(['melt-processing']);
    rolledBack('mq-late');
    // Held for the flow whose toast is waiting to learn its quote.
    expect(stages()).toEqual(['melt-processing']);
    act(
      () =>
        void notifications.onPaymentFailed!({
          variant: 'melt',
          ...flow(),
          message: 'No route',
          quoteId: 'mq-late',
          operationId: 'op-mq-late',
          rolledBack: true,
        })
    );
    advance(1000);
    expect(stages()).toEqual(['melt-failed']);
    expect(paymentToasts.tracked().map((toast) => toast.key)).toEqual([
      toastKey.melt(MINT, 'mq-late'),
    ]);
  });

  // A send the app cancels itself because it could not be executed: Coco's
  // event carries no error, and it is a failure all the same.
  it('shows one failure for a payment request whose send the app had to cancel', () => {
    startRequest();
    advance(1000);
    emit('send:rolled-back', {
      mintUrl: MINT,
      operationId: 'send-op-9',
      operation: { id: 'send-op-9', amount: 200, unit: 'sat' },
    });
    act(
      () =>
        void notifications.onPaymentFailed!({
          variant: 'paymentRequest',
          ...flow(),
          message: 'Swap failed',
          operationId: 'send-op-9',
        })
    );
    advance(1000);
    expect(stages()).toEqual(['payment-request-failed']);
    expect(paymentToasts.tracked().map((toast) => toast.key)).toEqual([
      toastKey.send(MINT, 'send-op-9'),
    ]);
  });

  it('shows the failure of a plain send in its toast, and no second notice from the flow', () => {
    emit('send:rolled-back', {
      mintUrl: MINT,
      operationId: 'send-op-3',
      operation: { id: 'send-op-3', amount: 200, unit: 'sat' },
    });
    act(
      () =>
        void notifications.SEND_FAILED!({
          code: 'SEND_FAILED',
          message: 'The mint is not reachable right now.',
          data: { authored: true, mintUrl: MINT, operationId: 'send-op-3' },
        })
    );
    advance(100);
    expect(stages()).toEqual(['send-failed']);
    expect(subtitleOf(toastKey.send(MINT, 'send-op-3'))).toBe(
      'The mint is not reachable right now.'
    );
    expect(jest.mocked(staticPopup)).not.toHaveBeenCalled();
  });

  it('still shows the flow’s notice for a send that failed before the wallet created it', () => {
    act(
      () =>
        void notifications.SEND_FAILED!({
          code: 'SEND_FAILED',
          message: 'Not enough ecash',
          data: { authored: true },
        })
    );
    expect(stages()).toEqual([]);
    expect(jest.mocked(staticPopup)).toHaveBeenCalledTimes(1);
  });

  describe('a prepared send whose failed toast is not on screen', () => {
    const key = toastKey.send(MINT, 'send-op-3');
    const rolledBack = () =>
      emit('send:rolled-back', {
        mintUrl: MINT,
        operationId: 'send-op-3',
        operation: { id: 'send-op-3', amount: 200, unit: 'sat' },
      });
    const sendFailed = () =>
      act(
        () =>
          void notifications.SEND_FAILED!({
            code: 'SEND_FAILED',
            message: 'The mint is not reachable right now.',
            data: { authored: true, mintUrl: MINT, operationId: 'send-op-3' },
          })
      );
    /** The flow's notice was shown, and the failure is not told again as a toast. */
    const toldOnceByTheNotice = () => {
      expect(jest.mocked(staticPopup)).toHaveBeenCalledTimes(1);
      for (let waited = 0; waited < 8000; waited += 500) {
        expect(stages()).not.toContain('send-failed');
        advance(500);
      }
      expect(paymentToasts.get(key)).toBeUndefined();
    };

    it('shows the notice when the toast is behind its own transaction screen', () => {
      act(() => void focusTransaction('screen-1', [key]));
      rolledBack();
      sendFailed();
      expect(stages()).toEqual([]);
      act(() => paymentToasts.setFocus(null));
      toldOnceByTheNotice();
    });

    it('shows the notice when the toast is waiting for room', () => {
      for (const quoteId of ['mq-a', 'mq-b', 'mq-c']) {
        emit('melt-op:rolled-back', {
          mintUrl: MINT,
          operationId: `op-${quoteId}`,
          operation: { id: `op-${quoteId}`, quoteId, amount: 200, unit: 'sat', error: 'x' },
        });
      }
      rolledBack();
      sendFailed();
      toldOnceByTheNotice();
    });

    it('shows the notice when no toast stack is mounted', () => {
      mountStack(false);
      rolledBack();
      sendFailed();
      mountStack(true);
      toldOnceByTheNotice();
    });

    it('shows the notice when the flow reports before the wallet’s rollback event', () => {
      sendFailed();
      rolledBack();
      toldOnceByTheNotice();
    });

    it('shows the NFC notice for a tap whose failed toast is not on screen', () => {
      act(() => void focusTransaction('screen-1', [key]));
      rolledBack();
      act(
        () =>
          void notifications.onNfcWriteFailed!({
            message: 'Tag lost',
            rolledBack: true,
            stage: 'write',
            failed: { mintUrl: MINT, operationId: 'send-op-3' },
          })
      );
      expect(jest.mocked(paramPopup)).toHaveBeenCalledTimes(1);
      act(() => paymentToasts.setFocus(null));
      advance(100);
      expect(stages()).toEqual([]);
    });
  });

  // A failed batch is not a failed payment: Coco may claim each quote again on its own.
  describe('a paid invoice whose batch failed', () => {
    const batchFails = () => {
      paidInvoice('q1');
      advance(1000);
      expect(stages()).toEqual(['receive-processing']);
      emit('batch-mint-op:failed', {
        mintUrl: MINT,
        operationId: 'batch-1',
        operation: {
          id: 'batch-1',
          method: 'bolt11',
          unit: 'sat',
          state: 'failed',
          members: [{ ordinal: 0, quoteId: 'q1', amount: 21 }],
          terminalFailure: { reason: 'Mint refused the batch', observedAt: 1 },
        },
      });
      advance(700);
      // Not spinning, and not failed.
      expect(stages()).toEqual(['receive-warning']);
      expect(titleOf('receive-warning')).toBe('Still in progress');
      advance(3100);
      expect(stages()).toEqual([]);
    };

    it('stops spinning, closes itself, and shows it received when Coco’s own claim mints it', () => {
      batchFails();
      mintFinalized('q1');
      advance(100);
      expect(stages()).toEqual(['receive-confirmed']);
    });

    it('shows the failure of Coco’s own claim, and never one for the batch', () => {
      batchFails();
      emit('mint-op:failed', {
        mintUrl: MINT,
        operationId: 'retry-q1',
        operation: { id: 'retry-q1', quoteId: 'q1', method: 'bolt11', unit: 'sat', amount: 21 },
      });
      advance(100);
      expect(stages()).toEqual(['receive-failed']);
    });

    it('shows nothing more when Coco never claims it again: history has it', () => {
      batchFails();
      advance(10 * 60_000);
      expect(stages()).toEqual([]);
    });
  });
});

describe('a payment that is not the swap’s, while a swap runs (R6)', () => {
  it('is shown, while the swap’s own leg is left to the swap toast', () => {
    const history = useSwapTransactionsStore.getState();
    const groupId = history.startGroup({ unit: 'sat' });
    const legId = history.addLeg(groupId, {
      fromMintUrl: MINT,
      toMintUrl: 'https://other.example',
      amount: 200,
    });
    history.tagMelt(groupId, legId, { quoteId: 'leg-melt-q', operationId: 'op-leg-melt-q' });
    act(() =>
      useSwapStatusStore
        .getState()
        .start({ id: 'swap-1', legs: [{ id: legId }], meta: { unit: 'sat', groupId } })
    );

    // The swap's melt settles: no toast of its own.
    emit('melt-op:finalized', meltFinalized('leg-melt-q'));
    advance(1000);
    expect(stages()).toEqual([]);

    // Someone pays an invoice meanwhile, and the ecash is issued.
    paidInvoice('q1');
    advance(1000);
    expect(stages()).toEqual(['receive-processing']);
    mintFinalized('q1');
    advance(1000);
    expect(stages()).toEqual(['receive-confirmed']);
  });
});

describe('a result is on screen only while it can be seen (R7)', () => {
  const deposit = (operationId: string) =>
    emit('mint-op:finalized', {
      mintUrl: MINT,
      operationId,
      operation: { quoteId: 'q-address', method: 'onchain', unit: 'sat', amount: 500 },
    });
  const failOwnMelt = () =>
    act(
      () => void notifications.onPaymentFailed!({ variant: 'melt', ...flow(), message: 'No route' })
    );

  it('follows the app going to the background and coming back', () => {
    expect(appStateChange).toEqual(expect.any(Function));
  });

  it('shows a failure that happened behind its own transaction screen once that screen is left, for its full time', () => {
    let leave = () => {};
    act(() => void (leave = focusTransaction('screen-1', ['mq1'])));
    startMelt('mq1');
    advance(1000);
    failOwnMelt();
    advance(60_000);
    expect(stages()).toEqual([]);

    act(() => leave());
    expect(stages()).toEqual(['melt-failed']);
    advance(2900);
    expect(stages()).toEqual(['melt-failed']);
    advance(200);
    expect(stages()).toEqual([]);
  });

  it('does not replay a success its own transaction screen already showed', () => {
    let leave = () => {};
    act(() => void (leave = focusTransaction('screen-1', ['mq1'])));
    startMelt('mq1');
    advance(1000);
    emit('melt-op:finalized', meltFinalized('mq1'));
    advance(60_000);
    act(() => leave());
    expect(stages()).toEqual([]);
  });

  it('keeps a result that arrived while the app was in the background until it has been seen', () => {
    appState('background');
    deposit('op-1');
    failOwnMelt();
    advance(60_000);

    appState('active');
    expect(stages().sort()).toEqual(['melt-failed', 'receive-confirmed']);
    advance(2900);
    expect(stages().sort()).toEqual(['melt-failed', 'receive-confirmed']);
    advance(200);
    // Both were on screen, and seen, for their three seconds.
    expect(stages()).toEqual([]);
  });

  // Scenario 3.
  it('loses none of four results that arrive while the app is in the background', () => {
    const key = (operationId: string) => toastKey.deposit(MINT, 'q-address', operationId);
    const onScreen = () => paymentToasts.views().map((view) => view.key);
    appState('background');
    for (const operationId of ['op-1', 'op-2', 'op-3', 'op-4']) deposit(operationId);
    advance(60_000);
    expect(paymentToasts.tracked().map((toast) => toast.key)).toEqual(
      ['op-1', 'op-2', 'op-3', 'op-4'].map(key)
    );

    appState('active');
    // Three on screen, none closed unseen; the fourth is waiting.
    expect(onScreen()).toEqual(['op-1', 'op-2', 'op-3'].map(key));
    advance(2900);
    expect(onScreen()).toEqual(['op-1', 'op-2', 'op-3'].map(key));
    advance(200);
    // Each had its three seconds in view; the fourth has its own now.
    expect(onScreen()).toEqual([key('op-4')]);
    advance(3100);
    expect(onScreen()).toEqual([]);
  });

  it('gives a result the time it had left when the app comes back', () => {
    deposit('op-1');
    advance(1000);
    appState('inactive');
    advance(60_000);
    appState('active');
    advance(1900);
    expect(stages()).toEqual(['receive-confirmed']);
    advance(200);
    expect(stages()).toEqual([]);
  });
});
