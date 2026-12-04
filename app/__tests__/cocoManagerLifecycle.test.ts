/**
 * How the wallet manager opens, is ready and closes, seen from its callers:
 * `initialize`, `cleanup`, `isInitialized` and `peekInstance`. The database
 * and the plugins are stand-ins; the coco Manager is the real one.
 */
import { Amount, MemoryRepositories } from '@cashu/coco-core';
import { ExtensionRegistrationError } from '@cashu/coco-core/plugin';
import { createP2PKImportPlugin } from '@sovranbitcoin/coco-cashu-plugin-p2pk-import';
import { ExpoSqliteRepositories } from '@cashu/coco-expo-sqlite';
import * as FileSystem from 'expo-file-system/legacy';
import * as SQLite from 'expo-sqlite';
import { ExpoSqliteOnNode } from './cocoDatabases/expoSqliteOnNode';
import { getPublicKey } from 'nostr-tools/pure';
import { CocoManager } from '@/shared/lib/cashu/manager';
import { createSovranCocoRepositories } from '@/shared/lib/cashu/cocoRepositories';
import { useProfileStore } from '@/shared/stores/global/profileStore';

jest.mock('expo-sqlite', () => ({
  deleteDatabaseAsync: jest.fn().mockResolvedValue(undefined),
  openDatabaseAsync: jest.fn(),
}));
jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///docs/',
  deleteAsync: jest.fn().mockResolvedValue(undefined),
  copyAsync: jest.fn().mockResolvedValue(undefined),
  getInfoAsync: jest.fn().mockResolvedValue({ exists: false }),
}));
jest.mock('expo-sharing', () => ({
  isAvailableAsync: jest.fn().mockResolvedValue(false),
  shareAsync: jest.fn(),
}));
jest.mock('coco-cashu-plugin-npc', () => ({ NPCPlugin: class NPCPlugin {} }));
jest.mock('@sovranbitcoin/coco-cashu-plugin-p2pk-import', () => ({
  createP2PKImportPlugin: jest.fn(() => ({})),
}));
jest.mock('wallet', () => ({
  createCashuSeedGetter: jest.fn(),
  deriveStandardCashuSeed: jest.fn(),
}));
jest.mock('@/shared/lib/nostr/secureStorage', () => ({
  retrieveMnemonic: jest.fn(),
  retrieveCashuSeed: jest.fn(),
  storeCashuSeed: jest.fn(),
  hashMnemonic: jest.fn(),
}));
jest.mock('@/shared/lib/nostr/keyDerivation', () => ({
  deriveNostrKeys: jest.fn(),
  deriveCashuMnemonic: jest.fn(),
  deriveCashuMnemonicForImported: jest.fn(),
}));
jest.mock('@/shared/lib/cashu/cocoRepositories', () => ({
  createSovranCocoRepositories: jest.fn(),
}));
jest.mock('@/shared/lib/cashu/npc', () => ({
  NPC_BASE_URL: 'https://npub.cash',
  NPC_SYNC_INTERVAL_MS: 60_000,
  AsyncStorageSinceStore: class AsyncStorageSinceStore {},
  getNpcSinceStoreKey: jest.fn(() => 'npc-since'),
}));

const openDatabase = SQLite.openDatabaseAsync as jest.Mock;
const repositories = createSovranCocoRepositories as jest.Mock;
const SIGNER_KEY = new Uint8Array(32).fill(1);
const tick = () => new Promise((resolve) => setImmediate(resolve));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A database handle that records how often it is closed. */
function database() {
  return {
    getAllAsync: jest.fn(async (): Promise<unknown[]> => []),
    getFirstAsync: async () => ({ c: 0 }),
    execAsync: async () => undefined,
    runAsync: async () => undefined,
    closeAsync: jest.fn(async (): Promise<void> => undefined),
  };
}
type Database = ReturnType<typeof database>;

/** Every database the manager opens, in order. */
let opened: Database[] = [];

beforeEach(() => {
  opened = [];
  openDatabase.mockReset();
  openDatabase.mockImplementation(async () => {
    const db = database();
    opened.push(db);
    return db;
  });
  repositories.mockReset();
  repositories.mockImplementation(() => new MemoryRepositories());
  useProfileStore.setState({
    activeAccountIndex: 0,
    profiles: [{ accountIndex: 0, pubkey: getPublicKey(SIGNER_KEY), addedAt: 1 }],
  });
  CocoManager.setAccountIndex(0);
  CocoManager.setCashuMnemonic('phrase of account a');
  CocoManager.setSignerKey(SIGNER_KEY);
});

afterEach(async () => {
  jest.restoreAllMocks();
  await CocoManager.cleanup();
});

const closes = () => opened.reduce((n, db) => n + db.closeAsync.mock.calls.length, 0);

describe('opening', () => {
  it('refuses a stale Nostr payment manager or an account switch before publication', async () => {
    const first = await CocoManager.initialize();
    expect(CocoManager.databaseForNostrPayment(first, 0)).toBeDefined();
    expect(() => CocoManager.databaseForNostrPayment(first, 1)).toThrow('Wallet profile changed');
    await CocoManager.cleanup();
    expect(() => CocoManager.databaseForNostrPayment(first, 0)).toThrow('Wallet profile changed');
    const next = await CocoManager.initialize();
    expect(CocoManager.databaseForNostrPayment(next, 0)).toBeDefined();
    expect(() => CocoManager.databaseForNostrPayment(first, 0)).toThrow('Wallet profile changed');
  });

  it('initializes the repository once', async () => {
    const repo = new MemoryRepositories();
    const init = jest.spyOn(repo, 'init');
    repositories.mockReturnValueOnce(repo);

    await CocoManager.initialize();

    expect(init).toHaveBeenCalledTimes(1);
  });

  it('opens a SQLite wallet before contacting its offline mint, then recovers in Phase 2', async () => {
    const db = new ExpoSqliteOnNode(':memory:');
    openDatabase.mockResolvedValueOnce(db);
    const repo = new ExpoSqliteRepositories({ database: db as unknown as SQLite.SQLiteDatabase });
    repositories.mockReturnValueOnce(repo);
    await repo.init();
    const now = Date.now();
    const mintUrl = 'https://offline-mint.invalid';
    await repo.mintRepository.addNewMint({
      mintUrl,
      name: 'Offline mint',
      trusted: true,
      createdAt: now,
      updatedAt: now,
      mintInfo: {
        name: 'Offline mint',
        contact: [],
        pubkey: getPublicKey(SIGNER_KEY),
        version: 'test',
        nuts: { '4': { methods: [], disabled: false }, '5': { methods: [], disabled: false } },
      },
    });
    await repo.mintQuoteRepository.upsertMintQuote({
      mintUrl,
      method: 'bolt11',
      quoteId: 'pending-quote',
      quote: 'pending-quote',
      request: 'test-invoice',
      unit: 'sat',
      expiry: null,
      state: 'UNPAID',
      reusable: false,
      amount: Amount.from(1),
      amountPaid: Amount.from(0),
      amountIssued: Amount.from(0),
      remoteUpdatedAt: null,
      quoteData: { amount: Amount.from(1) },
      createdAt: now,
      updatedAt: now,
    });
    await repo.mintOperationRepository.create({
      id: 'pending-mint',
      mintUrl,
      method: 'bolt11',
      methodData: {},
      quoteId: 'pending-quote',
      amount: Amount.from(1),
      unit: 'sat',
      state: 'pending',
      request: 'test-invoice',
      expiry: null,
      outputData: { keep: [], send: [] },
      createdAt: now,
      updatedAt: now,
    });

    const outage = deferred<Response>();
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(() => outage.promise);
    const opening = CocoManager.initialize();
    try {
      const manager = await Promise.race([opening, tick().then(() => null)]);
      if (!manager) throw new Error('Wallet open waited for the offline mint');
      expect(fetch).not.toHaveBeenCalled();

      const subscribe = jest.spyOn(manager.subscriptions, 'subscribe');
      const background = CocoManager.startOperationRecovery();
      expect(CocoManager.startOperationRecovery()).toBe(background);
      await tick();
      expect(subscribe).toHaveBeenCalledWith(
        mintUrl,
        'bolt11_mint_quote',
        ['pending-quote'],
        expect.any(Function)
      );
      expect(
        fetch.mock.calls.some(([url]) => String(url).includes('/mint/quote/bolt11/pending-quote'))
      ).toBe(true);
      outage.reject(new Error('Mint unreachable'));
      await background;
      expect((await repo.mintOperationRepository.getById('pending-mint'))?.state).toBe('pending');
    } finally {
      // Also release startup in the regression case, where open is waiting on fetch.
      outage.reject(new Error('Mint unreachable'));
      await opening.catch(() => undefined);
      await CocoManager.cleanup();
    }
  });

  it('shares one open between callers that ask while the database opens', async () => {
    const first = CocoManager.initialize();
    const second = CocoManager.initialize();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(openDatabase).toHaveBeenCalledTimes(1);
  });

  it('hands an open wallet back without opening again', async () => {
    const wallet = await CocoManager.initialize();
    expect(await CocoManager.initialize()).toBe(wallet);
    expect(CocoManager.isInitialized()).toBe(true);
    expect(CocoManager.peekInstance()).toBe(wallet);
    expect(openDatabase).toHaveBeenCalledTimes(1);
  });

  it('opens again after a database open that failed', async () => {
    openDatabase.mockRejectedValueOnce(new Error('disk full'));
    await expect(CocoManager.initialize()).rejects.toThrow('disk full');
    expect(CocoManager.isInitialized()).toBe(false);

    await expect(CocoManager.initialize()).resolves.toBeDefined();
    expect(openDatabase).toHaveBeenCalledTimes(2);
  });
});

describe('closing', () => {
  it('closes the database once, and the next open is a new wallet', async () => {
    const wallet = await CocoManager.initialize();
    await CocoManager.cleanup();
    expect(CocoManager.isInitialized()).toBe(false);
    expect(CocoManager.peekInstance()).toBeNull();
    expect(closes()).toBe(1);

    CocoManager.setCashuMnemonic('phrase of account a');
    CocoManager.setSignerKey(SIGNER_KEY);
    const next = await CocoManager.initialize();
    expect(next).not.toBe(wallet);
    expect(openDatabase).toHaveBeenCalledTimes(2);
  });

  it('makes an open that asks during a close wait for the database to close', async () => {
    await CocoManager.initialize();
    const closed = deferred();
    opened[0].closeAsync.mockImplementationOnce(() => closed.promise);
    const closing = CocoManager.cleanup();
    await tick();

    const opening = CocoManager.initialize();
    await tick();
    expect(openDatabase).toHaveBeenCalledTimes(1);

    closed.resolve();
    await closing;
    await opening;
    expect(openDatabase).toHaveBeenCalledTimes(2);
  });

  it('reports a database that would not close to a caller that needs the close', async () => {
    await CocoManager.initialize();
    opened[0].closeAsync.mockRejectedValueOnce(new Error('database is locked'));
    await expect(CocoManager.cleanup({ requireSuccess: true })).rejects.toThrow(
      'Coco teardown incomplete'
    );
    expect(CocoManager.peekInstance()).toBeNull();
  });

  it('waits for an open in flight and closes what it opened', async () => {
    const opening = CocoManager.initialize();
    const closing = CocoManager.cleanup();
    await opening;
    await closing;
    expect(CocoManager.peekInstance()).toBeNull();
    expect(closes()).toBe(1);
  });
});

// A close that gave up on a running query would let the next step delete or
// reopen a database that is still in use, so close waits however long it takes.
describe('a query still running when the database is closed', () => {
  afterEach(() => jest.useRealTimers());

  /** Opens the wallet and leaves one of its reads running. */
  async function openWithRunningRead() {
    await CocoManager.initialize();
    const [db] = opened;
    const read = deferred<unknown[]>();
    db.getAllAsync.mockReturnValueOnce(read.promise);
    const sqlite = repositories.mock.calls[0][0] as ExpoSqliteRepositories;
    const reading = sqlite.proofRepository.getReadyProofs('https://mint.example');
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    const finish = async () => {
      read.resolve([]);
      await reading;
    };
    return { db, finish };
  }

  it('holds delete-all: no wallet file is deleted under it', async () => {
    jest.mocked(SQLite.deleteDatabaseAsync).mockClear();
    jest.mocked(FileSystem.deleteAsync).mockClear();
    const { db, finish } = await openWithRunningRead();
    const resetting = CocoManager.completeReset([0]).catch(() => undefined);
    await jest.advanceTimersByTimeAsync(60 * 60_000);
    expect(db.closeAsync).not.toHaveBeenCalled();
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled();

    await finish();
    await resetting;
    expect(db.closeAsync.mock.invocationCallOrder[0]).toBeLessThan(
      jest.mocked(SQLite.deleteDatabaseAsync).mock.invocationCallOrder[0]
    );
  });

  it('holds the next open: the database is not opened again under it', async () => {
    const { db, finish } = await openWithRunningRead();
    const closing = CocoManager.cleanup();
    const opening = CocoManager.initialize();
    await jest.advanceTimersByTimeAsync(60 * 60_000);
    expect(db.closeAsync).not.toHaveBeenCalled();
    expect(openDatabase).toHaveBeenCalledTimes(1);

    await finish();
    await closing;
    await opening;
    expect(db.closeAsync).toHaveBeenCalledTimes(1);
    expect(openDatabase).toHaveBeenCalledTimes(2);
  });
});

// The wallet is ready once its plugins have started, and a start that
// failed is not handed to anyone.
describe('starting the plugins', () => {
  const p2pkPlugin = createP2PKImportPlugin as jest.Mock;

  it('is not ready, and hands nobody the wallet, until its plugins have started', async () => {
    const started = deferred();
    p2pkPlugin.mockReturnValueOnce({
      name: 'p2pk-import',
      required: [],
      onInit: () => started.promise,
    });
    const first = CocoManager.initialize();
    for (let i = 0; i < 20 && opened.length === 0; i++) await tick();
    await tick();

    let joined = false;
    const second = CocoManager.initialize().then((wallet) => {
      joined = true;
      return wallet;
    });
    await tick();
    expect(CocoManager.isInitialized()).toBe(false);
    expect(CocoManager.peekInstance()).toBeNull();
    expect(joined).toBe(false);

    started.resolve();
    expect(await second).toBe(await first);
    expect(CocoManager.isInitialized()).toBe(true);
  });

  it('closes a wallet whose startup failed, and opens a new one next time', async () => {
    jest.mocked(createP2PKImportPlugin).mockReturnValueOnce({
      name: 'broken-plugin',
      required: ['keyRingService', 'logger'],
      onInit: () => {
        throw new ExtensionRegistrationError('broken-plugin', 'duplicate');
      },
    });
    await expect(CocoManager.initialize()).rejects.toMatchObject({
      name: 'CocoInitializationError',
      cleanupState: 'confirmed',
    });
    expect(CocoManager.isInitialized()).toBe(false);
    expect(CocoManager.peekInstance()).toBeNull();
    expect(opened[0].closeAsync).toHaveBeenCalledTimes(1);

    const wallet = await CocoManager.initialize();
    expect(openDatabase).toHaveBeenCalledTimes(2);
    expect(CocoManager.peekInstance()).toBe(wallet);
  });
});

// Whatever an open acquired is closed when the open fails, so no
// database handle is left outside the manager's reach.
describe('an open that fails after the database opened', () => {
  it('closes the database, and the next open opens it again', async () => {
    repositories.mockReturnValueOnce({
      init: async () => {
        throw new Error('migration failed');
      },
    });
    await expect(CocoManager.initialize()).rejects.toThrow('migration failed');
    expect(opened[0].closeAsync).toHaveBeenCalledTimes(1);

    await CocoManager.cleanup();
    expect(opened[0].closeAsync).toHaveBeenCalledTimes(1);

    CocoManager.setCashuMnemonic('phrase of account a');
    CocoManager.setSignerKey(SIGNER_KEY);
    await expect(CocoManager.initialize()).resolves.toBeDefined();
    expect(openDatabase).toHaveBeenCalledTimes(2);
  });
});

describe('split startup adapter parity with upstream Manager.initialize', () => {
  it('mirrors every step of Coco Manager.prototype.initialize in upstream order', () => {
    const { Manager } = jest.requireActual('@cashu/coco-core') as {
      Manager: { prototype: { initialize: () => Promise<void> } };
    };
    const source = Manager.prototype.initialize.toString();
    const expectedOrder = [
      'initPlugins',
      'reconcileLegacyMintQuotes',
      'mintOperationWatcher?.start',
      'proofStateWatcher?.start',
      'meltQuoteWatcher?.start',
      'mintOperationProcessor?.start',
      'meltSettlementProcessor?.start',
      'ops.send.recovery.run',
      'ops.melt.recovery.run',
      'recoverPendingPaymentRequestReceiveAttempts',
      'recoverPendingMintOperations',
      'mintSwapOperationProcessor?.start',
    ];
    let lastIndex = -1;
    for (const step of expectedOrder) {
      const idx = source.indexOf(step);
      expect(idx).toBeGreaterThan(lastIndex);
      lastIndex = idx;
    }
  });
});
