/**
 * @jest-environment node
 *
 * Characterization of `useNearbyDiscovery`, the account's warm nearby
 * directory, against a fake BitChat native module: when Bluetooth discovery is
 * started and stopped (only while a view holds the radio, in the foreground), how a public-mesh hold changes the start, which
 * peers get a Noise handshake or a signed wallet capability, how a received
 * capability lands in the peer directory, how the nearby payment journal is
 * pumped, and what unmounting tears down. The real bitchat-module JS wrapper,
 * capability signing and peer directory run; the native module, the wallet's
 * standing request, Coco and the account hooks are replaced.
 */

/* eslint-disable @typescript-eslint/no-require-imports */

import { createElement, type ReactNode } from 'react';
import { AppState, Platform } from 'react-native';
import { act, renderHook } from '@testing-library/react-native';

type Listener = (event: unknown) => void;

const mockNativeListeners = new Map<string, Set<Listener>>();
const mockNative = {
  startBLE: jest.fn(async (..._args: unknown[]) => undefined),
  stopBLE: jest.fn(async () => undefined),
  getBLEPeers: jest.fn((): unknown[] => []),
  getBLEState: jest.fn(() => 'poweredOn'),
  startBLEPrivateChat: jest.fn(async (_peerID: string) => undefined),
  sendBLEPrivateMessage: jest.fn(async (..._args: unknown[]) => 'sent'),
  addListener: jest.fn((name: string, listener: Listener) => {
    if (!mockNativeListeners.has(name)) mockNativeListeners.set(name, new Set());
    mockNativeListeners.get(name)!.add(listener);
    return { remove: () => mockNativeListeners.get(name)!.delete(listener) };
  }),
  removeListeners: jest.fn(),
};
const mockPayments = {
  drain: jest.fn(async () => undefined),
  ingest: jest.fn(async () => true),
  release: jest.fn(),
};
const mockAppStateListeners = new Set<(state: string) => void>();
let mockScope = 'scope-a';
let mockNickname = 'alice';
let mockCocoReady = true;
let mockIdentity: Record<string, string> | null = null;
let mockKeys: { privateKey: Uint8Array } | null = null;

jest.mock('expo-router/react-navigation', () => ({
  NavigationContext: jest.requireActual('react').createContext(undefined),
}));
jest.mock('@react-native-async-storage/async-storage', () => {
  const storage = { getItem: async () => null, setItem: async () => undefined };
  return { __esModule: true, default: storage, ...storage };
});
jest.mock('expo-modules-core', () => ({ requireNativeModule: () => mockNative }));
jest.mock('@/features/bitchat/hooks/useBitchatNickname', () => ({
  useBitchatNickname: () => mockNickname,
}));
jest.mock('@/features/bitchat/lib/profileScope', () => ({
  getBitchatProfileScope: () => mockScope,
  useBitchatProfileScope: () => mockScope,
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
jest.mock('wallet/react', () => ({ useStandingPaymentRequest: () => ({ request: null }) }));
jest.mock('@/shared/stores/global/mintTestnutStore', () => ({
  useIsTestnutMint: () => () => false,
}));
jest.mock('@/shared/hooks/useNostrProfileMetadata', () => ({
  useNostrProfileMetadataMany: () => ({ metadata: {} }),
}));
jest.mock('@/shared/hooks/useWarmNip05Profiles', () => ({ useWarmNip05Profiles: jest.fn() }));
jest.mock('@/shared/lib/cashu/manager', () => ({
  CocoManager: {
    isInitialized: () => mockCocoReady,
    getInstance: () => ({
      id: 'manager',
      on: () => () => undefined,
      mint: { getAllTrustedMints: async () => [] },
      wallet: { balances: { byMint: async () => ({}) } },
    }),
  },
}));
jest.mock('@/features/nearPay/lib/nearbyPayments', () => ({
  NEARBY_PAYMENT_PREFIX: 'sovran:payment:1:',
  nearbyPayments: () => mockPayments,
}));
jest.mock('@/features/receive/lib/standingQuoteIdentityStore', () => ({
  standingQuoteIdentityStore: { get: jest.fn(), set: jest.fn(), subscribe: jest.fn() },
}));

const GRACE = 400;
const NOW = 1_800_000_000_000;
const NOSTR_PUB = 'a1'.repeat(32);
const OUR_NOISE = '01'.repeat(32);
const PEER_NOISE = '02'.repeat(32);
const PEER_KEY = new Uint8Array(32).fill(2);

// The wrapper picks the native module at load time, on iOS and Android only, so the
// platform is set before the hook and the wrapper are loaded.
const osBefore = Platform.OS;
Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
// Loaded as iOS: this environment has no PermissionsAndroid.
const bluetoothState = require('@/features/bitchat/hooks/useBluetoothState') as {
  useBluetoothState: () => { status: string };
};
Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
const mod = {
  ...(require('@/features/nearPay/hooks/useNearbyDiscovery') as {
    useNearbyDiscovery: () => void;
  }),
  ...(require('@/features/bitchat/hooks/useBitChat') as {
    useBitChat: (options: { transport: 'ble' | 'ble-dm'; peerID?: string }) => {
      isConnected: boolean;
    };
  }),
  ...(require('@/features/nearPay/lib/nearbyRadio') as typeof import('@/features/nearPay/lib/nearbyRadio')),
  ...(require('expo-router/react-navigation') as {
    NavigationContext: React.Context<unknown>;
  }),
  ...(require('@/features/bitchat/hooks/useBLEPeers') as {
    useBLEPeerDirectory: {
      getState: () => {
        peers: { peerID: string; nostrPubkeyHex?: string }[];
        session: { publicMesh: boolean } | null;
        startFailed: boolean;
      };
      subscribe: (listener: (state: { session: unknown }) => void) => () => void;
    };
  }),
  ...bluetoothState,
  ...(require('@/features/nearPay/lib/nearbyCapability') as {
    nearbyNoiseIdentity: (hex: string) => { peerID: string; fingerprint: string };
    createNearbyCapability: (
      key: Uint8Array,
      noise: string,
      creq: string | null,
      now?: number
    ) => string;
  }),
  getPublicKey: (require('nostr-tools/pure') as { getPublicKey: (key: Uint8Array) => string })
    .getPublicKey,
  renderHook,
  act,
};

afterAll(() => {
  Object.defineProperty(Platform, 'OS', { value: osBefore, configurable: true });
});

const IDENTITY = {
  version: 'sovran-bitchat-ble-v1',
  nostrPubkey: NOSTR_PUB,
  noisePrivateKeyHex: OUR_NOISE,
  signingPrivateKeyHex: '03'.repeat(32),
};

function setAppState(state: 'active' | 'background') {
  Object.defineProperty(AppState, 'currentState', { value: state, configurable: true });
}

/** Tells the app it moved to `state`, as iOS and Android do. */
function moveApp(state: 'active' | 'inactive' | 'background') {
  Object.defineProperty(AppState, 'currentState', { value: state, configurable: true });
  mod.act(() => mockAppStateListeners.forEach((listener) => listener(state)));
}

/** A screen that shows nearby people, inside a navigator this test drives. */
function openScreen(useScreen: () => void = mod.useNearbyRadio) {
  let focused = true;
  const listeners: Record<string, Set<() => void>> = { focus: new Set(), blur: new Set() };
  const navigation = {
    isFocused: () => focused,
    addListener: (event: string, fn: () => void) => {
      listeners[event]!.add(fn);
      return () => listeners[event]!.delete(fn);
    },
  };
  const move = (next: boolean) => {
    focused = next;
    mod.act(() => listeners[next ? 'focus' : 'blur']!.forEach((fn) => fn()));
  };
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(mod.NavigationContext.Provider, { value: navigation }, children);
  const view = mod.renderHook(() => useScreen(), { wrapper });
  return { ...view, blur: () => move(false), focus: () => move(true) };
}

/** A nearby view with no navigator around it; returns what closes it. */
function openView(): () => void {
  return mod.renderHook(() => mod.useNearbyRadio()).unmount;
}

const unresolved: (() => void)[] = [];
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<undefined>((res) => {
    resolve = () => res(undefined);
  });
  unresolved.push(resolve); // a failed test must not block the next one's commands
  return { promise, resolve };
}

function emit(name: string, event: unknown) {
  mod.act(() => mockNativeListeners.get(name)?.forEach((listener) => listener(event)));
}

async function flush(ms = 0) {
  await mod.act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

function peer(peerID: string, extra: Record<string, unknown> = {}) {
  return {
    peerID,
    nickname: peerID,
    isConnected: true,
    hasDirectLink: true,
    lastSeen: NOW,
    ...extra,
  };
}

function privateMessage(peerID: string, content: string, profileScope = mockScope) {
  return {
    id: `m-${content.length}`,
    peerID,
    sender: 'bob',
    content,
    timestamp: NOW,
    isOwn: false,
    profileScope,
  };
}

let releaseRadio: (() => void) | null = null;

/** Mounts the discovery owner with a nearby view open, unless told otherwise. */
async function mount({ viewOpen = true } = {}) {
  if (viewOpen) releaseRadio = openView();
  const view = mod.renderHook(() => mod.useNearbyDiscovery());
  await flush();
  return view;
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  for (const level of ['debug', 'info', 'warn', 'error', 'log'] as const) {
    jest.spyOn(console, level).mockImplementation(() => undefined);
  }
  jest.clearAllMocks();
  mockNative.startBLE.mockReset().mockResolvedValue(undefined);
  mockNative.stopBLE.mockReset().mockResolvedValue(undefined);
  mockScope = 'scope-a';
  mockNickname = 'alice';
  mockCocoReady = true;
  mockIdentity = IDENTITY;
  mockKeys = { privateKey: new Uint8Array(32).fill(1) };
  mockNative.getBLEPeers.mockReturnValue([]);
  mockAppStateListeners.clear();
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((
    _type: string,
    listener: (state: string) => void
  ) => {
    mockAppStateListeners.add(listener);
    return { remove: () => mockAppStateListeners.delete(listener) };
  }) as never);
  setAppState('active');
});

afterEach(() => {
  releaseRadio?.();
  releaseRadio = null;
  for (const resolve of unresolved.splice(0)) resolve();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('starting and stopping Bluetooth', () => {
  it('starts nothing without the account BLE identity', async () => {
    mockIdentity = null;
    await mount();

    expect(mockNative.startBLE).not.toHaveBeenCalled();
    expect(mockPayments.drain).not.toHaveBeenCalled();
  });

  it('starts wallet discovery for the profile with no request advertised natively', async () => {
    const view = await mount();

    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);
    expect(mockNative.startBLE).toHaveBeenCalledWith(
      'alice',
      'scope-a',
      OUR_NOISE,
      IDENTITY.signingPrivateKeyHex,
      `02${NOSTR_PUB}`,
      null,
      true
    );
    view.unmount();
  });

  it('waits for the foreground, and starts again when the radio powers on', async () => {
    setAppState('background');
    const view = await mount();
    expect(mockNative.startBLE).not.toHaveBeenCalled();

    setAppState('active');
    mod.act(() => mockAppStateListeners.forEach((listener) => listener('active')));
    await flush();
    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);

    emit('onBLEStateChanged', { state: 'poweredOn' });
    await flush();
    expect(mockNative.startBLE).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('starts nothing until a nearby view opens, and stops when the last one closes', async () => {
    const view = await mount({ viewOpen: false });
    await flush(30_000);
    expect(mockNative.startBLE).not.toHaveBeenCalled();
    expect(mockNative.getBLEPeers).not.toHaveBeenCalled();

    const first = openView();
    const second = openView();
    await flush();
    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);

    first();
    await flush();
    expect(mockNative.stopBLE).not.toHaveBeenCalled();

    second();
    await flush(GRACE);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    const polls = mockNative.getBLEPeers.mock.calls.length;
    await flush(30_000);
    expect(mockNative.getBLEPeers.mock.calls.length).toBe(polls);
    view.unmount();
  });

  it('stops in the background and starts again on return, with a view still open', async () => {
    mockNative.getBLEPeers.mockReturnValue([peer('ffffffffffffffff')]);
    const view = await mount();
    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);

    setAppState('background');
    mod.act(() => mockAppStateListeners.forEach((listener) => listener('inactive')));
    await flush();
    expect(mockNative.stopBLE).not.toHaveBeenCalled();
    mod.act(() => mockAppStateListeners.forEach((listener) => listener('background')));
    await flush();
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    expect(mod.useBLEPeerDirectory.getState().peers).toEqual([]);

    setAppState('active');
    mod.act(() => mockAppStateListeners.forEach((listener) => listener('active')));
    await flush();
    expect(mockNative.startBLE).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('a covered nearby screen releases the radio, after the grace period', async () => {
    const view = await mount({ viewOpen: false });
    const screen = openScreen();
    await flush();
    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);

    screen.blur();
    await flush(GRACE - 1);
    expect(mockNative.stopBLE).not.toHaveBeenCalled();
    await flush(1);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    expect(mod.useBLEPeerDirectory.getState().peers).toEqual([]);

    screen.focus();
    await flush();
    expect(mockNative.startBLE).toHaveBeenCalledTimes(2);
    screen.unmount();
    view.unmount();
  });

  it('keeps running when one nearby screen blurs and another focuses within the grace period', async () => {
    mockNative.getBLEPeers.mockReturnValue([peer('f'.repeat(16))]);
    const view = await mount({ viewOpen: false });
    const first = openScreen();
    await flush();

    first.blur();
    await flush(GRACE - 1);
    expect(mod.useBLEPeerDirectory.getState().peers).toHaveLength(1);
    const second = openScreen();
    await flush(GRACE * 5);

    expect(mockNative.stopBLE).not.toHaveBeenCalled();
    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);
    expect(mod.useBLEPeerDirectory.getState().peers).toHaveLength(1);

    // The next release gets a full grace period of its own.
    second.blur();
    await flush(GRACE - 1);
    expect(mockNative.stopBLE).not.toHaveBeenCalled();
    await flush(1);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    first.unmount();
    second.unmount();
    view.unmount();
  });

  it('rides out a brief inactive, and stops after a longer one', async () => {
    const view = await mount({ viewOpen: false });
    const screen = openScreen();
    await flush();

    moveApp('inactive');
    await flush(GRACE - 1);
    moveApp('active');
    await flush(GRACE * 5);
    expect(mockNative.stopBLE).not.toHaveBeenCalled();
    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);

    moveApp('inactive');
    await flush(GRACE);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    screen.unmount();
    view.unmount();
  });

  it('stops at once in the background, even inside the grace period', async () => {
    const view = await mount({ viewOpen: false });
    const screen = openScreen();
    await flush();

    moveApp('inactive');
    moveApp('background');
    await flush();
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    await flush(GRACE * 5);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    screen.unmount();
    view.unmount();
  });

  it('drops a restart nobody wants any more instead of queueing it behind a stop', async () => {
    const starting = deferred();
    mockNative.startBLE.mockReturnValueOnce(starting.promise);
    const view = await mount();

    moveApp('background');
    moveApp('active');
    moveApp('background');
    starting.resolve();
    await flush();

    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);

    moveApp('active');
    await flush();
    expect(mockNative.startBLE).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('stops what a failed start left and tries again, backing off to every 10 s', async () => {
    mockNative.startBLE.mockRejectedValue(new Error('bluetooth off'));
    const view = await mount();
    const failed = () => mod.useBLEPeerDirectory.getState().startFailed;
    const bluetooth = mod.renderHook(() => mod.useBluetoothState());
    expect(bluetooth.result.current.status).toBe('startFailed');
    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    expect(failed()).toBe(true);

    let attempts = 1;
    for (const seconds of [1, 2, 4, 10, 10]) {
      await flush(seconds * 1_000 - 1);
      expect(mockNative.startBLE).toHaveBeenCalledTimes(attempts);
      await flush(1);
      expect(mockNative.startBLE).toHaveBeenCalledTimes(++attempts);
    }

    mockNative.getBLEPeers.mockReturnValue([peer('f'.repeat(16))]);
    mockNative.startBLE.mockReset().mockResolvedValue(undefined);
    await flush(10_000);
    expect(failed()).toBe(false);
    expect(bluetooth.result.current.status).toBe('ready');
    bluetooth.unmount();
    expect(mod.useBLEPeerDirectory.getState().session).toEqual({ publicMesh: false });
    expect(mod.useBLEPeerDirectory.getState().peers).toHaveLength(1);
    await flush(60_000);
    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);

    // Having worked, the next failure starts again from one second.
    mockNative.startBLE.mockRejectedValueOnce(new Error('bluetooth off'));
    emit('onBLEStateChanged', { state: 'poweredOn' });
    await flush(999);
    expect(mockNative.startBLE).toHaveBeenCalledTimes(2);
    expect(mod.useBLEPeerDirectory.getState().session).toBeNull();
    await flush(1);
    expect(mockNative.startBLE).toHaveBeenCalledTimes(3);
    view.unmount();
  });

  it('a rejected stop is tried again with no view open, until one succeeds', async () => {
    const view = await mount({ viewOpen: false });
    const release = mod.holdPublicMesh();
    await flush();
    mockNative.stopBLE.mockRejectedValue(new Error('refused'));
    release();
    await flush(GRACE);

    let attempts = 1;
    for (const seconds of [1, 2, 4, 10, 10]) {
      await flush(seconds * 1_000 - 1);
      expect(mockNative.stopBLE).toHaveBeenCalledTimes(attempts);
      await flush(1);
      expect(mockNative.stopBLE).toHaveBeenCalledTimes(++attempts);
    }
    mockNative.stopBLE.mockReset().mockResolvedValue(undefined);
    await flush(10_000);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    await flush(600_000);
    moveApp('background');
    moveApp('active');
    await flush();
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it.each(['the clock', 'the background', 'a hold'])(
    'a stop that keeps failing is tried every minute in the foreground, or at once by %s',
    async (how) => {
      const view = await mount();
      mockNative.stopBLE.mockRejectedValue(new Error('refused'));
      releaseRadio!();
      await flush(GRACE + 57_000);
      expect(mockNative.stopBLE).toHaveBeenCalledTimes(9);
      const timers = jest.getTimerCount();
      for (let tries = 9; tries < 12; tries += 1) {
        await flush(59_999);
        expect(mockNative.stopBLE).toHaveBeenCalledTimes(tries);
        await flush(1);
        expect(mockNative.stopBLE).toHaveBeenCalledTimes(tries + 1);
        expect(jest.getTimerCount()).toBe(timers);
      }

      mockNative.stopBLE.mockReset().mockResolvedValue(undefined);
      if (how === 'the clock') await flush(60_000);
      else if (how === 'the background') moveApp('background');
      else releaseRadio = openView();
      await flush();
      expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
      expect(mockNative.startBLE).toHaveBeenCalledTimes(how === 'a hold' ? 2 : 1);
      releaseRadio!();
      await flush(600_000);
      expect(mockNative.stopBLE).toHaveBeenCalledTimes(how === 'a hold' ? 2 : 1);
      view.unmount();
    }
  );

  it('a stop that keeps failing is not tried every minute in the background', async () => {
    const view = await mount();
    mockNative.stopBLE.mockRejectedValue(new Error('refused'));
    releaseRadio!();
    await flush(GRACE + 57_000);
    moveApp('background');
    const timers = jest.getTimerCount();
    await flush(57_000);
    // The background's own series, and then nothing until the app is back.
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(18);
    expect(jest.getTimerCount()).toBe(timers);
    await flush(600_000);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(18);

    moveApp('active');
    await flush();
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(19);
    mockNative.stopBLE.mockReset().mockResolvedValue(undefined);
    await flush(1_000);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('a view opened over a failed stop starts nothing, and says so, until a stop succeeds', async () => {
    const view = await mount();
    mockNative.stopBLE.mockRejectedValue(new Error('refused'));
    moveApp('background');
    await flush();
    moveApp('active');
    await flush(8_000);
    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);
    expect(mod.useBLEPeerDirectory.getState().session).toBeNull();
    expect(mod.useBLEPeerDirectory.getState().startFailed).toBe(true);

    mockNative.stopBLE.mockReset().mockResolvedValue(undefined);
    await flush(10_000);
    expect(mockNative.startBLE).toHaveBeenCalledTimes(2);
    expect(mod.useBLEPeerDirectory.getState().session).toEqual({ publicMesh: false });
    expect(mod.useBLEPeerDirectory.getState().startFailed).toBe(false);
    view.unmount();
  });

  it('an unmounted owner still owes its stop, and the next one starts nothing before it', async () => {
    const view = await mount();
    mockNative.stopBLE.mockRejectedValue(new Error('refused'));
    view.unmount();
    await flush(500);
    const next = mod.renderHook(() => mod.useNearbyDiscovery());
    await flush(400);
    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);

    mockNative.stopBLE.mockReset().mockResolvedValue(undefined);
    await flush(100);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    expect(mockNative.startBLE).toHaveBeenCalledTimes(2);
    next.unmount();
  });

  it('an owner unmounted while its start is pending tries nothing again when that start fails', async () => {
    let fail!: (error: Error) => void;
    mockNative.startBLE.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    const view = await mount();
    view.unmount();
    await flush();

    // The stop waits its turn behind the start, so the owner's stop is still owed here.
    fail(new Error('bluetooth off'));
    await flush(60_000);

    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    expect(mockNativeListeners.get('onBLEStateChanged')?.size ?? 0).toBe(0);
    expect(mod.useBLEPeerDirectory.getState().startFailed).toBe(false);
  });

  it('a stop whose clean-up throws still lets Bluetooth start again', async () => {
    const view = await mount();
    // The stop listens for app state while it is owed; taking that listener
    // away fails and leaves it registered.
    jest.mocked(AppState.addEventListener).mockImplementationOnce(((
      _type: string,
      listener: (state: string) => void
    ) => {
      mockAppStateListeners.add(listener);
      return {
        remove: () => {
          throw new Error('listener already gone');
        },
      };
    }) as never);
    releaseRadio!();
    releaseRadio = null;
    await flush(GRACE);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);

    releaseRadio = openView();
    await flush();
    expect(mockNative.startBLE).toHaveBeenCalledTimes(2);
    expect(mod.useBLEPeerDirectory.getState().session).toEqual({ publicMesh: false });

    // The finished stop's listener must not stop the mesh started since.
    moveApp('inactive');
    moveApp('active');
    await flush();
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    expect(mod.useBLEPeerDirectory.getState().session).toEqual({ publicMesh: false });
    view.unmount();
  });

  it('a stop that native never answers is tried again after its deadline', async () => {
    const view = await mount();
    const stopping = deferred();
    mockNative.stopBLE.mockReturnValueOnce(stopping.promise);
    moveApp('background');
    await flush(14_999);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    await flush(1_001);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(2);

    // Answered after all: it may have stopped the mesh started since, so both start over.
    moveApp('active');
    await flush();
    expect(mod.useBLEPeerDirectory.getState().session).toEqual({ publicMesh: false });
    const restarting = deferred();
    mockNative.startBLE.mockReturnValueOnce(restarting.promise);
    stopping.resolve();
    await flush();
    expect(mod.useBLEPeerDirectory.getState().session).toBeNull();
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(3);
    expect(mockNative.startBLE).toHaveBeenCalledTimes(3);
    restarting.resolve();
    await flush();
    expect(mod.useBLEPeerDirectory.getState().session).toEqual({ publicMesh: false });
    view.unmount();
  });

  it('a start answered while its own stop is pending is stopped again: that stop may have run first', async () => {
    const starting = deferred();
    const stopping = deferred();
    mockNative.startBLE.mockReturnValueOnce(starting.promise);
    const view = await mount();
    releaseRadio!();
    mockNative.stopBLE.mockReturnValueOnce(stopping.promise);
    await flush(15_000);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);

    starting.resolve();
    await flush();
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    stopping.resolve();
    await flush();
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('answered commands leave no deadline running', async () => {
    const view = await mount({ viewOpen: false });
    const idle = jest.getTimerCount();
    const close = openView();
    await flush();
    close();
    await flush(GRACE);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(idle);
    view.unmount();
  });

  it('a start that native answers after its deadline is stopped, with no view open', async () => {
    const starting = deferred();
    mockNative.startBLE.mockReturnValueOnce(starting.promise);
    const view = await mount();
    await flush(15_000);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    expect(mod.useBLEPeerDirectory.getState().startFailed).toBe(true);
    releaseRadio!();
    await flush(60_000);
    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);

    starting.resolve();
    await flush();
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(2);
    expect(mod.useBLEPeerDirectory.getState().session).toBeNull();
    view.unmount();
  });

  it.each(['closing the view', 'the background', 'an unmount'])(
    'stops trying at once on %s',
    async (how) => {
      mockNative.startBLE.mockRejectedValueOnce(new Error('bluetooth off'));
      const view = await mount();
      const timers = jest.getTimerCount();

      if (how === 'closing the view') releaseRadio!();
      else if (how === 'the background') moveApp('background');
      else view.unmount();
      // Closing swaps the retry for the grace period; the others leave neither.
      if (how === 'closing the view') expect(jest.getTimerCount()).toBe(timers);
      else expect(jest.getTimerCount()).toBeLessThan(timers);
      await flush(60_000);

      expect(mockNative.startBLE).toHaveBeenCalledTimes(1);
      expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
      expect(mod.useBLEPeerDirectory.getState().startFailed).toBe(false);
      view.unmount();
    }
  );

  it('does not try again in the grace period', async () => {
    mockNative.startBLE.mockRejectedValueOnce(new Error('bluetooth off'));
    const view = await mount();
    await flush(700);

    releaseRadio!();
    await flush(GRACE - 1);
    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('tries again at once when Bluetooth powers on, and for a view that comes back', async () => {
    mockNative.startBLE.mockRejectedValueOnce(new Error('bluetooth off'));
    const view = await mount();
    emit('onBLEStateChanged', { state: 'poweredOn' });
    await flush();
    expect(mockNative.startBLE).toHaveBeenCalledTimes(2);
    await flush(60_000);
    expect(mockNative.startBLE).toHaveBeenCalledTimes(2);

    moveApp('background');
    await flush();
    mockNative.startBLE.mockRejectedValueOnce(new Error('bluetooth off'));
    mockNative.stopBLE.mockRejectedValueOnce(new Error('not running'));
    moveApp('active');
    await flush();
    expect(mockNative.startBLE).toHaveBeenCalledTimes(3);
    moveApp('background');
    moveApp('active');
    await flush();
    expect(mockNative.startBLE).toHaveBeenCalledTimes(4);
    view.unmount();
  });

  it('a power-on that arrives with a failing start does not skip the back-off', async () => {
    mockNative.startBLE.mockImplementation(async () => {
      mockNativeListeners.get('onBLEStateChanged')?.forEach((fn) => fn({ state: 'poweredOn' }));
      throw new Error('start failed');
    });
    const view = await mount();
    await flush(999);
    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('a switch to the wallet mesh that failed does not leave the public one running', async () => {
    const view = await mount();
    const release = mod.holdPublicMesh();
    await flush();
    mockNative.startBLE.mockRejectedValueOnce(new Error('permission revoked'));
    release();
    await flush();

    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    expect(mod.useBLEPeerDirectory.getState().startFailed).toBe(true);
    await flush(1_000);
    expect(mockNative.startBLE.mock.calls.map((args) => args[6])).toEqual([
      true,
      false,
      true,
      true,
    ]);
    expect(mod.useBLEPeerDirectory.getState().startFailed).toBe(false);
    view.unmount();
  });

  it('shows and sends nothing when a start resolves after the app went to the background', async () => {
    const fingerprint = mod.nearbyNoiseIdentity(PEER_NOISE).fingerprint;
    mockNative.getBLEPeers.mockReturnValue([
      peer('abcdefabcdefabcd', { authenticatedNoiseFingerprint: fingerprint }),
      peer('f'.repeat(16)),
    ]);
    const starting = deferred();
    mockNative.startBLE.mockReturnValueOnce(starting.promise);
    const view = await mount();

    moveApp('background');
    starting.resolve();
    await flush();
    emit('onBLEPeerUpdate', { type: 'list', peers: [] });
    emit(
      'onBLEPrivateMessage',
      privateMessage(
        'abcdefabcdefabcd',
        mod.createNearbyCapability(PEER_KEY, PEER_NOISE, null, NOW)
      )
    );
    await flush(30_000);

    expect(mod.useBLEPeerDirectory.getState().peers).toEqual([]);
    expect(mockNative.sendBLEPrivateMessage).not.toHaveBeenCalled();
    expect(mockNative.startBLEPrivateChat).not.toHaveBeenCalled();
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    // Only the DM pump listens while stopped; peer and state events reach nobody.
    const listening = [...mockNativeListeners].filter(([, set]) => set.size > 0).map(([n]) => n);
    expect(listening).toEqual(['onBLEPrivateMessage']);
    expect(mockNativeListeners.get('onBLEPrivateMessage')!.size).toBe(1);
    view.unmount();
  });

  it('shows and polls nothing before the native mesh has started', async () => {
    mockNative.getBLEPeers.mockReturnValue([peer('f'.repeat(16))]);
    const starting = deferred();
    mockNative.startBLE.mockReturnValueOnce(starting.promise);
    const view = await mount();

    await flush(10_000);
    expect(mod.useBLEPeerDirectory.getState().peers).toEqual([]);

    starting.resolve();
    await flush();
    expect(mod.useBLEPeerDirectory.getState().peers).toHaveLength(1);
    view.unmount();
  });

  it('begins from nothing after a stop: no remembered request, handshake or send', async () => {
    const fingerprint = mod.nearbyNoiseIdentity(PEER_NOISE).fingerprint;
    const payer = 'abcdefabcdefabcd';
    const stranger = 'f'.repeat(16);
    mockNative.getBLEPeers.mockReturnValue([
      peer(payer, { authenticatedNoiseFingerprint: fingerprint }),
      peer(stranger),
    ]);
    const view = await mount();
    emit(
      'onBLEPrivateMessage',
      privateMessage(payer, mod.createNearbyCapability(PEER_KEY, PEER_NOISE, null, NOW))
    );
    const directory = () => mod.useBLEPeerDirectory.getState().peers;
    expect(directory()[0]!.nostrPubkeyHex).toBe(mod.getPublicKey(PEER_KEY));
    expect(mockNative.startBLEPrivateChat).toHaveBeenCalledTimes(1);
    expect(mockNative.sendBLEPrivateMessage).toHaveBeenCalledTimes(1);

    moveApp('background');
    await flush();
    expect(directory()).toEqual([]);
    moveApp('active');
    await flush();

    expect(directory()).toHaveLength(2);
    expect(directory()[0]!.nostrPubkeyHex).toBeUndefined();
    expect(mockNative.startBLEPrivateChat).toHaveBeenCalledTimes(2);
    expect(mockNative.sendBLEPrivateMessage).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('stops Bluetooth, clears the directory and stops polling on unmount', async () => {
    mockNative.getBLEPeers.mockReturnValue([peer('ffffffffffffffff')]);
    const view = await mount();
    expect(mod.useBLEPeerDirectory.getState().peers).toHaveLength(1);

    view.unmount();
    await flush();
    const polls = mockNative.getBLEPeers.mock.calls.length;
    await flush(30_000);

    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    expect(mod.useBLEPeerDirectory.getState().peers).toEqual([]);
    expect(mockNative.getBLEPeers.mock.calls.length).toBe(polls);
    expect(mockPayments.drain).toHaveBeenCalledTimes(1);
  });

  it('stops before starting again when the profile changes', async () => {
    const view = await mount();
    mockScope = 'scope-b';

    view.rerender({});
    await flush();

    const order = [
      ...mockNative.startBLE.mock.invocationCallOrder.map((at, i) => ({
        at,
        what: `start ${String(mockNative.startBLE.mock.calls[i]![1])}`,
      })),
      ...mockNative.stopBLE.mock.invocationCallOrder.map((at) => ({ at, what: 'stop' })),
    ]
      .sort((a, b) => a.at - b.at)
      .map((entry) => entry.what);
    expect(order).toEqual(['start scope-a', 'stop', 'start scope-b']);
    view.unmount();
  });

  it('restarts without wallet discovery while the public mesh is held, and with it after', async () => {
    const view = await mount();

    const release = mod.holdPublicMesh();
    await flush();
    expect(mockNative.startBLE.mock.calls.at(-1)!.at(-1)).toBe(false);

    release();
    await flush();
    expect(mockNative.startBLE.mock.calls.at(-1)!.at(-1)).toBe(true);
    expect(mockNative.startBLE).toHaveBeenCalledTimes(3);
    view.unmount();
  });

  it('starts nothing when a hold is taken after discovery stopped', async () => {
    const view = await mount();
    view.unmount();
    await flush();
    mockNative.startBLE.mockClear();

    const release = mod.holdPublicMesh();
    release();
    await flush();

    expect(mockNative.startBLE).not.toHaveBeenCalled();
  });
});

describe('a Bluetooth chat', () => {
  const PEER = 'f'.repeat(16);
  const openChat = (transport: 'ble' | 'ble-dm' = 'ble-dm') => {
    let chat = { isConnected: false };
    const screen = openScreen(() => {
      chat = mod.useBitChat({ transport, peerID: transport === 'ble-dm' ? PEER : undefined });
    });
    return { ...screen, isConnected: () => chat.isConnected };
  };

  it('starts Bluetooth once, in public mode, through the discovery owner', async () => {
    const view = await mount({ viewOpen: false });
    const chat = openChat();
    await flush();

    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);
    expect(mockNative.startBLE).toHaveBeenCalledWith(
      'alice',
      'scope-a',
      OUR_NOISE,
      IDENTITY.signingPrivateKeyHex,
      `02${NOSTR_PUB}`,
      null,
      false
    );
    expect(mockNative.startBLEPrivateChat.mock.calls).toEqual([[PEER]]);
    expect(chat.isConnected()).toBe(true);
    chat.unmount();
    view.unmount();
  });

  it('without the discovery owner starts nothing', async () => {
    const chat = openChat('ble');
    await flush();

    expect(mockNative.startBLE).not.toHaveBeenCalled();
    expect(chat.isConnected()).toBe(false);
    chat.unmount();
  });

  it.each(['ble', 'ble-dm'] as const)(
    'a mounted %s chat whose nickname changes in the background starts nothing',
    async (transport) => {
      const view = await mount({ viewOpen: false });
      const chat = openChat(transport);
      await flush();
      moveApp('background');
      await flush();
      expect(chat.isConnected()).toBe(false);
      mockNative.startBLE.mockClear();
      mockNative.startBLEPrivateChat.mockClear();

      mockNickname = 'bob';
      view.rerender({});
      chat.rerender({});
      await flush(30_000);

      expect(mockNative.startBLE).not.toHaveBeenCalled();
      expect(mockNative.startBLEPrivateChat).not.toHaveBeenCalled();

      moveApp('active');
      await flush();
      expect(mockNative.startBLE.mock.calls.map((args) => args[0])).toEqual(['bob']);
      expect(chat.isConnected()).toBe(true);
      chat.unmount();
      view.unmount();
    }
  );

  it('opens its handshake only once the public mesh is up, and not after it was covered', async () => {
    const view = await mount({ viewOpen: false });
    const wallet = openScreen();
    await flush();
    const starting = deferred();
    mockNative.startBLE.mockReturnValueOnce(starting.promise);
    const chat = openChat();
    wallet.blur();
    await flush();
    // Running for the wallet, restarting for the chat: not the chat's mesh yet.
    expect(mockNative.startBLE.mock.calls.map((args) => args[6])).toEqual([true, false]);
    expect(mockNative.startBLEPrivateChat).not.toHaveBeenCalled();
    expect(chat.isConnected()).toBe(false);

    chat.blur();
    starting.resolve();
    await flush();
    expect(mockNative.startBLEPrivateChat).not.toHaveBeenCalled();

    chat.focus();
    await flush();
    expect(mockNative.startBLEPrivateChat.mock.calls).toEqual([[PEER]]);
    chat.unmount();
    wallet.unmount();
    view.unmount();
  });

  it('closing over a wallet view leaves the public mesh at once, with one restart', async () => {
    const fingerprint = mod.nearbyNoiseIdentity(PEER_NOISE).fingerprint;
    const view = await mount({ viewOpen: false });
    const chat = openChat();
    await flush();
    mockNative.getBLEPeers.mockReturnValue([
      peer('abcdefabcdefabcd', { authenticatedNoiseFingerprint: fingerprint }),
    ]);

    const restarting = deferred();
    mockNative.startBLE.mockReturnValueOnce(restarting.promise);
    chat.unmount();
    const wallet = openScreen();
    emit('onBLEPeerUpdate', { type: 'list', peers: [] });
    await flush();
    // Not known to have left the public mesh: a stock client must get no wallet message.
    expect(mockNative.startBLE.mock.calls.map((args) => args[6])).toEqual([false, true]);
    expect(mockNative.sendBLEPrivateMessage).not.toHaveBeenCalled();

    restarting.resolve();
    await flush();
    expect(mockNative.startBLE.mock.calls.map((args) => args[6])).toEqual([false, true]);
    expect(mockNative.stopBLE).not.toHaveBeenCalled();
    expect(mockNative.sendBLEPrivateMessage).toHaveBeenCalledTimes(1);
    wallet.unmount();
    view.unmount();
  });

  it('opening over a wallet view forgets verified wallets with the mesh they were verified on', async () => {
    const payer = 'abcdefabcdefabcd';
    const fingerprint = mod.nearbyNoiseIdentity(PEER_NOISE).fingerprint;
    const view = await mount({ viewOpen: false });
    const wallet = openScreen();
    await flush();
    mockNative.getBLEPeers.mockReturnValue([
      peer(payer, { authenticatedNoiseFingerprint: fingerprint }),
    ]);
    emit(
      'onBLEPrivateMessage',
      privateMessage(payer, mod.createNearbyCapability(PEER_KEY, PEER_NOISE, null, NOW))
    );
    expect(mockNative.sendBLEPrivateMessage).toHaveBeenCalledTimes(1);

    const chat = openChat('ble');
    wallet.blur();
    await flush();

    expect(mockNative.startBLE.mock.calls.map((args) => args[6])).toEqual([true, false]);
    expect(mod.useBLEPeerDirectory.getState().peers[0]!.nostrPubkeyHex).toBeUndefined();
    expect(mockNative.sendBLEPrivateMessage).toHaveBeenCalledTimes(1);
    chat.unmount();
    wallet.unmount();
    view.unmount();
  });

  it('sends a remembered peer id nothing once it is another device or its capability expired', async () => {
    const payer = 'abcdefabcdefabcd';
    const fingerprint = mod.nearbyNoiseIdentity(PEER_NOISE).fingerprint;
    const other = mod.nearbyNoiseIdentity('04'.repeat(32)).fingerprint;
    const capability = () =>
      privateMessage(payer, mod.createNearbyCapability(PEER_KEY, PEER_NOISE, null, Date.now()));
    const show = (authenticatedNoiseFingerprint?: string) => {
      mockNative.getBLEPeers.mockReturnValue([peer(payer, { authenticatedNoiseFingerprint })]);
      emit('onBLEPeerUpdate', { type: 'list', peers: [] });
    };
    const shown = () => mod.useBLEPeerDirectory.getState().peers[0]!.nostrPubkeyHex;
    const view = await mount({ viewOpen: false });
    const chat = openChat('ble');
    await flush();
    // Verified on this very mesh: the gate, not the clearing, is what is tested.
    show(fingerprint);
    emit('onBLEPrivateMessage', capability());
    expect(shown()).toBe(mod.getPublicKey(PEER_KEY));
    expect(mockNative.sendBLEPrivateMessage).toHaveBeenCalledTimes(1);

    show(other);
    expect(shown()).toBeUndefined();
    expect(mockNative.sendBLEPrivateMessage).toHaveBeenCalledTimes(1);
    show(undefined);
    expect(mockNative.startBLEPrivateChat).not.toHaveBeenCalled();

    show(fingerprint);
    await flush(120_000);
    const sent = mockNative.sendBLEPrivateMessage.mock.calls.length;
    await flush(30_000);
    expect(shown()).toBeUndefined();
    expect(mockNative.sendBLEPrivateMessage).toHaveBeenCalledTimes(sent);
    chat.unmount();
    view.unmount();
  });

  it('sends a device that kept a verified peer id across the switch nothing', async () => {
    const payer = 'abcdefabcdefabcd';
    const view = await mount({ viewOpen: false });
    const wallet = openScreen();
    await flush();
    mockNative.getBLEPeers.mockReturnValue([
      peer(payer, {
        authenticatedNoiseFingerprint: mod.nearbyNoiseIdentity(PEER_NOISE).fingerprint,
      }),
    ]);
    emit(
      'onBLEPrivateMessage',
      privateMessage(payer, mod.createNearbyCapability(PEER_KEY, PEER_NOISE, null, NOW))
    );
    mockNative.sendBLEPrivateMessage.mockClear();

    mockNative.getBLEPeers.mockReturnValue([
      peer(payer, {
        authenticatedNoiseFingerprint: mod.nearbyNoiseIdentity('04'.repeat(32)).fingerprint,
      }),
    ]);
    const chat = openChat('ble');
    wallet.blur();
    await flush(30_000);

    expect(mod.useBLEPeerDirectory.getState().peers[0]!.nostrPubkeyHex).toBeUndefined();
    expect(mockNative.sendBLEPrivateMessage).not.toHaveBeenCalled();
    chat.unmount();
    wallet.unmount();
    view.unmount();
  });

  it('one that closed while another start was pending never joins the public mesh', async () => {
    const view = await mount({ viewOpen: false });
    const starting = deferred();
    mockNative.startBLE.mockReturnValueOnce(starting.promise);
    const wallet = openScreen();
    await flush();

    const chat = openChat('ble');
    await flush();
    chat.unmount();
    await flush(GRACE / 2);
    starting.resolve();
    await flush(GRACE * 5);

    expect(mockNative.startBLE.mock.calls.map((args) => args[6])).toEqual([true]);
    expect(mockNative.stopBLE).not.toHaveBeenCalled();
    wallet.unmount();
    view.unmount();
  });

  it.each(['nothing', 'a wallet view'])(
    'one that closed over %s while its own start was pending is stopped as it comes up, unused',
    async (under) => {
      const fingerprint = mod.nearbyNoiseIdentity(PEER_NOISE).fingerprint;
      const view = await mount({ viewOpen: under === 'a wallet view' });
      mockNative.sendBLEPrivateMessage.mockClear();
      const sessions: unknown[] = [];
      const watching = mod.useBLEPeerDirectory.subscribe(({ session }) => sessions.push(session));
      const starting = deferred();
      const stopping = deferred();
      mockNative.startBLE.mockReturnValueOnce(starting.promise);
      mockNative.stopBLE.mockReturnValueOnce(stopping.promise);
      const chat = openChat();
      await flush();
      expect(mockNative.startBLE.mock.calls.at(-1)![6]).toBe(false);

      chat.unmount();
      mockNative.getBLEPeers.mockReturnValue([
        peer('abcdefabcdefabcd', { authenticatedNoiseFingerprint: fingerprint }),
        peer('f'.repeat(16)),
      ]);
      starting.resolve();
      await flush();
      // No grace: the stop is the next native command.
      expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
      emit('onBLEPeerUpdate', { type: 'list', peers: [] });
      emit(
        'onBLEPrivateMessage',
        privateMessage(
          'abcdefabcdefabcd',
          mod.createNearbyCapability(PEER_KEY, PEER_NOISE, null, NOW)
        )
      );
      await flush(9_000);

      // The session was never anyone's.
      expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
      expect(mockNative.stopBLE.mock.invocationCallOrder[0]).toBeGreaterThan(
        mockNative.startBLE.mock.invocationCallOrder.at(-1)!
      );
      expect(sessions.filter(Boolean)).toEqual([]);
      expect(mod.useBLEPeerDirectory.getState().peers).toEqual([]);
      expect(mockNative.sendBLEPrivateMessage).not.toHaveBeenCalled();
      expect(mockNative.startBLEPrivateChat).not.toHaveBeenCalled();

      const starts = mockNative.startBLE.mock.calls.length;
      stopping.resolve();
      await flush();
      watching();
      expect(mockNative.startBLE.mock.calls.slice(starts).map((args) => args[6])).toEqual(
        under === 'a wallet view' ? [true] : []
      );
      view.unmount();
    }
  );

  it('one still open keeps its pending start when a wallet view opens too', async () => {
    const view = await mount({ viewOpen: false });
    const starting = deferred();
    mockNative.startBLE.mockReturnValueOnce(starting.promise);
    const chat = openChat('ble');
    await flush();
    const closeWallet = openView();
    starting.resolve();
    await flush();
    expect(mockNative.stopBLE).not.toHaveBeenCalled();
    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);
    expect(chat.isConnected()).toBe(true);
    closeWallet();
    chat.unmount();
    view.unmount();
  });

  it('one that closed long before its start ended is still stopped as it comes up', async () => {
    const view = await mount({ viewOpen: false });
    const starting = deferred();
    mockNative.startBLE.mockReturnValueOnce(starting.promise);
    const chat = openChat('ble');
    await flush();
    chat.unmount();
    await flush(GRACE * 2);
    expect(mockNative.stopBLE).not.toHaveBeenCalled();

    starting.resolve();
    await flush();
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('one opened and closed in the same tick never joins the public mesh', async () => {
    const view = await mount();

    mod.holdPublicMesh()();
    await flush(GRACE);

    expect(mockNative.startBLE.mock.calls.map((args) => args[6])).not.toContain(false);
    expect(mockNative.startBLE.mock.calls.at(-1)![6]).toBe(true);
    view.unmount();
  });

  it('a start held back until the last view closed is not issued in the grace period', async () => {
    const view = await mount({ viewOpen: false });
    const stopping = deferred();
    mockNative.stopBLE.mockReturnValueOnce(stopping.promise);
    const first = openChat('ble');
    await flush();
    first.unmount();
    await flush(GRACE);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);

    const second = openChat('ble');
    await flush();
    second.unmount();
    stopping.resolve();
    await flush(GRACE * 5);

    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('leaving it for nothing stops once and never restarts the wallet mesh', async () => {
    const view = await mount({ viewOpen: false });
    const chat = openChat();
    await flush();

    chat.unmount();
    await flush(GRACE);

    expect(mockNative.startBLE).toHaveBeenCalledTimes(1);
    expect(mockNative.stopBLE).toHaveBeenCalledTimes(1);
    view.unmount();
  });
});

describe('peers and wallet capabilities', () => {
  it('opens a Noise handshake only toward a higher peer ID, at most every 15 s', async () => {
    const ours = mod.nearbyNoiseIdentity(OUR_NOISE).peerID;
    const higher = 'f'.repeat(16);
    const lower = '0'.repeat(16);
    expect(ours < higher && ours > lower).toBe(true);
    mockNative.getBLEPeers.mockReturnValue([peer(higher), peer(lower)]);
    const view = await mount();

    expect(mockNative.startBLEPrivateChat.mock.calls).toEqual([[higher]]);
    await flush(12_000);
    expect(mockNative.startBLEPrivateChat).toHaveBeenCalledTimes(1);
    await flush(6_000);
    expect(mockNative.startBLEPrivateChat).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('sends an authenticated peer a signed capability, then not again for 30 s', async () => {
    const fingerprint = mod.nearbyNoiseIdentity(PEER_NOISE).fingerprint;
    mockNative.getBLEPeers.mockReturnValue([
      peer('abcdefabcdefabcd', { authenticatedNoiseFingerprint: fingerprint }),
    ]);
    const view = await mount();

    expect(mockNative.sendBLEPrivateMessage).toHaveBeenCalledTimes(1);
    const [peerID, content, nickname] = mockNative.sendBLEPrivateMessage.mock.calls[0]!;
    expect(peerID).toBe('abcdefabcdefabcd');
    expect(String(content).startsWith('sovran:nearby:1:')).toBe(true);
    expect(nickname).toBe('alice');

    await flush(27_000);
    expect(mockNative.sendBLEPrivateMessage).toHaveBeenCalledTimes(1);
    await flush(3_000);
    expect(mockNative.sendBLEPrivateMessage).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('sends no capability without the account keys', async () => {
    mockKeys = null;
    const fingerprint = mod.nearbyNoiseIdentity(PEER_NOISE).fingerprint;
    mockNative.getBLEPeers.mockReturnValue([
      peer('abcdefabcdefabcd', { authenticatedNoiseFingerprint: fingerprint }),
    ]);
    const view = await mount();

    expect(mockNative.sendBLEPrivateMessage).not.toHaveBeenCalled();
    view.unmount();
  });

  it('puts a peer’s verified Nostr identity in the directory, and drops a native favorite', async () => {
    const fingerprint = mod.nearbyNoiseIdentity(PEER_NOISE).fingerprint;
    mockNative.getBLEPeers.mockReturnValue([
      peer('abcdefabcdefabcd', {
        authenticatedNoiseFingerprint: fingerprint,
        nostrPubkeyHex: 'ee'.repeat(32),
      }),
    ]);
    const view = await mount();
    expect(mod.useBLEPeerDirectory.getState().peers[0]!.nostrPubkeyHex).toBeUndefined();

    emit(
      'onBLEPrivateMessage',
      privateMessage(
        'abcdefabcdefabcd',
        mod.createNearbyCapability(PEER_KEY, PEER_NOISE, null, NOW)
      )
    );

    expect(mod.useBLEPeerDirectory.getState().peers[0]!.nostrPubkeyHex).toBe(
      mod.getPublicKey(PEER_KEY)
    );
    view.unmount();
  });

  it('answers for a verified wallet only while it is one, on the wallet mesh', async () => {
    const payer = 'abcdefabcdefabcd';
    const key = mod.getPublicKey(PEER_KEY);
    const show = (noise: string) =>
      mockNative.getBLEPeers.mockReturnValue([
        peer(payer, { authenticatedNoiseFingerprint: mod.nearbyNoiseIdentity(noise).fingerprint }),
      ]);
    const verify = () =>
      emit(
        'onBLEPrivateMessage',
        privateMessage(payer, mod.createNearbyCapability(PEER_KEY, PEER_NOISE, null, Date.now()))
      );
    const isWallet = (peerID = payer, pubkey = key) => mod.isVerifiedWalletNearby(peerID, pubkey);
    show(PEER_NOISE);
    expect(isWallet()).toBe(false);
    const view = await mount();
    expect(isWallet()).toBe(false);
    verify();
    expect(isWallet()).toBe(true);
    expect(isWallet('f'.repeat(16))).toBe(false);
    expect(isWallet(payer, 'ee'.repeat(32))).toBe(false);

    // Another handshake under the same peer id, before the directory has seen it.
    show('04'.repeat(32));
    expect(isWallet()).toBe(false);
    show(PEER_NOISE);
    expect(isWallet()).toBe(true);

    // A public chat opens, and is verified there too: still not the wallet mesh.
    const release = mod.holdPublicMesh();
    expect(isWallet()).toBe(false);
    await flush();
    verify();
    expect(mod.useBLEPeerDirectory.getState().peers[0]!.nostrPubkeyHex).toBe(key);
    expect(isWallet()).toBe(false);

    release();
    await flush();
    verify();
    expect(isWallet()).toBe(true);
    moveApp('background');
    expect(isWallet()).toBe(false);
    moveApp('active');
    await flush();
    verify();
    expect(isWallet()).toBe(true);
    // The grace period keeps the mesh up, but nothing more is sent on it.
    releaseRadio!();
    expect(isWallet()).toBe(false);
    releaseRadio = openView();
    expect(isWallet()).toBe(true);
    view.unmount();
    expect(isWallet()).toBe(false);
  });

  it('ignores a capability delivered for another profile', async () => {
    const fingerprint = mod.nearbyNoiseIdentity(PEER_NOISE).fingerprint;
    mockNative.getBLEPeers.mockReturnValue([
      peer('abcdefabcdefabcd', { authenticatedNoiseFingerprint: fingerprint }),
    ]);
    const view = await mount();

    emit(
      'onBLEPrivateMessage',
      privateMessage(
        'abcdefabcdefabcd',
        mod.createNearbyCapability(PEER_KEY, PEER_NOISE, null, NOW),
        'scope-other'
      )
    );

    expect(mod.useBLEPeerDirectory.getState().peers[0]!.nostrPubkeyHex).toBeUndefined();
    view.unmount();
  });

  it('sends wallet messages to no unverified peer while the public mesh is held', async () => {
    const release = mod.holdPublicMesh();
    const fingerprint = mod.nearbyNoiseIdentity(PEER_NOISE).fingerprint;
    mockNative.getBLEPeers.mockReturnValue([
      peer('abcdefabcdefabcd', { authenticatedNoiseFingerprint: fingerprint }),
      peer('f'.repeat(16)),
    ]);
    const view = await mount();

    expect(mockNative.sendBLEPrivateMessage).not.toHaveBeenCalled();
    expect(mockNative.startBLEPrivateChat).not.toHaveBeenCalled();
    view.unmount();
    release();
  });
});

describe('the nearby payment journal', () => {
  it('drains on mount, every 5 s and on return to the foreground, and stops on unmount', async () => {
    const view = await mount();
    expect(mockPayments.drain).toHaveBeenCalledTimes(1);
    expect(mockPayments.drain).toHaveBeenCalledWith(mockKeys!.privateKey, IDENTITY, 'alice');

    await flush(5_000);
    expect(mockPayments.drain).toHaveBeenCalledTimes(2);
    mod.act(() => mockAppStateListeners.forEach((listener) => listener('active')));
    expect(mockPayments.drain).toHaveBeenCalledTimes(3);

    view.unmount();
    await flush(20_000);
    expect(mockPayments.drain).toHaveBeenCalledTimes(3);
  });

  it('does not run before the wallet is open', async () => {
    mockCocoReady = false;
    const view = await mount();
    await flush(10_000);

    expect(mockPayments.drain).not.toHaveBeenCalled();
    view.unmount();
  });

  it('hands an incoming nearby payment to the journal, then drains', async () => {
    mockNative.getBLEPeers.mockReturnValue([peer('abcdefabcdefabcd')]);
    const view = await mount();
    mockPayments.drain.mockClear();

    emit('onBLEPrivateMessage', privateMessage('abcdefabcdefabcd', 'sovran:payment:1:{"x":1}'));
    await flush();

    expect(mockPayments.ingest).toHaveBeenCalledWith('{"x":1}', NOSTR_PUB, undefined);
    expect(mockPayments.drain).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('logs an incoming nearby payment the journal did not take', async () => {
    const { bitchatLog } = require('@/shared/lib/logger') as {
      bitchatLog: { warn: (event: string, params?: unknown) => void };
    };
    const warn = jest.spyOn(bitchatLog, 'warn');
    mockNative.getBLEPeers.mockReturnValue([peer('abcdefabcdefabcd')]);
    const view = await mount();
    mockPayments.drain.mockClear();
    mockPayments.ingest.mockRejectedValueOnce(new RangeError('Nearby inbox is full'));

    emit('onBLEPrivateMessage', privateMessage('abcdefabcdefabcd', 'sovran:payment:1:{"x":1}'));
    await flush();

    expect(warn).toHaveBeenCalledWith('bitchat.payment.ingest_failed', { error: 'RangeError' });
    expect(mockPayments.drain).not.toHaveBeenCalled();
    view.unmount();
  });
});
