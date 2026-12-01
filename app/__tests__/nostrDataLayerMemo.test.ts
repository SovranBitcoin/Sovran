/**
 * @jest-environment node
 *
 * `buildNostrDataLayer` is called from render paths (every profile read) and
 * from fetchers. It hands back one layer per account and tier configuration;
 * a call that finds nothing changed must not do the work of building one.
 */
import { accountHolders } from '@/shared/lib/account/accountRegistry';
import { buildNostrDataLayer } from '@/shared/lib/nostr/buildNostrDataLayer';

const ACCOUNT_A = 'a'.repeat(64);
const ACCOUNT_B = 'b'.repeat(64);

let mockPubkey: string | undefined = ACCOUNT_A;
let mockPrimalUrls = ['wss://primal.invalid'];
let mockRelays = ['wss://relay.invalid', 'wss://relay-two.invalid'];
let mockConfigReads = 0;

jest.mock('@/shared/lib/logger', () => ({
  log: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
// A fresh object and fresh arrays on every read, as the real resolver gives.
jest.mock('@/shared/lib/nostr/nostrTierConfig', () => ({
  getNostrTierConfig: () => {
    mockConfigReads += 1;
    return {
      primal: { enabled: mockPrimalUrls.length > 0, urls: [...mockPrimalUrls] },
      relay: { enabled: true, relays: [...mockRelays] },
    };
  },
}));
jest.mock('@/shared/stores/global/profileStore', () => {
  const useProfileStore = {
    getState: () => ({ getActiveProfile: () => (mockPubkey ? { pubkey: mockPubkey } : null) }),
  };
  return {
    useProfileStore,
    ...jest
      .requireActual<typeof import('./helpers/profileStoreMock')>('./helpers/profileStoreMock')
      .activeAccountReaders(() => useProfileStore.getState()),
  };
});
jest.mock('@/shared/stores/global/nostrMetadataCache', () => ({
  cachedProfileToMetadata: () => null,
  useNostrMetadataCache: {
    getState: () => ({ byPubkey: {}, persistOwnerSnapshot: jest.fn() }),
    persist: {
      hasHydrated: () => true,
      onFinishHydration: () => () => {},
      getOptions: () => ({ name: 'nostr-metadata-cache' }),
    },
  },
}));

const holder = () => {
  const found = accountHolders.find((entry) => entry.name === 'nostr.data-layer');
  if (!found) throw new Error('The data layer is not registered with the account registry');
  return found;
};

beforeEach(async () => {
  jest.useFakeTimers();
  await holder().dispose();
  mockPubkey = ACCOUNT_A;
  mockPrimalUrls = ['wss://primal.invalid'];
  mockRelays = ['wss://relay.invalid', 'wss://relay-two.invalid'];
  mockConfigReads = 0;
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('buildNostrDataLayer', () => {
  it('returns the same layer while the account and the tiers are unchanged', () => {
    const layer = buildNostrDataLayer();
    expect(layer).not.toBeNull();
    expect(buildNostrDataLayer()).toBe(layer);
    expect(buildNostrDataLayer()).toBe(layer);
  });

  it('builds a new layer when a tier address changes', () => {
    const layer = buildNostrDataLayer();
    mockRelays = ['wss://relay.invalid', 'wss://relay-three.invalid'];
    const rebuilt = buildNostrDataLayer();
    expect(rebuilt).not.toBe(layer);
    mockPrimalUrls = [];
    expect(buildNostrDataLayer()).not.toBe(rebuilt);
  });

  it('builds a new layer when the account changes', () => {
    const layer = buildNostrDataLayer();
    mockPubkey = ACCOUNT_B;
    expect(buildNostrDataLayer()).not.toBe(layer);
  });

  it('does not serialise the tier configuration on a call that changes nothing', () => {
    buildNostrDataLayer();
    const stringify = jest.spyOn(JSON, 'stringify');
    for (let i = 0; i < 50; i += 1) buildNostrDataLayer();
    expect(stringify).not.toHaveBeenCalled();
    expect(mockConfigReads).toBeGreaterThan(0);
  });
});
