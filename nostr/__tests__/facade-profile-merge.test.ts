import { describe, expect, test, vi, afterEach } from 'vitest';
import { ok, type Result } from 'neverthrow';
import { createNostrDataLayer, createNostrEntityCache, ingestSearchHits } from '../src/facade';
import { type RelayConnection, type RawRelayEvent } from '../src/facade/relay';
import { type PrimalConnection, type RawPrimalEvent } from '../src/facade/primal';
import type { NaggError } from '../src/errors';
import { createRelayTier, createPrimalTier } from './tiersWithVerifier';
import { trustingVerifier } from './signedEvents';

// ---------------------------------------------------------------------------
// D5 / D6: a kind-0 is a replaceable event. Whatever source it came from and
// whatever order the answers land in, the newest `created_at` is the profile.
// ---------------------------------------------------------------------------

const PK = 'a'.repeat(64);

function kind0(content: Record<string, string>, createdAt: number, idChar = '1'): RawRelayEvent {
  return { id: idChar.repeat(64), pubkey: PK, kind: 0, content: JSON.stringify(content), created_at: createdAt };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
});

const OLD = kind0({ name: 'alice', lud16: 'alice@old.example', about: 'old bio' }, 1_700_000_000, '1');
/** The same person later removed their Lightning address and their bio. */
const NEW = kind0({ name: 'alice' }, 1_700_009_999, '2');

async function fetchWith(order: 'primal-first' | 'relay-first', primalHas: RawRelayEvent, relayHas: RawRelayEvent) {
  const primalAnswer = deferred<Result<RawPrimalEvent[], NaggError>>();
  const relayAnswer = deferred<Result<RawRelayEvent[], NaggError>>();
  const primal: PrimalConnection = { request: () => primalAnswer.promise };
  const relay: RelayConnection = { request: () => relayAnswer.promise };
  const layer = createNostrDataLayer({
    tiers: [createPrimalTier({ connection: primal, verifier: trustingVerifier }), createRelayTier({ connection: relay, verifier: trustingVerifier })],
  });
  let complete = false;
  layer.cache.pendingProfiles.subscribeKey(PK, () => {
    complete = !layer.cache.pendingProfiles.has(PK);
  });
  const read = layer.getProfiles({ pubkeys: [PK], refresh: true });
  const settle = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };
  if (order === 'primal-first') {
    primalAnswer.resolve(ok([primalHas]));
    await settle();
    relayAnswer.resolve(ok([relayHas]));
  } else {
    relayAnswer.resolve(ok([relayHas]));
    await settle();
    primalAnswer.resolve(ok([primalHas]));
  }
  await read;
  await vi.waitFor(() => expect(complete).toBe(true));
  return layer;
}

describe('newest created_at wins across sources', () => {
  test.each(['primal-first', 'relay-first'] as const)(
    'a stale Primal kind-0 never overwrites a newer relay kind-0 (%s)',
    async (order) => {
      const layer = await fetchWith(order, OLD, NEW);
      const record = layer.cache.getProfile(PK);
      expect(record?.seenAt).toBe(1_700_009_999);
      expect(record?.name).toBe('alice');
      // Removed by the newer event: neither kept nor put back by the older one.
      expect(record?.lud16).toBeUndefined();
      expect(record?.about).toBeUndefined();
    },
  );

  test.each(['primal-first', 'relay-first'] as const)(
    'a stale relay kind-0 never overwrites a newer Primal kind-0 (%s)',
    async (order) => {
      const layer = await fetchWith(order, NEW, OLD);
      const record = layer.cache.getProfile(PK);
      expect(record?.seenAt).toBe(1_700_009_999);
      expect(record?.lud16).toBeUndefined();
      expect(record?.about).toBeUndefined();
    },
  );

  test('the read itself resolves with the newest event, not the best-ranked tier', async () => {
    const primal: PrimalConnection = { request: () => Promise.resolve(ok([OLD])) };
    const relay: RelayConnection = { request: () => Promise.resolve(ok([NEW])) };
    const layer = createNostrDataLayer({
      tiers: [createPrimalTier({ connection: primal, verifier: trustingVerifier }), createRelayTier({ connection: relay, verifier: trustingVerifier })],
    });
    let last: Record<string, unknown> | undefined;
    layer.cache.profiles.subscribeKey(PK, () => {
      last = layer.cache.profiles.peek(PK);
    });
    await layer.getProfiles({ pubkeys: [PK], refresh: true });
    await vi.waitFor(() => expect(layer.cache.pendingProfiles.has(PK)).toBe(false));
    expect(last?.lud16).toBeUndefined();
  });
});

describe('entity cache: a newer profile replaces fields, including removals', () => {
  test('a lightning address the person removed is no longer in the cache (lud16)', () => {
    const cache = createNostrEntityCache();
    cache.ingestVerifiedProfiles({ [PK]: { name: 'alice', lud16: 'alice@old.example', lud06: 'lnurl1old' } }, { [PK]: 1_700_000_000 }, 'relay');
    expect(cache.getProfile(PK)?.lud16).toBe('alice@old.example');
    cache.ingestVerifiedProfiles({ [PK]: { name: 'alice' } }, { [PK]: 1_700_000_500 }, 'relay');
    expect(cache.getProfile(PK)?.lud16).toBeUndefined();
    expect(cache.getProfile(PK)?.lud06).toBeUndefined();
  });

  test('an event time in seconds is the merge order: a later fetch of a newer event wins over an earlier authoritative write', () => {
    const cache = createNostrEntityCache();
    // What `ingestResolvedProfiles` writes for a profile resolved on Send.
    cache.ingestVerifiedProfiles({ [PK]: { name: 'alice', lud16: 'alice@old.example' } }, { [PK]: 1_700_000_000 }, 'relay');
    // A later fetch from a better-ranked tier, of the event that removed it.
    cache.ingestVerifiedProfiles({ [PK]: { name: 'alice' } }, { [PK]: 1_700_000_500 }, 'primal');
    expect(cache.getProfile(PK)?.lud16).toBeUndefined();
    expect(cache.getProfile(PK)?.seenAt).toBe(1_700_000_500);
  });

  test('an older event that arrives later fills nothing, not even a blank', () => {
    const cache = createNostrEntityCache();
    cache.ingestVerifiedProfiles({ [PK]: { name: 'alice' } }, { [PK]: 1_700_000_500 }, 'relay');
    cache.ingestVerifiedProfiles({ [PK]: { name: 'old alice', lud16: 'alice@old.example', picture: 'old.png' } }, { [PK]: 1_700_000_000 }, 'primal');
    expect(cache.getProfile(PK)).toMatchObject({ name: 'alice', seenAt: 1_700_000_500 });
    expect(cache.getProfile(PK)?.lud16).toBeUndefined();
    expect(cache.getProfile(PK)?.picture).toBeUndefined();
  });

  test('an answer with no event time loses to one that has it', () => {
    const cache = createNostrEntityCache();
    cache.ingestVerifiedProfiles({ [PK]: { name: 'alice' } }, { [PK]: 1_700_000_500 }, 'relay');
    cache.ingestProfileHints({ [PK]: { name: 'untimed', lud16: 'x@y.example' } }, 'primal');
    expect(cache.getProfile(PK)).toMatchObject({ name: 'alice' });
    expect(cache.getProfile(PK)?.lud16).toBeUndefined();
  });

  test('a hint changes nothing on a verified profile: not a blank picture, not a payment address', () => {
    const cache = createNostrEntityCache();
    cache.ingestVerifiedProfiles({ [PK]: { name: 'alice' } }, { [PK]: 1_700_000_500 }, 'relay');
    cache.ingestProfileHints(
      { [PK]: { name: 'index name', picture: 'index.png', lud16: 'alice@index.example', lud06: 'lnurl1index' } },
      'nagg',
    );
    expect(cache.getProfile(PK)).toMatchObject({ name: 'alice' });
    // The verified event carries no picture and no address: both are absent.
    expect(cache.getProfile(PK)?.picture).toBeUndefined();
    expect(cache.getProfile(PK)?.lud16).toBeUndefined();
    expect(cache.getProfile(PK)?.lud06).toBeUndefined();
  });

  test('a hint with nothing verified behind it shows a name and a picture, and no address or NIP-05', () => {
    const cache = createNostrEntityCache();
    cache.ingestProfileHints(
      { [PK]: { name: 'index name', picture: 'index.png', lud16: 'a@index.example', lud06: 'lnurl1', nip05: 'a@index.example' } },
      'nagg',
    );
    expect(cache.getProfile(PK)).toMatchObject({ name: 'index name', picture: 'index.png' });
    expect(cache.getProfile(PK)?.lud16).toBeUndefined();
    expect(cache.getProfile(PK)?.lud06).toBeUndefined();
    expect(cache.getProfile(PK)?.nip05).toBeUndefined();
    expect(cache.getProfile(PK)?.verified).toBeUndefined();
    expect(cache.getProfile(PK)?.fetchedAt).toBeUndefined();
  });

  test('a real profile replaces a seed outright', () => {
    const cache = createNostrEntityCache();
    cache.ingestProfileHints({ [PK]: { name: 'seed', lud16: 'seed@index.example', about: 'seed bio' } }, 'nagg');
    cache.ingestVerifiedProfiles({ [PK]: { name: 'alice' } }, { [PK]: 1_700_000_500 }, 'relay');
    expect(cache.getProfile(PK)?.name).toBe('alice');
    expect(cache.getProfile(PK)?.lud16).toBeUndefined();
    expect(cache.getProfile(PK)?.about).toBeUndefined();
  });

  test('a person who cleared their whole profile is cleared here too', async () => {
    const cleared: RawRelayEvent = { id: '3'.repeat(64), pubkey: PK, kind: 0, content: '{}', created_at: 1_700_010_000 };
    const layer = createNostrDataLayer({
      tiers: [
        createPrimalTier({ connection: { request: () => Promise.resolve(ok([OLD])) } }),
        createRelayTier({ connection: { request: () => Promise.resolve(ok([cleared])) } }),
      ],
    });
    await layer.getProfiles({ pubkeys: [PK], refresh: true });
    await vi.waitFor(() => expect(layer.cache.pendingProfiles.has(PK)).toBe(false));
    expect(layer.cache.getProfile(PK)?.lud16).toBeUndefined();
    expect(layer.cache.getProfile(PK)?.name).toBeUndefined();
  });

  test('the same event answered again keeps the record’s identity', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const cache = createNostrEntityCache();
    const ingest = (source: 'primal' | 'relay') =>
      cache.ingestVerifiedProfiles({ [PK]: { name: 'alice', picture: 'a.png' } }, { [PK]: 1_700_000_500 }, source);
    ingest('primal');
    const first = cache.profiles.peek(PK);
    let notified = 0;
    cache.profiles.subscribeKey(PK, () => {
      notified += 1;
    });
    vi.setSystemTime(1_800_000_000_000 + 30_000);
    ingest('relay');
    ingest('primal');
    expect(cache.profiles.peek(PK)).toBe(first);
    expect(notified).toBe(0);
  });
});

describe('negative cache: an absent profile is not refetched on every mount', () => {
  const NOW = 1_800_000_000_000;

  test('a miss backs off 1 min, then 10 min, then 1 h', () => {
    const cache = createNostrEntityCache();
    expect(cache.isProfileMissed(PK, NOW)).toBe(false);
    cache.recordProfileMisses([PK], 'answered', NOW);
    expect(cache.isProfileMissed(PK, NOW + 59_000)).toBe(true);
    expect(cache.isProfileMissed(PK, NOW + 61_000)).toBe(false);
    cache.recordProfileMisses([PK], 'answered', NOW);
    expect(cache.isProfileMissed(PK, NOW + 9 * 60_000)).toBe(true);
    expect(cache.isProfileMissed(PK, NOW + 11 * 60_000)).toBe(false);
    cache.recordProfileMisses([PK], 'answered', NOW);
    cache.recordProfileMisses([PK], 'answered', NOW);
    expect(cache.isProfileMissed(PK, NOW + 59 * 60_000)).toBe(true);
    expect(cache.isProfileMissed(PK, NOW + 61 * 60_000)).toBe(false);
  });

  test('a fetch no source answered is retried after 30 s and does not escalate', () => {
    const cache = createNostrEntityCache();
    cache.recordProfileMisses([PK], 'failed', NOW);
    cache.recordProfileMisses([PK], 'failed', NOW);
    cache.recordProfileMisses([PK], 'failed', NOW);
    expect(cache.isProfileMissed(PK, NOW + 29_000)).toBe(true);
    expect(cache.isProfileMissed(PK, NOW + 31_000)).toBe(false);
  });

  test('finding the profile clears an earlier miss and its escalation', () => {
    const cache = createNostrEntityCache();
    cache.recordProfileMisses([PK], 'answered', NOW);
    cache.recordProfileMisses([PK], 'answered', NOW);
    cache.clearProfileMisses([PK]);
    expect(cache.isProfileMissed(PK, NOW)).toBe(false);
    cache.recordProfileMisses([PK], 'answered', NOW);
    expect(cache.isProfileMissed(PK, NOW + 61_000)).toBe(false);
  });
});

describe('search hits that carry their verified kind-0', () => {
  test('a hit with an event time is cached whole at that time, but not as a fresh fetch; one without is a hint', () => {
    const cache = createNostrEntityCache();
    const other = 'b'.repeat(64);
    ingestSearchHits(
      cache,
      [
        { pubkey: PK, metadata: { name: 'alice', lud16: 'alice@new.example' }, metadataCreatedAt: 1_700_000_500 },
        { pubkey: other, metadata: { name: 'index only' } },
      ],
      'primal',
    );
    expect(cache.getProfile(PK)).toMatchObject({
      seenAt: 1_700_000_500,
      lud16: 'alice@new.example',
      verified: true,
    });
    // An index returns the copy it holds, which can be an old one: the
    // person's current profile is still to be asked for.
    expect(cache.getProfile(PK)?.fetchedAt).toBeUndefined();
    expect(cache.getProfile(other)?.seenAt).toBe(0);
    expect(cache.getProfile(other)?.fetchedAt).toBeUndefined();
  });
});
