/** @jest-environment node */
import { facade } from 'nostr';
import { act, renderHook } from '@testing-library/react-native';
import { useNostrProfileMetadata } from '@/shared/hooks/useNostrProfileMetadata';
import { ok } from 'neverthrow';
import { fetchProfilesViaFacade } from '@/shared/lib/nostr/fetchProfiles';

import { trustingVerifier } from '../../nostr/__tests__/signedEvents';
import { useNostrMetadataCache } from '@/shared/stores/global/nostrMetadataCache';
// These tests are about a running app: the saved profiles were read at launch
// (rows that mount before that read are coldStartRowsBeforeMirror.test.tsx).
beforeEach(() => {
  jest.spyOn(useNostrMetadataCache.persist, 'hasHydrated').mockReturnValue(true);
});

// The answers scripted here are unsigned: these tests are about sharing and
// batching requests, not about authenticity, so events are taken at their word.
beforeEach(() => {
  jest
    .spyOn(facade.sharedEventVerifier, 'authentic')
    .mockImplementation(trustingVerifier.authentic);
});

let mockLayer: facade.NostrDataLayer;
jest.mock('@/shared/lib/nostr/buildNostrDataLayer', () => ({
  buildNostrDataLayer: () => mockLayer,
}));
const alice = 'a'.repeat(64);
const bob = 'b'.repeat(64);
const carol = 'c'.repeat(64);
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
it('shares overlapping Home and row enrichment while fetching only new keys', async () => {
  const answer = deferred<facade.relay.RawRelayEvent[]>();
  const request = jest.fn(async (filters: Parameters<facade.relay.RelayConnection['request']>[0]) =>
    ok(
      (await answer.promise).filter((event) =>
        filters.some((filter) => filter.authors?.includes(event.pubkey ?? ''))
      )
    )
  );
  mockLayer = facade.createNostrDataLayer({
    tiers: [facade.relay.createRelayTier({ connection: { request } })],
  });
  const home = fetchProfilesViaFacade([alice, bob]);
  const row = fetchProfilesViaFacade([bob, carol]);
  answer.resolve(
    [alice, bob, carol].map((pubkey) => ({
      id: pubkey,
      pubkey,
      kind: 0,
      created_at: 1,
      content: JSON.stringify({ name: pubkey[0] }),
    }))
  );
  expect(await home).toMatchObject({ [alice]: { name: 'a' }, [bob]: { name: 'b' } });
  expect(await row).toEqual({
    [bob]: expect.objectContaining({ name: 'b' }),
    [carol]: expect.objectContaining({ name: 'c' }),
  });
  // Asked for in the same frame: one request carries all three, each once.
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith(
    [{ kinds: [0], authors: [alice, bob, carol] }],
    expect.anything()
  );
});

it('a lookup made while one is in flight fetches only the keys not already on their way', async () => {
  jest.useFakeTimers();
  try {
    const answer = deferred<facade.relay.RawRelayEvent[]>();
    const request = jest.fn(
      async (filters: Parameters<facade.relay.RelayConnection['request']>[0]) =>
        ok(
          (await answer.promise).filter((event) =>
            filters.some((filter) => filter.authors?.includes(event.pubkey ?? ''))
          )
        )
    );
    mockLayer = facade.createNostrDataLayer({
      tiers: [facade.relay.createRelayTier({ connection: { request } })],
    });
    const home = fetchProfilesViaFacade([alice, bob]);
    await jest.advanceTimersByTimeAsync(16);
    const row = fetchProfilesViaFacade([bob, carol]);
    await jest.advanceTimersByTimeAsync(16);
    answer.resolve(
      [alice, bob, carol].map((pubkey) => ({
        id: pubkey,
        pubkey,
        kind: 0,
        created_at: 1,
        content: JSON.stringify({ name: pubkey[0] }),
      }))
    );
    await jest.advanceTimersByTimeAsync(0);
    expect(await home).toMatchObject({ [alice]: { name: 'a' }, [bob]: { name: 'b' } });
    expect(await row).toMatchObject({ [bob]: { name: 'b' }, [carol]: { name: 'c' } });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenNthCalledWith(
      2,
      [{ kinds: [0], authors: [carol] }],
      expect.anything()
    );
  } finally {
    jest.useRealTimers();
  }
});

it('releases a completed miss so a later lookup can retry', async () => {
  const request = jest.fn(async () => ok([]));
  mockLayer = facade.createNostrDataLayer({
    tiers: [facade.relay.createRelayTier({ connection: { request } })],
  });
  expect(await fetchProfilesViaFacade([alice])).toEqual({});
  expect(await fetchProfilesViaFacade([alice])).toEqual({});
  expect(request).toHaveBeenCalledTimes(2);
});

it('does not join another account', async () => {
  const answer = deferred<facade.relay.RawRelayEvent[]>();
  const request = jest.fn(async () => ok(await answer.promise));
  const createLayer = () =>
    facade.createNostrDataLayer({
      tiers: [facade.relay.createRelayTier({ connection: { request } })],
    });
  mockLayer = createLayer();
  const first = fetchProfilesViaFacade([alice]);
  mockLayer = createLayer();
  const switched = fetchProfilesViaFacade([alice]);
  answer.resolve([
    { id: alice, pubkey: alice, kind: 0, created_at: 1, content: '{"name":"Alice"}' },
  ]);
  for (const result of await Promise.all([first, switched])) {
    expect(result[alice]?.name).toBe('Alice');
  }
  expect(request).toHaveBeenCalledTimes(2);
});

it('shares late gap filling after the first aggregate answer has returned', async () => {
  jest.useFakeTimers();
  try {
    const slow = deferred<facade.relay.RawRelayEvent[]>();
    const relay = jest.fn(async () => ok(await slow.promise));
    mockLayer = facade.createNostrDataLayer({
      tiers: [
        facade.primal.createPrimalTier({
          connection: {
            request: async () =>
              ok([
                { id: alice, pubkey: alice, kind: 0, created_at: 1, content: '{"name":"Alice"}' },
              ]),
          },
        }),
        facade.relay.createRelayTier({ connection: { request: relay } }),
      ],
    });
    const first = fetchProfilesViaFacade([alice, bob]);
    await jest.advanceTimersByTimeAsync(800);
    expect(mockLayer.cache.getProfile(alice)?.name).toBe('Alice');
    const joined = fetchProfilesViaFacade([bob]);
    expect(relay).toHaveBeenCalledTimes(1);
    slow.resolve([{ id: bob, pubkey: bob, kind: 0, created_at: 1, content: '{"name":"Bob"}' }]);
    await jest.advanceTimersByTimeAsync(0);
    expect((await first)[bob]?.name).toBe('Bob');
    expect((await joined)[bob]?.name).toBe('Bob');
    expect(mockLayer.cache.getProfile(bob)?.name).toBe('Bob');
    expect(relay).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

it('a mounted row joins a fetch already in flight, and a miss is not retried inside its window', async () => {
  jest.useFakeTimers();
  try {
    const relay = jest.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 9500));
      return ok([]);
    });
    mockLayer = facade.createNostrDataLayer({
      tiers: [
        facade.primal.createPrimalTier({
          connection: {
            request: async () =>
              ok([
                { id: alice, pubkey: alice, kind: 0, created_at: 1, content: '{"name":"Alice"}' },
              ]),
          },
        }),
        facade.relay.createRelayTier({ connection: { request: relay } }),
      ],
    });
    const home = fetchProfilesViaFacade([alice, bob]);
    const row = renderHook(() => useNostrProfileMetadata(bob));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(8800);
    });
    // Bob is still owed by the slow source: the row holds its placeholder
    // and has not started a request of its own.
    expect(row.result.current.isResolving).toBe(true);
    expect(relay).toHaveBeenCalledTimes(1);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(800);
    });
    await home;
    expect(row.result.current.isResolving).toBe(false);
    // Every source answered without Bob: recorded once, for every surface.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(relay).toHaveBeenCalledTimes(1);
    row.unmount();
  } finally {
    jest.useRealTimers();
  }
});

it('retains seeded display data without treating a failed refresh as resolution', async () => {
  mockLayer = facade.createNostrDataLayer({ tiers: [] });
  mockLayer.cache.ingestProfileHints({ [alice]: { name: 'Seeded Alice' } }, 'relay');
  expect(await fetchProfilesViaFacade([alice])).toEqual({});
  expect(mockLayer.cache.getProfile(alice)?.name).toBe('Seeded Alice');
});

it('waits past a cached seed in a partial answer for the remaining kind-0 source', async () => {
  jest.useFakeTimers();
  try {
    const slow = deferred<facade.relay.RawRelayEvent[]>();
    mockLayer = facade.createNostrDataLayer({
      tiers: [
        facade.primal.createPrimalTier({
          connection: {
            request: async () =>
              ok([
                { id: alice, pubkey: alice, kind: 0, created_at: 1, content: '{"name":"Alice"}' },
              ]),
          },
        }),
        facade.relay.createRelayTier({
          connection: { request: async () => ok(await slow.promise) },
        }),
      ],
    });
    mockLayer.cache.ingestProfileInfos({ [bob]: { name: 'Seed Bob' } }, 'cache');
    let settled = false;
    const fetch = fetchProfilesViaFacade([alice, bob]).then((profiles) => {
      settled = true;
      return profiles;
    });
    await jest.advanceTimersByTimeAsync(800);
    expect(mockLayer.cache.pendingProfiles.has(bob)).toBe(true);
    expect(settled).toBe(false);
    slow.resolve([
      {
        id: bob,
        pubkey: bob,
        kind: 0,
        created_at: 1,
        content: '{"name":"Bob","picture":"real.png"}',
      },
    ]);
    await jest.advanceTimersByTimeAsync(0);
    expect((await fetch)[bob]).toMatchObject({ name: 'Bob', picture: 'real.png' });
  } finally {
    jest.useRealTimers();
  }
});
