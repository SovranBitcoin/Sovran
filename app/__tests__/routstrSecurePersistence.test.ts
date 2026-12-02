import { createRoutstrPersistence } from '@/shared/lib/routstr/securePersistence';
import { createSdkStorageDriver } from '@/shared/lib/routstr/sdk/driver';
import { createSecureVault } from '@/shared/lib/persist/secureVault';
import { clearAllSecureData } from '@/shared/lib/nostr/secureStorage';
import * as SecureStore from 'expo-secure-store';

const mockPlain = new Map<string, string>();
const mockSecure = new Map<string, string>();
let mockOwner = 'a'.repeat(64);
let mockFailWrite = false;
let mockFailRead = false;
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
