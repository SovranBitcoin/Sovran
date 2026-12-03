/**
 * A Lightning invoice that a 0.0.1 to 0.0.40 build created, that was paid, and
 * whose ecash was never minted. The old row is on disk as those builds wrote
 * it, the installed Coco runs over its in-memory storage, and the mint signs;
 * only the network is faked. Coco is handed the mint's own answer about the
 * quote and mints it through its ordinary mint operation.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { initializeCoco, MemoryRepositories, type Manager } from '@cashu/coco-core';

import { claimLegacyEcash } from '@/shared/lib/cashu/legacyEcashClaim';
import { retrieveMnemonic } from '@/shared/lib/nostr/secureStorage';
import { useLegacyEcashStore } from '@/shared/stores/global/legacyEcashStore';
import { useProfileStore } from '@/shared/stores/global/profileStore';

import { signingMint } from './helpers/signingMint';

jest.mock('@react-native-async-storage/async-storage', () => {
  const disk = new Map<string, string>();
  return {
    disk,
    getItem: jest.fn(async (key: string) => disk.get(key) ?? null),
    setItem: jest.fn(async (key: string, value: string) => void disk.set(key, value)),
    removeItem: jest.fn(async (key: string) => void disk.delete(key)),
  };
});
const mockDisk = (AsyncStorage as unknown as { disk: Map<string, string> }).disk;
jest.mock('@/shared/lib/nostr/secureStorage', () => ({
  ...jest.requireActual('@/shared/lib/nostr/secureStorage'),
  retrieveMnemonic: jest.fn(),
}));
jest.mock('@/shared/lib/logger', () => {
  const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { ...jest.requireActual('@/shared/lib/logger'), cashuLog: log, storeLog: log };
});

const ROW = 'persist:SOVRAN';
const MINT = 'https://mint.example';
const AMOUNT = 21;
const HOUR_MS = 60 * 60 * 1000;
// The published BIP-39 test phrase; no wallet holds it.
const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const PUBKEY = 'a'.repeat(64);

/** The row with one Lightning receive as 0.0.13 and later stored it, never marked paid. */
const rowWithInvoice = (quote: string) =>
  JSON.stringify({
    cashu: JSON.stringify({
      profiles: [
        {
          selectedMint: MINT,
          mints: [MINT],
          proofs: {},
          counters: {},
          keysets: {},
          transactions: [
            {
              type: 'lightning',
              transactionType: 'receive',
              request: 'lnbc1fixture',
              mintQuote: { quote, request: 'lnbc1fixture' },
              mintUrl: MINT,
              amount: AMOUNT,
              unit: 'sat',
              paid: false,
            },
          ],
        },
      ],
      keysets: {},
      keys: {},
      info: {},
    }),
    nostr: JSON.stringify({
      currentProfile: { id: 0, mnemonic: PHRASE, pubkey: PUBKEY },
      profiles: [{ mnemonic: PHRASE, pubkey: PUBKEY }],
    }),
    settings: '{}',
    _persist: '{"version":120,"rehydrated":true}',
  });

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
/** The mint's side of the wire: Coco and cashu-ts call the global fetch. */
let wire: jest.SpiedFunction<typeof fetch>;
let repo: MemoryRepositories;
let manager: Manager;
/** How far the phone's clock has been moved on. */
let skewMs = 0;

/** Opens the wallet as a launch does. The same `repo` is the same wallet database. */
async function openWallet(): Promise<Manager> {
  manager = await initializeCoco({
    repo,
    seedGetter: async () =>
      new Uint8Array(64).fill(useProfileStore.getState().activeAccountIndex + 1),
    webSocketFactory: () => mint.socket(),
    // Polling is slowed past the length of a test: what mints here is the hand-over.
    subscriptions: { slowPollingIntervalMs: 600_000, fastPollingIntervalMs: 600_000 },
    processors: { mintOperationProcessor: { processIntervalMs: 20 } },
  });
  return manager;
}
const balance = async () =>
  Number(String((await manager.wallet.balances.byMint())[MINT]?.total ?? 0));
const quoteRecords = () => Object.values(useLegacyEcashStore.getState().quotes);
const minted = () => mint.quotes.get('q1')?.issued === true;

beforeEach(async () => {
  mockDisk.clear();
  skewMs = 0;
  const realNow = Date.now.bind(Date);
  jest.spyOn(Date, 'now').mockImplementation(() => realNow() + skewMs);
  mint = signingMint();
  mint.quotes.set('q1', { amount: AMOUNT, paid: true, issued: false });
  wire = jest.spyOn(globalThis, 'fetch').mockImplementation(mint.fetch as typeof fetch);
  jest.mocked(retrieveMnemonic).mockResolvedValue(PHRASE);
  await useProfileStore.persist.rehydrate();
  useProfileStore.setState({
    profiles: [{ accountIndex: 0, pubkey: PUBKEY, addedAt: 1 }],
    activeAccountIndex: 0,
  });
  useLegacyEcashStore.setState(useLegacyEcashStore.getInitialState(), true);
  await useLegacyEcashStore.persist.rehydrate();
  mockDisk.set(ROW, rowWithInvoice('q1'));
  repo = new MemoryRepositories();
  await openWallet();
});

afterEach(async () => {
  await manager.dispose();
  jest.restoreAllMocks();
});

it('mints the invoice into the wallet once, then removes the row when the mint says it has issued', async () => {
  await manager.mint.addMint(MINT, { trusted: true });

  await claimLegacyEcash(manager, () => true);
  await until(minted);
  await until(async () => (await balance()) === AMOUNT);

  // It is in history as any Lightning receive is.
  expect(await manager.history.getPaginatedHistory(0, 10)).toMatchObject([
    { type: 'mint', state: 'finalized', quoteId: 'q1' },
  ]);
  expect(quoteRecords()).toMatchObject([{ status: 'paid-unclaimed', attempts: 1 }]);
  expect(mockDisk.has(ROW)).toBe(true);

  skewMs = HOUR_MS;
  await claimLegacyEcash(manager, () => true);

  expect(quoteRecords()).toMatchObject([{ status: 'nothing-to-claim' }]);
  expect(mockDisk.has(ROW)).toBe(false);
  expect(mint.issueRequests).toBe(1);
  expect(await balance()).toBe(AMOUNT);
});

it('mints nothing at a mint the wallet does not trust, and mints once the person trusts it', async () => {
  await manager.mint.addMint(MINT, { trusted: false });

  await claimLegacyEcash(manager, () => true);
  await pause(200);

  expect(mint.issueRequests).toBe(0);
  expect(await manager.quotes.mint.get({ mintUrl: MINT, quoteId: 'q1' })).toBeNull();
  expect(quoteRecords()).toMatchObject([{ status: 'paid-unclaimed', attempts: 0 }]);

  await manager.mint.trustMint(MINT);
  await claimLegacyEcash(manager, () => true);
  await until(async () => (await balance()) === AMOUNT);
  expect(mint.issueRequests).toBe(1);
});

it('mints once when the app is killed between the hand-over and the mint', async () => {
  await manager.mint.addMint(MINT, { trusted: true });
  // The mint answers the claim's one lookup and then goes away, so this session never issues.
  const handedOver = jest.spyOn(manager.quotes.mint, 'import');
  const paid = JSON.stringify(mint.quote('q1'));
  mint.reachable = false;
  wire.mockImplementation(async (input, init) =>
    new URL(String(input)).pathname === '/v1/mint/quote/bolt11/q1' &&
    handedOver.mock.calls.length === 0
      ? new Response(paid, { status: 200 })
      : mint.fetch(input, init as { body?: unknown })
  );

  await claimLegacyEcash(manager, () => true);
  expect(handedOver).toHaveBeenCalledTimes(1);
  await manager.dispose();
  expect(mint.issueRequests).toBe(0);

  // The next launch: Coco finds the paid quote in its own tables and mints it.
  mint.reachable = true;
  wire.mockImplementation(mint.fetch as typeof fetch);
  await openWallet();
  await until(async () => (await balance()) === AMOUNT);
  expect(mint.issueRequests).toBe(1);

  skewMs = HOUR_MS;
  await claimLegacyEcash(manager, () => true);
  expect(quoteRecords()).toMatchObject([{ status: 'nothing-to-claim' }]);
  expect(mockDisk.has(ROW)).toBe(false);
  expect(await balance()).toBe(AMOUNT);
});

it('mints nothing for an invoice someone has already minted', async () => {
  await manager.mint.addMint(MINT, { trusted: true });
  mint.quotes.set('q1', { amount: AMOUNT, paid: true, issued: true });

  await claimLegacyEcash(manager, () => true);
  await pause(200);

  expect(mint.issueRequests).toBe(0);
  expect(await balance()).toBe(0);
  expect(quoteRecords()).toMatchObject([{ status: 'nothing-to-claim' }]);
  expect(mockDisk.has(ROW)).toBe(false);
});

it.each([0, 1])(
  'credits only the matching profile when account %i launches first',
  async (first) => {
    const wallets = [repo, new MemoryRepositories()];
    const ownerKey = 'b'.repeat(64);
    const row = JSON.parse(rowWithInvoice('q1'));
    const cashu = JSON.parse(row.cashu);
    cashu.profiles.unshift({ transactions: [] });
    row.cashu = JSON.stringify(cashu);
    const nostr = JSON.parse(row.nostr);
    nostr.profiles.push({ pubkey: ownerKey, mnemonic: PHRASE });
    row.nostr = JSON.stringify(nostr);
    mockDisk.set(ROW, JSON.stringify(row));
    const profiles = [
      { accountIndex: 0, pubkey: PUBKEY, addedAt: 1 },
      { accountIndex: 1, pubkey: ownerKey, addedAt: 2 },
    ];
    for (const index of [first, 1 - first]) {
      await manager.dispose();
      repo = wallets[index];
      useProfileStore.setState({ profiles, activeAccountIndex: index });
      await openWallet();
      // In one order both trust the mint, in the other only the owner does.
      await manager.mint.addMint(MINT, { trusted: first === 0 || index === 1 });
      await claim();
      if (index === 1) {
        await until(async () => (await balance()) === AMOUNT);
      } else {
        expect(await manager.quotes.mint.get({ mintUrl: MINT, quoteId: 'q1' })).toBeNull();
        expect(await balance()).toBe(0);
      }
    }
    expect(mint.issueRequests).toBe(1);
  }
);

it('preserves a paid quote through an unknown response and collects it on the next due launch', async () => {
  await manager.mint.addMint(MINT, { trusted: false });
  await claim();
  const paid = mint.quotes.get('q1')!;
  mint.quotes.delete('q1');
  await manager.mint.trustMint(MINT);
  await claim();
  expect(mockDisk.get(ROW)).toBe(rowWithInvoice('q1'));
  expect(quoteRecords()).toMatchObject([{ status: 'paid-unclaimed', attempts: 1 }]);

  await manager.dispose();
  mint.quotes.set('q1', paid);
  await openWallet();
  skewMs = HOUR_MS;
  await claim();
  await until(async () => (await balance()) === AMOUNT);
  expect(mint.issueRequests).toBe(1);
});

it.each([
  { state: 'ISSUED', amount_paid: AMOUNT, amount_issued: 0 },
  { state: 'ISSUED', amount_paid: AMOUNT, amount_issued: 5 },
  { state: 'ISSUED', amount_paid: AMOUNT, amount_issued: undefined },
  { state: 'UNPAID', amount_paid: AMOUNT, amount_issued: 0 },
  { state: 'ISSUED', amount_paid: 20, amount_issued: 20, amount: 20 },
  { state: 'ISSUED', amount_paid: AMOUNT, amount_issued: AMOUNT, unit: 'usd' },
])('retains the invoice on inconsistent quote evidence %j', async (override) => {
  await manager.mint.addMint(MINT, { trusted: true });
  const original = mint.quote('q1');
  wire.mockImplementation(async (input, init) =>
    String(input).endsWith('/quote/bolt11/q1')
      ? new Response(JSON.stringify({ ...original, ...override }))
      : mint.fetch(input, init as { body?: unknown })
  );
  await claim();
  expect(mockDisk.get(ROW)).toBe(rowWithInvoice('q1'));
  expect(await manager.quotes.mint.get({ mintUrl: MINT, quoteId: 'q1' })).toBeNull();
  expect(mint.issueRequests).toBe(0);
});

it('recognises a paid Nutshell 0.16 invoice across a restart', async () => {
  await manager.mint.addMint(MINT, { trusted: true });
  mint.historicalBolt11 = true;
  const imported = jest.spyOn(manager.quotes.mint, 'import');
  wire.mockImplementation(async (input, init) => {
    if (imported.mock.calls.length > 0) throw new TypeError('offline');
    return mint.fetch(input, init as { body?: unknown });
  });
  await claim();
  expect(quoteRecords()).toMatchObject([{ status: 'paid-unclaimed' }]);
  expect(imported).toHaveBeenCalledTimes(1);
  await manager.dispose();
  expect(mint.issueRequests).toBe(0);
  wire.mockImplementation(mint.fetch as typeof fetch);
  await openWallet();
  await until(async () => (await balance()) === AMOUNT);
  expect(mint.issueRequests).toBe(1);
  skewMs = HOUR_MS;
  await claim();
  expect(mockDisk.has(ROW)).toBe(false);
});
