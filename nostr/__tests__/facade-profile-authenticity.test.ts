import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { err, ok, type Result } from 'neverthrow';
import { getEventHash, verifyEvent } from 'nostr-tools/pure';
import { createNostrDataLayer, createNostrEntityCache, createEventVerifier } from '../src/facade';
import { type RelayConnection, type RawRelayEvent } from '../src/facade/relay';
import { type PrimalCacheRequest, type PrimalConnection, type RawPrimalEvent } from '../src/facade/primal';
import type { NaggError } from '../src/errors';
import * as packageEntry from '../src';
import * as packageRelay from '../src/facade/relay';
import * as packagePrimal from '../src/facade/primal';
import { createRelayTier, createPrimalTier } from './tiersWithVerifier';
import { isSignatureBy, signedByAnotherKey } from './forgedEvents';
import { kind0, person, signed, type SignedEvent } from './signedEvents';

// ---------------------------------------------------------------------------
// A contact's kind-0 names the Lightning address Send pays. A relay, the Primal
// cache and a search index are somebody's servers: any of them can return a
// kind-0 that the person never signed. These tests give each source a forged
// profile and check which address ends up in the cache, which is where Send
// reads the destination from.
//
// The tiers and the verifier are the real ones; only the transport is scripted.
// ---------------------------------------------------------------------------

const NOW_SEC = 1_800_000_000;
const alice = person(1);
const mallory = person(2);
const REAL = 'alice@real.example';
const THIEF = 'thief@evil.example';
const authentic = kind0(alice, { name: 'alice', lud16: REAL }, NOW_SEC - 1000);

/** Same fields, altered content, id left as it was: the id no longer matches. */
const staleId = (event: SignedEvent, content: object, createdAt = event.created_at): SignedEvent => ({
  ...event,
  content: JSON.stringify(content),
  created_at: createdAt,
});
/**
 * A kind-0 for `pubkey` with a correct id and a signature that is not theirs:
 * Mallory's, made over HER OWN event of the same content, so it is by the
 * wrong key and over another digest too. `signedByAnotherKey` is the forgery
 * that is wrong in the key alone.
 */
function forgeFor(pubkey: string, kind: number, content: string, createdAt: number): SignedEvent {
  const unsigned = { pubkey, kind, content, created_at: createdAt, tags: [] as string[][] };
  const sig = signed(mallory, kind, content, createdAt).sig;
  return { ...unsigned, id: getEventHash(unsigned), sig };
}
/** Altered content with the id recomputed for it, so only the signature is wrong. */
const rehashed = (event: SignedEvent, content: object, createdAt = event.created_at): SignedEvent =>
  forgeFor(event.pubkey, event.kind, JSON.stringify(content), createdAt);

type Script = {
  primal?: (request: PrimalCacheRequest) => RawPrimalEvent[];
  relay?: (authors: string[] | undefined) => RawRelayEvent[];
};

function layerOver(script: Script, verify = verifyEvent as (event: never) => boolean) {
  const verifier = createEventVerifier({ verify: verify as never, pause: () => Promise.resolve() });
  const primal: PrimalConnection = {
    request: (request): Promise<Result<RawPrimalEvent[], NaggError>> =>
      Promise.resolve(ok(script.primal?.(request) ?? [])),
  };
  const relay: RelayConnection = {
    request: (filters): Promise<Result<RawRelayEvent[], NaggError>> =>
      Promise.resolve(ok(script.relay?.(filters[0]?.authors) ?? [])),
  };
  return createNostrDataLayer({
    tiers: [
      ...(script.primal ? [createPrimalTier({ connection: primal, verifier })] : []),
      ...(script.relay ? [createRelayTier({ connection: relay, verifier })] : []),
    ],
  });
}

async function load(layer: ReturnType<typeof layerOver>, pubkey = alice.pubkey) {
  const loading = layer.loadProfiles([pubkey]);
  await vi.advanceTimersByTimeAsync(1_000);
  return loading;
}

/** The address Send would pay for this person: the cached record's. */
const address = (layer: ReturnType<typeof layerOver>, pubkey = alice.pubkey) =>
  layer.cache.getProfile(pubkey)?.lud16;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW_SEC * 1000);
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('a forged kind-0 from a relay', () => {
  test('altered content under the real id and signature is refused', async () => {
    const forged = staleId(authentic, { name: 'alice', lud16: THIEF });
    const layer = layerOver({ relay: () => [forged, authentic] });
    await load(layer);
    expect(address(layer)).toBe(REAL);
  });

  test('a correctly hashed event with a signature that does not verify is refused', async () => {
    const forged = rehashed(authentic, { name: 'alice', lud16: THIEF }, NOW_SEC - 10);
    const layer = layerOver({ relay: () => [forged, authentic] });
    await load(layer);
    expect(address(layer)).toBe(REAL);
  });

  test('a validly signed event whose only change is its id is refused, by the verifier and by the tier', async () => {
    // Content and signature untouched; the id is another real event id.
    const otherId = kind0(alice, { name: 'other' }, NOW_SEC - 2000).id;
    const renamed = { ...authentic, id: otherId };
    expect(renamed.sig).toBe(authentic.sig);
    expect(renamed.content).toBe(authentic.content);
    const verifier = createEventVerifier({ pause: () => Promise.resolve() });
    expect(await verifier.authentic([renamed], { authors: [alice.pubkey], kinds: [0] })).toEqual([]);
    // Nor after the real event has been verified and its verdict remembered.
    expect(await verifier.authentic([authentic, renamed])).toEqual([authentic]);
    const layer = layerOver({ relay: () => [renamed], primal: () => [renamed] });
    await load(layer);
    expect(layer.cache.getProfile(alice.pubkey)).toBeUndefined();
  });

  test('a validly signed event dated at a fraction of a second is refused: its date could not be saved', async () => {
    // NIP-01: created_at is an integer of seconds. This one is newer than the
    // authentic profile and empty, so accepted it would clear the address.
    const fractional = kind0(alice, {}, NOW_SEC - 999.5);
    expect(verifyEvent(fractional as never)).toBe(true);
    const verifier = createEventVerifier({ pause: () => Promise.resolve() });
    expect(await verifier.authentic([fractional, authentic])).toEqual([authentic]);
    const layer = layerOver({ relay: () => [fractional, authentic], primal: () => [authentic, fractional] });
    await load(layer);
    expect(address(layer)).toBe(REAL);
    expect(layer.cache.getProfile(alice.pubkey)?.seenAt).toBe(NOW_SEC - 1000);
  });

  test('a forgery with nothing authentic beside it leaves no address at all', async () => {
    const forged = rehashed(authentic, { name: 'alice', lud16: THIEF }, NOW_SEC - 10);
    const layer = layerOver({ relay: () => [forged] });
    await load(layer);
    expect(layer.cache.getProfile(alice.pubkey)).toBeUndefined();
  });

  test('an event really signed by someone else, relabelled with the victim’s pubkey, is refused', async () => {
    const mallorys = kind0(mallory, { name: 'alice', lud16: THIEF }, NOW_SEC - 10);
    const relabelled = { ...mallorys, pubkey: alice.pubkey };
    const layer = layerOver({ relay: () => [relabelled, authentic] });
    await load(layer);
    expect(address(layer)).toBe(REAL);
  });

  // Key mismatch on its own. The id is the hash of exactly these fields
  // (Alice's pubkey included), and the signature is a real Schnorr signature
  // over exactly that id: every check but "was it made by this pubkey" passes.
  describe('a kind-0 naming Alice, correctly hashed, signed over that id by Mallory', () => {
    const content = JSON.stringify({ name: 'alice', lud16: THIEF, nip05: 'alice@evil.example' });
    const forged = signedByAnotherKey(alice.pubkey, mallory, 0, content, NOW_SEC - 10);

    test('the forgery is wrong in the key alone', () => {
      expect(forged.pubkey).toBe(alice.pubkey);
      expect(getEventHash(forged)).toBe(forged.id);
      expect(isSignatureBy(forged.sig, forged.id, mallory.pubkey)).toBe(true);
      expect(isSignatureBy(forged.sig, forged.id, alice.pubkey)).toBe(false);
    });

    test('from a relay, newer than the authentic profile: refused, in either order', async () => {
      for (const events of [
        [forged, authentic],
        [authentic, forged],
      ]) {
        const layer = layerOver({ relay: () => events });
        await load(layer);
        expect(layer.cache.getProfile(alice.pubkey)).toMatchObject({ lud16: REAL, seenAt: authentic.created_at });
        expect(layer.cache.getProfile(alice.pubkey)?.nip05).toBeUndefined();
      }
    });

    test('from Primal, through user_infos and through the profile header: refused', async () => {
      const layer = layerOver({ primal: () => [forged], relay: () => [authentic] });
      await load(layer);
      expect(address(layer)).toBe(REAL);
      const stats = layer.getProfileStats({ pubkey: alice.pubkey, refresh: true });
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await stats).match((resolved) => resolved.metadata?.lud16, () => undefined)).not.toBe(THIEF);
      expect(address(layer)).toBe(REAL);
    });

    test('with nothing authentic beside it, nothing is cached for Alice at all', async () => {
      const layer = layerOver({ primal: () => [forged], relay: () => [forged] });
      await load(layer);
      expect(layer.cache.getProfile(alice.pubkey)).toBeUndefined();
    });
  });

  test('a valid profile by an author nobody asked for is not cached, under any key', async () => {
    const mallorys = kind0(mallory, { name: 'mallory', lud16: THIEF }, NOW_SEC - 10);
    const layer = layerOver({ relay: () => [mallorys, authentic] });
    await load(layer);
    expect(address(layer)).toBe(REAL);
    expect(layer.cache.getProfile(mallory.pubkey)).toBeUndefined();
  });
});

describe('a kind-0 dated in the future', () => {
  test('a forged far-future event does not beat the authentic one', async () => {
    const forged = rehashed(authentic, { name: 'alice', lud16: THIEF }, NOW_SEC + 10 * 365 * 86_400);
    const layer = layerOver({ relay: () => [forged, authentic] });
    await load(layer);
    expect(address(layer)).toBe(REAL);
  });

  test('even one the person really signed is refused: it would win every merge to come', async () => {
    const future = kind0(alice, { name: 'alice', lud16: 'alice@future.example' }, NOW_SEC + 86_400);
    const layer = layerOver({ relay: () => [future, authentic] });
    await load(layer);
    expect(address(layer)).toBe(REAL);
    expect(layer.cache.getProfile(alice.pubkey)?.seenAt).toBe(authentic.created_at);
  });

  test('a few minutes of clock error is allowed', async () => {
    const ahead = kind0(alice, { name: 'alice', lud16: 'alice@new.example' }, NOW_SEC + 5 * 60);
    const layer = layerOver({ relay: () => [authentic, ahead] });
    await load(layer);
    expect(address(layer)).toBe('alice@new.example');
  });

  test('the cache itself refuses a future-dated verified ingest', () => {
    const cache = createNostrEntityCache();
    cache.ingestVerifiedProfiles({ pk: { lud16: REAL } }, { pk: NOW_SEC - 5 }, 'relay');
    cache.ingestVerifiedProfiles({ pk: { lud16: THIEF } }, { pk: NOW_SEC + 3600 }, 'primal');
    expect(cache.getProfile('pk')?.lud16).toBe(REAL);
  });
});

describe('a forged newer answer from one source against an authentic answer from the other', () => {
  const newerForgery = rehashed(authentic, { name: 'alice', lud16: THIEF }, NOW_SEC - 10);

  test('relay forges, Primal is honest', async () => {
    const layer = layerOver({ primal: () => [authentic], relay: () => [newerForgery] });
    await load(layer);
    expect(address(layer)).toBe(REAL);
  });

  test('Primal forges through user_infos, the relay is honest', async () => {
    const layer = layerOver({ primal: () => [newerForgery], relay: () => [authentic] });
    await load(layer);
    expect(address(layer)).toBe(REAL);
  });

  test('Primal forges through user_profile (the profile header)', async () => {
    const layer = layerOver({
      primal: (request) =>
        request.verb === 'user_profile'
          ? [newerForgery, { kind: 10_000_105, content: JSON.stringify({ followers_count: 7 }) }]
          : [],
      relay: () => [authentic],
    });
    await load(layer);
    const stats = (await layer.getProfileStats({ pubkey: alice.pubkey, refresh: true }))._unsafeUnwrap();
    // The counts are Primal's to give; the profile fields are not.
    expect(stats.followersCount).toBe(7);
    expect(stats.metadata?.lud16).not.toBe(THIEF);
    expect(address(layer)).toBe(REAL);
  });

  test('Primal forges through user_search: the hit is dropped and nothing is cached from it', async () => {
    const layer = layerOver({
      primal: (request) => (request.verb === 'user_search' ? [newerForgery] : []),
      relay: (authors) => (authors ? [authentic] : []),
    });
    const searching = layer.searchProfiles({ query: 'alice' });
    await vi.advanceTimersByTimeAsync(1_000);
    const found = (await searching)._unsafeUnwrap();
    expect(found.hits.map((hit) => hit.metadata.lud16)).not.toContain(THIEF);
    expect(layer.cache.getProfile(alice.pubkey)).toBeUndefined();
    await load(layer);
    expect(address(layer)).toBe(REAL);
  });

  test('a relay forges through NIP-50 search', async () => {
    const layer = layerOver({ relay: (authors) => (authors ? [authentic] : [newerForgery]) });
    const searching = layer.searchProfiles({ query: 'alice' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await searching)._unsafeUnwrap().hits).toEqual([]);
    expect(layer.cache.getProfile(alice.pubkey)).toBeUndefined();
  });
});

describe('a contact list that is not the person’s own', () => {
  test('a forged kind-3 from a relay does not replace the follows', async () => {
    const real = signed(alice, 3, '', NOW_SEC - 500, [['p', 'b'.repeat(64)]]);
    const forged = { ...forgeFor(alice.pubkey, 3, '', NOW_SEC - 10), tags: [['p', mallory.pubkey]] };
    const layer = layerOver({ relay: () => [forged, real] });
    const graph = (await layer.getSocialGraph({ pubkey: alice.pubkey }))._unsafeUnwrap();
    expect(graph.follows).toEqual(['b'.repeat(64)]);
  });

  test('a forged kind-3 from Primal does not replace the follows', async () => {
    const real = signed(alice, 3, '', NOW_SEC - 500, [['p', 'b'.repeat(64)]]);
    const forged = { ...forgeFor(alice.pubkey, 3, '', NOW_SEC - 10), tags: [['p', mallory.pubkey]] };
    const layer = layerOver({ primal: () => [forged], relay: () => [real] });
    const reading = layer.getSocialGraph({ pubkey: alice.pubkey });
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await reading)._unsafeUnwrap().follows).toEqual(['b'.repeat(64)]);
  });
});

describe('what is not a verified event is a display hint', () => {
  test('a name and picture bundled with a contact list paint, and carry no address', async () => {
    const list = signed(alice, 3, '', NOW_SEC - 500, [['p', mallory.pubkey]]);
    // Bundled profiles are not verified (there can be thousands): hints only.
    const bundled = forgeFor(mallory.pubkey, 0, JSON.stringify({ name: 'm', picture: 'm.png', lud16: THIEF }), NOW_SEC - 5);
    const layer = layerOver({ primal: () => [list, bundled] });
    await layer.getSocialGraph({ pubkey: alice.pubkey });
    expect(layer.cache.getProfile(mallory.pubkey)).toMatchObject({ name: 'm', picture: 'm.png' });
    expect(address(layer, mallory.pubkey)).toBeUndefined();
    expect(layer.cache.getProfile(mallory.pubkey)?.verified).toBeUndefined();
  });

  test('a hint never survives the verified event, and cannot put an address back', async () => {
    const layer = layerOver({ relay: () => [kind0(alice, { name: 'alice' }, NOW_SEC - 100)] });
    layer.cache.ingestProfileHints({ [alice.pubkey]: { name: 'index', lud16: THIEF, nip05: 'x@evil.example' } }, 'nagg');
    expect(address(layer)).toBeUndefined();
    await load(layer);
    layer.cache.ingestProfileHints({ [alice.pubkey]: { name: 'index', lud16: THIEF } }, 'nagg');
    expect(layer.cache.getProfile(alice.pubkey)).toMatchObject({ name: 'alice', verified: true });
    expect(address(layer)).toBeUndefined();
    expect(layer.cache.getProfile(alice.pubkey)?.nip05).toBeUndefined();
  });
});

describe('the cost of checking', () => {
  test('a list of 50 profiles is verified in chunks with a pause between them, and once', async () => {
    const people = Array.from({ length: 50 }, (_, index) => person(100 + index));
    const events = people.map((each, index) => kind0(each, { name: `p${index}` }, NOW_SEC - 100));
    const verify = vi.fn((event: Parameters<typeof verifyEvent>[0]) => verifyEvent(event));
    let pauses = 0;
    const verifier = createEventVerifier({
      verify,
      chunkSize: 4,
      pause: () => {
        pauses += 1;
        return Promise.resolve();
      },
    });
    const pubkeys = people.map((each) => each.pubkey);
    const first = await verifier.authentic(events, { authors: pubkeys });
    expect(first).toHaveLength(50);
    expect(verify).toHaveBeenCalledTimes(50);
    // 50 checks in fours: the thread is handed back twelve times.
    expect(pauses).toBe(12);
    // The same profiles again (a second source, a refresh): no signature check, no pause.
    const again = await verifier.authentic(events, { authors: pubkeys });
    expect(again).toHaveLength(50);
    expect(verify).toHaveBeenCalledTimes(50);
    expect(pauses).toBe(12);
  });

  test('a remembered verdict is not extended to other content under the same id', async () => {
    const verifier = createEventVerifier({ pause: () => Promise.resolve() });
    expect(await verifier.authentic([authentic])).toHaveLength(1);
    const tampered = staleId(authentic, { name: 'alice', lud16: THIEF });
    expect(await verifier.authentic([tampered])).toHaveLength(0);
  });

  test('two sources returning the same profiles cost one check per profile', async () => {
    const verify = vi.fn((event: never) => verifyEvent(event));
    const people = Array.from({ length: 6 }, (_, index) => person(200 + index));
    const events = people.map((each) => kind0(each, { name: 'x' }, NOW_SEC - 100));
    const layer = layerOver({ primal: () => events, relay: () => events }, verify);
    const loading = layer.loadProfiles(people.map((each) => each.pubkey));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(Object.keys(await loading)).toHaveLength(6);
    expect(verify).toHaveBeenCalledTimes(6);
  });
});

describe('the signature check cannot be switched off from outside the package', () => {
  const forged = rehashed(authentic, { name: 'alice', lud16: THIEF }, NOW_SEC - 10);
  const permissive = { authentic: async <T,>(events: readonly T[]) => [...events] };

  test('the tiers the package exports take no verifier: one handed in is ignored', async () => {
    const relay = packageRelay.createRelayTier({
      connection: { request: () => Promise.resolve(ok([forged])) },
      verifier: permissive,
    } as never);
    const primal = packagePrimal.createPrimalTier({
      connection: { request: () => Promise.resolve(ok([forged])) },
      verifier: permissive,
    } as never);
    const layer = createNostrDataLayer({ tiers: [primal, relay] });
    await load(layer);
    expect(layer.cache.getProfile(alice.pubkey)).toBeUndefined();
  });

  test('no entry point of the package exports a permissive verifier or a tier builder that takes one', () => {
    const names = [packageEntry, packageEntry.facade, packageRelay, packagePrimal].flatMap((entry) =>
      Object.keys(entry),
    );
    expect(names).not.toContain('trustingVerifier');
    expect(names).not.toContain('relayTierVerifiedBy');
    expect(names).not.toContain('primalTierVerifiedBy');
    expect(names).toContain('createRelayTier');
  });
});
