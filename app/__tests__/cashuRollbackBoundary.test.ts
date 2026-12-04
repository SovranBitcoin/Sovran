/**
 * @jest-environment node
 *
 * The app's `attemptRollback` (a row's swipe and "cancel all" in Transactions)
 * runs the wallet's own `rollbackSend`: which Coco send call that makes for
 * each operation state, and what the app is told. Only the Coco manager is fake.
 */

import { attemptRollback } from '@/shared/lib/cashu/utils';

type SendState = 'init' | 'prepared' | 'executing' | 'pending' | 'finalized' | 'rolled_back';
type Operation = { id: string; state: SendState } & Record<string, unknown>;

function createManager(operation: Operation | null, extras: Record<string, unknown> = {}) {
  const send = {
    get: jest.fn(async () => operation),
    cancel: jest.fn(async () => undefined),
    reclaim: jest.fn(async () => undefined),
  };
  return {
    send,
    manager: { ops: { send }, ...extras } as unknown as Parameters<typeof attemptRollback>[0],
  };
}

beforeEach(() => {
  for (const level of ['debug', 'info', 'warn', 'error', 'log'] as const) {
    jest.spyOn(console, level).mockImplementation(() => undefined);
  }
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('attemptRollback', () => {
  it('cancels a prepared send and reports success', async () => {
    const { manager, send } = createManager({ id: 'op-1', state: 'prepared' });

    await expect(attemptRollback(manager, 'op-1')).resolves.toBe(true);

    expect(send.get).toHaveBeenCalledWith('op-1');
    expect(send.cancel).toHaveBeenCalledWith('op-1');
    expect(send.reclaim).not.toHaveBeenCalled();
  });

  it.each(['pending', 'executing'] as const)(
    'reclaims a %s send instead of cancelling it',
    async (state) => {
      const { manager, send } = createManager({ id: 'op-2', state });

      await expect(attemptRollback(manager, 'op-2')).resolves.toBe(true);

      expect(send.reclaim).toHaveBeenCalledWith('op-2');
      expect(send.cancel).not.toHaveBeenCalled();
    }
  );

  it('touches nothing and reports failure for a finalized send', async () => {
    const { manager, send } = createManager({ id: 'op-3', state: 'finalized' });

    await expect(attemptRollback(manager, 'op-3')).resolves.toBe(false);

    expect(send.cancel).not.toHaveBeenCalled();
    expect(send.reclaim).not.toHaveBeenCalled();
  });

  // Nothing of these is out: one was taken back before (a row's own cancel
  // finishing while "cancel all" was on another send), one never left.
  it.each(['rolled_back', 'init'] as const)(
    'touches nothing and reports a %s send as back',
    async (state) => {
      const { manager, send } = createManager({ id: 'op-3', state });

      await expect(attemptRollback(manager, 'op-3')).resolves.toBe(true);

      expect(send.cancel).not.toHaveBeenCalled();
      expect(send.reclaim).not.toHaveBeenCalled();
    }
  );

  // Coco resolves a reclaim it skipped because the mint's fee would consume
  // the send, and ends the send as rolled back. Nothing was swapped, so
  // whoever holds the token can still spend it.
  it('reports failure when the reclaim resolved without swapping the send at the mint', async () => {
    const { manager, send } = createManager(
      { id: 'op-6', state: 'pending', mintUrl: 'https://mint.example' },
      // Coco's events can be heard, and none says proofs were spent or saved.
      { on: () => () => undefined }
    );

    await expect(attemptRollback(manager, 'op-6')).resolves.toBe(false);
    expect(send.reclaim).toHaveBeenCalledWith('op-6');
  });

  it('reports failure for a rolled-back send whose token left and was never swapped back', async () => {
    const { manager, send } = createManager({
      id: 'op-7',
      state: 'rolled_back',
      token: { mint: 'https://mint.example', proofs: [] },
    });

    await expect(attemptRollback(manager, 'op-7')).resolves.toBe(false);
    expect(send.reclaim).not.toHaveBeenCalled();
  });

  it('touches nothing and reports failure for an operation Coco does not know', async () => {
    const { manager, send } = createManager(null);

    await expect(attemptRollback(manager, 'missing')).resolves.toBe(false);

    expect(send.cancel).not.toHaveBeenCalled();
    expect(send.reclaim).not.toHaveBeenCalled();
  });

  it('reports failure instead of rejecting when the reclaim throws', async () => {
    const { manager, send } = createManager({ id: 'op-4', state: 'pending' });
    send.reclaim.mockRejectedValueOnce(new Error('mint unreachable'));

    // QUIRK: the error is logged and flattened to false, so a caller cannot tell "mint
    // unreachable" from "nothing to roll back". A fix that surfaces the error should change
    // this assertion on purpose.
    await expect(attemptRollback(manager, 'op-4')).resolves.toBe(false);
  });

  it('reports failure instead of rejecting when reading the operation throws', async () => {
    const { manager, send } = createManager({ id: 'op-5', state: 'prepared' });
    send.get.mockRejectedValueOnce(new Error('database is locked'));

    // QUIRK: same flattening as above.
    await expect(attemptRollback(manager, 'op-5')).resolves.toBe(false);
    expect(send.cancel).not.toHaveBeenCalled();
  });
});
