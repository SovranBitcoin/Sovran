import { describe, test, expect, vi } from 'vitest';
import { ok, type Result } from 'neverthrow';
import { answered } from '../src/tiers';
import {
  createNostrDataLayer,
  mergeSearchHit,
  profileSearchHitsFromKind0,
} from '../src/facade';
import { emptyTier } from './emptyTier';
import { type RelayConnection, type RawRelayEvent } from '../src/facade/relay';
import { type PrimalConnection, type RawPrimalEvent } from '../src/facade/primal';
import type { NaggError } from '../src/errors';
import { createEventVerifier } from '../src/facade/verify';
import { createRelayTier, createPrimalTier } from './tiersWithVerifier';
import { kind0, person, trustingVerifier } from './signedEvents';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

describe('profileSearchHitsFromKind0 — relay floor parse', () => {
  test('keeps the latest kind-0 per author; drops junk + non-kind-0', () => {
    const hits = profileSearchHitsFromKind0([
      { pubkey: A, kind: 0, content: JSON.stringify({ name: 'old' }), created_at: 100 },
      { pubkey: A, kind: 0, content: JSON.stringify({ name: 'new' }), created_at: 200 },
      { pubkey: B, kind: 1, content: 'not a profile', created_at: 50 },
    ]);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.pubkey).toBe(A);
    expect(hits[0]?.metadata.name).toBe('new');
    expect(hits[0]?.rank).toBeUndefined(); // floor is unranked
  });
});

describe('searchProfiles through the facade', () => {
  test('ranked hits are written through to the profile-stats owner', async () => {
    const layer = createNostrDataLayer({
      tiers: [
        {
          tier: 'primal',
          searchProfiles: async () =>
            answered({
              hits: [{ pubkey: A, metadata: { name: 'alice', displayName: 'Alice' }, rank: 1, score: 0.9 }],
            }),
        },
      ],
    });

    const out = (await layer.searchProfiles({ query: 'ali', limit: 10 }))._unsafeUnwrap();
    expect(out.hits[0]?.rank).toBe(1);
    // Written through to the single owner: the profile page, a mint row or a
    // provider row for Alice now shows the score the search did.
    expect(layer.cache.getProfileStats(A)).toMatchObject({ pubkey: A, rank: 1, score: 0.9 });
    expect(layer.cache.getProfileStats(A)?.followersCount).toBeUndefined();
    expect(layer.cache.getProfile(A)?.displayName).toBe('Alice');
  });

  test('Primal serves user_search before the relay floor (cache-only mode)', async () => {
    let verb: string | undefined;
    let params: Record<string, unknown> | undefined;
    const primal: PrimalConnection = {
      request: (req): Promise<Result<RawPrimalEvent[], NaggError>> => {
        verb = req.verb;
        params = req.params;
        return Promise.resolve(
          ok([{ id: '3'.repeat(64), pubkey: A, kind: 0, content: JSON.stringify({ name: 'aria' }), created_at: 100 }]),
        );
      },
    };
    const layer = createNostrDataLayer({ tiers: [createPrimalTier({ connection: primal, verifier: trustingVerifier })] });

    const result = await layer.searchProfiles({ query: 'ari', limit: 5 });
    expect(verb).toBe('user_search');
    expect(params).toMatchObject({ query: 'ari', limit: 5 });
    const out = result._unsafeUnwrap();
    expect(out.tier).toBe('primal');
    expect(out.hits[0]?.metadata.name).toBe('aria');
  });

  test('relay NIP-50 floor serves unranked kind-0 hits when Primal cannot', async () => {
    let captured: unknown;
    const relay: RelayConnection = {
      request: (filters): Promise<Result<RawRelayEvent[], NaggError>> => {
        captured = filters;
        return Promise.resolve(
          ok([{ id: '1'.repeat(64), pubkey: B, kind: 0, content: JSON.stringify({ name: 'bob' }), created_at: 100 }]),
        );
      },
    };
    const layer = createNostrDataLayer({
      tiers: [emptyTier('primal'), createRelayTier({ connection: relay, verifier: trustingVerifier })],
    });

    const result = await layer.searchProfiles({ query: 'bob' });
    expect(result.isOk()).toBe(true);
    const out = result._unsafeUnwrap();
    expect(out.tier).toBe('relay');
    expect(out.hits[0]?.metadata.name).toBe('bob');
    // NIP-50 search rides on a normal kind-0 filter.
    expect((captured as { search?: string; kinds?: number[] }[])[0]).toMatchObject({
      search: 'bob',
      kinds: [0],
    });
  });
});

describe('mergeSearchHit — an upgrade keeps what the new tier could not measure', () => {
  test('null figures never erase numbers; numbers and metadata upgrade', () => {
    const base = {
      pubkey: A,
      metadata: { name: 'alice' },
      rank: 1,
      score: 0.5,
      followers: 120,
      follows: 9,
    };
    const dvm = {
      pubkey: A,
      metadata: { displayName: 'Alice' },
      rank: 2,
      score: 0.9,
      followers: null,
      follows: null,
    };
    expect(mergeSearchHit(base, dvm)).toEqual({
      pubkey: A,
      metadata: { name: 'alice', displayName: 'Alice' },
      rank: 2,
      score: 0.9,
      followers: 120,
      follows: 9,
    });
  });

  test('a hit with no figures at all leaves the base figures alone', () => {
    const base = { pubkey: B, metadata: {}, score: 0.3, followers: 4 };
    expect(mergeSearchHit(base, { pubkey: B, metadata: {} })).toMatchObject({ score: 0.3, followers: 4 });
  });
});

describe('a search hit paints from its own kind-0 and is then confirmed, once, for all rows together', () => {
  test('ten hits that came with their kind-0 are cached at once and refetched in ONE batched request, not ten', async () => {
    vi.useFakeTimers();
    try {
      const people = Array.from({ length: 10 }, (_, index) => person(index));
      const pubkeys = people.map((each) => each.pubkey);
      // What the search index holds: for the first person, a copy older than
      // their current profile, which has since dropped the Lightning address.
      const indexed = people.map((each, index) =>
        kind0(each, { name: `hit-${index}`, lud16: `hit${index}@example.com` }, 1_700_000_000 + index),
      );
      const current = kind0(people[0]!, { name: 'hit-0' }, 1_700_500_000);
      const profileRequests: unknown[] = [];
      const layer = createNostrDataLayer({
        tiers: [
          createPrimalTier({
            // The real signature check; only its pause is taken off the faked clock.
            verifier: createEventVerifier({ pause: () => Promise.resolve() }),
            connection: {
              request: (request) => {
                if (request.verb === 'user_infos') {
                  profileRequests.push(request.params);
                  return Promise.resolve(ok([current, ...indexed.slice(1)]));
                }
                return Promise.resolve(ok(request.verb === 'user_search' ? indexed : []));
              },
            },
          }),
        ],
      });
      const found = (await layer.searchProfiles({ query: 'hit', limit: 10 }))._unsafeUnwrap();
      expect(found.hits).toHaveLength(10);
      // Every hit paints at once, from its own verified event.
      for (const [index, pubkey] of pubkeys.entries()) {
        expect(layer.cache.getProfile(pubkey)).toMatchObject({
          name: `hit-${index}`,
          seenAt: 1_700_000_000 + index,
          verified: true,
        });
      }
      // What each result row does on mount: all ten are still owed a fetch...
      for (const pubkey of pubkeys) layer.ensureProfiles([pubkey]);
      await vi.advanceTimersByTimeAsync(100);
      // ...and they go out as one request.
      expect(profileRequests).toEqual([{ pubkeys }]);
      // The index's stale address for the first person does not survive it.
      expect(layer.cache.getProfile(pubkeys[0]!)).toMatchObject({ name: 'hit-0', seenAt: 1_700_500_000 });
      expect(layer.cache.getProfile(pubkeys[0]!)?.lud16).toBeUndefined();
      // Fetched now: a remount asks for nothing.
      expect(layer.ensureProfiles(pubkeys)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a newer, empty kind-0 found by search removes the address an older one published', () => {
  const who = person(40);
  const older = kind0(who, { name: 'dana', lud16: 'dana@old.example' }, 1_700_000_000);
  const cleared = kind0(who, {}, 1_700_086_400);
  const searchReturning = (events: () => RawRelayEvent[]) =>
    createNostrDataLayer({
      tiers: [
        createRelayTier({
          verifier: createEventVerifier(),
          connection: { request: () => Promise.resolve(ok(events())) },
        }),
      ],
    });

  test('the reducer keeps the newer event although its content is {}', () => {
    for (const events of [[older, cleared], [cleared, older]]) {
      const hits = profileSearchHitsFromKind0(events);
      expect(hits).toHaveLength(1);
      expect(hits[0]).toMatchObject({ metadata: {}, metadataCreatedAt: 1_700_086_400, metadataEventId: cleared.id });
      expect(hits[0]?.metadata.lud16).toBeUndefined();
    }
  });

  test('content that is not a JSON object still does not hide a good older event', () => {
    const corrupt = { ...cleared, content: 'not json' };
    expect(profileSearchHitsFromKind0([older, corrupt])[0]?.metadata.lud16).toBe('dana@old.example');
  });

  test('both events in one search answer: no address in the hit or the cache', async () => {
    const layer = searchReturning(() => [older, cleared]);
    const found = (await layer.searchProfiles({ query: 'dana' }))._unsafeUnwrap();
    expect(found.hits[0]?.metadata.lud16).toBeUndefined();
    expect(layer.cache.getProfile(who.pubkey)).toMatchObject({ verified: true, seenAt: 1_700_086_400 });
    expect(layer.cache.getProfile(who.pubkey)?.lud16).toBeUndefined();
    expect(layer.cache.getProfile(who.pubkey)?.name).toBeUndefined();
  });

  test('the address is already cached and a later search returns the empty event alone: it is removed', async () => {
    let answer: RawRelayEvent[] = [older];
    const layer = searchReturning(() => answer);
    await layer.searchProfiles({ query: 'dana' });
    expect(layer.cache.getProfile(who.pubkey)?.lud16).toBe('dana@old.example');
    answer = [cleared];
    await layer.searchProfiles({ query: 'dana' });
    expect(layer.cache.getProfile(who.pubkey)?.lud16).toBeUndefined();
    expect(layer.cache.getProfile(who.pubkey)?.seenAt).toBe(1_700_086_400);
  });
});
