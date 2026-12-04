import { PersistedFeedIgnoreStore, useFeedIgnoreStore } from '../shared/stores/profile/ignoreStore';
import type { MuteList } from '../shared/lib/nostr/moderationHelpers';

jest.mock('@sovranbitcoin/schemas', () => ({ loggableIssues: () => [] }), { virtual: true });
jest.mock('@/shared/lib/logger', () => ({
  storeLog: { info: jest.fn() },
  log: { warn: jest.fn() },
  redactError: () => '',
}));
jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  }),
}));

const person = 'a'.repeat(64);
const other = 'b'.repeat(64);
const remote = (people: string[], createdAt = 10): MuteList => ({
  id: String(createdAt).padStart(64, '0'),
  createdAt,
  tags: [],
  privateTags: people.map((key) => ['p', key]),
});

describe('moderation persistence and optimistic reconciliation', () => {
  beforeEach(() => useFeedIgnoreStore.setState(useFeedIgnoreStore.getInitialState(), true));

  it('hydrates the old schema without losing ignored posts or people; filtering stays off', () => {
    expect(
      PersistedFeedIgnoreStore.parse({ ignoredPubkeys: [person], ignoredEventIds: [other] })
    ).toMatchObject({
      ignoredPubkeys: [person],
      ignoredEventIds: [other],
      dmFilterEnabled: false,
      dmFilterWords: [],
      muteList: null,
      blockOverrides: {},
    });
  });
  it('persists the exact projection after sync and dictionary changes', () => {
    const store = useFeedIgnoreStore.getState();
    store.ignorePubkey(person);
    useFeedIgnoreStore.setState({ dmFilterWords: ['word'] });
    store.setDmFilterEnabled(true);
    store.receiveMuteList(remote([person]), { [person]: true });
    const state = useFeedIgnoreStore.getState();
    const projection = useFeedIgnoreStore.persist.getOptions().partialize!(state);
    expect(PersistedFeedIgnoreStore.parse(JSON.parse(JSON.stringify(projection)))).toEqual(
      projection
    );
    expect(state.blockOverrides).toEqual({});
  });
  it('retains a new block when an earlier unblock publish completes', () => {
    const store = useFeedIgnoreStore.getState();
    store.ignorePubkey(person);
    store.unignorePubkey(person);
    const publishedChoices = useFeedIgnoreStore.getState().blockOverrides;
    store.ignorePubkey(person);
    store.receiveMuteList(remote([]), publishedChoices);
    expect(useFeedIgnoreStore.getState().ignoredPubkeys).toEqual([person]);
    expect(useFeedIgnoreStore.getState().blockOverrides).toEqual({ [person]: true });
  });
  it('ignores an old relay echo and applies a newer remote unblock', () => {
    const store = useFeedIgnoreStore.getState();
    store.receiveMuteList(remote([person], 20));
    store.receiveMuteList(remote([other], 10));
    expect(useFeedIgnoreStore.getState().ignoredPubkeys).toEqual([person]);
    store.receiveMuteList(remote([], 30));
    expect(useFeedIgnoreStore.getState().ignoredPubkeys).toEqual([]);
  });
  it('caps an oversized import without silently unblocking anyone, and rejects additions', () => {
    const people = Array.from({ length: 5000 }, (_, i) => i.toString(16).padStart(64, '0'));
    const store = useFeedIgnoreStore.getState();
    store.receiveMuteList(remote(people));
    const before = useFeedIgnoreStore.getState();
    store.receiveMuteList(remote([person].concat(people), 20));
    expect(useFeedIgnoreStore.getState().ignoredPubkeys).toEqual(people);
    expect(useFeedIgnoreStore.getState().muteList?.createdAt).toBe(20);
    const capped = useFeedIgnoreStore.getState();
    expect(() => store.ignorePubkey(person)).toThrow();
    expect(useFeedIgnoreStore.getState()).toBe(capped);
    expect(before.ignoredPubkeys).toEqual(people);
  });
  it('applies the first 5000 people of a first list that holds more', () => {
    const people = Array.from({ length: 5001 }, (_, i) => i.toString(16).padStart(64, '0'));
    useFeedIgnoreStore.getState().receiveMuteList(remote(people));
    const state = useFeedIgnoreStore.getState();
    expect(state.ignoredPubkeys).toEqual(people.slice(0, 5000));
    const projection = useFeedIgnoreStore.persist.getOptions().partialize!(state);
    expect(PersistedFeedIgnoreStore.safeParse(JSON.parse(JSON.stringify(projection))).success).toBe(
      true
    );
  });
});
