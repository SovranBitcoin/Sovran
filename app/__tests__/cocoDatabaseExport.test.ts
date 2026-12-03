import * as FileSystem from 'expo-file-system/legacy';
import * as SQLite from 'expo-sqlite';
import * as Sharing from 'expo-sharing';
import { Platform } from 'react-native';
import { CocoManager } from '@/shared/lib/cashu/manager';

jest.mock('expo-sqlite', () => ({
  deleteDatabaseAsync: jest.fn().mockResolvedValue(undefined),
  openDatabaseAsync: jest.fn(),
}));

jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///docs/',
  cacheDirectory: 'file:///cache/My%20App/',
  deleteAsync: jest.fn().mockResolvedValue(undefined),
  copyAsync: jest.fn().mockResolvedValue(undefined),
  getInfoAsync: jest.fn().mockResolvedValue({ exists: true }),
  readDirectoryAsync: jest.fn().mockResolvedValue([]),
}));

jest.mock('expo-sharing', () => ({
  isAvailableAsync: jest.fn().mockResolvedValue(true),
  shareAsync: jest.fn().mockResolvedValue(undefined),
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
jest.mock('@/shared/lib/cashu/managerInternals', () => ({}));
jest.mock('@/shared/lib/cashu/npc', () => ({
  NPC_BASE_URL: 'https://npub.cash',
  NPC_SYNC_INTERVAL_MS: 60_000,
  AsyncStorageSinceStore: class AsyncStorageSinceStore {},
  getNpcSinceStoreKey: jest.fn(() => 'npc-since'),
}));

const EXPORT = 'file:///cache/My%20App/coco-export.db';
const pre = [EXPORT, `${EXPORT}-wal`];

const deleted = () => jest.mocked(FileSystem.deleteAsync).mock.calls.map(([path]) => path);

/** A connection of the export's own, as `openDatabaseAsync` hands it back. */
function ownConnection() {
  const connection = {
    execAsync: jest.fn().mockResolvedValue(undefined),
    closeAsync: jest.fn().mockResolvedValue(undefined),
  };
  jest.mocked(SQLite.openDatabaseAsync).mockResolvedValue(connection as never);
  return connection;
}

/** A share sheet that stays open until the test closes it. */
function holdShareSheet() {
  let close!: () => void;
  jest
    .mocked(Sharing.shareAsync)
    .mockImplementationOnce(() => new Promise<void>((resolve) => (close = resolve)));
  return () => close();
}

const walletFile: FileSystem.FileInfo = {
  exists: true,
  uri: 'file:///docs/SQLite/coco.db',
  size: 1,
  isDirectory: false,
  modificationTime: 0,
};

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('CocoManager.exportDatabase', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValue(walletFile);
    Reflect.set(CocoManager, 'life', { phase: 'closed' });
    // iOS answers once sharing has finished, so the copy can go then.
    jest.replaceProperty(Platform, 'OS', 'ios');
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => Reflect.set(CocoManager, 'life', { phase: 'closed' }));

  it.each(['ready', 'closed'] as const)(
    'snapshots a %s wallet through a connection of its own and closes it',
    async (phase) => {
      // Coco's connection may be inside BEGIN IMMEDIATE, where SQLite refuses VACUUM.
      const coco = { execAsync: jest.fn().mockRejectedValue(new Error('in a transaction')) };
      Reflect.set(CocoManager, 'life', { phase, instance: {}, db: coco });
      const own = ownConnection();

      await CocoManager.exportDatabase();

      expect(SQLite.openDatabaseAsync).toHaveBeenCalledWith('coco.db', { useNewConnection: true });
      // VACUUM INTO folds committed journal writes in, so one file is the whole wallet.
      expect(own.execAsync).toHaveBeenCalledWith("VACUUM INTO '/cache/My App/coco-export.db'");
      expect(own.closeAsync).toHaveBeenCalled();
      expect(coco.execAsync).not.toHaveBeenCalled();
      expect(FileSystem.copyAsync).not.toHaveBeenCalled();
      expect(Sharing.shareAsync).toHaveBeenCalledWith(EXPORT, expect.anything());
    }
  );

  it('does not open, and so create, a wallet database that is not there', async () => {
    jest
      .mocked(FileSystem.getInfoAsync)
      .mockResolvedValue({ exists: false, uri: '', isDirectory: false });

    await expect(CocoManager.exportDatabase()).rejects.toThrow();

    expect(FileSystem.getInfoAsync).toHaveBeenCalledWith('file:///docs/SQLite/coco.db');
    expect(SQLite.openDatabaseAsync).not.toHaveBeenCalled();
    expect(Sharing.shareAsync).not.toHaveBeenCalled();
  });

  it('keeps the copy while the share sheet is open and removes it once it closes', async () => {
    ownConnection();
    const closeSheet = holdShareSheet();

    const exported = CocoManager.exportDatabase();
    await flush();

    expect(Sharing.shareAsync).toHaveBeenCalledWith(EXPORT, expect.anything());
    // Only the clearing before the snapshot (VACUUM INTO refuses an existing target).
    expect(deleted()).toEqual(pre);

    closeSheet();
    await exported;
    expect(deleted()).toEqual([...pre, EXPORT]);
    for (const call of jest.mocked(FileSystem.deleteAsync).mock.calls) {
      expect(call[1]).toEqual({ idempotent: true });
    }
  });

  it('joins an export already under way instead of clearing its copy', async () => {
    ownConnection();
    const closeSheet = holdShareSheet();

    const first = CocoManager.exportDatabase();
    await flush();
    const second = CocoManager.exportDatabase();
    await flush();

    expect(deleted()).toEqual(pre);
    expect(Sharing.shareAsync).toHaveBeenCalledTimes(1);

    closeSheet();
    await Promise.all([first, second]);
    expect(deleted()).toEqual([...pre, EXPORT]);

    // A later tap starts a new export.
    await CocoManager.exportDatabase();
    expect(Sharing.shareAsync).toHaveBeenCalledTimes(2);
  });

  it('removes the copy when sharing fails', async () => {
    ownConnection();
    jest.mocked(Sharing.shareAsync).mockRejectedValueOnce(new Error('share failed'));

    await expect(CocoManager.exportDatabase()).rejects.toThrow('share failed');

    expect(deleted()).toEqual([...pre, EXPORT]);
  });

  // Android answers when the chooser closes, which is before the chosen app
  // has read the file: nothing says when it has finished.
  describe('on Android', () => {
    beforeEach(() => jest.replaceProperty(Platform, 'OS', 'android'));

    it.each([0, 7])(
      'retires the prior share URI before exporting account %i',
      async (nextAccount) => {
        const cache = FileSystem.cacheDirectory!;
        const files = new Map([
          [EXPORT, 'legacy export'],
          [EXPORT + '-wal', 'legacy WAL'],
        ]);
        jest.mocked(FileSystem.deleteAsync).mockImplementation(async (uri) => {
          files.delete(uri);
        });
        jest
          .mocked(FileSystem.readDirectoryAsync)
          .mockImplementation(async (directory) =>
            [...files.keys()]
              .filter((uri) => uri.startsWith(directory))
              .map((uri) => uri.slice(directory.length))
          );
        const connection = ownConnection();
        let contents = 'first snapshot';
        connection.execAsync.mockImplementation(async (sql: string) => {
          const path = sql.match(/^VACUUM INTO '(.+)'$/)![1];
          files.set('file://' + encodeURI(path), contents);
        });
        try {
          await CocoManager.exportDatabase();
          const first = jest.mocked(Sharing.shareAsync).mock.calls[0][0];
          expect(files.get(first)).toBe(contents);
          expect(first).toMatch(/coco-export-[0-9a-f]{32}\.db$/);
          expect(files.has(EXPORT + '-wal')).toBe(false);

          CocoManager.setAccountIndex(nextAccount);
          contents = 'second snapshot';
          await CocoManager.exportDatabase();
          const second = jest.mocked(Sharing.shareAsync).mock.calls[1][0];
          expect(second).not.toBe(first);
          expect(files.has(first)).toBe(false);
          expect(files.get(second)).toBe(contents);
          expect(SQLite.openDatabaseAsync).toHaveBeenLastCalledWith(
            nextAccount ? 'coco-7.db' : 'coco.db',
            { useNewConnection: true }
          );

          files.set(cache + 'coco-export-personal.db', 'unrelated');
          await CocoManager.completeReset([0, nextAccount]);
          expect([...files.values()]).toEqual(['unrelated']);
        } finally {
          CocoManager.setAccountIndex(0);
          jest.mocked(FileSystem.readDirectoryAsync).mockResolvedValue([]);
          jest.mocked(FileSystem.deleteAsync).mockResolvedValue(undefined);
        }
      }
    );

    it.each([
      [
        'the snapshot fails',
        () => ownConnection().execAsync.mockRejectedValueOnce(new Error('disk full')),
      ],
      [
        'sharing fails',
        () => jest.mocked(Sharing.shareAsync).mockRejectedValueOnce(new Error('no app')),
      ],
      [
        'sharing is not available',
        () => jest.mocked(Sharing.isAvailableAsync).mockResolvedValueOnce(false),
      ],
    ])('removes the copy when %s: no app was handed it', async (_what, arrange) => {
      ownConnection();
      arrange();

      await CocoManager.exportDatabase().catch(() => undefined);

      expect(deleted()).toEqual([...pre, expect.stringMatching(/coco-export-[0-9a-f]{32}\.db$/)]);
    });
  });
});
