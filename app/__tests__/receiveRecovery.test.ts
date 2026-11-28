/** @jest-environment node */
import type { Manager } from '@cashu/coco-core';

import { startReceiveRecovery } from '@/runtime/receiveRecovery';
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
}));
jest.mock('@/shared/stores/global/walletLifecycleStore', () => ({
  useWalletLifecycleStore: { getState: () => ({ restoreStatus: 'complete' }) },
}));

type Op = { id: string; state: string };
let operations: Op[];
let onPrepared: ((payload: { operationId: string }) => void) | undefined;
const recover = jest.fn(async () => undefined);
const listInFlight = jest.fn(async () => operations.filter((op) => op.state === 'executing'));
const get = jest.fn(async (id: string) => operations.find((op) => op.id === id) ?? null);
const manager = {
  ops: { receive: { listInFlight, get } },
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
  mockAppState = 'active';
  mockOffline = false;
  recover.mockClear();
  listInFlight.mockClear();
  get.mockClear();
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

it('watches a prepared receive that goes executing without an event', async () => {
  stop = startReceiveRecovery(manager, () => true);
  await advance(0);
  operations = [{ id: 'receive-b', state: 'prepared' }];
  onPrepared!({ operationId: 'receive-b' });
  operations[0].state = 'executing'; // execute() lost its mint response
  await advance(35_000);
  expect(recover).toHaveBeenCalledTimes(1);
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
