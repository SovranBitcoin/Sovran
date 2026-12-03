/**
 * @jest-environment node
 */

/* eslint-disable import/first */

/**
 * Upgrading an install from before profiles existed (0.0.45 to 0.0.56) straight
 * to this build. Such an install has no `profile-store`: its one account's
 * stores are under bare keys and its root phrase is in SecureStore.
 *
 * Synthetic fixtures, not device data. The shapes are what 0.0.56 wrote
 * (99eb79aaa: `stores/routstrStore.ts`, `stores/mintStore.ts`,
 * `stores/scanHistoryStore.ts`, `stores/settingsStore.ts`,
 * `helper/secureStorage.ts`). Keep them fixed when current schemas change.
 */
type StorageMap = Record<string, string>;
let mockStorage: StorageMap = {};
const mockSecureBacking = new Map<string, string>();

jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(async (key: string) => mockStorage[key] ?? null),
  setItem: jest.fn(async (key: string, value: string) => {
    mockStorage[key] = value;
  }),
  removeItem: jest.fn(async (key: string) => {
    delete mockStorage[key];
  }),
}));
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (key: string) => mockSecureBacking.get(key) ?? null),
  setItemAsync: jest.fn(async (key: string, value: string) => {
    mockSecureBacking.set(key, value);
  }),
  deleteItemAsync: jest.fn(async (key: string) => {
    mockSecureBacking.delete(key);
  }),
}));
jest.mock('@/shared/lib/logger', () => {
  const logger = () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() });
  return { log: logger(), nostrLog: logger(), redactError: (error: unknown) => error };
});

import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { log } from '@/shared/lib/logger';
import { runGlobalMigrations } from '@/shared/lib/migrations/globalMigrations';
import { deriveNostrKeys } from '@/shared/lib/nostr/keyDerivation';
import { useSecureStoreState } from '@/shared/stores/runtime/secureStoreState';

// The NIP-06 test vector, so the expected key does not come from the code under test.
const PHRASE = 'leader monkey parrot ring guide accident before fence cannon height naive bean';
const ACCOUNT_0 = '17162c921dc4d2518f9a101db33695df1afb56ab82f5ff3e5da6eec3ca5cd917';
const INVALID_CHECKSUM =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon';

const COMPLETED_KEY = 'global-migrations-completed';
const INDEX_MIGRATION = 'index-to-pubkey-keys-v2';
const scoped = (name: string) => `${name}:profile:${ACCOUNT_0}`;
const blob = (state: object) => JSON.stringify({ state, version: 0 });

const ROUTSTR = blob({
  apiKey: 'sk-synthetic-test-credential',
  balance: 21000,
  conversationHistory: [{ id: 'q1', role: 'user', content: 'Hello', timestamp: 1 }],
  selectedModel: 'fixture-model',
  sessions: [
    {
      id: 'session-1',
      title: 'Saved chat',
      createdAt: 1,
      messages: [{ id: 'q1', role: 'user', content: 'Hello', timestamp: 1 }],
    },
  ],
  currentSessionId: 'session-1',
});
const MINT = blob({ selectedMints: { [ACCOUNT_0]: 'https://mint.example/Bitcoin' } });
const SCAN_HISTORY = blob({
  entries: [
    {
      id: 'scan-1',
      raw: 'lightning:lnbc1fixture',
      processed: 'lnbc1fixture',
      type: 'lightning',
      source: 'qr',
      scannedAt: 1,
      transactionId: 'tx-1',
    },
  ],
});
const SETTINGS = blob({
  theme: 'dark',
  language: 'en',
  displayBtc: 3,
  displayCurrency: 'usd',
  experimental: false,
  termsAccepted: { termsAccepted: true, date: '2025-11-01' },
  quickAccessP2PK: false,
  sendLocationEnabled: false,
});
const MOVED = { 'routstr-store': ROUTSTR, 'mint-store': MINT, 'scan-history-store': SCAN_HISTORY };

/** Storage as 0.0.56 left it. */
function preProfileInstall(): StorageMap {
  return {
    ...MOVED,
    'settings-store': SETTINGS,
    'pricelist-store': blob({ pricelist: { usd: 1 }, lastUpdated: 1 }),
    // Not a 0.0.56 key. It stands for a name on the migration's list whose
    // bare key belongs to a global store today.
    'own-profile-stats-cache': blob({ entries: {} }),
  };
}

/** What the keys provider does once it has derived account 0. */
function addAccountZeroRow(): void {
  mockStorage['profile-store'] = JSON.stringify({
    state: {
      activeAccountIndex: 0,
      profiles: [{ accountIndex: 0, pubkey: ACCOUNT_0, addedAt: 1 }],
    },
    version: 2,
  });
}

const completed = (): string[] => JSON.parse(mockStorage[COMPLETED_KEY] ?? '[]');
const withoutMarker = ({ [COMPLETED_KEY]: _marker, ...rest }: StorageMap) => rest;

beforeEach(() => {
  mockStorage = {};
  mockSecureBacking.clear();
  jest.clearAllMocks();
  jest
    .mocked(SecureStore.getItemAsync)
    .mockImplementation(async (key) => mockSecureBacking.get(key) ?? null);
  useSecureStoreState.setState({ secureStoreState: 'available', errorName: null });
});

it('derives the pubkey the keys provider will give account 0', () => {
  expect(deriveNostrKeys(PHRASE, 0).pubkey).toBe(ACCOUNT_0);
});

describe('first launch after 0.0.56', () => {
  beforeEach(() => {
    mockStorage = preProfileInstall();
    mockSecureBacking.set('user_mnemonic', PHRASE);
  });

  it("copies each bare store to account 0's key byte for byte", async () => {
    await expect(runGlobalMigrations()).resolves.toBeUndefined();

    for (const [name, value] of Object.entries(MOVED)) {
      expect(mockStorage[scoped(name)]).toBe(value);
    }
  });

  it('keeps the bare keys for stores that load before account 0 has a row', async () => {
    await runGlobalMigrations();

    for (const [name, value] of Object.entries(MOVED)) expect(mockStorage[name]).toBe(value);
    // Not recorded, so the next launch comes back to remove them.
    expect(completed()).not.toContain(INDEX_MIGRATION);
  });

  it('leaves global stores and the keychain alone', async () => {
    const before = preProfileInstall();

    await runGlobalMigrations();

    expect(mockStorage['pricelist-store']).toBe(before['pricelist-store']);
    expect(mockStorage['own-profile-stats-cache']).toBe(before['own-profile-stats-cache']);
    expect(mockStorage[scoped('own-profile-stats-cache')]).toBeUndefined();
    expect(mockStorage[scoped('settings-store')]).toBeUndefined();
    expect(mockStorage['profile-store']).toBeUndefined();
    expect([...mockSecureBacking]).toEqual([['user_mnemonic', PHRASE]]);
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
  });

  it('changes nothing when run again before the account exists', async () => {
    await runGlobalMigrations();
    const afterFirst = { ...mockStorage };
    jest.mocked(AsyncStorage.setItem).mockClear();
    jest.mocked(AsyncStorage.removeItem).mockClear();

    await expect(runGlobalMigrations()).resolves.toBeUndefined();

    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    expect(AsyncStorage.removeItem).not.toHaveBeenCalled();
    expect(mockStorage).toEqual(afterFirst);
  });

  it('does not replace data already saved under the account', async () => {
    const newer = blob({ selectedMint: 'https://newer.example' });
    mockStorage[scoped('mint-store')] = newer;

    await runGlobalMigrations();

    expect(mockStorage[scoped('mint-store')]).toBe(newer);
    expect(mockStorage[scoped('routstr-store')]).toBe(ROUTSTR);
  });

  it('stops when a copy fails and finishes on a retry', async () => {
    jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('disk full'));

    await expect(runGlobalMigrations()).rejects.toThrow('disk full');
    for (const [name, value] of Object.entries(MOVED)) expect(mockStorage[name]).toBe(value);

    await expect(runGlobalMigrations()).resolves.toBeUndefined();
    for (const [name, value] of Object.entries(MOVED)) {
      expect(mockStorage[scoped(name)]).toBe(value);
    }
  });
});

describe('second launch, once account 0 has its row', () => {
  beforeEach(async () => {
    mockStorage = preProfileInstall();
    mockSecureBacking.set('user_mnemonic', PHRASE);
    await runGlobalMigrations();
    addAccountZeroRow();
  });

  it('removes matching bare rows and keeps both versions of a changed row', async () => {
    // Saved during the first session, after the copy.
    const savedSince = blob({ selectedMint: 'https://mint.example/Bitcoin' });
    mockStorage[scoped('mint-store')] = savedSince;

    await expect(runGlobalMigrations()).resolves.toBeUndefined();

    expect(mockStorage['routstr-store']).toBeUndefined();
    expect(mockStorage['scan-history-store']).toBeUndefined();
    expect(mockStorage['mint-store']).toBe(MINT);
    expect(mockStorage[scoped('routstr-store')]).toBe(ROUTSTR);
    expect(mockStorage[scoped('scan-history-store')]).toBe(SCAN_HISTORY);
    expect(mockStorage[scoped('mint-store')]).toBe(savedSince);
    expect(mockStorage['own-profile-stats-cache']).toBe(blob({ entries: {} }));
    expect(completed()).toContain(INDEX_MIGRATION);
  });

  it('is finished: a third launch touches nothing', async () => {
    await runGlobalMigrations();
    const settled = { ...mockStorage };
    jest.mocked(AsyncStorage.setItem).mockClear();
    jest.mocked(AsyncStorage.removeItem).mockClear();
    jest.mocked(SecureStore.getItemAsync).mockClear();

    await expect(runGlobalMigrations()).resolves.toBeUndefined();

    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    expect(AsyncStorage.removeItem).not.toHaveBeenCalled();
    expect(SecureStore.getItemAsync).not.toHaveBeenCalled();
    expect(mockStorage).toEqual(settled);
  });
});

it('writes only the completion marker on a fresh install, without reading the keychain', async () => {
  await expect(runGlobalMigrations()).resolves.toBeUndefined();

  expect(Object.keys(mockStorage)).toEqual([COMPLETED_KEY]);
  expect(completed()).toContain(INDEX_MIGRATION);
  expect(SecureStore.getItemAsync).not.toHaveBeenCalled();
});

describe('when the phrase cannot be used', () => {
  // Later migrations strip the settings theme and stamp the wallet lifecycle
  // (the terms were accepted, so this is an existing wallet). These compare the rest.
  const accountData = (storage: StorageMap) => {
    const {
      'settings-store': _settings,
      'wallet-lifecycle': _lifecycle,
      ...rest
    } = withoutMarker(storage);
    return rest;
  };

  it.each([
    [
      'is unreadable',
      () => jest.mocked(SecureStore.getItemAsync).mockRejectedValue(new Error('x')),
    ],
    ['is missing', () => {}],
    ['fails its checksum', () => void mockSecureBacking.set('user_mnemonic', INVALID_CHECKSUM)],
  ])('leaves every bare key in place and does not throw when it %s', async (_case, arrange) => {
    mockStorage = preProfileInstall();
    arrange();

    await expect(runGlobalMigrations()).resolves.toBeUndefined();

    expect(accountData(mockStorage)).toEqual(accountData(preProfileInstall()));
    // The stamp does not depend on the phrase: the settings hold accepted
    // terms from a release with no onboarding flag, so this install made its
    // wallet. Exactly this record, and no restore decision.
    expect(JSON.parse(mockStorage['wallet-lifecycle']!)).toEqual({
      state: {
        seedCreatedAt: expect.any(Number),
        restoreStatus: 'not-needed',
        lastRestoreAt: null,
      },
      version: 0,
    });
    expect(log.warn).toHaveBeenCalledWith('migrations.global.pre_profile.phrase_unavailable', {
      storeCount: Object.keys(MOVED).length,
    });
    // Not recorded: the keychain may only be unreadable for now, and a
    // migration marked done would leave these stores behind once it reads.
    expect(completed()).not.toContain(INDEX_MIGRATION);
  });

  it('copies on the next launch once the keychain can be read again', async () => {
    mockStorage = preProfileInstall();
    mockSecureBacking.set('user_mnemonic', PHRASE);
    jest.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error('x'));
    await runGlobalMigrations();
    const afterFailedLaunch = accountData(mockStorage);
    expect(afterFailedLaunch).toEqual(accountData(preProfileInstall()));
    const stamp = mockStorage['wallet-lifecycle'];
    expect(JSON.parse(stamp!).state.restoreStatus).toBe('not-needed');

    await runGlobalMigrations();
    const scoped = Object.keys(mockStorage).filter((key) => key.includes(':profile:'));
    expect(scoped).toHaveLength(Object.keys(MOVED).length);
    expect(mockStorage['wallet-lifecycle']).toBe(stamp);
  });
});

describe('an install that passed through 0.0.62 to 0.1.3 with its stores left behind', () => {
  const ADOPT_MIGRATION = 'adopt-leftover-bare-stores-v1';
  const ownKey = (base: string) => `${base}:profile:${ACCOUNT_0}`;

  /** Those releases recorded the key migration and created account 0; the bare keys stayed. */
  function strandedInstall(): StorageMap {
    mockSecureBacking.set('user_mnemonic', PHRASE);
    mockStorage = { ...preProfileInstall(), [COMPLETED_KEY]: JSON.stringify([INDEX_MIGRATION]) };
    addAccountZeroRow();
    return mockStorage;
  }

  it('adopts each leftover store the account has nothing of its own for', async () => {
    strandedInstall();
    await runGlobalMigrations();

    for (const [base, data] of Object.entries(MOVED)) {
      expect(mockStorage[ownKey(base)]).toBe(data);
      expect(mockStorage[base]).toBeUndefined();
    }
    expect(mockStorage['own-profile-stats-cache']).toBeDefined();
    expect(completed()).toContain(ADOPT_MIGRATION);
  });

  it('never replaces what the account saved since, and leaves that leftover in place', async () => {
    strandedInstall();
    const savedSince = blob({ apiKey: null, sessions: [{ id: 'made-after-the-upgrade' }] });
    mockStorage[ownKey('routstr-store')] = savedSince;

    await runGlobalMigrations();

    expect(mockStorage[ownKey('routstr-store')]).toBe(savedSince);
    expect(mockStorage['routstr-store']).toBe(MOVED['routstr-store']);
    expect(mockStorage[ownKey('mint-store')]).toBe(MOVED['mint-store']);
  });

  it('keeps the leftover when the copy does not read back', async () => {
    strandedInstall();
    const realSet = jest.mocked(AsyncStorage.setItem).getMockImplementation()!;
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
      if (key === ownKey('routstr-store')) return;
      await realSet(key, value);
    });

    await runGlobalMigrations();

    expect(mockStorage['routstr-store']).toBe(MOVED['routstr-store']);
    expect(mockStorage[ownKey('routstr-store')]).toBeUndefined();
    // Not recorded, so the next launch tries the copy again.
    expect(completed()).not.toContain(ADOPT_MIGRATION);

    jest.mocked(AsyncStorage.setItem).mockImplementation(realSet);
    await runGlobalMigrations();
    expect(mockStorage[ownKey('routstr-store')]).toBe(MOVED['routstr-store']);
    expect(completed()).toContain(ADOPT_MIGRATION);
  });

  it('takes back a copy that landed damaged, and adopts it properly on the next launch', async () => {
    strandedInstall();
    const realSet = jest.mocked(AsyncStorage.setItem).getMockImplementation()!;
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
      await realSet(key, key === ownKey('routstr-store') ? value.slice(0, 10) : value);
    });

    await runGlobalMigrations();

    // Not left holding the damaged copy, which would pass for the account's own data.
    expect(mockStorage[ownKey('routstr-store')]).toBeUndefined();
    expect(mockStorage['routstr-store']).toBe(MOVED['routstr-store']);
    expect(completed()).not.toContain(ADOPT_MIGRATION);

    jest.mocked(AsyncStorage.setItem).mockImplementation(realSet);
    await runGlobalMigrations();
    expect(mockStorage[ownKey('routstr-store')]).toBe(MOVED['routstr-store']);
    expect(mockStorage['routstr-store']).toBeUndefined();
    expect(completed()).toContain(ADOPT_MIGRATION);
  });

  it('finishes an adoption that was stopped between the copy and removing its source', async () => {
    strandedInstall();
    mockStorage[ownKey('routstr-store')] = MOVED['routstr-store'];

    await runGlobalMigrations();

    expect(mockStorage[ownKey('routstr-store')]).toBe(MOVED['routstr-store']);
    expect(mockStorage['routstr-store']).toBeUndefined();
    expect(completed()).toContain(ADOPT_MIGRATION);
  });

  it('does not hand the leftovers to an account 0 that is not the phrase\u2019s first account', async () => {
    strandedInstall();
    const imported = 'b'.repeat(64);
    mockStorage['profile-store'] = JSON.stringify({
      state: {
        activeAccountIndex: 0,
        profiles: [{ accountIndex: 0, pubkey: imported, addedAt: 1 }],
      },
      version: 2,
    });

    await runGlobalMigrations();

    expect(mockStorage['routstr-store']).toBe(MOVED['routstr-store']);
    expect(mockStorage[`routstr-store:profile:${imported}`]).toBeUndefined();
    // Not recorded as done: the phrase on the device may be the wrong one for
    // now, and the leftovers must still be adopted once the right one is back.
    expect(completed()).not.toContain(ADOPT_MIGRATION);
  });

  it('adopts them on a later launch, once the phrase that owns account 0 is back', async () => {
    strandedInstall();
    const saved = mockStorage['profile-store'];
    const right = mockSecureBacking.get('user_mnemonic')!;
    mockSecureBacking.set(
      'user_mnemonic',
      'legal winner thank year wave sausage worth useful legal winner thank yellow'
    );
    await runGlobalMigrations();
    expect(completed()).not.toContain(ADOPT_MIGRATION);
    expect(mockStorage['routstr-store']).toBe(MOVED['routstr-store']);

    // The person enters the phrase account 0 was made with.
    mockSecureBacking.set('user_mnemonic', right);
    expect(mockStorage['profile-store']).toBe(saved);
    await runGlobalMigrations();

    expect(completed()).toContain(ADOPT_MIGRATION);
    expect(mockStorage['routstr-store']).toBeUndefined();
  });

  it('waits when the keychain cannot say whose they are', async () => {
    strandedInstall();
    mockSecureBacking.clear();
    await runGlobalMigrations();
    expect(mockStorage['routstr-store']).toBe(MOVED['routstr-store']);
    expect(completed()).not.toContain(ADOPT_MIGRATION);
  });

  it('waits for another launch while there is no account 0 to give them to', async () => {
    mockStorage = { ...preProfileInstall(), [COMPLETED_KEY]: JSON.stringify([INDEX_MIGRATION]) };
    await runGlobalMigrations();
    expect(mockStorage['routstr-store']).toBe(MOVED['routstr-store']);
    expect(completed()).not.toContain(ADOPT_MIGRATION);
  });

  it('is recorded at once on an install with nothing left over', async () => {
    addAccountZeroRow();
    await runGlobalMigrations();
    expect(completed()).toContain(ADOPT_MIGRATION);
  });
});
