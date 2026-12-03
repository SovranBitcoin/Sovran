/**
 * @jest-environment node
 */
/**
 * A drop whose receive the app was killed in the middle of. Its entry is saved
 * as `redeeming`; the next drain receives it again and the mint answers that
 * the token is spent, because this wallet already swapped it. The wallet's own
 * finished receive holds the token's proofs, so the entry is recorded as
 * received: quietly, and with its sender on the history row. A token no
 * receive of this wallet holds was spent by someone else and stays `spent`.
 */
import { Amount, getEncodedToken } from '@cashu/cashu-ts';
import { meshTokenDedupeKey } from 'wallet';

import { drainNutDropRedeemQueue } from '@/features/nearPay/lib/nutDropAutoRedeem';
import { describeError } from '@/shared/lib/errors';
import { useNutDropRedeemQueueStore } from '@/shared/stores/profile/nutDropRedeemQueueStore';

import { resetFakePaymentToasts, toastReports } from './helpers/fakePaymentToasts';

const MINT_URL = 'https://mint.example';
const SECRETS = ['aa'.repeat(16), 'bb'.repeat(16)];
const TOKEN = getEncodedToken({
  mint: MINT_URL,
  unit: 'sat',
  proofs: SECRETS.map((secret) => ({
    amount: Amount.from(8),
    id: '009a1f293253e41e',
    secret,
    C: `02${'ef'.repeat(32)}`,
  })),
});
const SENDER_PEER_ID = '0123456789abcdef';
const SENDER_PUBKEY = 'c'.repeat(64);
const ARRIVED = Date.now() - 60_000;
/** What Coco's history holds for the receive the kill cut short. */
const OWN_RECEIVE = {
  id: 'receive:op-own',
  type: 'receive',
  state: 'finalized',
  createdAt: ARRIVED + 1_000,
  mintUrl: MINT_URL,
  token: { mint: MINT_URL, proofs: SECRETS.map((secret) => ({ secret })) },
};
let mockHistory: unknown[] = [];
let mockPeers: { peerID: string; nickname: string }[] = [];
const mockManager = {
  mint: { isTrustedMint: async () => true },
  ops: { receive: { listInFlight: async () => [] } },
  history: {
    getPaginatedHistory: async (offset: number, limit: number) =>
      mockHistory.slice(offset, offset + limit),
  },
};
const mockExecuteAutoRedeem = jest.fn();
const mockSetTransactionAnnotation = jest.fn();

jest.mock('wallet/operations', () => ({
  createDefaultOperations: () => ({ executeAutoRedeem: mockExecuteAutoRedeem }),
}));
jest.mock('@/shared/lib/cashu/manager', () => ({
  CocoManager: { isInitialized: () => true, getInstance: () => mockManager },
}));
jest.mock('@/shared/lib/cashu/offlineReceiveDleq', () => ({
  requireOfflineTokenDleq: async () => undefined,
}));
jest.mock('react-native', () => ({ AppState: { currentState: 'active' } }));
jest.mock('bitchat-module', () => ({ getBLEPeers: jest.fn(() => []) }));
jest.mock('@/features/bitchat/hooks/useBLEPeers', () => ({
  useBLEPeerDirectory: {
    getState: () => ({ peers: mockPeers }),
  },
}));
jest.mock('@/features/nearPay/lib/peerProfile', () => ({
  peerNostrPubkey: () => 'c'.repeat(64),
}));
jest.mock('@/shared/lib/nostr/useEntityCache', () => ({ readProfileRecord: jest.fn() }));
jest.mock('@/shared/stores/profile/transactionAnnotationStore', () => ({
  setTransactionAnnotation: (...args: unknown[]) => mockSetTransactionAnnotation(...args),
}));
jest.mock(
  '@/shared/stores/runtime/paymentStatusStore',
  () => require('./helpers/fakePaymentToasts').fakePaymentStatusStore
);
jest.mock('@/shared/stores/global/walletLifecycleStore', () => ({
  useWalletLifecycleStore: { getState: () => ({ restoreStatus: 'complete' }) },
}));
jest.mock('@/shared/lib/logger', () => {
  const log = () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() });
  return {
    paymentLog: log(),
    storeLog: log(),
    log: log(),
    mintUrlLogFields: () => ({}),
    redactError: (e: unknown) => e,
  };
});
jest.mock('@/shared/stores/global/profileStore', () => ({
  activePubkey: () => 'a'.repeat(64),
}));
jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  }),
}));

const HASH = meshTokenDedupeKey(TOKEN);
const { paymentToasts } = jest.requireMock('@/shared/stores/runtime/paymentStatusStore');

beforeEach(() => {
  resetFakePaymentToasts();
  mockHistory = [];
  mockPeers = [{ peerID: SENDER_PEER_ID, nickname: 'Ana' }];
  mockExecuteAutoRedeem.mockReset().mockRejectedValue(new Error('Token already spent'));
  mockSetTransactionAnnotation.mockReset();
  useNutDropRedeemQueueStore.setState({
    byTokenHash: {
      [HASH]: {
        token: TOKEN,
        mintUrl: MINT_URL,
        amount: 16,
        unit: 'sat',
        // Saved by a drain the app was killed in, after the mint's swap.
        status: 'redeeming',
        attempts: 0,
        nextAttemptAt: 0,
        receivedAt: ARRIVED,
        senderPeerID: SENDER_PEER_ID,
      },
    },
  });
});

describe('a drop the app was killed in the middle of redeeming', () => {
  beforeEach(() => {
    mockHistory = [OWN_RECEIVE];
  });

  it('is received again, the mint reports it spent, and it is recorded as received', async () => {
    await drainNutDropRedeemQueue();
    expect(mockExecuteAutoRedeem).toHaveBeenCalledWith({
      tokenString: TOKEN,
      mintUrl: MINT_URL,
      onPrepared: expect.any(Function),
    });
    const saved = useNutDropRedeemQueueStore.getState().byTokenHash[HASH];
    expect(saved).toMatchObject({ status: 'redeemed' });
    expect(saved).not.toHaveProperty('lastError');
  });

  it('shows no failure for money that arrived, and leaves no toast open', async () => {
    await drainNutDropRedeemQueue();
    expect(toastReports).toEqual([]);
    expect(paymentToasts.get(`redeem:${HASH}`)).toBeUndefined();
  });

  it('gives the history row of that receive its sender and Bluetooth badge', async () => {
    await drainNutDropRedeemQueue();
    expect(mockSetTransactionAnnotation).toHaveBeenCalledTimes(1);
    expect(mockSetTransactionAnnotation).toHaveBeenCalledWith('id:receive:op-own', {
      scan: { method: 'ble' },
      counterparty: { pubkey: SENDER_PUBKEY, direction: 'sender', displayName: 'Ana' },
    });
  });

  it('keeps only the Bluetooth badge when the verified peer is absent after restart', async () => {
    mockPeers = [];
    await drainNutDropRedeemQueue();
    expect(mockSetTransactionAnnotation).toHaveBeenCalledWith('id:receive:op-own', {
      scan: { method: 'ble' },
    });
  });

  it('names the sender of a drop that came as a Nostr message', async () => {
    const queued = useNutDropRedeemQueueStore.getState().byTokenHash[HASH];
    useNutDropRedeemQueueStore.setState({
      byTokenHash: {
        [HASH]: {
          ...queued,
          senderPeerID: undefined,
          source: 'nostr',
          senderPubkey: 'd'.repeat(64),
        },
      },
    });
    await drainNutDropRedeemQueue();
    expect(mockSetTransactionAnnotation).toHaveBeenCalledWith('id:receive:op-own', {
      counterparty: { pubkey: 'd'.repeat(64), direction: 'sender' },
    });
  });
});

describe('a drop someone else redeemed first', () => {
  it('ends spent', async () => {
    await drainNutDropRedeemQueue();
    expect(useNutDropRedeemQueueStore.getState().byTokenHash[HASH]).toMatchObject({
      status: 'spent',
      lastError: 'Token already spent',
    });
  });

  it('shows a red "already redeemed" toast', async () => {
    await drainNutDropRedeemQueue();
    expect(toastReports).toEqual([
      {
        key: `redeem:${HASH}`,
        phase: 'failed',
        content: expect.objectContaining({
          subtitle: describeError(new Error('Token was already redeemed'), 'cashu').text,
        }),
      },
    ]);
  });

  it('writes nothing on any history row', async () => {
    await drainNutDropRedeemQueue();
    expect(mockSetTransactionAnnotation).not.toHaveBeenCalled();
  });
});
