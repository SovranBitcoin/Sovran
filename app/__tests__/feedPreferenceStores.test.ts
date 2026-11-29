import { normalizeIgnoreHex, useFeedIgnoreStore } from '@/shared/stores/profile/ignoreStore';

jest.mock('@sovranbitcoin/schemas', () => ({
  loggableIssues: () => [],
}));

jest.mock('@/shared/lib/logger', () => ({
  storeLog: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
  log: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
  redactError: (e: unknown) => e,
}));

jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  }),
}));

const hex = (char: string) => char.repeat(64);

describe('feed preference stores', () => {
  beforeEach(() => {
    useFeedIgnoreStore.setState({ ignoredPubkeys: [], ignoredEventIds: [] });
  });

  it('normalizes ignored pubkeys', () => {
    expect(normalizeIgnoreHex(` ${hex('A')} `)).toBe(hex('a'));
    expect(normalizeIgnoreHex('npub1abc')).toBeNull();

    const store = useFeedIgnoreStore.getState();
    store.ignorePubkey(hex('b'));
    store.ignorePubkey('invalid');
    store.unignorePubkey(hex('b'));

    expect(useFeedIgnoreStore.getState()).toMatchObject({
      ignoredPubkeys: [],
    });
  });
});
