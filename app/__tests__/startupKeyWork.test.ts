/** @jest-environment node */
import { mnemonicToSeedSync } from '@scure/bip39';
import { HDKey } from '@scure/bip32';
import { bytesToHex } from '@noble/hashes/utils.js';
import * as SecureStore from 'expo-secure-store';

import { deriveCashuMnemonic, deriveNostrKeys } from '@/shared/lib/nostr/keyDerivation';
import { loadAccountKeys } from '@/shared/lib/nostr/loadAccountKeys';
import { hashMnemonic } from '@/shared/lib/nostr/secureStorage';
import { useProfileStore } from '@/shared/stores/global/profileStore';

const mockSecure = new Map<string, string>();
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (key: string) => mockSecure.get(key) ?? null),
  setItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
}));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);

const mockMultiplied = jest.fn();
jest.mock('nostr-tools/pure', () => {
  const actual = jest.requireActual('nostr-tools/pure');
  return {
    ...actual,
    getPublicKey: (key: Uint8Array) => {
      mockMultiplied();
      return actual.getPublicKey(key);
    },
  };
});

/**
 * What a cold start of a healthy account costs before its wallet may open.
 * A curve multiplication is milliseconds on a phone, so the number is pinned:
 * one per public key, and one per BIP-32 node, which works out its public key
 * as it is made.
 */
const ROOT =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

beforeAll(() => {
  const keys = deriveNostrKeys(ROOT, 0);
  const wallet = deriveCashuMnemonic(ROOT, 0);
  const put = (key: string, value: object) => mockSecure.set(key, JSON.stringify(value));
  put('derived_keys_0', {
    npub: keys.npub,
    nsec: keys.nsec,
    pubkey: keys.pubkey,
    privateKeyHex: bytesToHex(keys.privateKey),
    mnemonicHash: hashMnemonic(ROOT),
  });
  put('cashu_mnemonic_0', { value: wallet, mnemonicHash: hashMnemonic(ROOT) });
  put('cashu_seed_0', {
    hex: bytesToHex(mnemonicToSeedSync(wallet, '')),
    mnemonicHash: hashMnemonic(wallet),
  });
  useProfileStore.setState({
    activeAccountIndex: 0,
    profiles: [{ accountIndex: 0, pubkey: keys.pubkey, addedAt: 1, source: 'derived' }],
  });
});

it('opens a healthy account with three keychain reads and 16 curve multiplications', async () => {
  const { pubkey } = deriveNostrKeys(ROOT, 0);
  mockMultiplied.mockClear();
  const roots = jest.spyOn(HDKey, 'fromMasterSeed');
  const children = jest.spyOn(HDKey.prototype, 'deriveChild');

  const loaded = await loadAccountKeys({
    mnemonic: ROOT,
    accountIndex: 0,
    onProgress: () => {},
    shouldContinue: () => true,
  });

  expect(loaded?.keys?.pubkey).toBe(pubkey);
  const nodes = roots.mock.calls.length + children.mock.calls.length;
  expect(mockMultiplied.mock.calls.length + nodes).toBe(16);
  expect(jest.mocked(SecureStore.getItemAsync)).toHaveBeenCalledTimes(3);
});
