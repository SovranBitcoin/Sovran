/**
 * @jest-environment node
 *
 * What the payment flow's notifications do to the payment toasts: which toast
 * a flow starts and under which key, that it only ever changes its own, and
 * what its toast says when the payment is confirmed, cancelled or fails.
 *
 * Onchain melts start no toast at Pay time (they settle in minutes-to-hours;
 * only the result is told), and their failures must still be told.
 */

import { createPaymentMachine } from 'wallet';
import { registerActiveAccount } from '@/shared/lib/account/accountRegistry';
import { useScanHistoryStore } from '@/shared/stores/profile/scanHistoryStore';

import { createSovranNotifications } from '@/features/send/lib/sovranPaymentConfig';
import { ERROR_COPY } from '@/shared/lib/errors/catalog';
import { paymentLog } from '@/shared/lib/logger';
import { paramPopup, staticPopup } from '@/shared/lib/popup';
import {
  setTransactionAnnotation,
  transactionAnnotationAdapter,
} from '@/shared/stores/profile/transactionAnnotationStore';
import { paymentToasts, toastKey } from '@/shared/stores/runtime/paymentStatusStore';

jest.mock('expo-router', () => ({
  router: { navigate: jest.fn(), replace: jest.fn(), dismiss: jest.fn() },
  useSegments: jest.fn(() => []),
}));
jest.mock('expo-camera', () => ({ scanFromURLAsync: jest.fn() }));
jest.mock('expo-image-picker', () => ({ launchImageLibraryAsync: jest.fn() }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));
jest.mock('react-native', () => ({ Share: { share: jest.fn() } }));
jest.mock('@/features/bitchat/hooks/useBitchatNickname', () => ({
  getBitchatNickname: jest.fn(() => 'Self Sender'),
}));
jest.mock('@/features/bitchat/lib/profileScope', () => ({
  getBitchatProfileScope: jest.fn(() => 'profile-scope'),
}));
jest.mock('@/shared/lib/logger', () => ({
  paymentLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  storeLog: { info: jest.fn(), debug: jest.fn(), warn: jest.fn() },
  mintUrlLogFields: jest.fn(() => ({ mintHost: 'mint.example', mintHash: 'mock-hash' })),
}));
jest.mock('@/shared/lib/id', () => jest.requireActual('@/shared/lib/id'));
jest.mock('@/shared/lib/cashu/utils', () => ({ buildReceiveHistoryEntry: jest.fn() }));
jest.mock('@/shared/lib/third-party/emoji', () => ({ decode: jest.fn(), isEncoded: jest.fn() }));
jest.mock('@/shared/lib/nfc', () => ({
  writeTokenToNFC: jest.fn(),
  NfcError: class NfcError extends Error {},
  isUserCancelError: jest.fn(() => false),
}));
jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  }),
}));
jest.mock('@/shared/stores/profile/transactionAnnotationStore', () => {
  const actual = jest.requireActual('@/shared/stores/profile/transactionAnnotationStore');
  return { ...actual, setTransactionAnnotation: jest.fn(actual.setTransactionAnnotation) };
});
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
jest.mock('@/features/send/lib/paymentOptionPicker', () => ({
  choosePaymentOption: jest.fn(),
  chooseFallbackPaymentOption: jest.fn(),
}));
jest.mock('@/features/send/lib/proofSelectorPicker', () => ({ chooseProofs: jest.fn() }));
jest.mock('@/features/send/lib/sendFallbackPicker', () => ({ chooseSendFallback: jest.fn() }));
jest.mock('@/shared/hooks/useTransactionLocation', () => ({
  captureAndStoreLocation: jest.fn(),
}));
jest.mock('@/shared/stores/runtime/nearPayStore', () => ({
  useNearPaySessionStore: { getState: jest.fn(() => ({ active: null })) },
}));
jest.mock('@/shared/stores/profile/mintStore', () => ({
  useMintStore: { getState: jest.fn(() => ({ selectedMint: null })) },
}));
jest.mock('@/shared/stores/profile/npcMintStore', () => ({
  useNpcMintStore: { getState: jest.fn(() => ({ getActiveMintUrl: jest.fn() })) },
}));
jest.mock('@/shared/lib/cashu/npc', () => ({ getNpcAddress: jest.fn() }));
jest.mock('@/shared/stores/global/settingsStore', () => ({
  useSettingsStore: { getState: jest.fn(() => ({})) },
}));
jest.mock('@/shared/stores/profile/sendReachabilityStore', () => ({
  useSendReachabilityStore: {
    getState: jest.fn(() => ({ markChecking: jest.fn(), pruneOld: jest.fn() })),
  },
}));
jest.mock('@/shared/stores/profile/transactionDistributionStore', () => ({
  useTransactionDistributionStore: { getState: jest.fn(() => ({})) },
}));

const BASE = { mintUrl: 'https://mint1.example.com', amount: 200, unit: 'sat' };
/** What a payment notification carries: the payment, and the preview it was confirmed from. */
const P1 = { ...BASE, previewId: 'preview-1' };
const P2 = { ...BASE, previewId: 'preview-2' };
// NUT-18 request with id 'req-1' for 200 sat at BASE.mintUrl.
const PAYMENT_REQUEST =
  'creqApWF0gGFpZXJlcS0xYWEYyGF1Y3NhdGFtgXgZaHR0cHM6Ly9taW50MS5leGFtcGxlLmNvbQ==';

/** Every payment with a toast, as `{ key, phase, content }`. */
const toasts = () => paymentToasts.tracked();
/** The one toast there is. */
const toast = () => {
  expect(toasts()).toHaveLength(1);
  return toasts()[0]!;
};

beforeEach(() => {
  paymentToasts.dismissAll();
  (setTransactionAnnotation as jest.Mock).mockClear();
});

// Toasts in flight hold timers: none may outlive its test.
afterEach(() => paymentToasts.dismissAll());

describe('payment toast gating (onchain melt)', () => {
  it('starts no toast for an onchain melt', () => {
    const notifications = createSovranNotifications();
    void notifications.onPaymentProcessing!({ variant: 'melt', method: 'onchain', ...P1 });
    expect(toasts()).toEqual([]);
  });

  it('starts a toast for a lightning melt (no method)', () => {
    const notifications = createSovranNotifications();
    void notifications.onPaymentProcessing!({ variant: 'melt', ...P1 });
    expect(toast()).toMatchObject({ phase: 'working', content: { variant: 'melt', ...BASE } });
  });

  // The message is the exception's own text, so the toast shows catalogue copy for it.
  it('gives a failure its own toast when the payment had none', () => {
    const notifications = createSovranNotifications();
    void notifications.onPaymentFailed!({
      variant: 'melt',
      ...P1,
      message: 'Mint rejected the melt',
      rolledBack: true,
    });
    expect(toast()).toMatchObject({
      phase: 'failed',
      content: {
        variant: 'melt',
        subtitle: `${ERROR_COPY['cashu.unknown']}\nYour funds have been returned.`,
      },
    });
  });

  it('fails the toast the flow started instead of adding one', () => {
    const notifications = createSovranNotifications();
    void notifications.onPaymentProcessing!({ variant: 'melt', ...P1 });
    const { key } = toast();
    void notifications.onPaymentFailed!({ variant: 'melt', ...P1, message: 'Route failed' });
    expect(toast()).toMatchObject({ key, phase: 'failed' });
  });

  it('says the funds came back when the failed payment already had a toast', () => {
    const notifications = createSovranNotifications();
    void notifications.onPaymentProcessing!({ variant: 'melt', ...P1 });
    void notifications.onPaymentFailed!({
      variant: 'melt',
      ...P1,
      message: 'Route failed',
      rolledBack: true,
    });
    expect(toast()).toMatchObject({
      phase: 'failed',
      content: { subtitle: `${ERROR_COPY['cashu.unknown']}\nYour funds have been returned.` },
    });
  });

  it("shows the wallet package's own wording as it is", () => {
    const notifications = createSovranNotifications();
    void notifications.onPaymentProcessing!({ variant: 'melt', ...P1 });
    void notifications.onPaymentFailed!({
      variant: 'melt',
      ...P1,
      message: 'Amount must be between 1 and 10 sats',
      authored: true,
    });
    expect(toast()).toMatchObject({
      phase: 'failed',
      content: { subtitle: 'Amount must be between 1 and 10 sats' },
    });
  });

  it('does not show a payment whose outcome is unknown as a failure', () => {
    const notifications = createSovranNotifications();
    void notifications.onPaymentProcessing!({ variant: 'melt', quoteId: 'mq-1', ...P1 });
    void notifications.onPaymentFailed!({
      variant: 'melt',
      ...P1,
      message: 'The payment may still complete. Check your history before you pay again.',
      authored: true,
      outcomeUnknown: true,
    });
    expect(toast()).toMatchObject({
      key: 'melt:https://mint1.example.com:mq-1',
      phase: 'slow',
      content: { unconfirmed: true },
    });
    expect(toast().content).not.toHaveProperty('subtitle');
  });
});

describe('payment confirmation', () => {
  /** A flow that has started its toast for a payment of `variant`. */
  function started(variant: 'melt' | 'paymentRequest') {
    const notifications = createSovranNotifications();
    void notifications.onPaymentProcessing!({ variant, ...P1 });
    return notifications;
  }

  it('keeps the melt toast working while the history entry is still PENDING', () => {
    void started('melt').onPaymentConfirmed!({
      variant: 'melt',
      ...P1,
      historyEntry: JSON.stringify({ id: 'h1', type: 'melt', state: 'PENDING' }),
    });
    expect(toast().phase).toBe('working');
  });

  it('finishes the melt when the history entry is malformed', () => {
    void started('melt').onPaymentConfirmed!({
      variant: 'melt',
      ...P1,
      historyEntry: 'not json',
    });
    expect(toast().phase).toBe('done');
  });

  it('annotates a delivered payment-request send from its parsed metadata, and hands the toast off', () => {
    void started('paymentRequest').onPaymentConfirmed!({
      variant: 'paymentRequest',
      ...P1,
      historyEntry: JSON.stringify({
        id: 'h1',
        type: 'send',
        state: 'pending',
        operationId: 'op-1',
        metadata: { transportType: 'nostr', paymentRequest: PAYMENT_REQUEST },
      }),
    });
    expect(setTransactionAnnotation).toHaveBeenCalledWith('op:op-1', {
      paymentRequest: { role: 'payer', requestId: 'req-1', transport: 'nostr' },
    });
    // Delivered, waiting on the recipient: not spinning, not yet done.
    expect(toast()).toMatchObject({
      key: 'send:https://mint1.example.com:op-1',
      phase: 'handed-off',
    });
  });

  it('annotates the send even when the flow has no toast', () => {
    void createSovranNotifications().onPaymentConfirmed!({
      variant: 'paymentRequest',
      ...P1,
      historyEntry: JSON.stringify({
        id: 'h1',
        type: 'send',
        operationId: 'op-1',
        metadata: { transportType: 'nostr', paymentRequest: PAYMENT_REQUEST },
      }),
    });
    expect(setTransactionAnnotation).toHaveBeenCalledWith('op:op-1', expect.anything());
    expect(toasts()).toEqual([]);
  });
});

describe('a payment flow changes only the toast it started', () => {
  const receiving = () =>
    paymentToasts.start('mint:quote-in', { kind: 'payment', variant: 'receive', ...BASE });
  const other = () => paymentToasts.get('mint:quote-in');

  it('leaves another payment’s toast alone when its own payment is confirmed', () => {
    const notifications = createSovranNotifications();
    void notifications.onPaymentProcessing!({ variant: 'paymentRequest', ...P1 });
    receiving();
    void notifications.onPaymentConfirmed!({
      variant: 'paymentRequest',
      ...P1,
      historyEntry: JSON.stringify({
        id: 'h1',
        type: 'send',
        state: 'pending',
        operationId: 'op-1',
      }),
    });
    expect(other()).toMatchObject({ phase: 'working', content: { variant: 'receive' } });
    expect(paymentToasts.get('send:https://mint1.example.com:op-1')).toMatchObject({
      phase: 'handed-off',
    });
  });

  it('fails only its own toast: one from another preview for the same mint and amount is left alone', () => {
    const notifications = createSovranNotifications();
    void notifications.onPaymentProcessing!({ variant: 'melt', ...P1 });
    const before = toast();
    void notifications.onPaymentFailed!({
      variant: 'melt',
      ...P2,
      message: 'This melt failed',
      authored: true,
    });
    expect(toasts()).toHaveLength(2);
    expect(paymentToasts.get(before.key)).toMatchObject(before);
    expect(toasts().find((t) => t.key !== before.key)).toMatchObject({
      phase: 'failed',
      content: { subtitle: 'This melt failed' },
    });
  });

  it('dismisses only its own toast when its payment is cancelled', () => {
    const notifications = createSovranNotifications();
    void notifications.onPaymentProcessing!({ variant: 'melt', ...P1 });
    receiving();
    void notifications.onPaymentCancelled!({ variant: 'melt', ...P1 });
    expect(toasts().map((t) => t.key)).toEqual(['mint:quote-in']);

    // A preview that started nothing dismisses nothing.
    void notifications.onPaymentCancelled!({ variant: 'melt', ...P2 });
    expect(toasts().map((t) => t.key)).toEqual(['mint:quote-in']);
  });

  // A request with no transport ends with its token for the payer to hand
  // over. The wallet names that, then closes the indicator through the cancel
  // callback: the toast closes once, and the log never calls it a cancel.
  it('closes the toast for a hand-over and logs it under its own name', () => {
    const logged = () => (paymentLog.info as jest.Mock).mock.calls.map(([event]) => event);
    const request = { variant: 'paymentRequest' as const, ...P1 };
    const notifications = createSovranNotifications();
    void notifications.onPaymentProcessing!(request);
    expect(toasts()).toHaveLength(1);
    (paymentLog.info as jest.Mock).mockClear();

    void notifications.onPaymentHandedOver!(request);
    void notifications.onPaymentCancelled!(request);

    expect(toasts()).toEqual([]);
    expect(logged()).toContain('payment.handed_over');
    expect(logged()).not.toContain('payment.cancelled');

    // A cancel that is not the hand-over's close is still logged as one.
    void notifications.onPaymentCancelled!(request);
    expect(logged()).toContain('payment.cancelled');
  });

  it('starts each preview’s toast under its own key', () => {
    const notifications = createSovranNotifications();
    void notifications.onPaymentProcessing!({ variant: 'melt', ...P1 });
    void notifications.onPaymentProcessing!({ variant: 'melt', ...P2 });
    expect(new Set(toasts().map((t) => t.key)).size).toBe(2);
  });
});

describe('the payment a toast belongs to', () => {
  it('is the quote of a melt from a preview, from the start', () => {
    void createSovranNotifications().onPaymentProcessing!({
      variant: 'melt',
      quoteId: 'mq-1',
      ...P1,
    });
    expect(toast()).toMatchObject({
      key: 'melt:https://mint1.example.com:mq-1',
      phase: 'working',
      content: { target: { type: 'melt', quoteId: 'mq-1' } },
    });
  });

  it('is held under the starter’s key, with nothing to open, until a payment request’s send reports its operation', () => {
    const notifications = createSovranNotifications();
    void notifications.onPaymentProcessing!({ variant: 'paymentRequest', ...P1 });
    expect(toast().key).toMatch(/^pending:/);
    // No id the wallet issued yet: a tap could only open something made up.
    expect(toast().content).not.toHaveProperty('target');

    void notifications.onPaymentConfirmed!({
      variant: 'paymentRequest',
      ...P1,
      historyEntry: JSON.stringify({
        id: 'h1',
        type: 'send',
        state: 'pending',
        operationId: 'op-1',
      }),
    });
    expect(toast()).toMatchObject({
      key: 'send:https://mint1.example.com:op-1',
      phase: 'handed-off',
      content: { variant: 'payment-request', target: { type: 'send', operationId: 'op-1' } },
    });
  });

  it('is the quote of a melt without a preview once its flow reports it, even still pending', () => {
    const notifications = createSovranNotifications();
    void notifications.onPaymentProcessing!({ variant: 'melt', ...P1 });
    void notifications.onPaymentConfirmed!({
      variant: 'melt',
      ...P1,
      historyEntry: JSON.stringify({ id: 'mo-9', type: 'melt', quoteId: 'mq-9', state: 'PENDING' }),
    });
    expect(toast()).toMatchObject({
      key: 'melt:https://mint1.example.com:mq-9',
      phase: 'working',
      content: { target: { type: 'melt', quoteId: 'mq-9' } },
    });
  });

  it('is done, and opens its melt, when the flow confirms it paid', () => {
    const notifications = createSovranNotifications();
    void notifications.onPaymentProcessing!({ variant: 'melt', ...P1 });
    void notifications.onPaymentConfirmed!({
      variant: 'melt',
      ...P1,
      historyEntry: JSON.stringify({ id: 'mo-9', type: 'melt', quoteId: 'mq-9', state: 'PAID' }),
    });
    expect(toast()).toMatchObject({
      key: 'melt:https://mint1.example.com:mq-9',
      phase: 'done',
      content: { target: { type: 'melt', quoteId: 'mq-9' } },
    });
  });

  it('is not bound by another preview', () => {
    const notifications = createSovranNotifications();
    void notifications.onPaymentProcessing!({ variant: 'paymentRequest', ...P1 });
    void notifications.onPaymentConfirmed!({
      variant: 'paymentRequest',
      ...P2,
      historyEntry: JSON.stringify({ id: 'h1', type: 'send', operationId: 'op-other' }),
    });
    expect(toast().key).toMatch(/^pending:/);
  });
});

describe('a send the wallet could not make', () => {
  beforeEach(() => {
    (paramPopup as jest.Mock).mockClear();
    (staticPopup as jest.Mock).mockClear();
  });

  const fail = (data?: Record<string, unknown>) =>
    createSovranNotifications().SEND_FAILED!({
      code: 'SEND_FAILED',
      message: 'The notes you hold at this mint do not add up to this amount.',
      ...(data ? { data } : {}),
    });

  it("shows the wallet's own words when the amount cannot be sent offline", () => {
    void fail({
      authored: true,
      offlineSendRefusal: 'no_exact_match',
      title: "Can't send this amount offline",
    });

    expect(paramPopup).toHaveBeenCalledTimes(1);
    expect(paramPopup).toHaveBeenCalledWith('action-unavailable', {
      title: "Can't send this amount offline",
      message: 'The notes you hold at this mint do not add up to this amount.',
    });
    expect(staticPopup).not.toHaveBeenCalled();
  });

  it('shows where the ecash is held when the refused send could not be cancelled', () => {
    void createSovranNotifications().SEND_FAILED!({
      code: 'SEND_FAILED',
      message:
        'This amount could not be sent. Your ecash is held until you cancel the pending send in History.',
      data: { authored: true, heldOperationId: 'send-op-7', title: "Can't send this amount" },
    });

    expect(paramPopup).toHaveBeenCalledTimes(1);
    expect(paramPopup).toHaveBeenCalledWith('action-unavailable', {
      title: "Can't send this amount",
      message:
        'This amount could not be sent. Your ecash is held until you cancel the pending send in History.',
    });
    expect(staticPopup).not.toHaveBeenCalled();
  });

  it('prefers that reason to "mint unreachable" when both are true', () => {
    void fail({
      authored: true,
      mintUnreachable: true,
      offlineSendRefusal: 'no_exact_match',
      title: "Can't send this amount offline",
    });

    expect(paramPopup).toHaveBeenCalledTimes(1);
    expect(staticPopup).not.toHaveBeenCalled();
  });

  it('keeps the existing popups for every other failure', () => {
    void fail({ mintUnreachable: true });
    expect(staticPopup).toHaveBeenLastCalledWith('mint-unreachable');

    void fail();
    expect(staticPopup).toHaveBeenLastCalledWith('general-error', expect.anything());
    expect(paramPopup).not.toHaveBeenCalled();
  });
});

// A payment request that names no transport ends with a token nothing
// delivered. The real machine reports that to the real notifications here:
// the toast Pay opened must not be left spinning, and must not say "sent".
describe('a payment request whose token is handed over', () => {
  beforeEach(() => {
    paymentToasts.dismissAll();
    (setTransactionAnnotation as jest.Mock).mockClear();
  });

  const pay = async (outcome: { handOver?: boolean }) => {
    let toastWhilePaying: ReturnType<typeof toasts> = [];
    const historyEntry = JSON.stringify({
      id: 'send:op-1',
      type: 'send',
      state: 'pending',
      operationId: 'op-1',
      metadata: { paymentRequest: PAYMENT_REQUEST },
    });
    const machine = createPaymentMachine({
      handlers: {},
      notifications: createSovranNotifications(),
      getContext: () => ({
        trustedMintUrls: [BASE.mintUrl],
        mintBalances: { [BASE.mintUrl]: 1000 },
        proofAmounts: {},
      }),
      getUnit: () => 'sat',
      operations: {
        executeSend: async () => ({ historyEntry: '' }),
        executeMintQuote: async () => ({ historyEntry: '' }),
        buildMintListItems: async () => [],
        executePaymentRequest: async () => {
          toastWhilePaying = toasts();
          return { historyEntry, ...outcome };
        },
      },
    });
    await machine.execute(PAYMENT_REQUEST, { reset: true });
    expect(machine.getStep()).toBe('navigateToPaymentRequest');
    const result = await machine.confirmPaymentRequest();
    return { result, toastWhilePaying: toastWhilePaying as ReturnType<typeof toasts> };
  };

  it('closes the toast Pay opened, and never calls the payment delivered', async () => {
    const { result, toastWhilePaying } = await pay({ handOver: true });

    expect(result).toEqual({ kind: 'handOver' });
    expect(toastWhilePaying).toMatchObject([
      { phase: 'working', content: { variant: 'payment-request' } },
    ]);
    expect(toasts()).toEqual([]);
    // The send shows its token again from history: it is not recorded as a
    // payment-request delivery.
    expect(setTransactionAnnotation).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ paymentRequest: expect.anything() })
    );
  });

  it('still takes a delivered request’s toast to delivered, bound to its send', async () => {
    const { result } = await pay({});

    expect(result).toEqual({ kind: 'delivered' });
    expect(toast()).toMatchObject({
      key: toastKey.send(BASE.mintUrl, 'op-1'),
      phase: 'handed-off',
      content: { variant: 'payment-request', target: { type: 'send', operationId: 'op-1' } },
    });
  });
});

describe('payment attribution when confirmations finish late', () => {
  const raw = 'person@example.org';
  function machineForDelivery() {
    const target = { localPreviewId: '', mintUrl: BASE.mintUrl, quoteIds: [] };
    const pending: ((value: { historyEntry: string }) => void)[] = [];
    const operation = () =>
      new Promise<{ historyEntry: string }>((resolve) => pending.push(resolve));
    const machine = createPaymentMachine({
      handlers: {
        navigateToMeltPreview: (data) => {
          target.localPreviewId = data.localPreviewId;
        },
      },
      notifications: createSovranNotifications(),
      getContext: () => ({
        trustedMintUrls: [BASE.mintUrl],
        mintBalances: { [BASE.mintUrl]: 1000 },
        proofAmounts: {},
        mintMethodCapabilities: {
          [BASE.mintUrl]: {
            mint: {},
            melt: { bolt11: { method: 'bolt11', unit: 'sat', supported: true, disabled: false } },
          },
        },
      }),
      getUnit: () => 'sat',
      scanSources: {},
      operations: {
        executeSend: async () => ({ historyEntry: '' }),
        executeMintQuote: async () => ({ historyEntry: '' }),
        buildMintListItems: async () => [],
        executeMelt: operation,
        executePaymentRequest: operation,
      },
    });
    return { machine, target, pending };
  }

  it('links a repeated address to its latest scan and gives each payment its own method', async () => {
    useScanHistoryStore.setState({ entries: [] });
    const { machine, target, pending } = machineForDelivery();
    const scan = async (source: string) => {
      machine.reset();
      await machine.scan!(raw, { source });
      await machine.enterAmount({ value: 200, unit: 'sat' }, BASE.mintUrl);
    };
    await scan('qr');
    expect(machine.getStep()).toBe('navigateToMeltPreview');
    expect(machine.canConfirmMelt(target)).toBe(true);
    const first = machine.confirmMelt(target);
    expect(pending).toHaveLength(1);
    await scan('clipboard');
    expect(machine.getStep()).toBe('navigateToMeltPreview');
    const second = machine.confirmMelt(target);
    pending[1]({ historyEntry: JSON.stringify({ id: 'second', type: 'melt' }) });
    await second;
    pending[0]({ historyEntry: JSON.stringify({ id: 'first', type: 'melt' }) });
    await first;
    expect(useScanHistoryStore.getState().entries).toMatchObject([
      { source: 'paste', transactionId: 'second' },
    ]);
    expect(transactionAnnotationAdapter.get('id:first')).toMatchObject({ scanMethod: 'qr' });
    expect(transactionAnnotationAdapter.get('id:second')).toMatchObject({ scanMethod: 'paste' });
  });

  it('keeps a delayed delivery out of the newly active profile', async () => {
    let account: string | undefined;
    registerActiveAccount(() => account);
    try {
      const { machine, pending } = machineForDelivery();
      account = 'first';
      await machine.execute(PAYMENT_REQUEST, { reset: true });
      const paying = machine.confirmPaymentRequest();
      account = 'second';
      useScanHistoryStore.setState({ entries: [] });
      const current = machineForDelivery();
      await current.machine.scan!(PAYMENT_REQUEST, { source: 'clipboard' });
      const currentPay = current.machine.confirmPaymentRequest();
      const delivery = (id: string) => ({
        historyEntry: JSON.stringify({
          id,
          type: 'send',
          operationId: id,
          metadata: { transportType: 'http', paymentRequest: PAYMENT_REQUEST },
        }),
      });
      current.pending[0](delivery('current-delivery'));
      await currentPay;
      pending[0](delivery('old-delivery'));
      await paying;
      expect(transactionAnnotationAdapter.get('op:current-delivery')).toMatchObject({
        paymentRequestRole: 'payer',
      });
      expect(useScanHistoryStore.getState().entries).toMatchObject([
        { source: 'paste', transactionId: 'current-delivery' },
      ]);
      expect(transactionAnnotationAdapter.get('op:old-delivery')).toBeUndefined();
      expect(transactionAnnotationAdapter.get('id:old-delivery')).toBeUndefined();
    } finally {
      registerActiveAccount(() => undefined);
    }
  });
});
