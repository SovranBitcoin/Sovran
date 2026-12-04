/**
 * The nearby-send hook is mounted by the Send screen. It must not pin the
 * payment machine's unit: a pin lasts as long as the hook is mounted, and sat
 * would then be the unit of every flow started from Send in another account.
 */

/* eslint-disable import/first */

const mockBindings: Record<string, unknown>[] = [];
const mockStartSendEcash = jest.fn();
let mockActiveUnit = 'sat';
const mockNotice = jest.fn();

jest.mock('wallet/react', () => ({
  usePaymentFlowMachine: (config: Record<string, unknown>) => {
    mockBindings.push(config);
    return { startSendEcash: mockStartSendEcash };
  },
}));
jest.mock('wallet', () => ({
  accountMintUrls: () => ['https://mint.example'],
  toRealUnit: (unit: string) => unit,
}));
jest.mock('@/runtime/WalletProjection', () => ({
  useWalletContext: () => ({ trustedMintUrls: ['https://mint.example'] }),
}));
jest.mock('@/runtime/connectivity', () => ({
  useOfflineStatus: () => ({ isOffline: false }),
}));
jest.mock('@/shared/stores/profile/mintStore', () => ({
  useMintStore: { getState: () => ({ activeUnit: mockActiveUnit }) },
}));
jest.mock('@/shared/stores/runtime/clearPaymentContext', () => ({
  clearPaymentContext: jest.fn(),
}));
jest.mock('@/shared/lib/nostr/useEntityCache', () => ({ readProfileRecord: () => null }));
jest.mock('@/shared/lib/logger', () => ({
  paymentLog: { error: jest.fn(), info: jest.fn() },
  storeLog: { info: jest.fn(), debug: jest.fn() },
}));
jest.mock('@/shared/lib/identity', () => ({ resolveIdentityName: () => 'Peer' }));
jest.mock('@/features/nearPay/lib/peerProfile', () => ({ peerDisplayName: () => 'Peer' }));
jest.mock('@/features/nearPay/lib/nearPaySendDecision', () => ({
  planNearPaySend: () => ({
    mode: 'lock',
    recipientPubkey: 'ab'.repeat(32),
    lockPubkey: `02${'ab'.repeat(32)}`,
    allowedMints: ['https://mint.example'],
  }),
  nearPayPeerTapLog: () => ({}),
}));
jest.mock('@/shared/lib/popup/popups/acknowledgeSheet', () => ({
  acknowledgeSheet: (notice: { testID: string }) => Promise.resolve(mockNotice(notice.testID)),
}));

import { renderHook } from '@testing-library/react-native';

import { useStartNearbySend } from '@/features/nearPay/hooks/useStartNearbySend';
import { useNearPaySessionStore } from '@/shared/stores/runtime/nearPayStore';

type Peer = Parameters<ReturnType<typeof useStartNearbySend>>[0];
// Only the fields the mocked planner would read; the planner itself is mocked.
const peer = JSON.parse('{"peerID":"peer","nickname":"Peer"}') as Peer;

beforeEach(() => {
  mockBindings.length = 0;
  jest.clearAllMocks();
  mockStartSendEcash.mockReset();
  useNearPaySessionStore.getState().clear();
});

it('binds the machine without a unit of its own', () => {
  renderHook(() => useStartNearbySend());

  expect(mockBindings).toHaveLength(1);
  expect(mockBindings[0]).not.toHaveProperty('unit');
});

it('starts a nearby send when the active unit is sat', async () => {
  mockActiveUnit = 'sat';
  const { result } = renderHook(() => useStartNearbySend());

  await result.current(peer);

  expect(mockStartSendEcash).toHaveBeenCalledTimes(1);
});

it('starts nothing in another unit, so there is no flow that needed the pin', async () => {
  mockActiveUnit = 'usd';
  const { result } = renderHook(() => useStartNearbySend());

  await result.current(peer);

  expect(mockStartSendEcash).not.toHaveBeenCalled();
  expect(mockNotice.mock.calls).toEqual([['near-pay-needs-bitcoin-account-ok']]);
});

it('goes by the unit the calling screen pinned, not the one the account shows', async () => {
  // Send opened for dollars while the account shows sat: the flow would run in dollars.
  mockActiveUnit = 'sat';
  const { result } = renderHook(() => useStartNearbySend('usd'));

  await result.current(peer);

  expect(mockStartSendEcash).not.toHaveBeenCalled();
  expect(mockNotice.mock.calls).toEqual([['near-pay-needs-bitcoin-account-ok']]);
  expect(mockBindings[0]).not.toHaveProperty('unit');
});

it('says so when the send cannot start, after the list has already closed', async () => {
  mockActiveUnit = 'sat';
  mockStartSendEcash.mockRejectedValueOnce(new Error('machine is gone'));
  const closeList = jest.fn();
  const { result } = renderHook(() => useStartNearbySend());

  await result.current(peer, closeList);

  expect(closeList).toHaveBeenCalledTimes(1);
  expect(mockNotice.mock.calls).toEqual([['near-pay-start-failed-ok']]);
  expect(useNearPaySessionStore.getState().active).toBeNull();
});

it('starts one send when the row is tapped twice', async () => {
  mockActiveUnit = 'sat';
  let started!: () => void;
  mockStartSendEcash.mockReturnValueOnce(new Promise<void>((resolve) => (started = resolve)));
  const { result } = renderHook(() => useStartNearbySend());

  const first = result.current(peer);
  const opened = useNearPaySessionStore.getState().active?.id;
  await result.current(peer);

  expect(mockStartSendEcash).toHaveBeenCalledTimes(1);
  expect(useNearPaySessionStore.getState().active?.id).toBe(opened);
  started();
  await first;
});
