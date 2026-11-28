/** @jest-environment node */
import { Amount, type Manager, MemoryRepositories } from '@cashu/coco-core';

import { startReceiveRecovery } from '@/runtime/receiveRecovery';
import {
  hasPendingReceiveAttempts,
  openLocalCocoManager,
} from '@/shared/lib/cashu/managerInternals';
import { AppState } from 'react-native';

let mockAppState = 'active';
const mockAppListeners = new Set<(state: string) => void>();
let mockOffline = false;
const mockOfflineListeners = new Set<() => void>();
jest.mock('@/runtime/connectivity', () => ({
  getOfflineStatus: () => ({ isOffline: mockOffline, isDisconnected: false }),
  subscribeOfflineStatus: (listener: () => void) => {
    mockOfflineListeners.add(listener);
    return () => mockOfflineListeners.delete(listener);
  },
}));
jest.mock('@/shared/lib/logger', () => ({
  log: { warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
  redactError: (error: unknown) => error,
  initPhase: (_name: string, work: () => unknown) => work(),
}));
jest.mock('@/shared/stores/global/walletLifecycleStore', () => ({
  useWalletLifecycleStore: { getState: () => ({ restoreStatus: 'complete' }) },
}));

jest.mock('@/shared/lib/cashu/cocoFeedback', () => ({ reportCocoApiFailure: jest.fn() }));
jest.mock('@/shared/stores/global/walletRestorePhase', () => ({
  isSafeToMint: (status: string) => status === 'complete',
}));

type Op = { id: string; state: string };
let operations: Op[];
let attempts: string[];
let onPrepared: (() => void) | undefined;
const recover = jest.fn(async () => undefined);
const inState = (state: string) => async () => operations.filter((op) => op.state === state);
const listInFlight = jest.fn(inState('executing'));
const listPrepared = jest.fn(inState('prepared'));
const manager = {
  ops: { receive: { listInFlight, listPrepared } },
  paymentRequestReceiveService: {
    attemptRepository: {
      getByState: async (state: string) => attempts.filter((attempt) => attempt === state),
    },
  },
  recoverPendingPaymentRequestReceiveAttempts: recover,
  on: (_event: string, handler: typeof onPrepared) => {
    onPrepared = handler;
    return () => (onPrepared = undefined);
  },
} as unknown as Manager;

let stop: () => void;
beforeEach(() => {
  jest.useFakeTimers();
  mockAppListeners.clear();
  Object.defineProperty(AppState, 'currentState', {
    get: () => mockAppState,
    configurable: true,
  });
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((
    _event: string,
    listener: (state: string) => void
  ) => {
    mockAppListeners.add(listener);
    return { remove: () => mockAppListeners.delete(listener) };
  }) as never);
  operations = [];
  attempts = [];
  mockAppState = 'active';
  mockOffline = false;
  recover.mockClear();
  listInFlight.mockClear();
  listPrepared.mockClear();
});
afterEach(() => {
  stop?.();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

const advance = (ms: number) => jest.advanceTimersByTimeAsync(ms);

it('recovers an executing receive every 30 s, independent of the nearby journal', async () => {
  operations = [{ id: 'receive-a', state: 'executing' }];
  stop = startReceiveRecovery(manager, () => true);
  await advance(0);
  // Startup recovery has just run: the first sweep is due 30 s later.
  expect(recover).not.toHaveBeenCalled();
  await advance(30_000);
  expect(recover).toHaveBeenCalledTimes(1);
  await advance(30_000);
  expect(recover).toHaveBeenCalledTimes(2);
  // Recovered: the loop reads once more, sees nothing in flight and stops.
  operations = [{ id: 'receive-a', state: 'finalized' }];
  await advance(5_000);
  const reads = listInFlight.mock.calls.length;
  await advance(10 * 60_000);
  expect(listInFlight.mock.calls.length).toBe(reads);
  expect(recover).toHaveBeenCalledTimes(2);
});

it('with no receive in flight reads once and then schedules nothing', async () => {
  stop = startReceiveRecovery(manager, () => true);
  await advance(10 * 60_000);
  expect(listInFlight).toHaveBeenCalledTimes(1);
  expect(recover).not.toHaveBeenCalled();
});

it('finds a receive that goes executing without an event, however long it sat prepared', async () => {
  stop = startReceiveRecovery(manager, () => true);
  await advance(0);
  operations = [{ id: 'receive-b', state: 'prepared' }];
  onPrepared!();
  await advance(10 * 60_000);
  expect(recover).not.toHaveBeenCalled();
  operations[0].state = 'executing'; // execute() lost its mint response
  await advance(30_000);
  expect(recover).toHaveBeenCalledTimes(1);
});

it('looks again within 5 s of a receive being prepared', async () => {
  stop = startReceiveRecovery(manager, () => true);
  await advance(60_000);
  operations = [{ id: 'receive-b', state: 'prepared' }];
  onPrepared!();
  operations[0].state = 'executing';
  await advance(5_000);
  expect(recover).toHaveBeenCalledTimes(1);
});

it.each(['received', 'validating', 'receiving'])(
  'recovers a payment-request attempt left %s with no receive executing',
  async (state) => {
    attempts = [state];
    stop = startReceiveRecovery(manager, () => true);
    await advance(30_000);
    expect(recover).toHaveBeenCalledTimes(1);
    attempts = ['finalized'];
    await advance(10 * 60_000);
    expect(recover).toHaveBeenCalledTimes(1);
  }
);

it('keeps a forced pass that lands while another pass is running', async () => {
  operations = [{ id: 'receive-a', state: 'executing' }];
  stop = startReceiveRecovery(manager, () => true); // its first read is under way
  for (const listener of mockAppListeners) listener('active');
  await advance(0);
  expect(recover).toHaveBeenCalledTimes(1);
});

it("reads the pending attempts from a real Coco manager's repository", async () => {
  jest.useRealTimers();
  const repo = new MemoryRepositories();
  const real = await openLocalCocoManager({ repo, seedGetter: async () => new Uint8Array(64) });
  expect(await hasPendingReceiveAttempts(real)).toBe(false);
  await repo.paymentRequestReceiveAttemptRepository.create({
    id: 'attempt-a',
    requestOperationId: 'request-a',
    transport: 'inband',
    payloadHash: 'hash',
    mintUrl: 'https://mint.example',
    unit: 'sat',
    grossAmount: Amount.from(1),
    state: 'validating',
    createdAt: 1,
    updatedAt: 1,
  });
  expect(await hasPendingReceiveAttempts(real)).toBe(true);
  await real.dispose();
});

it('recovers at once on return to the foreground or to the network', async () => {
  operations = [{ id: 'receive-a', state: 'executing' }];
  stop = startReceiveRecovery(manager, () => true);
  await advance(0);
  for (const listener of mockAppListeners) listener('active');
  await advance(0);
  expect(recover).toHaveBeenCalledTimes(1);
  mockOffline = true;
  for (const listener of mockOfflineListeners) listener();
  mockOffline = false;
  for (const listener of mockOfflineListeners) listener();
  await advance(0);
  expect(recover).toHaveBeenCalledTimes(2);
});

it('does nothing in the background or once the manager is retired', async () => {
  operations = [{ id: 'receive-a', state: 'executing' }];
  let live = true;
  mockAppState = 'background';
  stop = startReceiveRecovery(manager, () => live);
  await advance(5 * 60_000);
  expect(listInFlight).not.toHaveBeenCalled();
  mockAppState = 'active';
  for (const listener of mockAppListeners) listener('active');
  await advance(0);
  expect(recover).toHaveBeenCalledTimes(1);
  live = false;
  await advance(5 * 60_000);
  expect(recover).toHaveBeenCalledTimes(1);
});
