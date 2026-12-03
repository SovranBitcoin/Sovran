/**
 * The copy of a wallet database the app takes before Coco 2 migrates it, when the copy fails.
 *
 * A file at `<database>.pre-v2` is how the app knows the copy was taken. So a copy that stopped
 * half-way must leave no file there: the next open of a database that is still pre-v2 would take
 * the half for a whole and skip the copy. The main file is therefore written as
 * `<database>.pre-v2.partial` and renamed last, and everything that deletes a wallet database
 * has to know that name too. Runs the app's own open path over a real pre-v2 database, with the
 * file system and SQLite the upgrade suite uses.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CocoManager } from '@/shared/lib/cashu/manager';

// The app's documents folder. `mock`-prefixed so the factories may read it.
const mockDocuments = mkdtempSync(join(tmpdir(), 'coco-backup-failure-'));
/** How many more copies write half the file and then fail, as a full disk does. */
let mockCopiesToFail = 0;
/** When set, nothing can be deleted: what a failed copy wrote stays, as it does when the app is killed. */
let mockNothingDeletes = false;
/** When set, a closed database still has a journal beside it, as with a second connection open. */
let mockJournalOutlivesClose = false;

jest.mock('@react-native-async-storage/async-storage', () =>
  jest.requireActual('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('expo-sqlite', () => {
  const { join: joinPath } = jest.requireActual('node:path');
  const { ExpoSqliteOnNode: Database } = jest.requireActual('./cocoDatabases/expoSqliteOnNode');
  return {
    openDatabaseAsync: async (name: string) => {
      const file = joinPath(mockDocuments, 'SQLite', name);
      const database = new Database(file);
      const close = database.closeAsync.bind(database);
      database.closeAsync = async () => {
        await close();
        if (mockJournalOutlivesClose) {
          jest.requireActual('node:fs').writeFileSync(`${file}-wal`, 'journal');
        }
      };
      return database;
    },
    // As the native module does: the database and its journals, nothing else.
    deleteDatabaseAsync: async (name: string) => {
      for (const suffix of ['', '-journal', '-wal', '-shm']) {
        jest
          .requireActual('node:fs')
          .rmSync(joinPath(mockDocuments, 'SQLite', name + suffix), { force: true });
      }
    },
  };
});
jest.mock('expo-file-system/legacy', () => {
  const fs = jest.requireActual('node:fs');
  const path = (uri: string) => uri.replace('file://', '');
  return {
    get documentDirectory() {
      return `file://${mockDocuments}/`;
    },
    cacheDirectory: null,
    readDirectoryAsync: async (uri: string) => fs.readdirSync(path(uri)),
    getInfoAsync: async (uri: string) => ({ exists: fs.existsSync(path(uri)) }),
    copyAsync: async ({ from, to }: { from: string; to: string }) => {
      if (mockCopiesToFail > 0) {
        mockCopiesToFail -= 1;
        const bytes = fs.readFileSync(path(from));
        fs.writeFileSync(path(to), bytes.subarray(0, bytes.length / 2));
        throw new Error('ENOSPC: no space left on device');
      }
      fs.copyFileSync(path(from), path(to));
    },
    moveAsync: async ({ from, to }: { from: string; to: string }) =>
      fs.renameSync(path(from), path(to)),
    deleteAsync: async (uri: string) => {
      if (mockNothingDeletes && fs.existsSync(path(uri))) {
        throw new Error('EBUSY: resource busy or locked');
      }
      fs.rmSync(path(uri), { force: true });
    },
  };
});
jest.mock('expo-sharing', () => ({ isAvailableAsync: async () => false, shareAsync: jest.fn() }));

/** Written by the adapter 0.0.60 and 0.0.61 shipped: the v1 schema. */
const PRE_V2 = join(__dirname, 'cocoDatabases', 'coco-cashu-expo-sqlite@1.1.2-rc.47.db');
const live = join(mockDocuments, 'SQLite', 'coco.db');
const backup = `${live}.pre-v2`;
const staged = `${backup}.partial`;
const original = readFileSync(PRE_V2);
/** The wallet files in the SQLite folder, by name. */
const walletFiles = () => readdirSync(join(mockDocuments, 'SQLite')).sort();
/** Start over: a pre-v2 database that no open has copied. */
const freshPreV2 = async () => {
  mockCopiesToFail = 0;
  await CocoManager.cleanup();
  for (const file of walletFiles()) rmSync(join(mockDocuments, 'SQLite', file));
  copyFileSync(PRE_V2, live);
};

beforeAll(() => {
  mkdirSync(join(mockDocuments, 'SQLite'), { recursive: true });
  copyFileSync(PRE_V2, live);
  CocoManager.setAccountIndex(0);
  // The logger prints every entry and an open makes dozens.
  for (const method of ['log', 'info', 'debug', 'warn', 'error'] as const) {
    jest.spyOn(console, method).mockImplementation(() => {});
  }
});
afterAll(async () => {
  await CocoManager.cleanup();
  jest.restoreAllMocks();
  rmSync(mockDocuments, { recursive: true, force: true });
});

it('leaves no half-written copy behind, and takes a whole one at the next open', async () => {
  mockCopiesToFail = 1;
  // A failed copy does not stop the wallet from opening.
  await CocoManager.initialize();
  expect(mockCopiesToFail).toBe(0);
  expect(existsSync(backup)).toBe(false);
  expect(existsSync(staged)).toBe(false);

  // The next open finds the database still pre-v2: its migration did not go through either.
  await CocoManager.cleanup();
  copyFileSync(PRE_V2, live);
  await CocoManager.initialize();
  expect(readFileSync(backup).equals(original)).toBe(true);

  // A whole copy is never taken again, so nothing a later open does can cost it.
  await CocoManager.cleanup();
  copyFileSync(PRE_V2, live);
  mockCopiesToFail = 1;
  await CocoManager.initialize();
  expect(mockCopiesToFail).toBe(1);
  expect(readFileSync(backup).equals(original)).toBe(true);
});

it('copies the journal a closed database still has, beside the whole copy', async () => {
  await freshPreV2();
  mockJournalOutlivesClose = true;
  await CocoManager.initialize();
  mockJournalOutlivesClose = false;
  expect(readFileSync(`${backup}-wal`, 'utf8')).toBe('journal');
  expect(readFileSync(backup).equals(original)).toBe(true);
  expect(existsSync(staged)).toBe(false);
});

// 0.1.2 and 0.1.3 copied straight to the backup path, so one killed mid-copy
// left half a file there. It may be the only v1 copy: it is never replaced.
it('leaves a half copy an older build left at the backup path exactly as it is', async () => {
  await freshPreV2();
  const half = original.subarray(0, original.length / 2);
  writeFileSync(backup, half);

  await CocoManager.initialize();

  expect(readFileSync(backup).equals(half)).toBe(true);
  expect(walletFiles().filter((file) => file.includes('pre-v2'))).toEqual(['coco.db.pre-v2']);
});

describe('a copy the app was killed in the middle of', () => {
  beforeEach(freshPreV2);
  afterEach(() => {
    mockNothingDeletes = false;
  });

  /** The half a killed copy leaves: it stops, and none of the app's tidying up runs. */
  const killedMidCopy = async () => {
    mockCopiesToFail = 1;
    mockNothingDeletes = true;
    await CocoManager.initialize();
    expect(mockCopiesToFail).toBe(0);
    mockNothingDeletes = false;
    // The database of the launch after: a killed app migrated nothing.
    await CocoManager.cleanup();
    copyFileSync(PRE_V2, live);
  };

  it('is not at the path that says the copy was taken', async () => {
    await killedMidCopy();
    expect(existsSync(backup)).toBe(false);
    expect(readFileSync(staged).length).toBe(original.length / 2);
  });

  it('is replaced by a whole copy at the next open', async () => {
    await killedMidCopy();
    await CocoManager.initialize();
    expect(readFileSync(backup).equals(original)).toBe(true);
    expect(walletFiles().filter((file) => file.includes('.pre-v2'))).toEqual(['coco.db.pre-v2']);
  });

  const STALE = 'journal of the copy that never finished';
  const aside = `${backup}-wal.unfinished`;

  it('is replaced when the app was killed with the whole set written and not yet renamed', async () => {
    writeFileSync(staged, original);
    // A journal copy from that launch. This open's database has no journal
    // once closed, and SQLite would replay a stale one over the new copy.
    writeFileSync(`${backup}-wal`, STALE);
    await CocoManager.initialize();
    expect(readFileSync(backup).equals(original)).toBe(true);
    // The stale journal copy is not beside the new copy, and it is not gone:
    // it is kept under a name of its own.
    expect(walletFiles().filter((file) => file.includes('.pre-v2'))).toEqual([
      'coco.db.pre-v2',
      'coco.db.pre-v2-wal.unfinished',
    ]);
    expect(readFileSync(aside, 'utf8')).toBe(STALE);
  });

  it('keeps the stale journal copy aside when this open has a journal of its own to copy', async () => {
    writeFileSync(`${backup}-wal`, STALE);
    mockJournalOutlivesClose = true;
    await CocoManager.initialize();
    mockJournalOutlivesClose = false;

    expect(readFileSync(aside, 'utf8')).toBe(STALE);
    expect(readFileSync(`${backup}-wal`, 'utf8')).toBe('journal');
    expect(readFileSync(backup).equals(original)).toBe(true);
  });

  it('takes a whole pre-migration copy and keeps every journal across repeated interruptions', async () => {
    for (const type of ['wal', 'shm']) {
      writeFileSync(`${backup}-${type}.unfinished`, 'first ' + type);
      writeFileSync(`${backup}-${type}.unfinished.1`, 'second ' + type);
      writeFileSync(`${backup}-${type}`, 'third ' + type);
    }
    await CocoManager.initialize();

    expect(readFileSync(backup).equals(original)).toBe(true);
    for (const type of ['wal', 'shm']) {
      expect(readFileSync(`${backup}-${type}.unfinished`, 'utf8')).toBe('first ' + type);
      expect(readFileSync(`${backup}-${type}.unfinished.1`, 'utf8')).toBe('second ' + type);
      expect(readFileSync(`${backup}-${type}.unfinished.2`, 'utf8')).toBe('third ' + type);
      expect(existsSync(`${backup}-${type}`)).toBe(false);
    }
    const unrelated = `${backup}-wal.unfinished.notes`;
    writeFileSync(unrelated, 'keep');
    await CocoManager.completeReset([0]);
    expect(walletFiles()).toEqual(['coco.db.pre-v2-wal.unfinished.notes']);
  });

  it('removes a journal copy set aside with the wallet, on Delete All', async () => {
    writeFileSync(`${backup}-wal`, STALE);
    writeFileSync(`${backup}-shm`, STALE);
    await CocoManager.initialize();
    expect(walletFiles()).toEqual(
      expect.arrayContaining(['coco.db.pre-v2-wal.unfinished', 'coco.db.pre-v2-shm.unfinished'])
    );

    await CocoManager.completeReset([0]);

    expect(walletFiles()).toEqual([]);
  });

  it('is deleted with the wallet by Delete All, whatever account it belonged to', async () => {
    await killedMidCopy();
    // An account that is no longer listed, with nothing left but its half copy.
    writeFileSync(join(mockDocuments, 'SQLite', 'coco-9.db.pre-v2.partial'), 'half');
    await CocoManager.completeReset([0]);
    expect(walletFiles()).toEqual([]);
  });
});
