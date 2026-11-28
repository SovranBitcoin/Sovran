/**
 * @jest-environment node
 *
 * Direct ecash must not be skipped after a return to the foreground.
 *
 * The real auto-redeem hook, envelope client, payment inbox, relay tier and
 * relay connection run here against relays that ENFORCE filters the way a real
 * relay does (`since`, `until`, `kinds`, `#p`, `limit`): a wrap a REQ leaves
 * out is really not delivered. Decryption and the token intake are stubbed to
 * record which wraps reached them.
 *
 * A gift wrap's `created_at` is not when a relay received it. NIP-59 backdates
 * it by up to two days, a sender can publish it days after building it, and
 * relays copy events to each other late. So a wrap that reaches a relay while
 * the app is in the background can carry any date, and any read narrowed to
 * "newer than the last wrap seen, less two days" leaves it at the relay.
 */
import { AppState } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';

import { FilteringRelays, type StoredEvent } from '../../nostr/__tests__/filteringRelay';

import { DmEcashAutoRedeemProvider } from '@/features/payments/hooks/useDmEcashAutoRedeem';
import { DEFAULT_RELAYS } from '@/shared/lib/nostr/outbox/defaults';

const viewerSecret = generateSecretKey();
const mockViewer = getPublicKey(viewerSecret);
const mockIntake = jest.fn(async (_id: string) => 'not-a-token');

jest.mock('@/features/payments/data/dmDecryptPipeline', () => ({
  hydrateDmDecryptCaches: async () => undefined,
  decryptDmEnvelopes: (envelopes: { id: string }[]) => envelopes.map(({ id }) => ({ id })),
}));
jest.mock('@/features/payments/lib/dmEcashIntake', () => ({
  intakeDmEcash: (dm: { id: string }) => mockIntake(dm.id),
}));
jest.mock('@/features/payments/lib/dmEcashRecovery', () => ({
  reconcileParkedMessageEcash: async () => false,
}));
jest.mock('@/features/nearPay/lib/nutDropAutoRedeem', () => ({
  drainNutDropRedeemQueue: async () => undefined,
}));
jest.mock('@/shared/stores/global/profileStore', () => ({ activePubkey: () => mockViewer }));
jest.mock('@/shared/lib/cashu/manager', () => ({ CocoManager: { isInitialized: () => false } }));
jest.mock('@/shared/lib/cashu/spentProbe', () => ({ isTokenSpent: jest.fn() }));
jest.mock('@/shared/lib/protocolIds', () => ({ cashuP2pkPubkeyFromNostrHex: () => '02ab' }));
jest.mock('@/shared/providers/NostrKeysProvider', () => ({
  useNostrKeysContext: () => ({ keys: { pubkey: mockViewer, privateKey: 'b'.repeat(64) } }),
}));
jest.mock('@/shared/stores/global/walletLifecycleStore', () => {
  const { create } = jest.requireActual<typeof import('zustand')>('zustand');
  return { useWalletLifecycleStore: create(() => ({ restoreStatus: 'complete' })) };
});
jest.mock('@/shared/stores/profile/nutDropRedeemQueueStore', () => ({
  useNutDropRedeemQueueStore: {
    getState: () => ({ byTokenHash: {} }),
    persist: {
      hasHydrated: () => true,
      getOptions: () => ({ name: 'nut-drop-redeem-queue' }),
      onFinishHydration: () => () => undefined,
    },
  },
}));
jest.mock('@/features/payments/lib/parkedMessageEcash', () => ({
  hasDrainableMessageEcash: () => false,
  nextMessageEcashRetryAt: () => null,
  hasDueMessageEcash: () => false,
}));
jest.mock('@/runtime/connectivity', () => ({ useOfflineStatus: () => ({ isOffline: false }) }));
jest.mock('@/shared/stores/global/settingsStore', () => ({
  useSettingsStore: (select: (state: { mockMode: boolean }) => unknown) =>
    select({ mockMode: false }),
}));
jest.mock('@/shared/lib/logger', () => ({
  log: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  paymentLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  redactError: (error: unknown) => error,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW_SEC = 1_800_000_000;
const DAY = 24 * 60 * 60;
const relays = new FilteringRelays();

function wrap(createdAt: number, label: string): StoredEvent {
  return finalizeEvent(
    { kind: 1059, created_at: createdAt, tags: [['p', mockViewer]], content: label },
    generateSecretKey()
  ) as StoredEvent;
}

let renderer: TestRenderer.ReactTestRenderer;
let appStateListener: ((state: 'active' | 'background') => void) | undefined;

async function settle(ms = 200) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

beforeAll(() => {
  (globalThis as { WebSocket?: unknown }).WebSocket = relays.Socket;
});
beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'], now: NOW_SEC * 1000 });
  mockIntake.mockClear();
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
    appStateListener = listener as typeof appStateListener;
    return { remove: jest.fn() };
  });
});
afterEach(async () => {
  act(() => renderer?.unmount());
  await jest.advanceTimersByTimeAsync(60_000);
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const redeemed = () => mockIntake.mock.calls.map(([id]) => id);

it('redeems a wrap that reached one relay late, under an old date, while the app was in the background', async () => {
  const holder = relays.at(DEFAULT_RELAYS[0]!);
  const early = wrap(NOW_SEC - 300, 'early');
  for (const url of DEFAULT_RELAYS) relays.at(url).store(early);

  await act(async () => {
    renderer = TestRenderer.create(<DmEcashAutoRedeemProvider>{null}</DmEcashAutoRedeemProvider>);
  });
  await settle();
  expect(redeemed()).toContain(early.id);

  // Background: the OS drops the sockets. Hours later one relay stores a wrap
  // built five days ago (sent from a phone that was offline until now).
  act(() => appStateListener?.('background'));
  for (const url of DEFAULT_RELAYS) relays.at(url).dropSockets();
  await settle(2 * 60 * 60 * 1000);
  const late = wrap(Math.floor(Date.now() / 1000) - 5 * DAY, 'late');
  holder.store(late);

  act(() => appStateListener?.('active'));
  await settle(5_000);
  expect(redeemed()).toContain(late.id);
});

it('never sends a relay a date bound for the inbox, on mount, on reconnect or on foreground', async () => {
  for (const url of DEFAULT_RELAYS) relays.at(url).store(wrap(NOW_SEC - 100, 'seed'));
  await act(async () => {
    renderer = TestRenderer.create(<DmEcashAutoRedeemProvider>{null}</DmEcashAutoRedeemProvider>);
  });
  await settle();
  for (const url of DEFAULT_RELAYS) relays.at(url).dropSockets();
  await settle(40_000);
  act(() => appStateListener?.('active'));
  await settle(5_000);
  const asked = relays.all().flatMap((relay) => relay.filtersAsked());
  expect(asked.length).toBeGreaterThan(DEFAULT_RELAYS.length);
  for (const filter of asked) {
    expect(filter).not.toHaveProperty('since');
    expect(filter).not.toHaveProperty('limit');
  }
});

it('redeems a wrap only a slow relay holds, though the other relays answered first', async () => {
  const slow = relays.at(DEFAULT_RELAYS[1]!);
  slow.slowMs = 3_000;
  const only = wrap(NOW_SEC - 40, 'only-on-slow');
  slow.store(only);
  await act(async () => {
    renderer = TestRenderer.create(<DmEcashAutoRedeemProvider>{null}</DmEcashAutoRedeemProvider>);
  });
  await settle(10_000);
  slow.slowMs = 0;
  expect(redeemed()).toContain(only.id);
});
