/**
 * @jest-environment node
 */

import type { PaymentMachine } from 'wallet';
import type { Manager } from '@cashu/coco-core';
import {
  createSovranHandlers,
  createSovranNotifications,
  createSovranScreenActionHandlers,
} from '@/features/send/lib/sovranPaymentConfig';
import {
  copyPopup,
  copyTokenAsEmoji,
  nfcSendFailedPopup,
  paramPopup,
  sendMemoPopup,
  staticPopup,
} from '@/shared/lib/popup';
import * as Clipboard from 'expo-clipboard';
import { writeTokenToNFC } from '@/shared/lib/nfc';
import { getEncodedToken } from '@cashu/cashu-ts';
import { useSettingsStore } from '@/shared/stores/global/settingsStore';
import { paymentLog } from '@/shared/lib/logger';
import { createScreenActionManager } from '../../wallet/src/screen-actions/createManager';
import type { ScreenActionManager } from '../../wallet/src/screen-actions/types';
import { useContactSendStore } from '@/shared/stores/runtime/contactSendStore';

const mockNavigate = jest.fn();
const mockBack = jest.fn();
const mockReplace = jest.fn();
const mockDismissAll = jest.fn();
const mockDismissTo = jest.fn();
const mockNearPayComplete = jest.fn();
const mockNearPaySetAmountEntry = jest.fn();
const mockNearPaySetMintPickerOpen = jest.fn();
let mockNearPayActive: unknown = null;

function paymentLogCalls(): unknown[][] {
  return [paymentLog.debug, paymentLog.info, paymentLog.warn, paymentLog.error].flatMap(
    (method) => (method as jest.Mock).mock.calls
  );
}

jest.mock('wallet', () => ({
  withTimeout: jest.fn((promise: Promise<unknown>) => promise),
  rawAnnotationKey: jest.fn((raw: string) => `raw:${raw}`),
  // The real checked encoder, over this file's mocked cashu-ts encoder.
  encodeTokenChecked: (token: unknown) =>
    jest.requireActual('../../wallet/src/ecash').encodeTokenChecked(token),
  meltMethodForTarget: () => 'bolt11',
}));

jest.mock('@/shared/stores/profile/transactionAnnotationStore', () => ({
  setTransactionAnnotation: jest.fn(),
  linkTransactionAnnotation: jest.fn(),
  setDistributionAnnotation: jest.fn(),
}));

jest.mock('expo-router', () => ({
  router: {
    navigate: (...args: unknown[]) => mockNavigate(...args),
    back: (...args: unknown[]) => mockBack(...args),
    replace: (...args: unknown[]) => mockReplace(...args),
    dismiss: jest.fn(),
    dismissAll: (...args: unknown[]) => mockDismissAll(...args),
    dismissTo: (...args: unknown[]) => mockDismissTo(...args),
  },
  useSegments: jest.fn(() => []),
}));

// The build's modules (ADR 0021). Every module is on unless a case narrows it.
const mockHasFeature = jest.fn((_feature: string) => true);
jest.mock('@/shared/config/features', () => ({
  hasFeature: (feature: string) => mockHasFeature(feature),
}));
jest.mock('expo-camera', () => ({ scanFromURLAsync: jest.fn() }));
jest.mock('expo-image-picker', () => ({ launchImageLibraryAsync: jest.fn() }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));
jest.mock('react-native', () => ({ Share: { share: jest.fn() } }));
// Whether the mint picker is a sheet is the platform's call; a case sets it.
const mockMintPickerIsSheet = jest.fn(() => true);
jest.mock('@/features/send/lib/amountReturn', () => ({
  ...jest.requireActual('@/features/send/lib/amountReturn'),
  mintPickerIsSheet: () => mockMintPickerIsSheet(),
}));
jest.mock('@/shared/lib/interactions', () => ({
  // The DM-thread navigate is deferred behind the interaction settle; run it
  // synchronously here — the pinned contract is dismissAll-before-navigate.
  runAfterInteractions: (callback: () => void) => callback(),
  // The picker's dismissal is followed a frame later; here, at once.
  afterNextFrame: (callback: () => void) => callback(),
}));
jest.mock('@cashu/cashu-ts', () => ({
  ...jest.requireActual('@cashu/cashu-ts'),
  getDecodedToken: jest.fn(),
  getEncodedToken: jest.fn(),
}));
jest.mock('@/features/bitchat/hooks/useBitchatNickname', () => ({
  getBitchatNickname: jest.fn(() => 'Self Sender'),
}));
jest.mock('@/features/bitchat/lib/profileScope', () => ({
  getBitchatProfileScope: jest.fn(() => 'profile-scope'),
}));
jest.mock('@/shared/lib/logger', () => ({
  paymentLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  storeLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  cashuLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  mintUrlLogFields: () => ({}),
}));
jest.mock('@/shared/lib/id', () => ({ mintLocalId: jest.fn((prefix: string) => `${prefix}-id`) }));
jest.mock('@/shared/lib/cashu/utils', () => ({ buildReceiveHistoryEntry: jest.fn() }));
jest.mock('@/shared/lib/third-party/emoji', () => ({
  decode: jest.fn(),
  isEncoded: jest.fn(),
}));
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
  useNearPaySessionStore: {
    getState: jest.fn(() => ({
      active: mockNearPayActive,
      complete: mockNearPayComplete,
      setAmountEntry: mockNearPaySetAmountEntry,
      setMintPickerOpen: mockNearPaySetMintPickerOpen,
    })),
  },
}));
jest.mock('@/shared/stores/profile/mintStore', () => ({
  useMintStore: { getState: jest.fn(() => ({ selectedMint: null })) },
}));
jest.mock('@/shared/stores/profile/npcMintStore', () => ({
  useNpcMintStore: { getState: jest.fn(() => ({ getActiveMintUrl: jest.fn() })) },
}));
jest.mock('@/shared/lib/cashu/npc', () => ({ getNpcAddress: jest.fn() }));
jest.mock(
  '@/shared/stores/runtime/paymentStatusStore',
  () => require('./helpers/fakePaymentToasts').fakePaymentStatusStore
);
jest.mock('@/shared/stores/global/settingsStore', () => ({
  useSettingsStore: { getState: jest.fn(() => ({})) },
}));
const mockAddScan = jest.fn();
jest.mock('@/shared/stores/profile/scanHistoryStore', () => ({
  useScanHistoryStore: { getState: jest.fn(() => ({ addScan: mockAddScan })) },
  isSensitiveScanInput: () => false,
  // The store's own rule, restated: a token, or a scan offering one.
  isTokenScan: (scan: { type?: string; optionKinds?: string[] }) =>
    scan.type === 'ecash' || !!scan.optionKinds?.includes('ecashToken'),
}));
jest.mock('@/shared/stores/profile/sendReachabilityStore', () => ({
  useSendReachabilityStore: {
    getState: jest.fn(() => ({
      markChecking: jest.fn(),
      pruneOld: jest.fn(),
    })),
  },
}));
jest.mock('@/shared/stores/profile/transactionDistributionStore', () => ({
  useTransactionDistributionStore: { getState: jest.fn(() => ({})) },
}));

describe('createSovranHandlers profile routing', () => {
  beforeEach(() => {
    mockHasFeature.mockImplementation(() => true);
    mockNavigate.mockReset();
    mockDismissAll.mockReset();
    mockBack.mockReset();
    mockNearPayComplete.mockReset();
    mockNearPaySetAmountEntry.mockReset();
    mockNearPaySetMintPickerOpen.mockReset();
    mockNearPayActive = null;
    (getEncodedToken as jest.Mock).mockReset();
    (sendMemoPopup as jest.Mock).mockReset();
    (paymentLog.debug as jest.Mock).mockClear();
    (paymentLog.info as jest.Mock).mockClear();
    (paymentLog.warn as jest.Mock).mockClear();
    (paymentLog.error as jest.Mock).mockClear();
    useContactSendStore.setState({ active: null });
  });

  it('opens scanned npubs in the modal profile flow', () => {
    // @ts-expect-error openProfile only reads no machine methods.
    const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
    const handlers = createSovranHandlers({
      machine,
      getManager: () => null,
    });

    expect(handlers.openProfile).toBeDefined();
    void handlers.openProfile?.({ npub: 'npub1abc' });

    expect(mockNavigate).toHaveBeenCalledWith({
      pathname: '/profile',
      params: { npub: 'npub1abc', entry: 'sheet' },
    });
  });

  it('stores a Near Pay amount entry inline instead of navigating to the amount route', async () => {
    mockNearPayActive = {
      id: 'near-pay-1',
      startedAt: 1,
      phase: 'picking',
      presentation: 'radar',
      amountEntry: null,
      recipient: {
        peerID: 'peer-123',
        nickname: 'Nearby Alice',
        hasDirectLink: true,
        lastSeen: 2,
      },
    };
    // @ts-expect-error enterAmount only reads no machine methods.
    const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
    const handlers = createSovranHandlers({
      machine,
      getManager: () => null,
    });

    await handlers.enterAmount?.({
      unit: 'sat',
      preselectedMintUrl: 'https://mint.example',
      constraints: {
        destination: 'sendEcash',
        recipientProfile: { displayName: 'Nearby Alice', avatarUrl: null, nip05: null },
      },
    });

    expect(mockNearPaySetAmountEntry).toHaveBeenCalledTimes(1);
    const amountEntry = JSON.parse(mockNearPaySetAmountEntry.mock.calls[0][0] as string);
    expect(amountEntry).toMatchObject({
      destination: 'sendEcash',
      selectedMintUrl: 'https://mint.example',
      unit: 'sat',
      recipientProfile: { displayName: 'Nearby Alice', avatarUrl: null, nip05: null },
    });
    expect(mockNavigate).not.toHaveBeenCalledWith(
      expect.objectContaining({ pathname: '/(send-flow)/amount' })
    );
  });

  // The amount step is inline on the radar, so nothing pushes the mint picker
  // off the stack. Left there it covers the radar and every further tap on a
  // mint re-selects into a step the user cannot see.
  it('pops the mint picker off the radar once a Near Pay mint is chosen', async () => {
    mockNearPayActive = {
      id: 'near-pay-1',
      startedAt: 1,
      phase: 'picking',
      presentation: 'radar',
      amountEntry: null,
      mintPickerOpen: true,
      recipient: { peerID: 'peer-123', nickname: 'Nearby Alice', hasDirectLink: true, lastSeen: 2 },
    };
    // @ts-expect-error enterAmount only reads no machine methods.
    const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
    const handlers = createSovranHandlers({ machine, getManager: () => null });

    await handlers.enterAmount?.({
      unit: 'sat',
      preselectedMintUrl: 'https://mint.example',
      constraints: { destination: 'sendEcash' },
    });

    expect(mockNearPaySetAmountEntry).toHaveBeenCalledTimes(1);
    expect(mockNearPaySetMintPickerOpen).toHaveBeenCalledWith(false);
    expect(mockBack).toHaveBeenCalledTimes(1);
  });

  it('leaves the stack alone when no mint picker covers the radar', async () => {
    mockNearPayActive = {
      id: 'near-pay-1',
      startedAt: 1,
      phase: 'picking',
      presentation: 'radar',
      amountEntry: null,
      mintPickerOpen: false,
      recipient: { peerID: 'peer-123', nickname: 'Nearby Alice', hasDirectLink: true, lastSeen: 2 },
    };
    // @ts-expect-error enterAmount only reads no machine methods.
    const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
    const handlers = createSovranHandlers({ machine, getManager: () => null });

    await handlers.enterAmount?.({
      unit: 'sat',
      preselectedMintUrl: 'https://mint.example',
      constraints: { destination: 'sendEcash' },
    });

    expect(mockNearPaySetAmountEntry).toHaveBeenCalledTimes(1);
    expect(mockBack).not.toHaveBeenCalled();
  });

  it('records that the send mint picker is open, and not the receive one', async () => {
    // @ts-expect-error selectMint only reads no machine methods.
    const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
    const handlers = createSovranHandlers({ machine, getManager: () => null });
    const step = { candidates: [], supportedMintUrls: [], unit: 'sat', mintListItems: [] };

    await handlers.selectMint?.({ ...step, destination: 'sendEcash', scope: 'selected' });
    expect(mockNavigate).toHaveBeenLastCalledWith(
      expect.objectContaining({ pathname: '/(send-flow)/mintSelect' })
    );
    expect(mockNearPaySetMintPickerOpen).toHaveBeenCalledWith(true);

    mockNearPaySetMintPickerOpen.mockReset();
    await handlers.selectMint?.({ ...step, destination: 'mintQuote', scope: 'selected' });
    expect(mockNavigate).toHaveBeenLastCalledWith(
      expect.objectContaining({ pathname: '/(receive-flow)/mintSelect' })
    );
    expect(mockNearPaySetMintPickerOpen).not.toHaveBeenCalled();
  });

  it('keeps normal send amount navigation when Near Pay is inactive', async () => {
    // @ts-expect-error enterAmount only reads no machine methods.
    const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
    const handlers = createSovranHandlers({
      machine,
      getManager: () => null,
    });

    await handlers.enterAmount?.({
      unit: 'sat',
      preselectedMintUrl: 'https://mint.example',
      constraints: { destination: 'sendEcash' },
    });

    expect(mockNearPaySetAmountEntry).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith({
      pathname: '/(send-flow)/amount',
      params: {
        amountEntry: expect.any(String),
      },
    });
  });

  it.each([
    ['sendEcash', '(send-flow)', '/(send-flow)/amount'],
    ['mintQuote', '(receive-flow)', '/(receive-flow)/amount'],
  ] as const)(
    'a mint chosen in the picker the %s amount screen opened comes back to that screen',
    async (destination, flowGroup, pathname) => {
      // @ts-expect-error enterAmount only reads no machine methods.
      const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
      const stack = (names: string[]) => ({
        index: 0,
        routes: [
          {
            name: flowGroup,
            state: { index: names.length - 1, routes: names.map((name) => ({ name })) },
          },
        ],
      });
      let routes = ['amount', 'mintSelect'];
      const handlers = createSovranHandlers({
        machine,
        getManager: () => null,
        getRootNavigationState: () => stack(routes),
      });
      const step = {
        unit: 'sat',
        preselectedMintUrl: 'https://other-mint.example',
        constraints: { destination },
      };

      mockNavigate.mockClear();
      mockDismissTo.mockClear();
      await handlers.enterAmount?.(step);
      // Popped to, not pushed: a push here is the second amount screen.
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(mockDismissTo).toHaveBeenCalledWith({
        pathname,
        params: { amountEntry: expect.stringContaining('https://other-mint.example') },
      });

      // The picker as the FIRST screen of the flow still goes forward.
      routes = ['mintSelect'];
      mockNavigate.mockClear();
      mockDismissTo.mockClear();
      await handlers.enterAmount?.(step);
      expect(mockDismissTo).not.toHaveBeenCalled();
      expect(mockNavigate).toHaveBeenCalledWith(expect.objectContaining({ pathname }));
    }
  );

  it('an invoice made from the mint picker replaces the amount screen, not the picker', async () => {
    // With the amount already entered, choosing a mint goes straight to the
    // invoice. Replacing the picker left the amount screen underneath and, on
    // iPhone, drew the invoice inside the frame of the sheet it replaced.
    // @ts-expect-error mintQuoteCreated reads no machine methods.
    const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
    let routes = ['amount', 'mintSelect'];
    const handlers = createSovranHandlers({
      machine,
      getManager: () => null,
      getRootNavigationState: () => ({
        index: 0,
        routes: [
          {
            name: '(receive-flow)',
            state: { index: routes.length - 1, routes: routes.map((name) => ({ name })) },
          },
        ],
      }),
    });
    const step = { historyEntry: JSON.stringify({ type: 'mint', id: 'mint:1' }), unit: 'sat' };
    const calls: string[] = [];
    mockBack.mockReset().mockImplementation(() => calls.push('back'));
    mockReplace.mockReset().mockImplementation(() => calls.push('replace'));

    await handlers.mintQuoteCreated?.(step);
    expect(calls).toEqual(['back', 'replace']);
    expect(mockReplace).toHaveBeenCalledWith({
      pathname: '/(receive-flow)/lightningReceive',
      params: { mintHistoryEntry: step.historyEntry, unit: 'sat' },
    });

    // Straight from the amount screen there is no picker to dismiss. (A second
    // invoice: the guarded router drops a repeat of the same navigation.)
    routes = ['amount'];
    calls.length = 0;
    await handlers.mintQuoteCreated?.({
      historyEntry: JSON.stringify({ type: 'mint', id: 'mint:2' }),
      unit: 'sat',
    });
    expect(calls).toEqual(['replace']);
  });

  it.each([
    [true, ['back', 'navigate']],
    [false, ['navigate']],
  ] as const)(
    'a mint chosen in a picker over the send hub leaves the picker only where it is a sheet (sheet: %s)',
    async (sheet, expected) => {
      // On iPhone the stack presents every screen after a sheet as a modal
      // over it. On Android the picker is a page and stays in the history.
      mockMintPickerIsSheet.mockReturnValue(sheet);
      // @ts-expect-error enterAmount only reads no machine methods.
      const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
      const handlers = createSovranHandlers({
        machine,
        getManager: () => null,
        getRootNavigationState: () => ({
          index: 0,
          routes: [
            {
              name: '(send-flow)',
              state: { index: 1, routes: [{ name: 'send' }, { name: 'mintSelect' }] },
            },
          ],
        }),
      });
      const calls: string[] = [];
      mockBack.mockReset().mockImplementation(() => calls.push('back'));
      mockNavigate.mockReset().mockImplementation(() => calls.push('navigate'));
      mockDismissTo.mockClear();

      await handlers.enterAmount?.({
        unit: 'sat',
        preselectedMintUrl: `https://sheet-${sheet}-mint.example`,
        constraints: { destination: 'sendEcash' },
      });
      expect(mockDismissTo).not.toHaveBeenCalled();
      expect(calls).toEqual(expected);
      mockMintPickerIsSheet.mockReturnValue(true);
    }
  );

  it("hands the Lightning preview its quote's expiry, so its first frame knows it", async () => {
    // @ts-expect-error navigateToMeltPreview reads only getContext.
    const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
    const handlers = createSovranHandlers({
      machine,
      getManager: () => null,
      getRootNavigationState: () => ({
        index: 0,
        routes: [{ name: '(send-flow)', state: { index: 0, routes: [{ name: 'amount' }] } }],
      }),
    });
    const meltTarget = 'lnbc400n1expiry';
    await handlers.navigateToMeltPreview?.({
      localPreviewId: 'melt-preview-7',
      mintUrl: 'https://mint.example',
      meltTarget,
      unit: 'sat',
      amount: 40,
      phase: { kind: 'preview' },
      meltQuote: {
        quoteId: 'quote-1',
        expiresAt: 1_800_000_600,
        quoteAmount: 40,
        feeReserve: 2,
        unit: 'sat',
        method: 'bolt11',
        mintUrl: 'https://mint.example',
        meltTarget,
        flowAmount: 40,
      },
    });
    const params = mockNavigate.mock.calls.at(-1)?.[0]?.params as { meltHistoryEntry: string };
    const shown = JSON.parse(params.meltHistoryEntry);
    // What Pay on that screen is bound to.
    expect(shown.id).toBe('melt-preview-7');
    expect(shown.metadata).toMatchObject({
      meltQuoteId: 'quote-1',
      meltQuoteExpiresAt: '1800000600',
      meltTarget,
    });
  });

  it('serializes the Create Ecash entry source into the amount route', async () => {
    // @ts-expect-error enterAmount only reads no machine methods.
    const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
    const handlers = createSovranHandlers({ machine, getManager: () => null });

    await handlers.enterAmount?.({
      unit: 'sat',
      preselectedMintUrl: 'https://mint.example',
      constraints: { destination: 'sendEcash', entrySource: 'createEcash' },
    });

    const navigation = mockNavigate.mock.calls.find(
      ([value]) => (value as { pathname?: string }).pathname === '/(send-flow)/amount'
    )?.[0] as { params: { amountEntry: string } };
    expect(JSON.parse(navigation.params.amountEntry)).toMatchObject({
      destination: 'sendEcash',
      selectedMintUrl: 'https://mint.example',
      unit: 'sat',
      entrySource: 'createEcash',
    });
  });

  it('opens an unknown mint for review without putting the waiting token on the route', async () => {
    // @ts-expect-error reviewMint only reads no machine methods.
    const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
    const handlers = createSovranHandlers({ machine, getManager: () => null });

    await handlers.reviewMint?.({
      mintUrl: 'https://mint.example',
      token: 'cashuBsynthetic-token-waiting-for-the-mint-to-be-trusted',
    });

    expect(mockNavigate).toHaveBeenCalledWith({
      pathname: '/(mint-flow)/info',
      params: {
        mintInfoEntry: JSON.stringify({ mintUrl: 'https://mint.example', fromAccepter: true }),
      },
    });
  });

  it('carries a P2PK lock marker into the amount route without logging the key', async () => {
    // @ts-expect-error enterAmount only reads no machine methods.
    const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
    const handlers = createSovranHandlers({ machine, getManager: () => null });
    const p2pkLockPubkey = `02${'34'.repeat(32)}`;

    await handlers.enterAmount?.({
      unit: 'sat',
      preselectedMintUrl: 'https://mint.example',
      constraints: { destination: 'sendEcash', p2pkLockPubkey },
    });

    const navigation = mockNavigate.mock.calls.find(
      ([value]) => (value as { pathname?: string }).pathname === '/(send-flow)/amount'
    )?.[0] as { params: { amountEntry: string } };
    expect(JSON.parse(navigation.params.amountEntry)).toMatchObject({ p2pkLockPubkey });
    expect(JSON.stringify(paymentLogCalls())).not.toContain(p2pkLockPubkey);
  });

  it('carries a P2PK lock marker into the send-token route without logging it', async () => {
    // @ts-expect-error sendComplete only reads getContext.
    const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
    const handlers = createSovranHandlers({ machine, getManager: () => null });
    const p2pkLockPubkey = `02${'12'.repeat(32)}`;
    await handlers.sendComplete?.({
      historyEntry: JSON.stringify({
        id: 'send-p2pk-e2e',
        type: 'send',
        mintUrl: 'https://mint.example',
        token: { mint: 'https://mint.example', proofs: [] },
      }),
      p2pkLockPubkey,
    });

    const navigation = mockNavigate.mock.calls.find(
      ([value]) => (value as { pathname?: string }).pathname === '/(send-flow)/sendToken'
    )?.[0] as { params: { sendHistoryEntry: string } };
    expect(JSON.parse(navigation.params.sendHistoryEntry)).toMatchObject({
      metadata: { p2pkLockPubkey },
    });
    expect(paymentLog.info).toHaveBeenCalledWith(
      'payment.step.send_complete',
      expect.objectContaining({ p2pkLocked: true })
    );
    expect(JSON.stringify(paymentLogCalls())).not.toContain(p2pkLockPubkey);
  });

  it('waits for contact DM delivery before opening the thread and clears the target', async () => {
    const recipientPubkey = 'ab'.repeat(32);
    const bearerToken = 'cashuA-private-contact-token';
    useContactSendStore
      .getState()
      .start({ pubkey: recipientPubkey, displayName: 'Alice', delivery: 'nip17' });

    let markDeliveryStarted!: () => void;
    let releaseDelivery!: () => void;
    const deliveryStarted = new Promise<void>((resolve) => {
      markDeliveryStarted = resolve;
    });
    const deliveryPending = new Promise<void>((resolve) => {
      releaseDelivery = resolve;
    });
    const deliverContactEcashDm = jest.fn(() => {
      markDeliveryStarted();
      return deliveryPending;
    });
    // @ts-expect-error sendComplete only reads getContext.
    const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
    const handlers = createSovranHandlers({
      machine,
      getManager: () => null,
      deliverContactEcashDm,
    });

    const sendComplete = handlers.sendComplete?.({
      historyEntry: JSON.stringify({
        id: 'send-contact-success',
        type: 'send',
        mintUrl: 'https://mint.example',
        tokenString: bearerToken,
      }),
      createdOffline: false,
      mintWasOffline: false,
      recipientPubkey,
    });
    await deliveryStarted;

    expect(deliverContactEcashDm).toHaveBeenCalledWith({ recipientPubkey, token: bearerToken });
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(useContactSendStore.getState().active).not.toBeNull();

    releaseDelivery();
    await sendComplete;

    expect(mockDismissTo).toHaveBeenCalledWith('/');
    expect(useContactSendStore.getState().active).toBeNull();
    expect(JSON.stringify(paymentLogCalls())).not.toContain(bearerToken);
  });

  it('delivers to the contact and ends on the wallet, with no DM page to open', async () => {
    const recipientPubkey = 'cd'.repeat(32);
    const bearerToken = 'cashuA-contact-token-no-dm-pages';
    useContactSendStore
      .getState()
      .start({ pubkey: recipientPubkey, displayName: 'Bob', delivery: 'nip17' });
    const deliverContactEcashDm = jest.fn(() => Promise.resolve());
    // @ts-expect-error sendComplete only reads getContext.
    const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
    const handlers = createSovranHandlers({
      machine,
      getManager: () => null,
      deliverContactEcashDm,
    });

    await handlers.sendComplete?.({
      historyEntry: JSON.stringify({
        id: 'send-contact-no-dm-pages',
        type: 'send',
        mintUrl: 'https://mint.example',
        tokenString: bearerToken,
      }),
      createdOffline: false,
      mintWasOffline: false,
      recipientPubkey,
    });

    // The rail is unchanged: the token still travels over the DM transport.
    expect(deliverContactEcashDm).toHaveBeenCalledWith({ recipientPubkey, token: bearerToken });
    expect(useContactSendStore.getState().active).toBeNull();
    // The flow closes onto the wallet and nothing is pushed on top.
    // `dismissAll` would stop at the send chooser.
    expect(mockDismissTo).toHaveBeenCalledWith('/');
    expect(mockDismissAll).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('still DMs a LOCKED token to the contact it was locked to', async () => {
    // Regression: sendComplete read "has a P2PK lock" as "this was a Nut Drop",
    // so a locked contact send skipped the DM and dropped the user on the
    // bearer hand-off screen instead of the thread.
    const recipientPubkey = 'ef'.repeat(32);
    const lockedToken = 'cashuA-locked-contact-token';
    useContactSendStore
      .getState()
      .start({ pubkey: recipientPubkey, displayName: 'Dave', delivery: 'nip17' });
    const deliverContactEcashDm = jest.fn(async () => {});
    // @ts-expect-error sendComplete only reads getContext.
    const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
    const handlers = createSovranHandlers({
      machine,
      getManager: () => null,
      deliverContactEcashDm,
    });

    await handlers.sendComplete?.({
      historyEntry: JSON.stringify({
        id: 'send-contact-locked',
        type: 'send',
        mintUrl: 'https://mint.example',
        tokenString: lockedToken,
      }),
      createdOffline: false,
      mintWasOffline: false,
      recipientPubkey,
      p2pkLockPubkey: `02${'34'.repeat(32)}`,
      p2pkLock: {
        pubkey: `02${'34'.repeat(32)}`,
        locktimeSec: 1_800_003_600,
        refundKeys: [`02${'56'.repeat(32)}`],
      },
    });

    expect(deliverContactEcashDm).toHaveBeenCalledWith({
      recipientPubkey,
      token: lockedToken,
    });
    expect(mockDismissTo).toHaveBeenCalledWith('/');
  });

  it('keeps the contact target and opens bearer hand-off when DM delivery fails', async () => {
    const recipientPubkey = 'cd'.repeat(32);
    const bearerToken = 'cashuA-recoverable-contact-token';
    useContactSendStore
      .getState()
      .start({ pubkey: recipientPubkey, displayName: 'Carol', delivery: 'nip17' });
    const deliverContactEcashDm = jest.fn(async () => {
      throw new Error('relay unavailable');
    });
    // @ts-expect-error sendComplete only reads getContext.
    const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
    const handlers = createSovranHandlers({
      machine,
      getManager: () => null,
      deliverContactEcashDm,
    });

    await handlers.sendComplete?.({
      historyEntry: JSON.stringify({
        id: 'send-contact-fallback',
        type: 'send',
        mintUrl: 'https://mint.example',
        tokenString: bearerToken,
      }),
      createdOffline: false,
      mintWasOffline: false,
      recipientPubkey,
    });

    expect(useContactSendStore.getState().active).toMatchObject({ pubkey: recipientPubkey });
    expect(mockDismissAll).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith({
      pathname: '/(send-flow)/sendToken',
      params: expect.objectContaining({
        sendHistoryEntry: expect.stringContaining('send-contact-fallback'),
      }),
    });
    expect(JSON.stringify(paymentLogCalls())).not.toContain(bearerToken);
  });

  // The amount screen shows a nearby recipient over a contact, and the send
  // ends the same way: on the hand-off screen, with no message to the contact.
  it('ends a nearby send on the hand-off screen even with a contact target set', async () => {
    mockNearPayActive = {
      id: 'peer-1-1',
      recipient: {
        peerID: 'peer-1',
        nickname: 'Bob',
        hasDirectLink: true,
        lastSeen: 0,
      },
      presentation: 'radar',
      mintPickerOpen: false,
    };
    useContactSendStore
      .getState()
      .start({ pubkey: 'ef'.repeat(32), displayName: 'Erin', delivery: 'nip17' });
    const deliverContactEcashDm = jest.fn(async () => {});
    // @ts-expect-error sendComplete only reads getContext.
    const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
    const handlers = createSovranHandlers({
      machine,
      getManager: () => null,
      deliverContactEcashDm,
    });

    await handlers.sendComplete?.({
      historyEntry: JSON.stringify({
        id: 'send-nearby',
        type: 'send',
        mintUrl: 'https://mint.example',
        tokenString: 'cashuA-nearby-token',
      }),
      createdOffline: false,
      mintWasOffline: false,
    });

    expect(deliverContactEcashDm).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith({
      pathname: '/(send-flow)/sendToken',
      params: expect.objectContaining({
        sendHistoryEntry: expect.stringContaining('send-nearby'),
      }),
    });
  });

  it('opens the ecash memo sheet without submitting the memo on display', () => {
    const submitSendMemo = jest.fn();
    const machine = {
      getContext: jest.fn(() => ({})),
      submitSendMemo,
    } as unknown as PaymentMachine;
    const handlers = createSovranHandlers({
      machine,
      getManager: () => null,
    });

    void handlers.enterSendMemo?.({
      mintUrl: 'https://mint.example',
      amount: 21,
      unit: 'sat',
      memo: 'coffee',
    });

    expect(sendMemoPopup).toHaveBeenCalledWith({
      mintUrl: 'https://mint.example',
      amount: 21,
      unit: 'sat',
      memo: 'coffee',
      machine,
    });
    expect(submitSendMemo).not.toHaveBeenCalled();
  });

  it('routes a nearby Send selection to a visible amount screen', async () => {
    mockNearPayActive = {
      id: 'nearby-route',
      presentation: 'route',
      recipient: { peerID: 'peer' },
    };
    // @ts-expect-error enterAmount only reads no machine methods.
    const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
    const handlers = createSovranHandlers({ machine, getManager: () => null });
    await handlers.enterAmount?.({
      unit: 'sat',
      constraints: { destination: 'sendEcash', p2pkLockPubkey: `02${'ab'.repeat(32)}` },
    });
    expect(mockNearPaySetAmountEntry).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith({
      pathname: '/(send-flow)/amount',
      params: { amountEntry: expect.any(String) },
    });
    expect(JSON.parse(mockNavigate.mock.calls[0][0].params.amountEntry).p2pkLockPubkey).toBe(
      `02${'ab'.repeat(32)}`
    );
  });

  it('keeps the created token recoverable without completing an unrelated nearby session', async () => {
    mockNearPayActive = {
      id: 'different-selection',
      presentation: 'route',
      recipient: { peerID: 'other-peer' },
    };
    (getEncodedToken as jest.Mock).mockReturnValue('cashuA-created-token');
    // @ts-expect-error sendComplete only reads no machine methods.
    const machine: PaymentMachine = { getContext: jest.fn(() => ({})) };
    const handlers = createSovranHandlers({ machine, getManager: () => null });
    await handlers.sendComplete?.({
      historyEntry: JSON.stringify({
        id: 'send-1',
        type: 'send',
        mintUrl: 'https://mint.example',
        token: { mint: 'https://mint.example', proofs: [] },
      }),
      createdOffline: false,
      mintWasOffline: false,
    });
    expect(mockNearPayComplete).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalled();
  });

  it('skips P2PK key regeneration when the current-profile P2PK plugin is active', async () => {
    const generateKeyPair = jest.fn();
    const getLatestKeyPair = jest.fn();
    const onP2pkKeyRefreshed = jest.fn();
    (useSettingsStore.getState as jest.Mock).mockReturnValue({
      regenerateP2PKOnReceive: true,
    });

    const manager = {
      ext: { p2pkImport: { getPublicKeys: () => [`02${'44'.repeat(32)}`] } },
      keyring: { generateKeyPair, getLatestKeyPair },
    };
    const notifications = createSovranNotifications({
      getManager: () => manager as unknown as Manager,
      onP2pkKeyRefreshed,
    });

    await notifications.onP2PKReceiveCompleted?.({
      transactionId: 'tx-current-profile-p2pk',
      mintUrl: 'https://mint.example.com',
      hadP2PKProofs: true,
    });

    expect(generateKeyPair).not.toHaveBeenCalled();
    expect(getLatestKeyPair).not.toHaveBeenCalled();
    expect(onP2pkKeyRefreshed).not.toHaveBeenCalled();
  });

  it('keeps regenerating P2PK keys after receive when no current-profile P2PK plugin key is active', async () => {
    const nextPublicKey = `02${'33'.repeat(32)}`;
    const generateKeyPair = jest.fn(async () => ({ publicKeyHex: nextPublicKey }));
    const getLatestKeyPair = jest.fn(async () => ({ publicKeyHex: nextPublicKey }));
    const onP2pkKeyRefreshed = jest.fn();
    (useSettingsStore.getState as jest.Mock).mockReturnValue({
      regenerateP2PKOnReceive: true,
    });

    const manager = {
      ext: {},
      keyring: { generateKeyPair, getLatestKeyPair },
    };
    const notifications = createSovranNotifications({
      getManager: () => manager as unknown as Manager,
      onP2pkKeyRefreshed,
    });

    await notifications.onP2PKReceiveCompleted?.({
      transactionId: 'tx-rotating-p2pk',
      mintUrl: 'https://mint.example.com',
      hadP2PKProofs: true,
    });

    expect(generateKeyPair).toHaveBeenCalledTimes(1);
    expect(onP2pkKeyRefreshed).toHaveBeenCalledWith(nextPublicKey);
  });
});

it('shows the NFC unfunded-unit explanation from the wallet', () => {
  const message = 'This terminal wants USD. You have no USD ecash at an accepted mint.';
  void createSovranNotifications().UNIT_NOT_FUNDED?.({ code: 'UNIT_NOT_FUNDED', message });
  expect(paramPopup).toHaveBeenCalledWith('nfc-error', {
    title: 'Currency unavailable',
    message,
  });
});

it('tells a refused Pay that its payment is no longer open', () => {
  void createSovranNotifications().onPaymentNotCurrent?.();
  expect(staticPopup).toHaveBeenCalledWith('payment-not-current');
});

it("tells a refused melt Cancel in the wallet package's own words", () => {
  const message = 'The payment may still complete.';
  const failed = { operationId: 'op-1', message, mintUnreachable: false };
  void createSovranNotifications().onMeltCancelFailed?.({ ...failed, authored: true });
  expect(staticPopup).toHaveBeenLastCalledWith('could-not-cancel', { text: message });
  void createSovranNotifications().onMeltCancelFailed?.({ ...failed, authored: false });
  expect(staticPopup).toHaveBeenLastCalledWith('could-not-cancel', {
    failure: { service: 'cashu', error: message },
  });
});

// The held-ecash notice says "cancel the pending send in your history". The
// tap may have switched units, so the notice opens that send itself.
describe('a tap notice about a send still in history', () => {
  const held = { id: 'send:op-7', type: 'send', state: 'prepared', operationId: 'op-7' };
  const notice = {
    message: 'This payment was stopped, but its ecash is still held.',
    authored: true,
    rolledBack: false,
    stage: 'prepare' as const,
  };

  beforeEach(() => {
    (paramPopup as jest.Mock).mockClear();
    mockNavigate.mockClear();
  });

  it('offers View, which opens that send', async () => {
    const getHistoryEntryById = jest.fn(async () => held);
    const notifications = createSovranNotifications({
      getManager: () => ({ history: { getHistoryEntryById } }) as unknown as Manager,
    });

    void notifications.onNfcWriteFailed?.({ ...notice, operationId: 'op-7' });

    const [name, params] = (paramPopup as jest.Mock).mock.calls[0] as [
      string,
      { title: string; message: string; onView?: () => void },
    ];
    expect(name).toBe('nfc-error');
    expect(params.title).toBe('Payment not sent');
    params.onView!();
    await Promise.resolve();
    await Promise.resolve();
    expect(getHistoryEntryById).toHaveBeenCalledWith('send:op-7');
    expect(mockNavigate).toHaveBeenCalledWith({
      pathname: '/sendToken',
      params: { sendHistoryEntry: JSON.stringify(held), historyView: '1' },
    });
  });

  it('offers no View for a notice that names no send', () => {
    const notifications = createSovranNotifications({
      getManager: () => ({ history: { getHistoryEntryById: jest.fn() } }) as unknown as Manager,
    });
    void notifications.onNfcWriteFailed?.(notice);
    expect(paramPopup).toHaveBeenCalledWith('nfc-error', {
      title: 'Payment not sent',
      message: notice.message,
    });
  });
});

describe('createSovranNotifications scan history', () => {
  const { setTransactionAnnotation } = jest.requireMock(
    '@/shared/stores/profile/transactionAnnotationStore'
  ) as { setTransactionAnnotation: jest.Mock };
  const TOKEN = 'cashuBo2FteBtodHRwczovL21pbnQuZXhhbXBsZS5jb20';
  const resolved = (source: string, intentType: string, rawInput = TOKEN) => ({
    rawInput,
    parsedType: 'cashu',
    intentType,
    source,
  });

  beforeEach(() => {
    mockAddScan.mockReset();
    setTransactionAnnotation.mockReset();
  });

  it('keeps a token pasted from Search out of scan history and annotations', () => {
    const notifications = createSovranNotifications();
    void notifications.onScanResolved?.(resolved('search', 'receiveToken'));
    expect(mockAddScan).not.toHaveBeenCalled();
    expect(setTransactionAnnotation).not.toHaveBeenCalled();
  });

  it('records an invoice paid from Search as a paste', () => {
    const notifications = createSovranNotifications();
    void notifications.onScanResolved?.(resolved('search', 'meltLightningInvoice', 'lnbc1invoice'));
    expect(mockAddScan).toHaveBeenCalledWith(
      expect.objectContaining({ raw: 'lnbc1invoice', type: 'lightning', source: 'paste' })
    );
  });

  // A resolved scan is a new destination: a contact picked for an earlier,
  // abandoned send is no longer who the next token is for. Also for input
  // that is kept out of scan history.
  it.each(['clipboard', 'qr', 'nfc', 'deeplink', 'search', 'gallery'])(
    'drops an armed contact when a destination arrives by %s',
    (source) => {
      useContactSendStore.getState().start({ pubkey: 'ab'.repeat(32), delivery: 'nip17' });
      const notifications = createSovranNotifications();
      void notifications.onScanResolved?.(resolved(source, 'receiveToken'));
      expect(useContactSendStore.getState().active).toBeNull();
    }
  );

  // A token is spendable by whoever reads it until it is claimed, and a scan
  // that is backed out of is never claimed here.
  it.each([
    ['clipboard', 'paste'],
    ['qr', 'qr'],
    ['nfc', 'nfc'],
    ['deeplink', 'deeplink'],
    ['gallery', 'qr'],
  ])(
    'keeps a token arriving by %s out of plaintext storage, but records how it came',
    (source, method) => {
      const notifications = createSovranNotifications();
      void notifications.onScanResolved?.(resolved(source, 'receiveToken'));
      expect(mockAddScan).not.toHaveBeenCalled();
      expect(setTransactionAnnotation).toHaveBeenCalledTimes(1);
      const [, annotation] = setTransactionAnnotation.mock.calls[0] as [
        string,
        { scan: Record<string, unknown> },
      ];
      expect(annotation.scan.method).toBe(method);
      expect(annotation.scan.raw).toBeUndefined();
      // The key is a hash of the input in the wallet package (mocked unhashed here).
      expect(JSON.stringify(annotation)).not.toContain(TOKEN);
    }
  );

  it('keeps a scan that offers a token among other options out of plaintext storage', () => {
    const notifications = createSovranNotifications();
    const raw = `bitcoin:?lightning=lnbc1invoice&cashu=${TOKEN}`;
    void notifications.onScanResolved?.({
      ...resolved('qr', 'chooseOption', raw),
      parsedType: 'bip321',
      container: 'bip321',
      optionKinds: ['ecashToken', 'lightningInvoice'],
    });
    expect(mockAddScan).not.toHaveBeenCalled();
    expect(setTransactionAnnotation).toHaveBeenCalledTimes(1);
    const [, annotation] = setTransactionAnnotation.mock.calls[0] as [
      string,
      { scan: Record<string, unknown> },
    ];
    expect(annotation.scan).toEqual(
      expect.objectContaining({ method: 'qr', optionKinds: ['ecashToken', 'lightningInvoice'] })
    );
    expect(annotation.scan.raw).toBeUndefined();
  });

  it('still records an invoice scanned on the Send screen', () => {
    const notifications = createSovranNotifications();
    void notifications.onScanResolved?.(resolved('qr', 'meltLightningInvoice', 'lnbc1invoice'));
    expect(mockAddScan).toHaveBeenCalledWith(
      expect.objectContaining({ raw: 'lnbc1invoice', type: 'lightning', source: 'qr' })
    );
    expect(setTransactionAnnotation).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ scan: expect.objectContaining({ raw: 'lnbc1invoice' }) })
    );
  });
});

describe('send token export actions', () => {
  const validProof = {
    id: '009a1f293253e41e',
    amount: 2,
    secret: 'secret',
    C: `02${'ef'.repeat(32)}`,
  };
  function context(proofOverrides: Record<string, unknown> = {}, variantId?: string) {
    const proofs = [{ ...validProof, ...proofOverrides }];
    return {
      entry: {
        id: 'send-1',
        type: 'send',
        operationId: 'op-1',
        token: { mint: 'https://mint.example', unit: 'sat', proofs },
      },
      manager: { ops: { send: { reclaim: jest.fn() } } },
      ...(variantId ? { variantId } : {}),
    };
  }
  const send = () => createSovranScreenActionHandlers().sendToken!;

  beforeEach(() => {
    jest.mocked(getEncodedToken).mockReset();
    jest.mocked(getEncodedToken).mockReturnValue('cashuBencoded');
    jest.mocked(writeTokenToNFC).mockReset();
    jest.mocked(Clipboard.setStringAsync).mockReset();
    jest.mocked(copyPopup).mockReset();
    jest.mocked(copyTokenAsEmoji).mockReset();
    jest.mocked(nfcSendFailedPopup).mockReset();
  });

  it('writes, copies and emoji-copies a well-formed token', async () => {
    await send().nfc!(context() as never);
    expect(writeTokenToNFC).toHaveBeenCalledWith('cashuBencoded');
    await send().copy!(context() as never);
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith('cashuBencoded');
    expect(copyPopup).toHaveBeenCalledWith('token');
    await send().copy!(context({}, 'emoji') as never);
    expect(copyTokenAsEmoji).toHaveBeenCalledWith('cashuBencoded');
  });

  // The button was pressed while the token could be handed over: NFC starts
  // 400 ms later, and a copy menu can stay open for as long as it likes.
  describe('once the token may no longer be handed over', () => {
    const shareContent = jest.fn(async () => undefined);
    function screen(cancel = async () => {}) {
      const manager: ScreenActionManager<'sendToken'> = createScreenActionManager({
        screenType: 'sendToken',
        handlers: { ...send(), cancel },
        getContext: () => ({
          ...context(),
          entry: manager.getEntry() ?? {},
          setEntry: () => {},
          shareContent,
        }),
      });
      manager.setEntry({ ...context().entry, type: 'send', state: 'pending' });
      return manager;
    }
    const handOver = async (manager: ScreenActionManager<'sendToken'>) => {
      await manager.execute('nfc');
      await manager.execute('copy');
      await manager.execute('copy', { variantId: 'emoji' });
      await manager.execute('share');
    };
    const handedOver = () => ({
      nfc: jest.mocked(writeTokenToNFC).mock.calls.length,
      copy: jest.mocked(Clipboard.setStringAsync).mock.calls.length,
      emoji: jest.mocked(copyTokenAsEmoji).mock.calls.length,
      share: shareContent.mock.calls.length,
    });
    beforeEach(() => shareContent.mockClear());

    it('hands a pending token over', async () => {
      await handOver(screen());
      expect(handedOver()).toEqual({ nfc: 1, copy: 1, emoji: 1, share: 1 });
    });

    it.each(['rolling_back', 'rolled_back', 'rolledBack', 'finalized'])(
      'hands nothing over in %s',
      async (state) => {
        const manager = screen();
        manager.setEntry({ ...manager.getEntry(), state });
        await handOver(manager);
        expect(handedOver()).toEqual({ nfc: 0, copy: 0, emoji: 0, share: 0 });
      }
    );

    it('hands nothing over from the Cancel tap on, before coco says so', async () => {
      let finish!: () => void;
      const manager = screen(() => new Promise<void>((resolve) => (finish = resolve)));
      const cancelling = manager.execute('cancel');
      await handOver(manager);
      expect(handedOver()).toEqual({ nfc: 0, copy: 0, emoji: 0, share: 0 });
      finish();
      await cancelling;
      // Not cancelled after all: the token is the sender's to hand over again.
      await handOver(manager);
      expect(handedOver()).toEqual({ nfc: 1, copy: 1, emoji: 1, share: 1 });
    });
  });

  it.each([
    ['id', 'error'],
    ['id', 'false'],
    ['id', '12345'],
    ['C', '12345'],
    ['dleq', { e: '12345', s: 'aa'.repeat(32), r: 'bb'.repeat(32) }],
  ])('refuses a malformed %s before encoding, NFC or clipboard', async (key, value) => {
    const nfcCtx = context({ [key]: value });
    const before = JSON.stringify(nfcCtx.entry);
    await expect(send().nfc!(nfcCtx as never)).resolves.toBeUndefined();
    await expect(send().copy!(context({ [key]: value }) as never)).resolves.toBeUndefined();
    await expect(
      send().copy!(context({ [key]: value }, 'emoji') as never)
    ).resolves.toBeUndefined();
    expect(getEncodedToken).not.toHaveBeenCalled();
    expect(writeTokenToNFC).not.toHaveBeenCalled();
    expect(Clipboard.setStringAsync).not.toHaveBeenCalled();
    expect(copyTokenAsEmoji).not.toHaveBeenCalled();
    expect(copyPopup).not.toHaveBeenCalled();
    expect(nfcSendFailedPopup).toHaveBeenCalledTimes(1);
    expect(nfcCtx.manager.ops.send.reclaim).not.toHaveBeenCalled();
    expect(JSON.stringify(nfcCtx.entry)).toBe(before);
  });
});
