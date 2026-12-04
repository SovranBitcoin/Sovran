/** @jest-environment node */
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  INDEX_TO_PUBKEY_STORE_KEYS,
  NOW_GLOBAL_STORE_KEYS,
} from '@/shared/lib/migrations/legacyStoreKeys';
import * as SecureStore from 'expo-secure-store';
import { createSecureVault } from '@/shared/lib/persist/secureVault';
import {
  prepareProfileSecureRemoval,
  prepareSecureDataReset,
} from '@/shared/lib/nostr/secureStorage';
import { profileVaultNames } from '@/shared/lib/profile/profileVaultNames';
import { runGlobalMigrations } from '@/shared/lib/migrations/globalMigrations';

/**
 * The runner's own contract, separate from what each migration does: a failure
 * stops the run and is reported, so `GlobalMigrationGate` keeps profile storage
 * closed. Carrying on would let stores load defaults and write them over keys a
 * half-finished migration was still moving.
 */
type StorageMap = Record<string, string>;
let mockStorage: StorageMap = {};
const mockSecure = new Map<string, string>();
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (key: string) => mockSecure.get(key) ?? null),
  setItemAsync: jest.fn(async (key: string, value: string) => {
    mockSecure.set(key, value);
  }),
  deleteItemAsync: jest.fn(async (key: string) => {
    mockSecure.delete(key);
  }),
}));
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(async (key: string) => mockStorage[key] ?? null),
  setItem: jest.fn(async (key: string, value: string) => {
    mockStorage[key] = value;
  }),
  removeItem: jest.fn(async (key: string) => {
    delete mockStorage[key];
  }),
}));
jest.mock('@/shared/lib/logger', () => ({
  ...jest.requireActual('@/shared/lib/logger'),
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  nostrLog: { info: jest.fn(), warn: jest.fn() },
  storeLog: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const COMPLETED_KEY = 'global-migrations-completed';
const ALL_MIGRATIONS = [
  'adopt-leftover-bare-stores-v1',
  'index-to-pubkey-keys-v2',
  'legacy-global-theme-to-profile-v1',
  'wallet-lifecycle-stamp-existing-users-v1',
];
const pubkey0 = 'a'.repeat(64);
const pubkey1 = 'b'.repeat(64);
const blob = (state: object, version = 0) => JSON.stringify({ state, version });

/** Storage as an index-keyed release left it: account 0 on bare keys. */
function indexKeyedInstall(): StorageMap {
  return {
    'profile-store': blob({
      activeAccountIndex: 0,
      profiles: [
        { accountIndex: 0, pubkey: pubkey0, addedAt: 1 },
        { accountIndex: 1, pubkey: pubkey1, addedAt: 2 },
      ],
    }),
    'settings-store': blob({ hasSeenOnboarding: true }),
    'mint-store': blob({ mints: ['https://mint.zero'] }),
    'routstr-store': blob({ balance: 21 }),
    'mint-store:profile:1': blob({ mints: ['https://mint.one'] }),
  };
}

/** Storage as a current release leaves it: everything under pubkey keys. */
function currentInstall(): StorageMap {
  return {
    'profile-store': blob(
      {
        activeAccountIndex: 1,
        profiles: [
          { accountIndex: 0, pubkey: pubkey0, addedAt: 1 },
          { accountIndex: 1, pubkey: pubkey1, addedAt: 2 },
        ],
      },
      2
    ),
    'settings-store': blob({ hasSeenOnboarding: true }),
    'wallet-lifecycle': blob({
      seedCreatedAt: null,
      restoreStatus: 'pending',
      lastRestoreAt: null,
    }),
    [`mint-store:profile:${pubkey0}`]: blob({ mints: ['https://mint.zero'] }),
    [`mint-store:profile:${pubkey1}`]: blob({ mints: ['https://mint.one'] }),
    // A global store today, on the bare key account 0 once used.
    'own-profile-stats-cache': blob({ entries: { [pubkey0]: { followers: 3 } } }),
    [`theme-store:profile:${pubkey1}`]: blob({ activeAlbumSlug: 'dusk', unitWallpapers: {} }),
    [COMPLETED_KEY]: JSON.stringify(ALL_MIGRATIONS),
  };
}

beforeEach(() => {
  mockSecure.clear();
  jest.mocked(AsyncStorage.getItem).mockImplementation(async (key) => mockStorage[key] ?? null);
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
    mockStorage[key] = value;
  });
});

it('stops and reports when a copy fails halfway, then finishes on a retry', async () => {
  mockStorage = indexKeyedInstall();
  // The first destination write lands; the second one fails.
  let writes = 0;
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
    writes += 1;
    if (writes === 2) throw new Error('disk full');
    mockStorage[key] = value;
  });

  await expect(runGlobalMigrations()).rejects.toThrow('disk full');

  // Nothing is marked done and the later migrations did not run.
  expect(mockStorage[COMPLETED_KEY]).toBeUndefined();
  expect(mockStorage['wallet-lifecycle']).toBeUndefined();
  // A source whose copy failed is still where it was.
  expect(mockStorage['routstr-store']).toBe(blob({ balance: 21 }));

  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
    mockStorage[key] = value;
  });
  await expect(runGlobalMigrations()).resolves.toBeUndefined();

  expect(JSON.parse(mockStorage[COMPLETED_KEY])).toEqual(ALL_MIGRATIONS);
  expect(mockStorage[`mint-store:profile:${pubkey0}`]).toBe(blob({ mints: ['https://mint.zero'] }));
  expect(mockStorage[`routstr-store:profile:${pubkey0}`]).toBe(blob({ balance: 21 }));
  expect(mockStorage[`mint-store:profile:${pubkey1}`]).toBe(blob({ mints: ['https://mint.one'] }));
  expect(mockStorage['mint-store']).toBeUndefined();
  expect(mockStorage['routstr-store']).toBeUndefined();
});

it.each([
  ['dropped', () => {}],
  ['damaged', (key: string, value: string) => void (mockStorage[key] = value.slice(0, 5))],
])(
  'stops and keeps the source when a copy is %s without an error, then finishes on a retry',
  async (_how, badWrite) => {
    mockStorage = indexKeyedInstall();
    let writes = 0;
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
      writes += 1;
      if (writes === 2) badWrite(key, value);
      else mockStorage[key] = value;
    });

    await expect(runGlobalMigrations()).rejects.toThrow();

    expect(mockStorage[COMPLETED_KEY]).toBeUndefined();
    expect(mockStorage['routstr-store']).toBe(blob({ balance: 21 }));
    // The bad copy is taken back, or the retry would take it for the account's data.
    expect(mockStorage[`routstr-store:profile:${pubkey0}`]).toBeUndefined();

    jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
      mockStorage[key] = value;
    });
    await expect(runGlobalMigrations()).resolves.toBeUndefined();

    expect(mockStorage[`routstr-store:profile:${pubkey0}`]).toBe(blob({ balance: 21 }));
    expect(mockStorage['routstr-store']).toBeUndefined();
  }
);

it('keeps the source when the copy an earlier try left behind is damaged', async () => {
  // The copy landed cut short and could not be taken back either: the removal
  // failed too. The retry finds a row at the new key that is neither the
  // source nor anything a store could have saved.
  mockStorage = indexKeyedInstall();
  const copyKey = `routstr-store:profile:${pubkey0}`;
  let writes = 0;
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
    writes += 1;
    mockStorage[key] = writes === 2 ? value.slice(0, 5) : value;
  });
  const remove = jest.mocked(AsyncStorage.removeItem);
  const removeAsUsual = remove.getMockImplementation();
  remove.mockImplementation(async (key) => {
    if (key === copyKey) throw new Error('storage busy');
    delete mockStorage[key];
  });
  await expect(runGlobalMigrations()).rejects.toThrow('storage busy');
  remove.mockImplementation(removeAsUsual);
  const damaged = blob({ balance: 21 }).slice(0, 5);
  expect(mockStorage[copyKey]).toBe(damaged);

  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
    mockStorage[key] = value;
  });
  await expect(runGlobalMigrations()).rejects.toThrow('routstr-store');
  expect(mockStorage[COMPLETED_KEY]).toBeUndefined();

  // The only whole copy is still on the phone, and nothing was written over.
  expect(mockStorage['routstr-store']).toBe(blob({ balance: 21 }));
  expect(mockStorage[copyKey]).toBe(damaged);
  // A store that did copy whole is moved as before.
  expect(mockStorage['mint-store']).toBeUndefined();
  expect(mockStorage[`mint-store:profile:${pubkey0}`]).toBe(blob({ mints: ['https://mint.zero'] }));
});

it('removes the source when the copy an earlier try left behind is whole', async () => {
  // Stopped after the copy was confirmed and before its source was removed.
  mockStorage = {
    ...indexKeyedInstall(),
    [`routstr-store:profile:${pubkey0}`]: blob({ balance: 21 }),
  };

  await expect(runGlobalMigrations()).resolves.toBeUndefined();

  expect(mockStorage['routstr-store']).toBeUndefined();
  expect(mockStorage[`routstr-store:profile:${pubkey0}`]).toBe(blob({ balance: 21 }));
});

it.each(['[]', '{}', blob({ balance: 34 }, 1)])(
  'retains both versions of a nonzero account row when the destination differs: %s',
  async (existing) => {
    const source = blob({ apiKey: 'synthetic-credit-key', recoveryTokens: ['synthetic-token'] });
    const oldKey = 'routstr-store:profile:1';
    const newKey = `routstr-store:profile:${pubkey1}`;
    mockStorage = { ...indexKeyedInstall(), [oldKey]: source, [newKey]: existing };
    await runGlobalMigrations();
    expect(mockStorage[oldKey]).toBe(source);
    expect(mockStorage[newKey]).toBe(existing);
  }
);

it('finishes an ordinary migration when two old account indexes share a public key', async () => {
  const first = blob({ balance: 21 });
  const second = blob({ balance: 34 });
  const liveKey = `routstr-store:profile:${pubkey1}`;
  mockStorage = {
    'profile-store': blob({
      profiles: [
        { accountIndex: 1, pubkey: pubkey1 },
        { accountIndex: 2, pubkey: pubkey1 },
      ],
    }),
    'routstr-store:profile:1': first,
    'routstr-store:profile:2': second,
  };

  await runGlobalMigrations();

  expect(mockStorage[liveKey]).toBe(first);
  expect(mockStorage['routstr-store:profile:1']).toBeUndefined();
  expect(mockStorage['routstr-store:profile:2']).toBe(second);
  expect(JSON.parse(mockStorage[COMPLETED_KEY])).toContain('index-to-pubkey-keys-v2');
});

it('leaves an old index row in place when two public keys claim it', async () => {
  const source = blob({ balance: 21 });
  mockStorage = {
    'profile-store': blob({
      profiles: [
        { accountIndex: 1, pubkey: pubkey0 },
        { accountIndex: 1, pubkey: pubkey1 },
      ],
    }),
    'routstr-store:profile:1': source,
  };

  await runGlobalMigrations();

  expect(mockStorage['routstr-store:profile:1']).toBe(source);
  expect(mockStorage[`routstr-store:profile:${pubkey0}`]).toBeUndefined();
  expect(mockStorage[`routstr-store:profile:${pubkey1}`]).toBeUndefined();
  expect(JSON.parse(mockStorage[COMPLETED_KEY])).not.toContain('index-to-pubkey-keys-v2');

  mockStorage['profile-store'] = blob({ profiles: [{ accountIndex: 1, pubkey: pubkey1 }] });
  await runGlobalMigrations();
  expect(mockStorage[`routstr-store:profile:${pubkey1}`]).toBe(source);
  expect(mockStorage['routstr-store:profile:1']).toBeUndefined();
  expect(JSON.parse(mockStorage[COMPLETED_KEY])).toContain('index-to-pubkey-keys-v2');
});

describe('recovering a damaged legacy destination', () => {
  const oldKey = 'routstr-store:profile:1';
  const newKey = `routstr-store:profile:${pubkey1}`;
  const name = 'index-to-pubkey-damaged:routstr-store';
  const source = blob({ apiKey: 'synthetic-credit-key' });
  const damaged = '{"state":{"apiKey":"synthetic older credential';
  const archive = () => createSecureVault(pubkey1, name);

  beforeEach(() => {
    mockStorage = { ...indexKeyedInstall(), [oldKey]: source, [newKey]: damaged };
  });

  it('restores the intact bytes, preserving the old destination under its owner and deletion rules', async () => {
    await runGlobalMigrations();
    expect(mockStorage[newKey]).toBe(source);
    expect(mockStorage[oldKey]).toBeUndefined();
    expect(await archive().read()).toBe(damaged);
    expect(await createSecureVault(pubkey0, name).read()).toBeNull();
    expect(await createSecureVault(pubkey1, 'routstr-store').read()).toBeNull();
    expect(JSON.parse(mockStorage[COMPLETED_KEY])).toContain('index-to-pubkey-keys-v2');
    const names = profileVaultNames();
    expect(names).toContain(name);
    mockSecure.delete('secure_key_index');
    await expect(prepareProfileSecureRemoval(1, pubkey1, names)).rejects.toThrow(
      'Account recovery requires review'
    );
    mockSecure.set('secure_key_index', '{');
    expect(await prepareSecureDataReset([1], [], [pubkey1])).toBe('damaged');
    const reset = await prepareSecureDataReset([1], [], [pubkey1], { vaultNames: names });
    if (reset === 'damaged') throw new Error('expected confirmed reset');
    expect(await reset()).toBe(true);
    expect(mockSecure.size).toBe(0);
  });

  it('recovers a bare row only when the stored phrase confirms account zero', async () => {
    // Public NIP-06 test vector.
    const owner = '17162c921dc4d2518f9a101db33695df1afb56ab82f5ff3e5da6eec3ca5cd917';
    const live = `routstr-store:profile:${owner}`;
    mockStorage = {
      'profile-store': blob({ profiles: [{ accountIndex: 0, pubkey: owner }] }),
      'routstr-store': source,
      [live]: damaged,
    };
    await expect(runGlobalMigrations()).rejects.toThrow();
    expect(mockStorage['routstr-store']).toBe(source);
    expect(mockStorage[live]).toBe(damaged);
    mockSecure.set(
      'user_mnemonic',
      'leader monkey parrot ring guide accident before fence cannon height naive bean'
    );
    await runGlobalMigrations();
    expect(mockStorage['routstr-store']).toBeUndefined();
    expect(mockStorage[live]).toBe(source);
    expect(await createSecureVault(owner, name).read()).toBe(damaged);
  });

  it.each([
    'chunk write',
    'vault readback',
    'replacement write',
    'replacement readback',
    'source removal',
  ])('retries after a failed %s', async (fault) => {
    const secureRead = jest.mocked(SecureStore.getItemAsync);
    const remove = jest.mocked(AsyncStorage.removeItem);
    const usualRemove = remove.getMockImplementation();
    let fail = true;
    let chunkReads = 0;
    secureRead.mockImplementation(async (key) => {
      if (fail && key.endsWith('_0_0')) {
        chunkReads++;
        if (fault === 'chunk write' || (fault === 'vault readback' && chunkReads === 2))
          throw new Error('synthetic credential in native error');
      }
      return mockSecure.get(key) ?? null;
    });
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
      if (fail && fault === 'replacement write' && key === newKey)
        throw new Error('synthetic credential in native error');
      if (!(fail && fault === 'replacement readback' && key === newKey)) mockStorage[key] = value;
    });
    remove.mockImplementation(async (key) => {
      if (fail && fault === 'source removal' && key === oldKey) throw new Error('busy');
      delete mockStorage[key];
    });
    try {
      await expect(runGlobalMigrations()).rejects.toThrow(
        fault === 'source removal' ? 'busy' : 'index_to_pubkey'
      );
      expect(mockStorage[oldKey]).toBe(source);
      expect(mockStorage[newKey]).toBe(fault === 'source removal' ? source : damaged);
      expect(mockStorage[COMPLETED_KEY]).toBeUndefined();
      fail = false;
      await runGlobalMigrations();
      expect(await archive().read()).toBe(damaged);
      expect(mockStorage[newKey]).toBe(source);
      expect(mockStorage[oldKey]).toBeUndefined();
    } finally {
      fail = false;
      remove.mockImplementation(usualRemove);
    }
  });

  it.each([
    '{',
    '{}',
    '[]',
    '{"state":[],"version":0}',
    '{"state":{},"version":"0"}',
    blob({}),
    blob({ balance: 1 }, 1),
  ])('keeps both rows for an unconfirmed source %s', async (row) => {
    mockStorage[oldKey] = row;
    await expect(runGlobalMigrations()).rejects.toThrow();
    expect(mockStorage[oldKey]).toBe(row);
    expect(mockStorage[newKey]).toBe(damaged);
    expect(await archive().read()).toBeNull();
  });

  it.each(['null', '42', '"synthetic"'])(
    'leaves a parseable scalar destination pending',
    async (existing) => {
      mockStorage[newKey] = existing;
      await expect(runGlobalMigrations()).rejects.toThrow();
      expect(mockStorage[oldKey]).toBe(source);
      expect(mockStorage[newKey]).toBe(existing);
      expect(await archive().read()).toBeNull();
    }
  );

  it('preserves a different archive and both conflicting rows', async () => {
    await archive().write('earlier damaged bytes');
    await expect(runGlobalMigrations()).rejects.toThrow();
    expect(mockStorage[oldKey]).toBe(source);
    expect(mockStorage[newKey]).toBe(damaged);
    expect(await archive().read()).toBe('earlier damaged bytes');
  });

  it.each([
    [
      { accountIndex: 1, pubkey: pubkey0 },
      { accountIndex: 1, pubkey: pubkey1 },
    ],
    [
      { accountIndex: 1, pubkey: pubkey1 },
      { accountIndex: 2, pubkey: pubkey1.toUpperCase() },
    ],
  ])('refuses a conflicting profile mapping', async (first, second) => {
    mockStorage['profile-store'] = blob({ profiles: [first, second] });
    await expect(runGlobalMigrations()).rejects.toThrow();
    expect(mockStorage[oldKey]).toBe(source);
    expect(mockStorage[newKey]).toBe(damaged);
    expect(await archive().read()).toBeNull();
  });
});

it('keeps a finished migration marked when a later one fails', async () => {
  mockStorage = { ...currentInstall(), 'settings-store': blob({ theme: 'aurora' }) };
  mockStorage[COMPLETED_KEY] = JSON.stringify(['index-to-pubkey-keys-v2']);
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
    if (key.startsWith('theme-store')) throw new Error('disk full');
    mockStorage[key] = value;
  });
  mockStorage['profile-store'] = blob({
    activeAccountIndex: 0,
    profiles: [{ accountIndex: 0, pubkey: pubkey0, addedAt: 1 }],
  });

  await expect(runGlobalMigrations()).rejects.toThrow('disk full');

  expect(JSON.parse(mockStorage[COMPLETED_KEY])).toEqual([
    'adopt-leftover-bare-stores-v1',
    'index-to-pubkey-keys-v2',
  ]);
  // The legacy theme is still in settings for the retry to move.
  expect(JSON.parse(mockStorage['settings-store']).state.theme).toBe('aurora');
});

it('stops without writing when the completion marker cannot be read', async () => {
  mockStorage = currentInstall();
  const before = { ...mockStorage };
  jest.mocked(AsyncStorage.getItem).mockImplementation(async (key) => {
    if (key === COMPLETED_KEY) throw new Error('storage unavailable');
    return mockStorage[key] ?? null;
  });

  await expect(runGlobalMigrations()).rejects.toThrow('storage unavailable');

  expect(mockStorage).toEqual(before);
});

it('replays every migration over a current install without changing account data', async () => {
  // A marker that reads but does not parse cannot be retried into health, so
  // the migrations run again. They must find nothing to do.
  mockStorage = { ...currentInstall(), [COMPLETED_KEY]: '{not json' };
  const before = { ...mockStorage };

  await expect(runGlobalMigrations()).resolves.toBeUndefined();

  expect(JSON.parse(mockStorage[COMPLETED_KEY])).toEqual(ALL_MIGRATIONS);
  const { [COMPLETED_KEY]: _marker, ...after } = mockStorage;
  const { [COMPLETED_KEY]: _oldMarker, ...expected } = before;
  expect(after).toEqual(expected);
});

it('fails a list entry that is global today unless the migration leaves its bare key alone', () => {
  // Every name the index migration moves must still be per-profile, or be
  // listed as now-global. Otherwise a replay takes a live global store's data.
  const { declaredStores } = jest.requireActual('@/shared/lib/account/accountRegistry');
  const globalNow = (declaredStores as { name: string; scope: string }[])
    .filter((entry) => entry.scope === 'global')
    .map((entry) => entry.name);

  expect(INDEX_TO_PUBKEY_STORE_KEYS.length).toBeGreaterThan(20);
  expect(
    INDEX_TO_PUBKEY_STORE_KEYS.filter(
      (name) => globalNow.includes(name) && !NOW_GLOBAL_STORE_KEYS.has(name)
    )
  ).toEqual([]);
});

describe('upgrading from a released build', () => {
  // v0.1.0 through v0.1.3 shipped these three migrations and wrote the marker
  // as a sorted JSON array, read from those tags. Every install that has
  // launched one of them once has all three recorded.
  const RELEASED_MARKER = JSON.stringify([
    'index-to-pubkey-keys-v2',
    'legacy-global-theme-to-profile-v1',
    'wallet-lifecycle-stamp-existing-users-v1',
  ]);

  // Added after 0.1.3. On a released install it finds nothing to adopt and is
  // only recorded.
  const ADDED_SINCE = ['adopt-leftover-bare-stores-v1'];
  const CURRENT_MARKER = [...JSON.parse(RELEASED_MARKER), ...ADDED_SINCE].sort();

  it('opens storage without touching anything a released build wrote', async () => {
    mockStorage = { ...currentInstall(), [COMPLETED_KEY]: RELEASED_MARKER };
    const before = { ...mockStorage };
    jest.mocked(AsyncStorage.setItem).mockClear();
    jest.mocked(AsyncStorage.removeItem).mockClear();

    // Resolving is what lets the gate open: no retry screen on upgrade.
    await expect(runGlobalMigrations()).resolves.toBeUndefined();

    // The one write is the marker gaining the migration added since.
    expect(jest.mocked(AsyncStorage.setItem).mock.calls).toEqual([
      [COMPLETED_KEY, JSON.stringify(CURRENT_MARKER)],
    ]);
    expect(AsyncStorage.removeItem).not.toHaveBeenCalled();
    expect(mockStorage).toEqual({ ...before, [COMPLETED_KEY]: JSON.stringify(CURRENT_MARKER) });
  });

  it('still runs every migration the released builds recorded, under the same ids', () => {
    // Renaming an id would replay that migration on every upgraded install.
    expect(ALL_MIGRATIONS.slice().sort()).toEqual(CURRENT_MARKER);
    expect(ALL_MIGRATIONS).toEqual(expect.arrayContaining(JSON.parse(RELEASED_MARKER)));
  });

  it('finishes a released build whose first launch was cut short', async () => {
    // Killed after the first migration was recorded: the rest run now, once.
    mockStorage = {
      ...currentInstall(),
      [COMPLETED_KEY]: JSON.stringify(['index-to-pubkey-keys-v2']),
    };
    const before = { ...mockStorage };

    await expect(runGlobalMigrations()).resolves.toBeUndefined();

    expect(JSON.parse(mockStorage[COMPLETED_KEY])).toEqual(CURRENT_MARKER);
    const { [COMPLETED_KEY]: _marker, ...after } = mockStorage;
    const { [COMPLETED_KEY]: _oldMarker, ...expected } = before;
    expect(after).toEqual(expected);
  });
});
