/**
 * @jest-environment node
 *
 * A contact picked in Send arms an encrypted-DM delivery for the token that
 * send will make. That selection used to outlive the flow it was made for: a
 * destination entered afterwards reset the machine and left the contact armed,
 * so the next finished token could be messaged to them.
 *
 * The real payment machine runs here over the app's real step handlers and
 * notifications; only the money operations, the router and the DM transport
 * are stand-ins.
 */
import { PaymentRequest } from '@cashu/cashu-ts';
import {
  createPaymentMachine,
  deriveMintMethodCapabilityMapFromTrustedMints,
  type StepHandlerMap,
} from 'wallet';

import {
  createSovranHandlers,
  createSovranNotifications,
} from '@/features/send/lib/sovranPaymentConfig';
import { startContactSend } from '@/features/send/lib/startContactSend';
import { useContactSendStore } from '@/shared/stores/runtime/contactSendStore';

const mockNavigate = jest.fn();
const mockDismissTo = jest.fn();

jest.mock('expo-router', () => ({
  router: {
    navigate: (...args: unknown[]) => mockNavigate(...args),
    back: jest.fn(),
    replace: jest.fn(),
    dismiss: jest.fn(),
    dismissAll: jest.fn(),
    dismissTo: (...args: unknown[]) => mockDismissTo(...args),
  },
  useSegments: jest.fn(() => []),
}));
jest.mock('@/shared/config/features', () => ({ hasFeature: () => true }));
jest.mock('expo-camera', () => ({ scanFromURLAsync: jest.fn() }));
jest.mock('expo-image-picker', () => ({ launchImageLibraryAsync: jest.fn() }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));
jest.mock('react-native', () => ({ Share: { share: jest.fn() } }));
jest.mock('@/shared/lib/interactions', () => ({
  runAfterInteractions: (callback: () => void) => callback(),
  afterNextFrame: (callback: () => void) => callback(),
}));
jest.mock('@/features/bitchat/hooks/useBitchatNickname', () => ({
  getBitchatNickname: jest.fn(() => 'Self'),
}));
jest.mock('@/features/bitchat/lib/profileScope', () => ({
  getBitchatProfileScope: jest.fn(() => 'profile-scope'),
}));
jest.mock('@/shared/lib/logger', () => {
  const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { paymentLog: log, storeLog: log, cashuLog: log };
});
jest.mock('@/shared/lib/cashu/utils', () => ({ buildReceiveHistoryEntry: jest.fn() }));
jest.mock('@/shared/lib/third-party/emoji', () => ({ decode: jest.fn(), isEncoded: jest.fn() }));
jest.mock('@/shared/lib/nfc', () => ({
  writeTokenToNFC: jest.fn(),
  NfcError: class NfcError extends Error {},
  isUserCancelError: jest.fn(() => false),
}));
jest.mock('@/shared/lib/popup', () => ({
  copyPopup: jest.fn(),
  copyTokenAsEmoji: jest.fn(),
  nfcConnectionLostPopup: jest.fn(),
  nfcEcashSharedPopup: jest.fn(),
  nfcSendFailedPopup: jest.fn(),
  paymentCancelledPopup: jest.fn(),
  paymentStatusPopup: jest.fn(),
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
  useNearPaySessionStore: { getState: jest.fn(() => ({ active: null, clear: jest.fn() })) },
}));
jest.mock('@/shared/stores/profile/mintStore', () => ({
  useMintStore: { getState: jest.fn(() => ({ selectedMint: null })) },
}));
jest.mock('@/shared/stores/profile/npcMintStore', () => ({
  useNpcMintStore: { getState: jest.fn(() => ({ getActiveMintUrl: jest.fn() })) },
}));
jest.mock('@/shared/lib/cashu/npc', () => ({
  getNpcAddress: jest.fn(),
  npcAddressForPubkey: (pubkey: string) => `npub1${pubkey.slice(0, 6)}@npub.cash`,
}));
jest.mock('@/shared/stores/runtime/paymentStatusStore', () => ({
  usePaymentStatusStore: {
    getState: jest.fn(() => ({
      active: null,
      setActive: jest.fn(),
      clearActive: jest.fn(),
      bindOwner: jest.fn(),
      setDelivered: jest.fn(),
      setConfirmed: jest.fn(),
      setFailed: jest.fn(),
    })),
  },
}));
jest.mock('@/shared/stores/global/settingsStore', () => ({
  useSettingsStore: { getState: jest.fn(() => ({})) },
}));
jest.mock('@/shared/stores/profile/scanHistoryStore', () => ({
  useScanHistoryStore: { getState: jest.fn(() => ({ addScan: jest.fn() })) },
  isSensitiveScanInput: () => false,
  // The store's own rule, restated: a token, or a scan offering one.
  isTokenScan: (scan: { type?: string; optionKinds?: string[] }) =>
    scan.type === 'ecash' || !!scan.optionKinds?.includes('ecashToken'),
}));
jest.mock('@/shared/stores/profile/transactionAnnotationStore', () => ({
  setTransactionAnnotation: jest.fn(),
  linkTransactionAnnotation: jest.fn(),
  setDistributionAnnotation: jest.fn(),
}));
jest.mock('@/shared/stores/profile/sendReachabilityStore', () => ({
  useSendReachabilityStore: {
    getState: jest.fn(() => ({ markChecking: jest.fn(), pruneOld: jest.fn() })),
  },
}));
jest.mock('@/shared/stores/profile/transactionDistributionStore', () => ({
  useTransactionDistributionStore: { getState: jest.fn(() => ({})) },
}));
jest.mock('@/shared/lib/nostr/nutzapProfileDiscovery', () => ({
  prefetchNutzapProfile: jest.fn(),
  clearNutzapProfileCache: jest.fn(),
}));
jest.mock('@/shared/lib/nostr/profileLightningTarget', () => ({
  peekCachedLightningTarget: () => null,
}));

const MINT = 'https://mint1.example.com';
const ALICE = 'ab'.repeat(32);
const BOB = 'cd'.repeat(32);
const TOKEN = 'cashuBtoken-made-for-the-request';

/** A payment request that names no transport: nothing carries its token. */
const TRANSPORT_LESS_REQUEST = new PaymentRequest(
  [],
  'order-7',
  21,
  'sat',
  [MINT],
  'Coffee'
).toEncodedRequest();

const sendEntry = (id: string) =>
  JSON.stringify({
    id: `send:${id}`,
    type: 'send',
    state: 'pending',
    operationId: id,
    mintUrl: MINT,
    amount: 21,
    unit: 'sat',
    tokenString: TOKEN,
  });

function wallet() {
  const deliverContactEcashDm = jest.fn(
    async (_dm: { recipientPubkey: string; token: string }) => {}
  );
  const executePaymentRequest = jest.fn(async () => ({
    historyEntry: sendEntry('op-request'),
    handOver: true,
  }));
  const executeSend = jest.fn(async () => ({ historyEntry: sendEntry('op-send') }));
  // The handlers need the machine and the machine its handlers: the machine
  // looks its handlers up through this, once both exist.
  let handlers: StepHandlerMap = {};
  const none: StepHandlerMap = {};
  const lateHandlers = new Proxy(none, {
    get: (_target, step: string) => (handlers as Record<string, unknown>)[step],
  });
  const machine = createPaymentMachine({
    handlers: lateHandlers,
    notifications: createSovranNotifications(),
    getContext: () => ({
      trustedMintUrls: [MINT],
      mintBalances: { [MINT]: 1000 },
      mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints([
        {
          mintUrl: MINT,
          mintInfo: {
            nuts: {
              '4': { methods: [{ method: 'bolt11', unit: 'sat' }] },
              '5': { methods: [{ method: 'bolt11', unit: 'sat' }] },
            },
          },
        },
      ]),
      preferredMintUrl: MINT,
      proofAmounts: { [MINT]: [1, 2, 4, 8, 16, 32, 64, 128, 256, 512] },
    }),
    getUnit: () => 'sat',
    operations: {
      executePaymentRequest,
      executeSend,
      executeMintQuote: async () => ({ historyEntry: '' }),
      buildMintListItems: async () => [],
    },
    scanSources: { clipboard: async () => ({ empty: true as const }) },
  });
  handlers = createSovranHandlers({ machine, getManager: () => null, deliverContactEcashDm });
  return { machine, deliverContactEcashDm, executePaymentRequest, executeSend };
}

const contact = (pubkey: string, displayName: string) => ({
  pubkey,
  displayName,
  picture: null,
  nip05: null,
  lud16: null,
});

const tokenScreens = () =>
  mockNavigate.mock.calls
    .map(
      ([route]) =>
        route as {
          pathname: string;
          params: { sendHistoryEntry?: string; forPaymentRequest?: string };
        }
    )
    .filter((route) => route.pathname === '/(send-flow)/sendToken');

// The app's router drops a repeat of a navigation made a moment ago; each
// case starts well after the last one's.
let now = 1_800_000_000_000;

beforeEach(() => {
  jest.clearAllMocks();
  now += 60_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  useContactSendStore.getState().clear();
});

describe('a contact selection does not outlive the send it was made for', () => {
  // The reported steps: pick a contact in Send, back out of the amount
  // screen, then submit a payment request that names no transport.
  it('shows a transport-less request’s token on the send-token screen and messages nobody', async () => {
    const w = wallet();
    await startContactSend(w.machine, contact(ALICE, 'Alice'));
    expect(useContactSendStore.getState().active).toMatchObject({ pubkey: ALICE });

    // SendScreen's destination seam: the same scan a paste or a tap makes.
    await w.machine.scan?.(TRANSPORT_LESS_REQUEST, { source: 'clipboard', reset: true });
    expect(w.machine.getStep()).toBe('navigateToPaymentRequest');
    expect(await w.machine.confirmPaymentRequest()).toEqual({ kind: 'handOver' });

    expect(w.executePaymentRequest).toHaveBeenCalledTimes(1);
    expect(w.deliverContactEcashDm).not.toHaveBeenCalled();
    expect(mockDismissTo).not.toHaveBeenCalled();
    expect(tokenScreens()).toHaveLength(1);
    expect(JSON.parse(tokenScreens()[0].params.sendHistoryEntry!)).toMatchObject({
      operationId: 'op-request',
      tokenString: TOKEN,
    });
    // The screen is told whose token this is, to say how it is handed over.
    expect(tokenScreens()[0].params).toMatchObject({ forPaymentRequest: 'true' });
  });

  it('drops the armed contact as soon as another destination is entered', async () => {
    const w = wallet();
    await startContactSend(w.machine, contact(ALICE, 'Alice'));

    await w.machine.scan?.(TRANSPORT_LESS_REQUEST, { source: 'clipboard', reset: true });

    expect(useContactSendStore.getState().active).toBeNull();
  });

  // The hand-over step shows the token and nothing else, whatever routing
  // context is armed when it runs.
  it('never reads the armed contact when handing a request’s token over', async () => {
    const w = wallet();
    await w.machine.scan?.(TRANSPORT_LESS_REQUEST, { source: 'clipboard', reset: true });
    useContactSendStore.getState().start({ pubkey: ALICE, delivery: 'nip17' });

    expect(await w.machine.confirmPaymentRequest()).toEqual({ kind: 'handOver' });

    expect(w.deliverContactEcashDm).not.toHaveBeenCalled();
    expect(tokenScreens()).toHaveLength(1);
  });

  // A contact left armed while the send on screen is addressed to someone
  // else, or to nobody: the token is not theirs.
  it('messages only the contact the finished send itself names', async () => {
    const w = wallet();
    await w.machine.startSendEcash({ reset: true, recipientPubkey: BOB });
    useContactSendStore.getState().start({ pubkey: ALICE, delivery: 'nip17' });

    await w.machine.enterAmount({ value: 21, unit: 'sat' }, MINT, { destination: 'sendEcash' });

    expect(w.machine.getStep()).toBe('sendComplete');
    expect(w.deliverContactEcashDm).not.toHaveBeenCalled();
    expect(tokenScreens()).toHaveLength(1);
  });
});

describe('an ordinary contact send', () => {
  it('still messages the token to the contact that was picked', async () => {
    const w = wallet();
    await startContactSend(w.machine, contact(ALICE, 'Alice'));
    expect(w.machine.getStep()).toBe('enterAmount');

    await w.machine.enterAmount({ value: 21, unit: 'sat' }, MINT, { destination: 'sendEcash' });

    expect(w.machine.getStep()).toBe('sendComplete');
    expect(w.executeSend).toHaveBeenCalledTimes(1);
    expect(w.deliverContactEcashDm).toHaveBeenCalledTimes(1);
    expect(w.deliverContactEcashDm).toHaveBeenCalledWith({ recipientPubkey: ALICE, token: TOKEN });
    expect(mockDismissTo).toHaveBeenCalledWith('/');
    expect(tokenScreens()).toHaveLength(0);
    expect(useContactSendStore.getState().active).toBeNull();
  });

  it('messages the newly picked contact after another was picked and abandoned', async () => {
    const w = wallet();
    await startContactSend(w.machine, contact(ALICE, 'Alice'));
    await startContactSend(w.machine, contact(BOB, 'Bob'));

    await w.machine.enterAmount({ value: 21, unit: 'sat' }, MINT, { destination: 'sendEcash' });

    expect(w.deliverContactEcashDm).toHaveBeenCalledTimes(1);
    expect(w.deliverContactEcashDm).toHaveBeenCalledWith({ recipientPubkey: BOB, token: TOKEN });
  });
});
