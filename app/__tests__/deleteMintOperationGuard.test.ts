/**
 * @jest-environment node
 *
 * Recovery drops mint operations that were pending when it listed them. The
 * list is a snapshot: by the time one is dropped, Coco's processor may have
 * started issuing it. The seam drops only one that is still pending, and
 * reads that and deletes in one of Coco's transactions, so Coco cannot start
 * issuing in between. A real Coco manager runs over its in-memory storage,
 * which queues transactions and plain statements as the SQLite one does.
 */
import {
  Amount,
  initializeCoco,
  MemoryRepositories,
  type Manager,
  type MintOperation,
} from '@cashu/coco-core';

import { deleteMintOperation } from '@/shared/lib/cashu/managerInternals';
import { cashuLog } from '@/shared/lib/logger';

jest.mock('@/shared/lib/logger', () => ({
  __esModule: true,
  cashuLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const MINT = 'https://mint.example';

function operation(
  id: string,
  state: 'pending' | 'executing' | 'finalized' | 'failed'
): MintOperation {
  const now = Date.now();
  return {
    id,
    mintUrl: MINT,
    method: 'bolt11',
    methodData: {},
    quoteId: `quote-${id}`,
    amount: Amount.from(1),
    unit: 'sat',
    state,
    request: 'test-invoice',
    expiry: null,
    outputData: { keep: [], send: [] },
    createdAt: now,
    updatedAt: now,
  };
}

let manager: Manager;

async function setup() {
  const repos = new MemoryRepositories();
  manager = await initializeCoco({
    repo: repos,
    seedGetter: async () => new Uint8Array(64).fill(1),
  });
  /**
   * What Coco does when it starts issuing (`reserveMintQuoteForExecution`):
   * one transaction that moves a pending operation to executing, and leaves
   * anything else alone. Resolves to whether it started.
   */
  const startIssuing = (id: string) =>
    repos.withTransaction(async ({ mintOperationRepository: tx }) => {
      const current = await tx.getById(id);
      if (current?.state !== 'pending') return false;
      await tx.update({ ...current, state: 'executing' });
      return true;
    });
  return { repos, repo: repos.mintOperationRepository, startIssuing };
}

beforeEach(() => jest.clearAllMocks());
afterEach(() => manager.dispose());

it('drops an operation that is still pending', async () => {
  const { repo } = await setup();
  await repo.create(operation('op', 'pending'));

  await expect(deleteMintOperation(manager, 'op')).resolves.toBe(true);

  expect(await repo.getById('op')).toBeNull();
});

it.each(['executing', 'finalized', 'failed'] as const)(
  'keeps an operation that has moved on to %s since it was listed',
  async (state) => {
    const { repo } = await setup();
    await repo.create(operation('op', 'pending'));
    const listed = await manager.ops.mint.listPending();
    expect(listed.map((op) => op.id)).toEqual(['op']);
    await repo.update(operation('op', state));

    const dropped = await deleteMintOperation(manager, listed[0].id);

    expect((await repo.getById('op'))?.state).toBe(state);
    expect(dropped).toBe(false);
    expect(cashuLog.info).toHaveBeenCalledWith(
      'cashu.manager_internals.mint_operation_delete.kept',
      { id: 'op', state }
    );
  }
);

// Coco starts issuing right behind the seam's first look at the operation.
// Reading and deleting as two statements let that land between them: the
// seam saw "pending", Coco moved it to executing, the seam deleted it.
it('never deletes an operation Coco starts issuing while it is being dropped', async () => {
  const { repo, startIssuing } = await setup();
  await repo.create(operation('op', 'pending'));

  const dropping = deleteMintOperation(manager, 'op');
  const issuing = startIssuing('op');
  const [dropped, started] = await Promise.all([dropping, issuing]);

  // One of the two won, whole: an operation Coco started is still there.
  expect(dropped).toBe(!started);
  expect((await repo.getById('op'))?.state).toBe(started ? 'executing' : undefined);
});

it('keeps an operation Coco was already starting to issue when the drop was asked for', async () => {
  const { repo, startIssuing } = await setup();
  await repo.create(operation('op', 'pending'));

  const issuing = startIssuing('op');
  const dropping = deleteMintOperation(manager, 'op');

  await expect(issuing).resolves.toBe(true);
  await expect(dropping).resolves.toBe(false);
  expect((await repo.getById('op'))?.state).toBe('executing');
});

it('does nothing for an operation that is already gone', async () => {
  await setup();

  await expect(deleteMintOperation(manager, 'missing')).resolves.toBe(false);
});

it('deletes nothing when the operation cannot be read', async () => {
  const { repos, repo } = await setup();
  await repo.create(operation('op', 'pending'));
  jest.spyOn(repos, 'withTransaction').mockRejectedValueOnce(new Error('database is locked'));

  await expect(deleteMintOperation(manager, 'op')).rejects.toThrow('database is locked');

  expect((await repo.getById('op'))?.state).toBe('pending');
});
