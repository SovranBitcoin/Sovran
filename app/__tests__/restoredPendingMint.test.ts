/**
 * @jest-environment node
 *
 * A wallet restored from its phrase starts counting its outputs from zero, so
 * a Lightning receive it prepares before the restore has caught up is built on
 * outputs the mint signed long ago. The mint refuses those. What recovery does
 * about such an operation after a restore is pinned here against the installed
 * Coco over its in-memory storage and a mint that signs; only the network is
 * faked.
 */
import { initializeCoco, MemoryRepositories, type Manager } from '@cashu/coco-core';

import { deleteMintOperation, restoreKeysetForMint } from '@/shared/lib/cashu/managerInternals';

import { signingMint } from './helpers/signingMint';

jest.mock('@/shared/lib/logger', () => ({
  cashuLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  mintUrlLogFields: jest.fn(() => ({})),
}));

const MINT = 'https://mint.example';
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(holds: () => Promise<boolean> | boolean, withinMs = 4_000) {
  const end = Date.now() + withinMs;
  while (Date.now() < end) {
    if (await holds()) return;
    await pause(20);
  }
  throw new Error('did not happen in time');
}

let mint: ReturnType<typeof signingMint>;
const open: Manager[] = [];

/** A wallet on the one seed. A new `repo` is a phone restored from the phrase: its counters start at zero. */
async function openWallet(repo = new MemoryRepositories()): Promise<Manager> {
  const manager = await initializeCoco({
    repo,
    seedGetter: async () => new Uint8Array(64).fill(1),
    webSocketFactory: () => mint.socket(),
    // Polling is slowed past the length of a test: Coco learns of a payment when the test says so.
    subscriptions: { slowPollingIntervalMs: 600_000, fastPollingIntervalMs: 600_000 },
    processors: { mintOperationProcessor: { processIntervalMs: 20 } },
  });
  open.push(manager);
  await manager.mint.addMint(MINT, { trusted: true });
  return manager;
}
const balance = async (manager: Manager) =>
  Number(String((await manager.wallet.balances.byMint())[MINT]?.total ?? 0));

/** A Lightning receive as the app prepares one: a quote and its pending operation. */
async function prepareReceive(manager: Manager, amount: number) {
  const quote = await manager.quotes.mint.create({
    mintUrl: MINT,
    method: 'bolt11',
    amount: { amount, unit: 'sat' },
  });
  const operation = await manager.ops.mint.prepare({ quote, amount });
  return { quoteId: quote.quoteId, operationId: operation.id };
}
/** The invoice is paid and Coco hears of it. */
async function pay(manager: Manager, quoteId: string) {
  mint.quotes.get(quoteId)!.paid = true;
  await manager.quotes.mint.refresh({ mintUrl: MINT, quoteId });
}
/** The wallet as it was before the phone was lost: it minted `amount`, using the first outputs of the seed. */
async function earlierWalletMinted(amount: number) {
  const earlier = await openWallet();
  const { quoteId } = await prepareReceive(earlier, amount);
  await pay(earlier, quoteId);
  await until(async () => (await balance(earlier)) === amount);
}
/** Recovery's restore of the mint, keyset by keyset, then its clean-up of what was pending before. */
async function restoreThenCleanUp(manager: Manager, cleanUp: boolean) {
  const pendingBefore = await manager.ops.mint.listPending();
  for (const keyset of (await manager.mint.addMint(MINT)).keysets) {
    await restoreKeysetForMint(manager, { mintUrl: MINT, keysetId: keyset.id, unit: 'sat' });
  }
  const dropped: string[] = [];
  if (cleanUp) {
    for (const { id } of pendingBefore)
      if (await deleteMintOperation(manager, id)) dropped.push(id);
  }
  return dropped;
}
const operationsFor = async (manager: Manager, quoteId: string) =>
  (await manager.ops.mint.listByQuote({ mintUrl: MINT, quoteId })).map((op) => op.state);

beforeEach(() => {
  mint = signingMint();
  jest.spyOn(globalThis, 'fetch').mockImplementation(mint.fetch as typeof fetch);
});
afterEach(async () => {
  for (const manager of open.splice(0)) await manager.dispose();
  jest.restoreAllMocks();
});

describe('a receive prepared on outputs the mint had already signed', () => {
  // Why the clean-up exists. Coco finds the operation's outputs among the
  // restored proofs and takes that as the invoice having been minted. When
  // this stops holding, Coco settles such an operation itself and the
  // clean-up can go.
  it('is marked finished by Coco when left alone, and its paid invoice is never minted', async () => {
    await earlierWalletMinted(10);
    const repo = new MemoryRepositories();
    const restored = await openWallet(repo);
    const { quoteId } = await prepareReceive(restored, 10);
    await restoreThenCleanUp(restored, false);
    expect(await balance(restored)).toBe(10);

    await pay(restored, quoteId);
    await until(async () => (await operationsFor(restored, quoteId)).includes('finalized'));

    // History says 10 sats were received. They were not: the mint still holds them.
    expect(await operationsFor(restored, quoteId)).toEqual(['finalized']);
    expect(mint.quote(quoteId)).toMatchObject({ state: 'PAID', amount_issued: 0 });
    expect(await balance(restored)).toBe(10);

    // Nor on the next start.
    await restored.dispose();
    open.splice(open.indexOf(restored), 1);
    const reopened = await openWallet(repo);
    await pause(300);
    expect(mint.quote(quoteId)).toMatchObject({ state: 'PAID', amount_issued: 0 });
    expect(await balance(reopened)).toBe(10);
  });

  it('is dropped after the restore, and its invoice, paid afterwards, is minted in the same session', async () => {
    await earlierWalletMinted(10);
    const restored = await openWallet();
    const { quoteId, operationId } = await prepareReceive(restored, 10);

    expect(await restoreThenCleanUp(restored, true)).toEqual([operationId]);

    await pay(restored, quoteId);
    await until(async () => (await balance(restored)) === 20);
    expect(mint.quote(quoteId)).toMatchObject({ state: 'ISSUED' });
    expect(await operationsFor(restored, quoteId)).toEqual(['finalized']);
  });

  it('is dropped when only some of its outputs had been signed', async () => {
    // The earlier wallet used one output (8); this receive of 10 needs two (8 and 2).
    await earlierWalletMinted(8);
    const restored = await openWallet();
    const { quoteId, operationId } = await prepareReceive(restored, 10);

    expect(await restoreThenCleanUp(restored, true)).toEqual([operationId]);

    await pay(restored, quoteId);
    await until(async () => (await balance(restored)) === 18);
    expect(mint.quote(quoteId)).toMatchObject({ state: 'ISSUED' });
  });
});

describe('a healthy receive that is pending when a restore runs', () => {
  it('is kept, and is minted without a restart when its invoice is paid', async () => {
    await earlierWalletMinted(10);
    const restored = await openWallet();
    // The restore has caught the counters up, so this receive is built on fresh outputs.
    await restoreThenCleanUp(restored, false);
    const { quoteId, operationId } = await prepareReceive(restored, 10);

    expect(await restoreThenCleanUp(restored, true)).toEqual([]);

    await pay(restored, quoteId);
    await until(async () => (await balance(restored)) === 20);
    expect((await restored.ops.mint.get(operationId))?.state).toBe('finalized');
    expect(mint.issueRequests).toBe(2);
  });

  it('is kept when Coco had already seen its invoice paid at a mint it could not issue from', async () => {
    const restored = await openWallet();
    const { quoteId, operationId } = await prepareReceive(restored, 10);
    // Paid while the mint was not trusted: the claim does not start, and Coco says no more about it.
    await restored.mint.untrustMint(MINT);
    await pay(restored, quoteId);
    await pause(100);
    await restored.mint.trustMint(MINT);

    expect(await restoreThenCleanUp(restored, true)).toEqual([]);

    // Still there for the app's own claim of known payments to finish in this session.
    expect((await restored.ops.mint.get(operationId))?.state).toBe('pending');
    await restored.ops.mint.finalize(operationId);
    expect(await balance(restored)).toBe(10);
  });
});
