/**
 * @jest-environment node
 */

import type { SendHistoryEntry } from '@cashu/coco-core';

import { pendingSweepOf, reclaimPendingSend } from '@/features/transactions/lib/pendingSweep';
import { useRollbackStore } from '@/shared/stores/runtime/rollbackStore';

const send = (state: string, amount: number, unit = 'sat') =>
  ({
    type: 'send',
    state,
    amount,
    unit,
    operationId: `op-${state}-${amount}`,
  }) as unknown as SendHistoryEntry;

// "Cancel N pending" must say what the press will do. Offline, only a
// `prepared` send can be taken back, so that is all the button counts.
describe('pendingSweepOf', () => {
  const prepared = send('prepared', 21);
  const pending = send('pending', 100);

  it('covers every pending send online', () => {
    expect(pendingSweepOf([prepared, pending], false, 'usd')).toEqual({
      targets: [prepared, pending],
      label: 'Cancel 2 pending',
      accessibilityLabel: 'Cancel 2 pending, 121 SAT',
    });
  });

  it('offline, counts and sums only what it will cancel', () => {
    expect(pendingSweepOf([prepared, pending], true, 'usd')).toEqual({
      targets: [prepared],
      label: 'Cancel 1 pending',
      accessibilityLabel: 'Cancel 1 pending, 21 SAT',
    });
  });

  it('offers nothing when there is nothing it could cancel', () => {
    expect(pendingSweepOf([pending], true, 'usd')).toBeNull();
    expect(pendingSweepOf([], false, 'usd')).toBeNull();
  });
});

// A row's own cancel and "Cancel N pending" can both reach one send. Only one
// take-back of it may run, and only that one says how it ended.
describe('reclaimPendingSend', () => {
  type Operation = { id: string; state: string };

  function wallet() {
    let state = 'pending';
    let finishReclaim!: () => void;
    const send = {
      get: jest.fn(async (id: string): Promise<Operation> => ({ id, state })),
      cancel: jest.fn(async () => undefined),
      // Coco refuses a second reclaim at once while the first holds the send.
      reclaim: jest
        .fn<Promise<void>, []>()
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finishReclaim = () => {
                state = 'rolled_back';
                resolve();
              };
            })
        )
        .mockRejectedValue(new Error('Operation is already in progress')),
    };
    return {
      send,
      manager: { ops: { send } } as unknown as Parameters<typeof reclaimPendingSend>[0],
      finishReclaim: () => finishReclaim(),
    };
  }
  const inFlight = (id: string) => useRollbackStore.getState().inFlight.has(id);

  beforeEach(() => {
    for (const level of ['debug', 'info', 'warn', 'error', 'log'] as const) {
      jest.spyOn(console, level).mockImplementation(() => undefined);
    }
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reports whether a take-back of the send is already running', () => {
    const { start, fail } = useRollbackStore.getState();
    expect(start('op-start')).toBe(true);
    expect(start('op-start')).toBe(false);
    fail('op-start');
    expect(start('op-start')).toBe(true);
    fail('op-start');
  });

  it('does nothing for a send that is already being taken back', async () => {
    const { manager, send, finishReclaim } = wallet();
    const first = reclaimPendingSend(manager, 'op-twice');
    await new Promise((resolve) => setImmediate(resolve));

    // Neither a success nor a failure: the first call reports the outcome.
    await expect(reclaimPendingSend(manager, 'op-twice')).resolves.toBeNull();
    expect(send.get).toHaveBeenCalledTimes(1);
    // The row keeps its spinner until the take-back that is running ends.
    expect(inFlight('op-twice')).toBe(true);

    finishReclaim();
    await expect(first).resolves.toBe(true);
    expect(send.reclaim).toHaveBeenCalledTimes(1);
    expect(inFlight('op-twice')).toBe(false);
  });

  it('does not report a failure for a send whose own cancel finished first', async () => {
    // "Cancel N pending" lists its sends when pressed. A row's cancel of one
    // of them can finish while it is on another; reaching that send, it
    // finds it taken back.
    const { manager, send, finishReclaim } = wallet();
    const row = reclaimPendingSend(manager, 'op-row');
    await new Promise((resolve) => setImmediate(resolve));
    finishReclaim();
    await expect(row).resolves.toBe(true);

    await expect(reclaimPendingSend(manager, 'op-row')).resolves.toBe(true);
    expect(send.reclaim).toHaveBeenCalledTimes(1);
    expect(inFlight('op-row')).toBe(false);
  });
});
