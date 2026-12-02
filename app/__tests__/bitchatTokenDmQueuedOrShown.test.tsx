/**
 * A private Bluetooth message that is nothing but a token goes one of two
 * places: the Nut Drop redeem queue, or the chat thread. The redeem listener
 * (`useNutDropAutoRedeem`) and the chat listener (`useBitchatAccountServices`)
 * run here as the account scope mounts them, over the real queue store and the
 * real token classifier, and every message is handed to both, as the native
 * module does. Only the native module, discovery, the drainer, the key and
 * offline providers, the chat store and the storage adapter are replaced.
 */
import { AppState } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { Amount, getEncodedToken } from '@cashu/cashu-ts';
import type { BLEPrivateMessageEvent } from 'bitchat-module';

import { useBitchatAccountServices } from '@/features/bitchat/hooks/useBitchatAccountServices';
import {
  NUT_DROP_QUEUE_LIMITS,
  useNutDropRedeemQueueStore,
} from '@/shared/stores/profile/nutDropRedeemQueueStore';

const MY_NOSTR_KEY = 'ab'.repeat(32);
const SOMEONE_ELSE = `02${'cd'.repeat(32)}`;
const MINT = 'https://mint.example';

const mockListeners = new Set<(event: BLEPrivateMessageEvent) => void>();
jest.mock('bitchat-module', () => ({
  addBLEDeliveryStatusListener: () => ({ remove: () => undefined }),
  addBLEPrivateMessageListener: (listener: (event: BLEPrivateMessageEvent) => void) => {
    mockListeners.add(listener);
    return { remove: () => mockListeners.delete(listener) };
  },
  beginBLEBackgroundTask: async () => -1,
  endBLEBackgroundTask: async () => undefined,
}));
jest.mock('@/features/nearPay/hooks/useNearbyDiscovery', () => ({
  useNearbyDiscovery: () => undefined,
}));
jest.mock('@/features/nearPay/lib/nutDropAutoRedeem', () => ({
  drainNutDropRedeemQueue: jest.fn(async () => undefined),
}));
let mockKeys: { pubkey: string } | null = { pubkey: 'ab'.repeat(32) };
jest.mock('@/shared/providers/NostrKeysProvider', () => ({
  useNostrKeysContext: () => ({ keys: mockKeys }),
}));
jest.mock('@/runtime/connectivity', () => ({
  useOfflineStatus: () => ({ isOffline: false }),
}));
jest.mock('@/shared/stores/global/profileStore', () => ({
  activePubkey: () => 'ab'.repeat(32),
}));
jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
  }),
}));
jest.mock('@/shared/lib/logger', () => ({
  ...jest.requireActual<object>('@/shared/lib/logger'),
  useInitMount: jest.fn(),
}));
const mockAppendIncoming = jest.fn();
jest.mock('@/features/bitchat/stores/bitchatDmMessages', () => ({
  useBitchatDmMessagesStore: {
    getState: () => ({ appendIncoming: mockAppendIncoming, applyDeliveryStatus: jest.fn() }),
  },
}));

function AccountServices() {
  useBitchatAccountServices();
  return null;
}

function token(
  secrets: string[],
  { mint = MINT, unit = 'sat' }: { mint?: string; unit?: string } = {}
): string {
  return getEncodedToken({
    mint,
    unit,
    proofs: secrets.map((secret) => ({
      amount: Amount.from(8),
      id: '009a1f293253e41e',
      secret,
      C: `02${'ef'.repeat(32)}`,
    })),
  });
}

const lockedTo = (key: string) => JSON.stringify(['P2PK', { nonce: '0'.repeat(32), data: key }]);

let renderer: TestRenderer.ReactTestRenderer | undefined;

async function mount(): Promise<void> {
  await act(async () => {
    renderer = TestRenderer.create(<AccountServices />);
  });
}

/** Hand one message to every listener; where it ended up. */
async function receive(content: string, isOwn = false) {
  await act(async () => {
    for (const listener of [...mockListeners]) {
      listener({
        id: 'message',
        peerID: '0123456789abcdef',
        sender: 'anon1234',
        content,
        timestamp: 1_789_000_000_000,
        isOwn,
      });
    }
  });
  return {
    queued: Object.keys(useNutDropRedeemQueueStore.getState().byTokenHash).length,
    shown: mockAppendIncoming.mock.calls.length,
  };
}

beforeEach(() => {
  for (const method of ['log', 'info', 'debug', 'warn', 'error'] as const) {
    jest.spyOn(console, method).mockImplementation(() => {});
  }
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
  mockKeys = { pubkey: MY_NOSTR_KEY };
  mockAppendIncoming.mockClear();
  useNutDropRedeemQueueStore.setState({ byTokenHash: {} });
});

afterEach(() => {
  act(() => renderer?.unmount());
  jest.restoreAllMocks();
});

describe('a private Bluetooth message that is nothing but a token', () => {
  it('is queued and kept out of the chat when the queue takes it', async () => {
    await mount();
    expect(await receive(token(['1'.repeat(64)]))).toEqual({ queued: 1, shown: 0 });
    expect(await receive(token([lockedTo(`02${MY_NOSTR_KEY}`)]))).toEqual({ queued: 2, shown: 0 });
  });

  it('is queued when it is longer than the chat reads a token inside text', async () => {
    await mount();
    const long = token(Array.from({ length: 120 }, (_, i) => i.toString(16).padStart(64, '0')));
    expect(long.length).toBeGreaterThan(10_000);
    expect(long.length).toBeLessThan(NUT_DROP_QUEUE_LIMITS.token);
    expect(await receive(long)).toEqual({ queued: 1, shown: 0 });
  });

  it('stays out of the chat when it is delivered again', async () => {
    await mount();
    const drop = token(['1'.repeat(64)]);
    await receive(drop);
    expect(await receive(drop)).toEqual({ queued: 1, shown: 0 });
  });

  it.each([
    ['is locked to another key', token([lockedTo(SOMEONE_ELSE)])],
    [
      'names a unit over the queue limit',
      token(['3'.repeat(64)], { unit: 'u'.repeat(NUT_DROP_QUEUE_LIMITS.unit + 1) }),
    ],
    [
      'names a mint address over the queue limit',
      token(['4'.repeat(64)], { mint: `${MINT}/${'a'.repeat(NUT_DROP_QUEUE_LIMITS.mintUrl)}` }),
    ],
  ])('is shown in the chat when the queue declines it because it %s', async (_why, declined) => {
    await mount();
    expect(await receive(declined)).toEqual({ queued: 0, shown: 1 });
  });

  it('is shown in the chat when no key is loaded to redeem it with', async () => {
    mockKeys = null;
    await mount();
    expect(await receive(token(['5'.repeat(64)]))).toEqual({ queued: 0, shown: 1 });
  });

  it('is neither queued nor shown when it is the echo of this phone’s own drop', async () => {
    await mount();
    expect(await receive(token(['6'.repeat(64)]), true)).toEqual({ queued: 0, shown: 0 });
  });
});
