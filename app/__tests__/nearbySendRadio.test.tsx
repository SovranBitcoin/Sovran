/**
 * @jest-environment node
 *
 * Paying a nearby person through screens of their own: the real discovery
 * owner, radio holds, peer directory, "start a nearby send" hook and delivery
 * capture run against a fake BitChat native module, and the real amount, mint
 * and note screens are opened over fake navigation. What is replaced is the
 * payment machine, Coco, the account hooks and what those screens draw.
 */

/* eslint-disable @typescript-eslint/no-require-imports */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createElement, type ReactElement, type ReactNode } from 'react';
import { AppState, Platform } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { PaymentRequest, PaymentRequestTransportType } from '@cashu/cashu-ts';
import type { Manager } from '@cashu/coco-core';
import type { BLEPeer } from 'bitchat-module';
import { nprofileEncode } from 'nostr-tools/nip19';
import { getPublicKey } from 'nostr-tools/pure';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockListeners = new Map<string, Set<(event: unknown) => void>>();
const mockNative = {
  startBLE: jest.fn(async (..._args: unknown[]) => undefined),
  stopBLE: jest.fn(async () => undefined),
  getBLEPeers: jest.fn((): unknown[] => []),
  getBLEState: () => 'poweredOn',
  startBLEPrivateChat: async () => undefined,
  sendBLEPrivateMessage: jest.fn(async (..._args: unknown[]) => 'sent'),
  addListener: (name: string, listener: (event: unknown) => void) => {
    if (!mockListeners.has(name)) mockListeners.set(name, new Set());
    mockListeners.get(name)!.add(listener);
    return { remove: () => mockListeners.get(name)!.delete(listener) };
  },
  removeListeners: () => undefined,
};
const mockVault = new Map<string, string>();
let mockSend: { state: string; token?: unknown } | null = null;
const mockManager = {
  ops: { send: { get: async () => mockSend } },
  mint: { getAllTrustedMints: async () => [] },
  wallet: { balances: { byMint: async () => ({}) } },
};
const MINT = 'https://mint.example';
let mockEntry: Record<string, unknown> = { destination: 'sendEcash' };
let mockOpenAmount: () => void = () => undefined;
const mockIdentity = {
  version: 'sovran-bitchat-ble-v1',
  nostrPubkey: 'a1'.repeat(32),
  noisePrivateKeyHex: '01'.repeat(32),
  signingPrivateKeyHex: '03'.repeat(32),
};
const mockKeys = { privateKey: new Uint8Array(32).fill(1) };

jest.mock('expo-router/react-navigation', () => {
  const React = jest.requireActual('react');
  return {
    NavigationContext: React.createContext(undefined),
    HeaderHeightContext: React.createContext(0),
  };
});
jest.mock('expo-router', () => ({ Stack: { Screen: () => null } }));
jest.mock('@react-native-async-storage/async-storage', () => {
  const storage = { getItem: async () => null, setItem: async () => undefined };
  return { __esModule: true, default: storage, ...storage };
});
jest.mock('expo-modules-core', () => ({
  ...jest.requireActual('expo-modules-core'),
  requireNativeModule: () => mockNative,
}));
jest.mock('@/features/bitchat/hooks/useBitchatNickname', () => ({
  useBitchatNickname: () => 'alice',
}));
jest.mock('@/features/bitchat/lib/profileScope', () => ({
  getBitchatProfileScope: () => 'scope-a',
  useBitchatProfileScope: () => 'scope-a',
}));
jest.mock('@/features/bitchat/hooks/useBitchatBLEIdentityMaterial', () => ({
  useBitchatBLEIdentityMaterial: () => mockIdentity,
}));
jest.mock('@/shared/providers/NostrKeysProvider', () => ({
  useNostrKeysContext: () => ({ keys: mockKeys }),
}));
jest.mock('@cashu/coco-react', () => ({
  useMints: () => ({ trustedMints: [] }),
  useBalanceContext: () => ({ balances: { byMintAndUnit: {} } }),
}));
jest.mock('@/shared/stores/global/mintTestnutStore', () => ({
  useIsTestnutMint: () => () => false,
}));
jest.mock('@/shared/hooks/useNostrProfileMetadata', () => ({
  useNostrProfileMetadataMany: () => ({ metadata: {} }),
  useNostrProfileMetadata: () => ({ metadata: null }),
}));
jest.mock('@/shared/hooks/useWarmNip05Profiles', () => ({ useWarmNip05Profiles: jest.fn() }));
jest.mock('@/shared/lib/cashu/manager', () => ({
  CocoManager: { isInitialized: () => true, getInstance: () => mockManager },
}));
jest.mock('@/shared/lib/persist/secureVault', () => ({
  createSecureVault: (owner: string, name: string) => ({
    read: async () => mockVault.get(`${owner}:${name}`) ?? null,
    write: async (value: string) => void mockVault.set(`${owner}:${name}`, value),
  }),
}));
jest.mock('@/shared/lib/nostr/sendDirectMessage', () => ({
  ...jest.requireActual('@/shared/lib/nostr/sendDirectMessage'),
  sendDirectMessageToRelays: {
    prepare: async () => Promise.reject(new Error('offline')),
    publish: async () => Promise.reject(new Error('offline')),
  },
}));
jest.mock('@/shared/lib/nostr/useEntityCache', () => ({ readProfileRecord: () => null }));
jest.mock('@/shared/stores/profile/transactionAnnotationStore', () => ({
  setTransactionAnnotation: jest.fn(),
}));
jest.mock('@/shared/lib/cashu/offlineReceiveDleq', () => ({ requireOfflineTokenDleq: jest.fn() }));
jest.mock('@/features/receive/lib/standingQuoteIdentityStore', () => ({
  standingQuoteIdentityStore: { get: jest.fn(), set: jest.fn(), subscribe: jest.fn() },
}));
jest.mock('@/shared/stores/runtime/clearPaymentContext', () => ({
  clearPaymentContext: () =>
    jest
      .requireActual('@/shared/stores/runtime/nearPayStore')
      .useNearPaySessionStore.getState()
      .clear(),
}));
jest.mock('@/features/nearPay/lib/startNearPaySend', () => ({
  notifyNoSharedMint: jest.fn(),
  notifyNutDropNeedsBitcoinAccount: jest.fn(),
  notifyNutDropPeerNotReady: jest.fn(),
  notifyNearbyNeedsConnection: jest.fn(),
}));
jest.mock('@/runtime/WalletProjection', () => ({
  useWalletContext: () => ({}),
  useWalletContextWithOverride: () => ({ proofAmounts: {} }),
}));
jest.mock('@/runtime/connectivity', () => ({ useOfflineStatus: () => ({ isOffline: false }) }));
jest.mock('@/shared/stores/profile/mintStore', () => {
  const state = { activeUnit: 'sat', selectedMint: null };
  const useMintStore = (select: (s: typeof state) => unknown) => select(state);
  useMintStore.getState = () => state;
  return { useMintStore };
});
jest.mock('wallet', () => ({
  ...jest.requireActual('wallet'),
  accountMintUrls: () => ['https://mint.example'],
  fetchNip05Pubkey: async () => null,
}));
jest.mock('wallet/react', () => {
  const action = { available: false, loading: false, execute: async () => undefined };
  const context = {};
  const machine = {
    subscribe: () => () => undefined,
    getContext: () => context,
    requestMintSelector: async () => undefined,
    startSendEcash: async () => mockOpenAmount(),
  };
  return {
    useStandingPaymentRequest: () => ({ request: null }),
    usePaymentFlowMachine: () => machine,
    useExecutionState: () => ({ isExecuting: false, step: null }),
    useColadaTrustedMintUrls: () => [],
    useScreenActions: () => ({
      entry: { rawInput: '', numericValue: 0, unit: 'sat', ...mockEntry },
      error: null,
      actions: {
        back: action,
        setInput: action,
        next: action,
        addMint: action,
        getInfo: action,
        select: action,
      },
      suggestions: [],
      mintUrl: null,
    }),
  };
});
// What the screens draw.
jest.mock('@/features/mint/screens/MintListScreen', () => ({ MintListScreen: () => null }));
jest.mock('@/features/mint/hooks/useMintRowsWithCache', () => ({
  useMintRowsWithCache: () => ({ rows: [], allCold: false }),
}));
jest.mock('@/features/mint/hooks/useMintSelectorFrameLog', () => ({
  useMintSelectorFrameLog: jest.fn(),
}));
jest.mock('@/features/mint/hooks/useRefreshMintSelectorOnFocus', () => ({
  useRefreshMintSelectorOnFocus: jest.fn(),
}));
jest.mock('@/navigation/headerItems', () => ({ withGlassHeaderItems: (o: unknown) => o }));
jest.mock('@/shared/ui/composed/Screen', () => ({ Screen: () => null }));
jest.mock('@/shared/ui/composed/AmountFormatter', () => ({ AmountFormatter: () => null }));
jest.mock('@/shared/ui/composed/EcashNote', () => ({ EcashNote: () => null }));
jest.mock('@/shared/ui/composed/BottomButtons', () => ({ BottomButtons: () => null }));
jest.mock('@/shared/ui/composed/ButtonHandler', () => ({ ButtonHandler: () => null }));
jest.mock('@/features/send/screens/AmountSelector', () => ({ AmountSelector: () => null }));
jest.mock('@/features/send/components/AmountSelectedMintProbe', () => ({
  AmountSelectedMintProbe: () => null,
}));
jest.mock('@/shared/lib/popup/E2EActionMenuProbe', () => ({ E2EActionMenuProbe: () => null }));
jest.mock('@/shared/ui/composed/ScreenStates', () => ({ ScreenErrorState: () => null }));
jest.mock('@/shared/ui/composed/ScreenHeaderAction', () => ({ ScreenHeaderAction: () => null }));
jest.mock('@/shared/hooks/useThemeColor', () => {
  const color = jest.requireActual<typeof import('@/shared/lib/themeEngine')>(
    '@/shared/lib/themeEngine'
  ).staticColor['shade-0'];
  return {
    useThemeColor: (keys: string | string[]) =>
      typeof keys === 'string' ? color : keys.map(() => color),
  };
});
jest.mock('@/shared/lib/identity', () => ({ resolveIdentityName: () => 'Bob' }));
jest.mock('@/shared/ui/composed/Nip05Identity', () => ({ Nip05Identity: () => null }));
jest.mock('@/shared/hooks/useGuardedRouter', () => ({
  guardedRouter: { push: jest.fn(), navigate: jest.fn(), back: jest.fn() },
}));
jest.mock('@/shared/lib/popup/popups/actionMenuSheet', () => ({ actionMenuSheet: jest.fn() }));
jest.mock('@/features/send/hooks/useSendLock', () => ({
  useSendLock: () => ({ mode: 'hidden', locked: false }),
}));
jest.mock('@/shared/stores/global/settingsStore', () => ({
  useSettingsStore: (select: (state: { mockOffline: boolean }) => unknown) =>
    select({ mockOffline: false }),
}));
jest.mock('@/shared/lib/logger', () => {
  const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return {
    Log: ({ children }: { children?: ReactNode }) => children,
    useLifecycleLogger: jest.fn(),
    useQueryResultLogger: jest.fn(),
    useWhyDidRender: jest.fn(),
    useStateChangeLogger: jest.fn(),
    redactError: (error: unknown) => error,
    ...Object.fromEntries(
      ['log', 'bitchatLog', 'paymentLog', 'storeLog', 'cashuLog', 'nostrLog', 'mintLog'].map(
        (name) => [name, { ...log, child: () => log }]
      )
    ),
  };
});

// The wrapper picks the native module as it loads, on iOS and Android only.
const osBefore = Platform.OS;
Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
require('bitchat-module');
Object.defineProperty(Platform, 'OS', { value: osBefore, configurable: true });
const { useNearbyDiscovery } =
  require('@/features/nearPay/hooks/useNearbyDiscovery') as typeof import('@/features/nearPay/hooks/useNearbyDiscovery');
const { useStartNearbySend } =
  require('@/features/nearPay/hooks/useStartNearbySend') as typeof import('@/features/nearPay/hooks/useStartNearbySend');
const { useNearbyRadio, isNearbyRadioHeld, isPublicMeshHeld } =
  require('@/features/nearPay/lib/nearbyRadio') as typeof import('@/features/nearPay/lib/nearbyRadio');
const { captureNearbyDelivery } =
  require('@/features/nearPay/lib/nearbyPayments') as typeof import('@/features/nearPay/lib/nearbyPayments');
const { useBLEPeerDirectory } =
  require('@/features/bitchat/hooks/useBLEPeers') as typeof import('@/features/bitchat/hooks/useBLEPeers');
const { useNearPaySessionStore } =
  require('@/shared/stores/runtime/nearPayStore') as typeof import('@/shared/stores/runtime/nearPayStore');
const { createNearbyCapability, nearbyNoiseIdentity } =
  require('@/features/nearPay/lib/nearbyCapability') as typeof import('@/features/nearPay/lib/nearbyCapability');
const { AmountFlowContent } =
  require('@/features/send/screens/AmountFlowScreen') as typeof import('@/features/send/screens/AmountFlowScreen');
const { MintSelectFlowScreen } =
  require('@/features/mint/screens/MintSelectFlowScreen') as typeof import('@/features/mint/screens/MintSelectFlowScreen');
const { NotePickerScreen } =
  require('@/features/send/screens/NotePickerScreen') as typeof import('@/features/send/screens/NotePickerScreen');
const { useNotePickerStore } =
  require('@/shared/stores/runtime/notePickerStore') as typeof import('@/shared/stores/runtime/notePickerStore');
const { NavigationContext } = require('expo-router/react-navigation') as {
  NavigationContext: React.Context<unknown>;
};

const GRACE = 400;
const PEER = 'abcdefabcdefabcd';
const PEER_NOISE = '02'.repeat(32);
const PEER_KEY = new Uint8Array(32).fill(2);
const RECIPIENT = getPublicKey(PEER_KEY);
const CREQ = new PaymentRequest(
  [{ type: PaymentRequestTransportType.NOSTR, target: nprofileEncode({ pubkey: RECIPIENT }) }],
  'request-a',
  undefined,
  'sat',
  [MINT],
  undefined,
  false,
  { kind: 'P2PK', data: `02${RECIPIENT}`, tags: [] }
).toEncodedRequest();

const appListeners = new Set<(state: string) => void>();
const flush = (ms = 0) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
function moveApp(state: 'active' | 'inactive' | 'background') {
  Object.defineProperty(AppState, 'currentState', { value: state, configurable: true });
  act(() => appListeners.forEach((listener) => listener(state)));
}

const mounted: { unmount(): void }[] = [];
function mount(element: ReactElement) {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(element);
  });
  let open = true;
  const view = {
    unmount: () => {
      if (open) act(() => renderer.unmount());
      open = false;
    },
  };
  mounted.push(view);
  return view;
}

type Screen = { focus(): void; blur(): void; close(): void };
let top: Screen | null = null;
/** Opens a screen over the one in front, which loses focus as it would on a phone. */
function open(element: ReactElement): Screen {
  top?.blur();
  const under = top;
  let focused = true;
  const listeners = { focus: new Set<() => void>(), blur: new Set<() => void>() };
  const navigation = {
    isFocused: () => focused,
    addListener: (event: 'focus' | 'blur', fn: () => void) => {
      listeners[event].add(fn);
      return () => listeners[event].delete(fn);
    },
  };
  const move = (next: boolean) => {
    focused = next;
    act(() => listeners[next ? 'focus' : 'blur'].forEach((fn) => fn()));
  };
  const view = mount(createElement(NavigationContext.Provider, { value: navigation }, element));
  const screen: Screen = {
    focus: () => move(true),
    blur: () => move(false),
    close: () => {
      view.unmount();
      if (top !== screen) return;
      top = under;
      top?.focus();
    },
  };
  top = screen;
  return screen;
}

let pick: (peer: BLEPeer) => Promise<void> = async () => undefined;
function Owner() {
  useNearbyDiscovery();
  return null;
}
/** The nearby list: holds the radio, and starts the send as both its row and Send's do. */
function PeerList() {
  useNearbyRadio();
  const start = useStartNearbySend();
  pick = (peer) => start(peer, () => top!.close());
  return null;
}
/** Nut Drop, under the list. */
function Radar() {
  useNearbyRadio();
  return null;
}
/** Send, whose Nearby rows show what the directory still has. */
function Send() {
  const start = useStartNearbySend('sat');
  pick = (peer) => start(peer);
  return null;
}

const verify = () =>
  act(() =>
    mockListeners.get('onBLEPrivateMessage')?.forEach((listener) =>
      listener({
        id: 'cap',
        peerID: PEER,
        sender: 'bob',
        content: createNearbyCapability(PEER_KEY, PEER_NOISE, CREQ, Date.now()),
        timestamp: Date.now(),
        isOwn: false,
        profileScope: 'scope-a',
      })
    )
  );
const shown = () => useBLEPeerDirectory.getState().peers.find((peer) => peer.peerID === PEER)!;
const capture = () =>
  captureNearbyDelivery({
    manager: mockManager as unknown as Manager,
    mintUrl: MINT,
    lockPubkey: `02${RECIPIENT}`,
  });
/** The meshes native was asked for, in order. */
const meshes = () => mockNative.startBLE.mock.calls.map((args) => (args[6] ? 'wallet' : 'public'));
const amount = () => createElement(AmountFlowContent, { headerMode: 'none' });

/** Opens the amount step for a nearby person picked on `from`. */
async function pickNearby(from: 'the peer list' | 'a Send row') {
  if (from === 'the peer list') open(createElement(Radar));
  else open(createElement(Send));
  const list = open(createElement(from === 'the peer list' ? PeerList : Radar));
  await flush();
  verify();
  const peer = shown();
  // Send's rows are seen on the way back from Nut Drop, before discovery stops.
  if (from === 'a Send row') list.close();
  let screen!: Screen;
  mockOpenAmount = () => {
    screen = open(amount());
  };
  await act(async () => pick(peer));
  return screen;
}

beforeEach(async () => {
  jest.useFakeTimers({ now: 1_800_000_000_000 });
  jest.clearAllMocks();
  mockVault.clear();
  mockSend = { state: 'prepared' };
  mockEntry = { destination: 'sendEcash' };
  top = null;
  useNearPaySessionStore.setState({ active: null });
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((
    type: string,
    listener: (state: string) => void
  ) => {
    if (type === 'change') appListeners.add(listener);
    return { remove: () => appListeners.delete(listener) };
  }) as never);
  Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
  mockNative.getBLEPeers.mockImplementation(() => [
    {
      peerID: PEER,
      nickname: 'bob',
      isConnected: true,
      hasDirectLink: true,
      lastSeen: Date.now(),
      authenticatedNoiseFingerprint: nearbyNoiseIdentity(PEER_NOISE).fingerprint,
    },
  ]);
  mount(createElement(Owner));
  await flush();
});

afterEach(async () => {
  for (const view of mounted.splice(0).reverse()) view.unmount();
  await flush(1_000);
  expect(isNearbyRadioHeld()).toBe(false);
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it.each(['the peer list', 'a Send row'] as const)(
  'a nearby person picked on %s can be paid from the amount step',
  async (from) => {
    await pickNearby(from);
    await flush(GRACE * 2);

    expect(capture).not.toThrow();
    expect(capture()).toBeDefined();
  }
);

it.each(['the peer list', 'a Send row'] as const)(
  'the amount step of a person picked on %s holds the wallet mesh only, with no restart',
  async (from) => {
    const step = await pickNearby(from);
    await flush(60_000);

    expect(isNearbyRadioHeld()).toBe(true);
    expect(isPublicMeshHeld()).toBe(false);
    expect(meshes()).toEqual(['wallet']);
    expect(mockNative.stopBLE).not.toHaveBeenCalled();
    step.blur();
    await flush(GRACE);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
  }
);

it('holds nothing in the background, and takes it up again on return', async () => {
  await pickNearby('a Send row');
  await flush(GRACE * 2);
  moveApp('background');
  expect(isNearbyRadioHeld()).toBe(false);
  await flush();
  expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);

  moveApp('active');
  await flush();
  expect(meshes()).toEqual(['wallet', 'wallet']);
  verify();
  expect(capture).not.toThrow();
});

it.each(['closes', 'loses its nearby recipient'])('lets go when it %s', async (how) => {
  const step = await pickNearby('a Send row');
  await flush(GRACE * 2);
  if (how === 'closes') step.close();
  else act(() => useNearPaySessionStore.getState().clear());
  expect(isNearbyRadioHeld()).toBe(false);
  await flush(GRACE);
  expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
});

it('lets go once the journal has the payment, and takes it up again if that was never sent', async () => {
  await pickNearby('a Send row');
  await flush(GRACE * 2);
  await act(async () => capture()!('send-a'));
  expect(isNearbyRadioHeld()).toBe(false);
  await flush(GRACE);
  expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);

  mockSend = { state: 'rolled_back' };
  await flush(5_000);
  expect(isNearbyRadioHeld()).toBe(true);
  verify();
  expect(capture).not.toThrow();
});

it('stays let go when the payment was received, or when the journal could not take it', async () => {
  await pickNearby('a Send row');
  await flush(GRACE * 2);
  const bind = capture()!;
  const write = jest.spyOn(mockVault, 'set').mockImplementationOnce(() => {
    throw new Error('storage unavailable');
  });
  await act(async () => {
    await expect(bind('send-a')).rejects.toThrow('storage unavailable');
  });
  write.mockRestore();
  expect(isNearbyRadioHeld()).toBe(true);

  await act(async () => bind('send-a'));
  expect(isNearbyRadioHeld()).toBe(false);
  mockSend = { state: 'finalized' };
  await flush(5_000);
  expect(isNearbyRadioHeld()).toBe(false);
});

it('an older payment that is dropped does not touch another recipient’s hold', async () => {
  await pickNearby('a Send row');
  await flush(GRACE * 2);
  await act(async () => capture()!('send-a'));
  act(() =>
    useNearPaySessionStore
      .getState()
      .start({ ...useNearPaySessionStore.getState().active!.recipient, peerID: 'other' })
  );
  act(() => {
    const { active, setHandedOver } = useNearPaySessionStore.getState();
    setHandedOver(active!.id, true);
  });
  mockSend = { state: 'rolled_back' };
  await flush(5_000);
  expect(isNearbyRadioHeld()).toBe(false);
});

it.each(['mint', 'notes'])('the %s picker over the amount step holds it too', async (picker) => {
  await pickNearby('a Send row');
  await flush(GRACE * 2);
  useNotePickerStore
    .getState()
    .present({ notes: [1], unit: 'sat', amount: 0, onUse: () => undefined });
  const over = open(
    picker === 'mint'
      ? createElement(MintSelectFlowScreen, { flow: 'send', mintSelectorEntry: undefined })
      : createElement(NotePickerScreen)
  );
  await flush(GRACE * 2);
  expect(mockNative.stopBLE).not.toHaveBeenCalled();

  moveApp('background');
  expect(isNearbyRadioHeld()).toBe(false);
  moveApp('active');
  await flush();
  verify();
  over.close();
  await flush(GRACE * 2);
  expect(capture).not.toThrow();
  expect(meshes()).not.toContain('public');
});

it('the mint picker of a person picked on the radar keeps them payable', async () => {
  open(createElement(Radar));
  await flush();
  verify();
  const { peerID, nostrPubkeyHex, creq } = shown();
  act(() =>
    useNearPaySessionStore
      .getState()
      .start({ peerID, nostrPubkeyHex, creq, nickname: 'bob', hasDirectLink: true, lastSeen: 0 })
  );
  const picker = open(
    createElement(MintSelectFlowScreen, { flow: 'send', mintSelectorEntry: undefined })
  );
  await flush(GRACE * 2);
  expect(mockNative.stopBLE).not.toHaveBeenCalled();
  picker.close();
  expect(capture).not.toThrow();
});

it('no step holds it for anyone but a nearby person', async () => {
  useNotePickerStore
    .getState()
    .present({ notes: [1], unit: 'sat', amount: 0, onUse: () => undefined });
  const steps = () => [
    amount(),
    createElement(MintSelectFlowScreen, { flow: 'send', mintSelectorEntry: undefined }),
  ];
  for (const step of [...steps(), createElement(NotePickerScreen)]) {
    const screen = open(step);
    expect(isNearbyRadioHeld()).toBe(false);
    screen.close();
  }
  // A nearby person picked earlier, and then a step of something else.
  act(() =>
    useNearPaySessionStore
      .getState()
      .start({ peerID: PEER, nickname: 'bob', hasDirectLink: true, lastSeen: 0 }, 'route')
  );
  mockEntry = { destination: 'mintQuote' };
  for (const step of steps()) {
    const screen = open(step);
    expect(isNearbyRadioHeld()).toBe(false);
    screen.close();
  }
  await flush(GRACE);
  expect(mockNative.startBLE).not.toHaveBeenCalled();
});

it('both places a nearby person is picked start the send through the hook tested here', () => {
  for (const file of [
    'features/nearPay/screens/NearPayPeerListScreen.tsx',
    'features/send/screens/SendScreen.tsx',
  ])
    expect(readFileSync(join(__dirname, '..', file), 'utf8')).toMatch(
      /handleSelectPeer = \(peer: BLEPeer\) =>\s+startNearbySend\(peer/
    );
});
