/**
 * Debug log payloads of the query cache must not be built while debug logging
 * is off: `entry.set` counts the whole cache (`Object.keys`) twice per write.
 */
import { createQueryCacheStore } from '@/shared/lib/cache/createQueryCacheStore';
import { storeLog } from '@/shared/lib/logger';

jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  }),
}));

function makeStore() {
  return createQueryCacheStore<string[]>({
    scope: 'session',
    name: 'logging-test',
    staleTtlMs: 60_000,
    persist: false,
  });
}

function entryDebugCalls(spy: jest.SpyInstance, event: string) {
  return spy.mock.calls.filter(([name]) => name === event);
}

describe('createQueryCacheStore debug logging', () => {
  afterEach(() => jest.restoreAllMocks());

  it('reports the cache sizes and what was written when the payload is read', () => {
    const spy = jest.spyOn(storeLog, 'debug');
    const store = makeStore();
    store.setEntry('a', ['x'], { viewerKey: 'v' });
    store.setEntry('a', ['y'], { viewerKey: 'v', cursor: 'c' });
    store.removeEntry('a');

    const resolve = (params: unknown) =>
      typeof params === 'function' ? (params as () => unknown)() : params;
    const sets = entryDebugCalls(spy, 'query_cache.entry.set').map(([, p]) => resolve(p));
    expect(sets[0]).toMatchObject({
      beforeCount: 0,
      afterCount: 1,
      hadEntry: false,
      hasCursor: false,
      dataKind: 'array',
      viewerKeyLength: 1,
    });
    expect(sets[1]).toMatchObject({
      beforeCount: 1,
      afterCount: 1,
      hadEntry: true,
      hasCursor: true,
    });
    const removes = entryDebugCalls(spy, 'query_cache.entry.remove').map(([, p]) => resolve(p));
    expect(removes[0]).toMatchObject({ existed: true, beforeCount: 1 });
  });

  it('hands the logger a thunk, so a disabled level never builds the payload', () => {
    const spy = jest.spyOn(storeLog, 'debug');
    const store = makeStore();
    store.setEntry('a', ['x'], { viewerKey: 'v' });
    store.removeEntry('a');

    for (const event of ['query_cache.entry.set', 'query_cache.entry.remove']) {
      const calls = entryDebugCalls(spy, event);
      expect(calls.length).toBe(1);
      expect(typeof calls[0][1]).toBe('function');
    }
  });
});
