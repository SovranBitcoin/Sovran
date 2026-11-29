/**
 * @jest-environment node
 *
 * Exhaustive proof of the Bluetooth owner's state machine: `useNearbyDiscovery`
 * is driven through every possible ordering of the events below, up to a
 * bounded length, against a fake BitChat native module whose every command
 * stays pending until an event ends it, or is never answered, or is answered
 * after the owner stopped waiting. A rejected command leaves whatever mesh was
 * up before it, the worst a native module may do.
 */

/* eslint-disable @typescript-eslint/no-require-imports */

import { AppState, Platform } from 'react-native';
import { act, renderHook } from '@testing-library/react-native';

type Mesh = 'wallet' | 'public';
interface Command {
  since: number;
  resolve(): void;
  reject(): void;
  /** Native does not answer; it may still, later. */
  hang(): void;
}

const mockFake = {
  running: null as Mesh | null,
  pending: [] as Command[],
  unanswered: [] as { since: number; answer(): void }[],
  /** A stop was asked for, and none has succeeded since. */
  stopOwed: false,
  publicHeld: false,
  broken: [] as string[],
};
function mockCommand(then: () => void): Promise<void> {
  // Nobody waits for a command past its deadline.
  if (mockFake.pending[0] && Date.now() - mockFake.pending[0].since >= 15_000)
    mockFake.pending[0].hang();
  const waitedFor = mockFake.unanswered.some(({ since }) => Date.now() - since < 15_000);
  if (mockFake.pending.length > 0 || waitedFor)
    mockFake.broken.push('two native commands in flight');
  const since = Date.now();
  return new Promise((resolve, reject) => {
    const end = (finish: () => void) => {
      mockFake.pending.splice(0, 1);
      finish();
    };
    mockFake.pending.push({
      since,
      resolve: () => end(() => (then(), resolve())),
      reject: () => end(() => reject(new Error('refused'))),
      hang: () => end(() => mockFake.unanswered.push({ since, answer: () => (then(), resolve()) })),
    });
  });
}
const mockListeners = new Map<string, Set<(event: unknown) => void>>();
const mockNative = {
  startBLE: (...args: unknown[]) => {
    const mesh: Mesh = args[6] ? 'wallet' : 'public';
    if (mesh === 'public' && !mockFake.publicHeld)
      mockFake.broken.push('a public start with no public hold');
    if (mockFake.stopOwed) mockFake.broken.push('a start before a stop succeeded');
    return mockCommand(() => (mockFake.running = mesh));
  },
  stopBLE: () => {
    mockFake.stopOwed = true;
    return mockCommand(() => {
      mockFake.running = null;
      mockFake.stopOwed = false;
    });
  },
  getBLEPeers: () => [],
  getBLEState: () => 'poweredOn',
  addListener: (name: string, listener: (event: unknown) => void) => {
    if (!mockListeners.has(name)) mockListeners.set(name, new Set());
    mockListeners.get(name)!.add(listener);
    return { remove: () => mockListeners.get(name)!.delete(listener) };
  },
  removeListeners: () => undefined,
};
const mockIdentity = {
  version: 'sovran-bitchat-ble-v1',
  nostrPubkey: 'a1'.repeat(32),
  noisePrivateKeyHex: '01'.repeat(32),
  signingPrivateKeyHex: '03'.repeat(32),
};

jest.mock('expo-router/react-navigation', () => ({
  NavigationContext: jest.requireActual('react').createContext(undefined),
}));
jest.mock('@react-native-async-storage/async-storage', () => {
  const storage = { getItem: async () => null, setItem: async () => undefined };
  return { __esModule: true, default: storage, ...storage };
});
jest.mock('expo-modules-core', () => ({ requireNativeModule: () => mockNative }));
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
  useNostrKeysContext: () => ({ keys: null }),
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
jest.mock('@/shared/lib/cashu/manager', () => ({ CocoManager: { isInitialized: () => false } }));
jest.mock('@/features/nearPay/lib/nearbyPayments', () => ({
  NEARBY_PAYMENT_PREFIX: 'sovran:payment:1:',
  nearbyPayments: () => null,
}));
jest.mock('@/features/receive/lib/standingQuoteIdentityStore', () => ({
  standingQuoteIdentityStore: { get: jest.fn(), set: jest.fn(), subscribe: jest.fn() },
}));

const osBefore = Platform.OS;
Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
const { useNearbyDiscovery } =
  require('@/features/nearPay/hooks/useNearbyDiscovery') as typeof import('@/features/nearPay/hooks/useNearbyDiscovery');
const { useNearbySendRadio } =
  require('@/features/nearPay/hooks/useNearbySendRadio') as typeof import('@/features/nearPay/hooks/useNearbySendRadio');
const { useNearPaySessionStore } =
  require('@/shared/stores/runtime/nearPayStore') as typeof import('@/shared/stores/runtime/nearPayStore');
const { useNearbyRadio, holdPublicMesh, holdForDelivery, isNearbyRadioHeld } =
  require('@/features/nearPay/lib/nearbyRadio') as typeof import('@/features/nearPay/lib/nearbyRadio');
const { useBLEPeerDirectory } =
  require('@/features/bitchat/hooks/useBLEPeers') as typeof import('@/features/bitchat/hooks/useBLEPeers');
afterAll(() => {
  Object.defineProperty(Platform, 'OS', { value: osBefore, configurable: true });
});

const GRACE = 400;
const LONGEST_RETRY = 10_000;
const DEADLINE = 15_000;
const appListeners = new Set<(state: string) => void>();
let active = true;
let walletHeld: (() => void) | null = null;
let publicHeld: (() => void) | null = null;
/** A step of paying a nearby person, open. */
let payStep: (() => void) | null = null;
/** A payment's first delivery, and when its hold must have ended. */
let delivery: (ReturnType<typeof holdForDelivery> & { by: number; renewed: boolean }) | null = null;
const session = () => useNearPaySessionStore.getState();
const payHeld = () => !!payStep && !!session().active && !session().active!.handedOver;

const flush = (ms = 0) => act(() => jest.advanceTimersByTimeAsync(ms));
const move = (next: boolean) => {
  active = next;
  Object.defineProperty(AppState, 'currentState', {
    value: next ? 'active' : 'background',
    configurable: true,
  });
  act(() => appListeners.forEach((listener) => listener(next ? 'active' : 'background')));
};

/** Every event: whether it can happen now, and making it happen. */
const EVENTS: Record<string, { can(): boolean; run(): void | Promise<void> }> = {
  'wallet hold': {
    can: () => !walletHeld,
    run: () => {
      walletHeld = renderHook(() => useNearbyRadio()).unmount;
    },
  },
  'public hold': {
    can: () => !publicHeld,
    run: () => {
      mockFake.publicHeld = true;
      act(() => {
        publicHeld = holdPublicMesh();
      });
    },
  },
  'release wallet': {
    can: () => !!walletHeld,
    run: () => {
      walletHeld!();
      walletHeld = null;
    },
  },
  'release public': {
    can: () => !!publicHeld,
    run: () => {
      mockFake.publicHeld = false;
      act(() => publicHeld!());
      publicHeld = null;
    },
  },
  'pay step opens': {
    can: () => !payStep,
    run: () => {
      act(() => session().start({ peerID: 'p', nickname: 'p', hasDirectLink: true, lastSeen: 0 }));
      payStep = renderHook(() => useNearbySendRadio(true)).unmount;
    },
  },
  'payment handed over': {
    can: () => payHeld(),
    run: () => act(() => session().setHandedOver(session().active!.id, true)),
  },
  'payment dropped': {
    can: () => !!payStep && !!session().active?.handedOver,
    run: () => act(() => session().setHandedOver(session().active!.id, false)),
  },
  'recipient cleared': { can: () => !!session().active, run: () => act(() => session().clear()) },
  'pay step closes': {
    can: () => !!payStep,
    run: () => {
      payStep!();
      payStep = null;
    },
  },
  'payment captured': {
    can: () => !delivery,
    run: () =>
      act(() => {
        delivery = { ...holdForDelivery(), by: Date.now() + DEADLINE, renewed: false };
      }),
  },
  'delivery starts': {
    can: () => !!delivery && !delivery.renewed,
    run: () => {
      delivery!.renewed = true;
      if (Date.now() < delivery!.by) delivery!.by = Date.now() + DEADLINE;
      act(() => delivery!.renew());
    },
  },
  'delivery settles': {
    can: () => !!delivery,
    run: () => {
      act(() => delivery!.end());
      delivery = null;
    },
  },
  background: { can: () => active, run: () => move(false) },
  foreground: { can: () => !active, run: () => move(true) },
  poweredOn: {
    can: () => (mockListeners.get('onBLEStateChanged')?.size ?? 0) > 0,
    run: () =>
      act(() =>
        mockListeners
          .get('onBLEStateChanged')!
          .forEach((listener) => listener({ state: 'poweredOn' }))
      ),
  },
  'grace elapses': { can: () => true, run: () => flush(GRACE) },
  'command resolves': {
    can: () => mockFake.pending.length > 0,
    run: () => mockFake.pending[0]!.resolve(),
  },
  'command rejects': {
    can: () => mockFake.pending.length > 0,
    run: () => mockFake.pending[0]!.reject(),
  },
  'command is never answered': {
    can: () => mockFake.pending.length > 0,
    run: () => mockFake.pending[0]!.hang(),
  },
  'deadline passes': { can: () => mockFake.unanswered.length > 0, run: () => flush(DEADLINE) },
  'late answer': {
    can: () => mockFake.unanswered.length > 0,
    run: () => mockFake.unanswered.shift()!.answer(),
  },
};

/** Lets everything end: native answers, and every grace and retry elapses. */
async function settle() {
  for (let quiet = 0; quiet < 2;) {
    while (mockFake.pending.length > 0) {
      mockFake.pending[0]!.resolve();
      await flush();
    }
    await flush(LONGEST_RETRY);
    quiet = mockFake.pending.length > 0 ? 0 : quiet + 1;
  }
}

function expectSettled(idleTimers: number) {
  const held = !!walletHeld || !!publicHeld || payHeld();
  const mesh = held && active ? (publicHeld ? 'public' : 'wallet') : null;
  const { session, startFailed } = useBLEPeerDirectory.getState();
  const problems = [...mockFake.broken];
  if (mockFake.running !== mesh) problems.push(`native runs ${mockFake.running}, wanted ${mesh}`);
  if ((session && (session.publicMesh ? 'public' : 'wallet')) !== mesh)
    problems.push(`the app was told ${JSON.stringify(session)}, wanted ${mesh}`);
  const otherHolds = !!publicHeld || (active && (!!walletHeld || payHeld()));
  if (delivery && Date.now() >= delivery.by && isNearbyRadioHeld() !== otherHolds)
    problems.push('a delivery outlived its bound');
  if (startFailed) problems.push('still reported as failed');
  if (!mesh && jest.getTimerCount() !== idleTimers) problems.push('a timer is left pending');
  return problems;
}

async function reset() {
  walletHeld?.();
  if (publicHeld) act(publicHeld);
  payStep?.();
  act(() => session().clear());
  if (delivery) act(delivery.end);
  delivery = null;
  walletHeld = publicHeld = payStep = null;
  mockFake.publicHeld = false;
  if (!active) move(true);
  await settle();
  mockFake.unanswered = [];
  mockFake.broken = [];
}

/** Plays one ordering; returns what could happen next, and what broke. */
async function play(sequence: readonly string[], burst: boolean, idleTimers: number) {
  for (const name of sequence) {
    // With `burst`, nothing asynchronous happens between two events.
    const passing = EVENTS[name]!.run();
    if (passing) await passing;
    else if (!burst) await flush();
    if (!active && !publicHeld && isNearbyRadioHeld())
      mockFake.broken.push('held in the background');
  }
  const next = Object.keys(EVENTS).filter((name) => EVENTS[name]!.can());
  await flush();
  await settle();
  const problems = expectSettled(idleTimers);
  await reset();
  return { next, problems };
}

beforeEach(() => {
  jest.useFakeTimers({ now: 1_800_000_000_000 });
  for (const level of ['debug', 'info', 'warn', 'error', 'log'] as const) {
    jest.spyOn(console, level).mockImplementation(() => undefined);
  }
  Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((
    type: string,
    listener: (state: string) => void
  ) => {
    if (type === 'change') appListeners.add(listener);
    return { remove: () => appListeners.delete(listener) };
  }) as never);
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

// Also for the cleanup hooks, which a slow machine runs late after this much work.
jest.setTimeout(300_000);

it.each([
  { how: 'one at a time', burst: false, length: 5, atLeast: 60_000 },
  { how: 'in one tick', burst: true, length: 5, atLeast: 40_000 },
])(
  'every ordering of events, $how, leaves native as the holds ask',
  async ({ burst, length, atLeast }) => {
    const owner = renderHook(() => useNearbyDiscovery());
    await flush();
    const idleTimers = jest.getTimerCount();
    let played = 0;
    const broken: string[] = [];
    let frontier: string[][] = [[]];
    for (let size = 0; size <= length && broken.length === 0; size += 1) {
      const longer: string[][] = [];
      for (const sequence of frontier) {
        const { next, problems } = await play(sequence, burst, idleTimers);
        played += 1;
        if (problems.length) broken.push(`${sequence.join(' → ')}: ${problems.join('; ')}`);
        if (size < length) longer.push(...next.map((name) => [...sequence, name]));
      }
      frontier = longer;
    }

    expect(broken.slice(0, 5)).toEqual([]);
    expect(played).toBeGreaterThan(atLeast);
    owner.unmount();
    await settle();
    expect(mockFake.running).toBeNull();
  }
);
