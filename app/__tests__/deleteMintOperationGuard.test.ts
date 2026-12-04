/**
 * @jest-environment node
 *
 * After a restore, recovery drops a pending mint operation that can never
 * mint. An operation leads to money, so the seam drops one only on evidence:
 * one of its outputs is already stored as a proof (the mint signed it for
 * something else), it is still pending, and it is not the receiving side of a
 * rebalance swap. The list recovery works from is a snapshot: by the time an
 * operation is dropped, Coco's processor may have started issuing it. So all
 * of it is read, and the delete made, in one of Coco's transactions, where
 * Coco cannot start issuing in between. A real Coco manager runs over its
 * in-memory storage, which queues transactions and plain statements as the
 * SQLite one does.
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
const KEYSET = '009a1f293253e41e';
/** The secret of the one output every operation here was built on. */
const secretOf = (id: string) => `secret-${id}`;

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
    outputData: {
      keep: [
        {
          blindedMessage: { amount: 1, id: KEYSET, B_: `02${'b'.repeat(64)}` },
          blindingFactor: '01',
          secret: Buffer.from(secretOf(id)).toString('hex'),
        },
      ],
      send: [],
    },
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
  /** A restore found the operation's output already signed, and stored the proof. */
  const storeOutputOf = (id: string) =>
    repos.proofRepository.saveProofs(MINT, [
      {
        id: KEYSET,
        amount: Amount.from(1),
        secret: secretOf(id),
        C: `02${'c'.repeat(64)}`,
        mintUrl: MINT,
        unit: 'sat',
        state: 'spent',
      },
    ]);
  /** A pending operation built on an output the mint had already signed. */
  const staleOperation = async (id: string) => {
    await repos.mintOperationRepository.create(operation(id, 'pending'));
    await storeOutputOf(id);
  };
  return {
    repos,
    repo: repos.mintOperationRepository,
    startIssuing,
    storeOutputOf,
    staleOperation,
  };
}

beforeEach(() => jest.clearAllMocks());
afterEach(() => manager.dispose());

it('drops a pending operation one of whose outputs is already stored as a proof', async () => {
  const { repo, staleOperation } = await setup();
  await staleOperation('op');

  await expect(deleteMintOperation(manager, 'op')).resolves.toBe(true);

  expect(await repo.getById('op')).toBeNull();
});

it('keeps a pending operation none of whose outputs is stored: nothing says it cannot mint', async () => {
  const { repo, storeOutputOf } = await setup();
  await repo.create(operation('op', 'pending'));
  // Another operation's output is stored, at this mint.
  await storeOutputOf('another');

  await expect(deleteMintOperation(manager, 'op')).resolves.toBe(false);

  expect((await repo.getById('op'))?.state).toBe('pending');
  expect(cashuLog.info).toHaveBeenCalledWith('cashu.manager_internals.mint_operation_delete.kept', {
    id: 'op',
    why: 'no-stored-output',
  });
});

it.each([
  ['by its operation', { destinationOperationId: 'op' }],
  ['by its quote', { destinationQuote: { mintUrl: MINT, method: 'bolt11', quoteId: 'quote-op' } }],
] as const)('never drops the receiving side of a rebalance swap, known %s', async (_name, link) => {
  const { repos, repo, staleOperation } = await setup();
  await staleOperation('op');
  const now = Date.now();
  await repos.mintSwap.operationRepository.create({
    id: 'swap',
    revision: 0,
    state: 'preparing',
    sourceMintUrl: 'https://source.example',
    destinationMintUrl: MINT,
    unit: 'sat',
    destinationAmount: Amount.from(1),
    sourceQuote: { mintUrl: 'https://source.example', method: 'bolt11', quoteId: 'melt-quote' },
    destinationQuote: { mintUrl: MINT, method: 'bolt11', quoteId: 'another-quote' },
    sourceOperationId: 'melt-op',
    destinationOperationId: 'another-op',
    paymentRequestHash: 'a'.repeat(64),
    createdAt: now,
    updatedAt: now,
    stateEnteredAt: now,
    retry: { attemptCount: 0, lastAttemptAt: null, nextAttemptAt: now, lastError: null },
    ...link,
  });

  await expect(deleteMintOperation(manager, 'op')).resolves.toBe(false);

  expect((await repo.getById('op'))?.state).toBe('pending');
  expect(cashuLog.info).toHaveBeenCalledWith('cashu.manager_internals.mint_operation_delete.kept', {
    id: 'op',
    why: 'swap-child',
  });
});

it.each(['executing', 'finalized', 'failed'] as const)(
  'keeps an operation that has moved on to %s since it was listed',
  async (state) => {
    const { repo, staleOperation } = await setup();
    await staleOperation('op');
    const listed = await manager.ops.mint.listPending();
    expect(listed.map((op) => op.id)).toEqual(['op']);
    await repo.update(operation('op', state));

    const dropped = await deleteMintOperation(manager, listed[0].id);

    expect((await repo.getById('op'))?.state).toBe(state);
    expect(dropped).toBe(false);
    expect(cashuLog.info).toHaveBeenCalledWith(
      'cashu.manager_internals.mint_operation_delete.kept',
      { id: 'op', why: state }
    );
  }
);

// Coco starts issuing right behind the seam's first look at the operation.
// Reading and deleting as two statements let that land between them: the
// seam saw "pending", Coco moved it to executing, the seam deleted it.
it('never deletes an operation Coco starts issuing while it is being dropped', async () => {
  const { repo, startIssuing, staleOperation } = await setup();
  await staleOperation('op');

  const dropping = deleteMintOperation(manager, 'op');
  const issuing = startIssuing('op');
  const [dropped, started] = await Promise.all([dropping, issuing]);

  // One of the two won, whole: an operation Coco started is still there.
  expect(dropped).toBe(!started);
  expect((await repo.getById('op'))?.state).toBe(started ? 'executing' : undefined);
});

it('keeps an operation Coco was already starting to issue when the drop was asked for', async () => {
  const { repo, startIssuing, staleOperation } = await setup();
  await staleOperation('op');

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
  const { repos, repo, staleOperation } = await setup();
  await staleOperation('op');
  jest.spyOn(repos, 'withTransaction').mockRejectedValueOnce(new Error('database is locked'));

  await expect(deleteMintOperation(manager, 'op')).rejects.toThrow('database is locked');

  expect((await repo.getById('op'))?.state).toBe('pending');
});
