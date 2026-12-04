import {
  RoutstrCredentialConflictError,
  createRoutstrPersistence,
} from '@/shared/lib/routstr/securePersistence';
import { createSdkStorageDriver } from '@/shared/lib/routstr/sdk/driver';
import { createSecureVault } from '@/shared/lib/persist/secureVault';
import { secureVaultManifestKey } from '@/shared/lib/persist/secureVaultManifest';
import { clearAllSecureData, prepareSecureDataReset } from '@/shared/lib/nostr/secureStorage';
import * as SecureStore from 'expo-secure-store';

const mockPlain = new Map<string, string>();
const mockSecure = new Map<string, string>();
let mockOwner = 'a'.repeat(64);
let mockFailWrite = false;
let mockFailRead = false;
let mockFailDelete: (key: string) => boolean = () => false;
jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  captureProfileStorageOwner: async () => mockOwner,
  createProfileScopedStorage: (owner: string) => ({
    getItem: async (key: string) => mockPlain.get(`${key}:profile:${owner}`) ?? null,
    setItem: async (key: string, value: string) => {
      mockPlain.set(`${key}:profile:${owner}`, value);
    },
    removeItem: async (key: string) => {
      mockPlain.delete(`${key}:profile:${owner}`);
    },
  }),
}));
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (key: string) => {
    if (mockFailRead) throw new Error('locked');
    return mockSecure.get(key) ?? null;
  }),
  setItemAsync: jest.fn(async (key: string, value: string) => {
    if (mockFailWrite) throw new Error('full');
    mockSecure.set(key, value);
  }),
  deleteItemAsync: jest.fn(async (key: string) => {
    if (mockFailDelete(key)) throw new Error('busy');
    mockSecure.delete(key);
  }),
}));
jest.mock('@/shared/lib/logger', () => ({
  nostrLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  redactError: (error: unknown) => error,
}));

const legacy = JSON.stringify({
  version: 1,
  state: {
    apiKey: 'sk-fixture',
    sessions: [{ id: 'chat' }],
    legacyAccounts: { 'https://old.example': { apiKey: 'sk-old-fixture', archivedAt: 1 } },
    pendingPayments: {
      payment: {
        encoded: 'cashuB-fixture',
        operationId: 'op',
        nodeBaseUrl: 'https://old.example',
        startedAt: 1,
      },
    },
  },
});
const plainKey = () => `routstr-store:profile:${mockOwner}`;

describe('Routstr secure migration', () => {
  beforeEach(() => {
    mockOwner = 'a'.repeat(64);
    mockPlain.clear();
    mockSecure.clear();
    mockFailRead = false;
    mockFailWrite = false;
    mockFailDelete = () => false;
    jest.clearAllMocks();
  });

  it('verifies the secure copy before stripping plaintext and restores the complete old state', async () => {
    mockPlain.set(plainKey(), legacy);
    const storage = createRoutstrPersistence();
    expect(JSON.parse((await storage.getItem('routstr-store'))!)).toEqual(JSON.parse(legacy));
    expect(mockPlain.get(plainKey())).not.toContain('sk-fixture');
    expect(mockPlain.get(plainKey())).not.toContain('cashuB-fixture');
    expect(JSON.parse((await createRoutstrPersistence().getItem('routstr-store'))!)).toEqual(
      JSON.parse(legacy)
    );
  });

  it.each(['read', 'write'])(
    'preserves the plaintext source and rejects writes after a secure %s failure',
    async (operation) => {
      mockPlain.set(plainKey(), legacy);
      mockFailRead = operation === 'read';
      mockFailWrite = operation === 'write';
      const storage = createRoutstrPersistence();
      await expect(storage.getItem('routstr-store')).rejects.toThrow();
      await expect(
        storage.setItem('routstr-store', JSON.stringify({ version: 1, state: {} }))
      ).rejects.toThrow();
      expect(mockPlain.get(plainKey())).toBe(legacy);
    }
  );

  it('does not replace a blob it could not read once the keychain answers again', async () => {
    // iOS can launch the app in the background with the keychain locked. The
    // store then holds defaults, and persists them on its next `set`.
    mockPlain.set(plainKey(), legacy);
    mockFailRead = true;
    const storage = createRoutstrPersistence();
    await expect(storage.getItem('routstr-store')).rejects.toThrow();
    mockFailRead = false;
    await expect(
      storage.setItem(
        'routstr-store',
        JSON.stringify({ version: 3, state: { apiKey: null, sessions: [] } })
      )
    ).rejects.toThrow('never read');
    expect(JSON.parse((await createRoutstrPersistence().getItem('routstr-store'))!)).toEqual(
      JSON.parse(legacy)
    );
  });

  it('creates a blob without a read when nothing is stored', async () => {
    const storage = createRoutstrPersistence();
    await storage.setItem(
      'routstr-store',
      JSON.stringify({ version: 3, state: { apiKey: 'sk-fixture', sessions: [] } })
    );
    expect(mockPlain.get(plainKey())).not.toContain('sk-fixture');
    expect(JSON.parse((await storage.getItem('routstr-store'))!).state.apiKey).toBe('sk-fixture');
  });

  it('gives a blob rebuilt from the vault alone no version, so no old migration runs over it', async () => {
    const storage = createRoutstrPersistence();
    await storage.setItem(
      'routstr-store',
      JSON.stringify({ version: 3, state: { apiKey: 'sk-fixture', sessions: [] } })
    );
    mockPlain.clear();
    expect(JSON.parse((await createRoutstrPersistence().getItem('routstr-store'))!)).toEqual({
      state: { apiKey: 'sk-fixture', legacyAccounts: {}, pendingPayments: {} },
    });
  });

  it('does not write secrets again for a chat-only update', async () => {
    mockPlain.set(plainKey(), legacy);
    const storage = createRoutstrPersistence();
    await storage.getItem('routstr-store');
    const writes = jest.mocked(SecureStore.setItemAsync).mock.calls.length;
    const next = JSON.parse(legacy);
    next.state.sessions = [{ id: 'new-chat' }];
    await storage.setItem('routstr-store', JSON.stringify(next));
    expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(writes);
  });

  it('keeps SDK recovery writes bound to their captured owner', async () => {
    const owner = mockOwner;
    const driver = createSdkStorageDriver(owner);
    mockOwner = 'b'.repeat(64);
    await driver.setItem('xcashu_tokens', { node: [{ token: 'cashuB-fixture' }] });
    await driver.flush();
    expect(await createSdkStorageDriver(owner).getItem('xcashu_tokens', {})).toEqual({
      node: [{ token: 'cashuB-fixture' }],
    });
    expect(await createSdkStorageDriver(mockOwner).getItem('xcashu_tokens', {})).toEqual({});
    expect([...mockPlain.values()].join('')).not.toContain('cashuB-fixture');
  });

  it('surfaces voided SDK write failures at the awaited payment boundary', async () => {
    const driver = createSdkStorageDriver(mockOwner);
    mockFailWrite = true;
    void driver.setItem('xcashu_tokens', { node: [{ token: 'cashuB-fixture' }] });
    await expect(driver.flush()).rejects.toThrow('Payment recovery could not be saved');
  });

  it('surfaces an unreadable key index through the paid-request flush barrier', async () => {
    mockSecure.set('secure_key_index', '{corrupt');
    const driver = createSdkStorageDriver(mockOwner);
    void driver.setItem('xcashu_tokens', { node: [{ token: 'cashuB-fixture' }] });
    await expect(driver.flush()).rejects.toThrow('Payment recovery could not be saved');
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
    expect(mockSecure.get('secure_key_index')).toBe('{corrupt');
  });

  it('reads all vault manifests before deleting any keys', async () => {
    await createSecureVault(mockOwner, 'keep').write('cashuB-fixture');
    const keys = JSON.parse(mockSecure.get('secure_key_index')!);
    mockSecure.set(keys[0], '{corrupt');
    await expect(clearAllSecureData([0])).rejects.toThrow();
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
  });

  it('indexes only the manifest and Delete All removes every large-token chunk', async () => {
    await createSecureVault(mockOwner, 'large').write('😀'.repeat(12_000));
    expect(JSON.parse(mockSecure.get('secure_key_index')!)).toHaveLength(1);
    expect(await clearAllSecureData([])).toBe(true);
    expect(mockSecure.size).toBe(0);
  });

  it('never reports a successful wipe when the index cannot be read', async () => {
    await createSecureVault(mockOwner, 'keep').write('cashuB-fixture');
    mockFailRead = true;
    await expect(clearAllSecureData([])).rejects.toThrow();
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
    expect(mockSecure.has('secure_key_index')).toBe(true);
  });
});

/**
 * The plain copy and the keychain copy hold different keys: a release from
 * before the vault ran again and saved its own. A load refuses, and only
 * `keepBothCopies`, which the Fix on the recovery screen calls, joins them.
 */
describe('copies that disagree', () => {
  const NODE_A = 'https://a.example';
  const NODE_B = 'https://b.example';
  type Row = Record<string, unknown>;
  interface Copy {
    apiKey?: string | null;
    legacyAccounts?: Record<string, Row>;
    pendingPayments?: Record<string, Row>;
  }
  const full = (copy: Copy) => ({ apiKey: null, legacyAccounts: {}, pendingPayments: {}, ...copy });
  const vault = () => createSecureVault(mockOwner, 'routstr-store');
  const vaultCopy = async () => JSON.parse((await vault().read())!) as Required<Copy>;
  const issuers = (copy: Required<Copy>, apiKey: string) =>
    Object.entries(copy.legacyAccounts)
      .filter(([, row]) => row.apiKey === apiKey)
      .map(([key, row]) => row.nodeBaseUrl ?? key);

  /** The two copies as an older release leaves them after running again. */
  async function disagreeing(inVault: Copy, inPlain: Copy, envelope: Row = {}) {
    await vault().write(JSON.stringify(full(inVault)));
    const plain = JSON.stringify({ version: 1, state: { sessions: [], ...envelope, ...inPlain } });
    mockPlain.set(plainKey(), plain);
    return plain;
  }

  beforeEach(() => {
    mockOwner = 'a'.repeat(64);
    mockPlain.clear();
    mockSecure.clear();
    mockFailRead = false;
    mockFailWrite = false;
  });

  it('refuses the load with its own error and changes neither copy', async () => {
    const plain = await disagreeing({ apiKey: 'sk-vault' }, { apiKey: 'sk-plain' });
    const secure = new Map(mockSecure);
    const storage = createRoutstrPersistence();

    await expect(storage.getItem('routstr-store')).rejects.toBeInstanceOf(
      RoutstrCredentialConflictError
    );
    await expect(
      storage.setItem('routstr-store', JSON.stringify({ version: 3, state: {} }))
    ).rejects.toThrow();
    expect(mockPlain.get(plainKey())).toBe(plain);
    expect(new Map(mockSecure)).toEqual(secure);
  });

  it('keeps both live keys: the plain one live beside its own node, the vault one under no node', async () => {
    await disagreeing({ apiKey: 'sk-vault' }, { apiKey: 'sk-plain' }, { nodeBaseUrl: NODE_B });
    const storage = createRoutstrPersistence();
    await storage.keepBothCopies('routstr-store');

    const loaded = JSON.parse((await storage.getItem('routstr-store'))!);
    expect(loaded.state).toMatchObject({ apiKey: 'sk-plain', nodeBaseUrl: NODE_B });
    // Which node issued the vault's key was never in the vault. It is not guessed.
    expect(issuers(loaded.state, 'sk-vault')).toEqual(['unknown']);
    expect(mockPlain.get(plainKey())).not.toContain('sk-plain');
  });

  it('leaves the vault key under the node its own row names', async () => {
    await disagreeing(
      { apiKey: 'sk-vault', legacyAccounts: { [NODE_A]: { apiKey: 'sk-vault', archivedAt: 1 } } },
      { apiKey: 'sk-plain' },
      { nodeBaseUrl: NODE_B }
    );
    const storage = createRoutstrPersistence();
    await storage.keepBothCopies('routstr-store');

    expect(issuers(await vaultCopy(), 'sk-vault')).toEqual([NODE_A]);
  });

  it('does not make the vault key live beside the plain copy’s node when the plain copy has no live key', async () => {
    await disagreeing(
      { apiKey: 'sk-vault' },
      { legacyAccounts: { [NODE_B]: { apiKey: 'sk-old', archivedAt: 1 } } },
      { nodeBaseUrl: NODE_B }
    );
    const storage = createRoutstrPersistence();
    await storage.keepBothCopies('routstr-store');

    const merged = await vaultCopy();
    expect(merged.apiKey).toBeNull();
    expect(issuers(merged, 'sk-vault')).toEqual(['unknown']);
    expect(issuers(merged, 'sk-old')).toEqual([NODE_B]);
  });

  it.each([
    ['the vault', { reclaimedAt: 5, lastKnownBalanceMsats: 0 }, { reclaimedAt: null }],
    ['the plain copy', { reclaimedAt: null }, { reclaimedAt: 5, lastKnownBalanceMsats: 0 }],
  ])(
    'keeps a key to be asked again when only %s marks it collected',
    async (_, inVault, inPlain) => {
      await disagreeing(
        { legacyAccounts: { [NODE_A]: { apiKey: 'sk-old', archivedAt: 1, ...inVault } } },
        { legacyAccounts: { [NODE_A]: { apiKey: 'sk-old', archivedAt: 1, ...inPlain } } }
      );
      const storage = createRoutstrPersistence();
      await storage.keepBothCopies('routstr-store');

      const rows = Object.entries((await vaultCopy()).legacyAccounts);
      expect(rows).toHaveLength(1);
      expect(rows[0]![1]).toMatchObject({ apiKey: 'sk-old', reclaimedAt: null });
      expect(issuers(await vaultCopy(), 'sk-old')).toEqual([NODE_A]);
    }
  );

  it('keeps two different keys filed under one node, each still under that node', async () => {
    await disagreeing(
      { legacyAccounts: { [NODE_A]: { apiKey: 'sk-one', archivedAt: 1 } } },
      { legacyAccounts: { [NODE_A]: { apiKey: 'sk-two', archivedAt: 2 } } }
    );
    const storage = createRoutstrPersistence();
    await storage.keepBothCopies('routstr-store');

    const merged = await vaultCopy();
    expect(Object.keys(merged.legacyAccounts)).toHaveLength(2);
    expect(issuers(merged, 'sk-one')).toEqual([NODE_A]);
    expect(issuers(merged, 'sk-two')).toEqual([NODE_A]);
  });

  it('keeps two different unfinished payments saved under one id, and one of a pair that match', async () => {
    const payment = (encoded: string, operationId: string) => ({
      encoded,
      operationId,
      nodeBaseUrl: NODE_A,
      startedAt: 1,
    });
    await disagreeing(
      {
        pendingPayments: {
          one: payment('cashuB-one', 'op-1'),
          same: payment('cashuB-same', 'op-s'),
        },
      },
      {
        pendingPayments: {
          one: payment('cashuB-other', 'op-2'),
          same: payment('cashuB-same', 'op-s'),
          again: payment('cashuB-one', 'op-9'),
        },
      }
    );
    const storage = createRoutstrPersistence();
    await storage.keepBothCopies('routstr-store');

    const kept = Object.values((await vaultCopy()).pendingPayments).map(
      (row) => `${String(row.encoded)} ${String(row.operationId)}`
    );
    expect(kept.sort()).toEqual([
      'cashuB-one op-1',
      'cashuB-one op-9',
      'cashuB-other op-2',
      'cashuB-same op-s',
    ]);
  });

  it('adds nothing when it runs again after stopping between the two writes', async () => {
    const plain = await disagreeing(
      { apiKey: 'sk-vault', legacyAccounts: { [NODE_A]: { apiKey: 'sk-one', reclaimedAt: 5 } } },
      {
        apiKey: 'sk-plain',
        legacyAccounts: { [NODE_A]: { apiKey: 'sk-two' }, [NODE_B]: { apiKey: 'sk-one' } },
        pendingPayments: {
          one: { encoded: 'cashuB-one', operationId: 'op-1', nodeBaseUrl: NODE_A },
        },
      }
    );
    await createRoutstrPersistence().keepBothCopies('routstr-store');
    const once = await vaultCopy();
    // The vault was written and the app stopped before the plain copy was cleared.
    mockPlain.set(plainKey(), plain);

    const storage = createRoutstrPersistence();
    await expect(storage.getItem('routstr-store')).rejects.toBeInstanceOf(
      RoutstrCredentialConflictError
    );
    await storage.keepBothCopies('routstr-store');

    expect(await vaultCopy()).toEqual(once);
  });

  it('leaves both copies as they were when the vault cannot be written', async () => {
    const plain = await disagreeing({ apiKey: 'sk-vault' }, { apiKey: 'sk-plain' });
    const before = await vaultCopy();
    mockFailWrite = true;
    const storage = createRoutstrPersistence();

    await expect(storage.keepBothCopies('routstr-store')).rejects.toThrow();
    mockFailWrite = false;

    expect(mockPlain.get(plainKey())).toBe(plain);
    expect(await vaultCopy()).toEqual(before);
    await expect(storage.getItem('routstr-store')).rejects.toBeInstanceOf(
      RoutstrCredentialConflictError
    );
  });

  it('loads and saves as usual afterwards', async () => {
    await disagreeing({ apiKey: 'sk-vault' }, { apiKey: 'sk-plain' });
    const storage = createRoutstrPersistence();
    await storage.keepBothCopies('routstr-store');

    const loaded = JSON.parse((await storage.getItem('routstr-store'))!);
    loaded.state.sessions = [{ id: 'new-chat' }];
    await storage.setItem('routstr-store', JSON.stringify(loaded));
    const again = JSON.parse((await createRoutstrPersistence().getItem('routstr-store'))!);
    expect(again.state).toMatchObject({ apiKey: 'sk-plain', sessions: [{ id: 'new-chat' }] });
    expect(issuers(again.state, 'sk-vault')).toEqual(['unknown']);
  });
});

/**
 * Delete All when a record it reads before deleting anything is damaged: the
 * list of saved keys, or a vault's manifest. It refuses first. Asked again
 * with the person's second confirmation, it deletes everything it can name.
 */
describe('Delete All past a damaged record', () => {
  const VAULTS = ['routstr-store', 'nearby-journal'];
  const again = { vaultNames: VAULTS };

  beforeEach(() => {
    mockOwner = 'a'.repeat(64);
    mockPlain.clear();
    mockSecure.clear();
    mockFailRead = false;
    mockFailWrite = false;
    mockFailDelete = () => false;
    jest.clearAllMocks();
  });

  /** A wallet with a phrase, an account's caches and one vault of several chunks. */
  async function install() {
    mockSecure.set('user_mnemonic', 'fixture phrase');
    mockSecure.set('derived_keys_0', 'fixture keys');
    await createSecureVault(mockOwner, 'routstr-store').write('😀'.repeat(1500));
    return secureVaultManifestKey(mockOwner, 'routstr-store');
  }

  it('refuses at a damaged key list, and deletes nothing', async () => {
    await install();
    mockSecure.set('secure_key_index', '{corrupt');
    const before = new Map(mockSecure);

    await expect(prepareSecureDataReset([0], [], [mockOwner])).resolves.toBe('damaged');

    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
    expect(mockSecure).toEqual(before);
  });

  it('requires fresh confirmation for a zero-length index before deleting the known account vault', async () => {
    await install();
    mockSecure.set('secure_key_index', '');
    mockSecure.set('unindexed_orphan', 'unknown to the app');
    const before = new Map(mockSecure);
    await expect(prepareSecureDataReset([0], [], [mockOwner])).resolves.toBe('damaged');
    expect(mockSecure).toEqual(before);

    const clear = await prepareSecureDataReset([0], [], [mockOwner], again);
    if (clear === 'damaged') throw new Error('refused again');
    await expect(clear()).resolves.toBe(true);
    expect([...mockSecure.entries()]).toEqual([['unindexed_orphan', 'unknown to the app']]);
  });

  it('preserves a zero-length key index and existing vault on a write', async () => {
    await install();
    mockSecure.set('secure_key_index', '');
    const before = new Map(mockSecure);
    await expect(
      createSecureVault(mockOwner, 'routstr-store').write('new contents')
    ).rejects.toThrow('Secure key index is unreadable');
    expect(mockSecure).toEqual(before);
  });

  it('refuses at a damaged vault manifest, and deletes nothing', async () => {
    const manifest = await install();
    mockSecure.set(manifest, '{corrupt');

    await expect(prepareSecureDataReset([0], [], [mockOwner])).resolves.toBe('damaged');

    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
  });

  it('asked again at a damaged key list, deletes the phrase, the caches, every known vault and the list', async () => {
    await install();
    // A key only the list names, still legible in what is left of it.
    mockSecure.set('imported_nsec_orphan', 'fixture key');
    mockSecure.set('secure_key_index', '["imported_nsec_orphan","derived_ke');

    const clear = await prepareSecureDataReset([0], [], [mockOwner], again);
    if (clear === 'damaged') throw new Error('refused again');

    await expect(clear()).resolves.toBe(true);
    expect([...mockSecure.keys()]).toEqual([]);
  });

  it('asked again at a damaged manifest, deletes the chunks of both slots and the manifest', async () => {
    const manifest = await install();
    // A second write fills the other slot.
    await createSecureVault(mockOwner, 'routstr-store').write('😀'.repeat(700));
    const chunks = [...mockSecure.keys()].filter((key) => /_[01]_\d+$/.test(key));
    expect(new Set(chunks.map((key) => key.at(-3)))).toEqual(new Set(['0', '1']));
    mockSecure.set(manifest, '{corrupt');

    const clear = await prepareSecureDataReset([0], [], [mockOwner], again);
    if (clear === 'damaged') throw new Error('refused again');

    await expect(clear()).resolves.toBe(true);
    expect([...mockSecure.keys()]).toEqual([]);
  });

  it('is never offered when the keychain does not answer: that is temporary', async () => {
    await install();
    mockFailRead = true;

    await expect(prepareSecureDataReset([0], [], [mockOwner])).rejects.toThrow('locked');
    await expect(prepareSecureDataReset([0], [], [mockOwner], again)).rejects.toThrow('locked');

    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
  });

  it('leaves the chunks it could not delete findable by the next try', async () => {
    const manifest = await install();
    mockSecure.set(manifest, '{corrupt');
    const chunk = (index: number) => `${manifest.slice(0, -'_manifest'.length)}_0_${index}`;
    expect(mockSecure.has(chunk(2))).toBe(true);
    mockFailDelete = (key) => key === chunk(1);

    const first = await prepareSecureDataReset([0], [], [mockOwner], again);
    if (first === 'damaged') throw new Error('refused again');
    await expect(first()).resolves.toBe(false);
    // Deleted from the end: what is left is an unbroken run from the start,
    // and the manifest and the phrase are still there to try again from.
    expect(mockSecure.has(chunk(0))).toBe(true);
    expect(mockSecure.has(chunk(1))).toBe(true);
    expect(mockSecure.has(chunk(2))).toBe(false);
    expect(mockSecure.has(manifest)).toBe(true);
    expect(mockSecure.has('user_mnemonic')).toBe(true);

    mockFailDelete = () => false;
    const second = await prepareSecureDataReset([0], [], [mockOwner], again);
    if (second === 'damaged') throw new Error('refused again');
    await expect(second()).resolves.toBe(true);
    expect([...mockSecure.keys()]).toEqual([]);
  });
});
