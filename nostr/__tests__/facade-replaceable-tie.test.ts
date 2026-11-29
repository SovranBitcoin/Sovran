import { describe, expect, test } from 'vitest';
import { ok, type Result } from 'neverthrow';
import {
  createNostrDataLayer,
  createNostrEntityCache,
  ingestSearchHits,
  latestKind0,
  profileSearchHitsFromKind0,
  socialGraphFromEvents,
} from '../src/facade';
import { type RelayConnection, type RawRelayEvent } from '../src/facade/relay';
import { type PrimalConnection, type RawPrimalEvent } from '../src/facade/primal';
import { demuxPrimalProfileStats } from '../src/facade/primal/demux';
import { stampSupersedes } from '../src/replaceable';
import type { NaggError } from '../src/errors';
import { createRelayTier, createPrimalTier } from './tiersWithVerifier';
import { trustingVerifier } from './signedEvents';

// ---------------------------------------------------------------------------
// NIP-01: "In case of replaceable events with the same timestamp, the event
// with the lowest id (first in lexical order) should be retained."
//
// Two devices that saw the same pair of events in a different order, or from
// different sources, must keep the same one. So nowhere a newest event is
// chosen may arrival order or source rank decide a tie.
// ---------------------------------------------------------------------------

const PK = 'a'.repeat(64);
const T = 1_700_000_000;
const LOW_ID = '1'.repeat(64);
const HIGH_ID = '9'.repeat(64);

function kind0(fields: Record<string, string>, id: string, createdAt = T): RawRelayEvent {
  return { id, pubkey: PK, kind: 0, content: JSON.stringify(fields), created_at: createdAt };
}
const LOW = kind0({ name: 'low', lud16: 'low@pay.example' }, LOW_ID);
const HIGH = kind0({ name: 'high', lud16: 'high@pay.example' }, HIGH_ID);

describe('stampSupersedes', () => {
  test('the later second wins whatever the ids', () => {
    expect(stampSupersedes({ createdAt: 2, id: HIGH_ID }, { createdAt: 1, id: LOW_ID })).toBe(true);
    expect(stampSupersedes({ createdAt: 1, id: LOW_ID }, { createdAt: 2, id: HIGH_ID })).toBe(false);
  });
  test('in the same second the lowest id stands', () => {
    expect(stampSupersedes({ createdAt: 1, id: LOW_ID }, { createdAt: 1, id: HIGH_ID })).toBe(true);
    expect(stampSupersedes({ createdAt: 1, id: HIGH_ID }, { createdAt: 1, id: LOW_ID })).toBe(false);
  });
  test('the same event again replaces nothing', () => {
    expect(stampSupersedes({ createdAt: 1, id: LOW_ID }, { createdAt: 1, id: LOW_ID })).toBe(false);
  });
  test('nothing of the same second replaces a record whose id is unknown: what was checked is kept', () => {
    expect(stampSupersedes({ createdAt: 1, id: HIGH_ID }, { createdAt: 1 })).toBe(false);
    expect(stampSupersedes({ createdAt: 1, id: LOW_ID }, { createdAt: 1 })).toBe(false);
    expect(stampSupersedes({ createdAt: 2, id: HIGH_ID }, { createdAt: 1 })).toBe(true);
    expect(stampSupersedes({ createdAt: 1 }, { createdAt: 1, id: HIGH_ID })).toBe(false);
    expect(stampSupersedes({ createdAt: 1 }, { createdAt: 1 })).toBe(false);
  });
});

describe('one answer holding both events of a second', () => {
  test.each([
    ['low first', [LOW, HIGH]],
    ['high first', [HIGH, LOW]],
  ])('latestKind0 keeps the lowest id (%s)', (_label, events) => {
    const latest = latestKind0(events);
    expect(latest.profiles[PK]).toMatchObject({ name: 'low' });
    expect(latest.eventId[PK]).toBe(LOW_ID);
    expect(latest.createdAt[PK]).toBe(T);
  });

  test.each([
    ['low first', [LOW, HIGH]],
    ['high first', [HIGH, LOW]],
  ])('search hits keep the lowest id (%s)', (_label, events) => {
    expect(profileSearchHitsFromKind0(events)).toEqual([
      { pubkey: PK, metadata: expect.objectContaining({ name: 'low' }), metadataCreatedAt: T, metadataEventId: LOW_ID },
    ]);
  });

  test.each([
    ['low first', [LOW, HIGH]],
    ['high first', [HIGH, LOW]],
  ])('the Primal profile header keeps the lowest id (%s)', (_label, events) => {
    expect(demuxPrimalProfileStats(events, PK)).toMatchObject({
      metadata: { name: 'low' },
      metadataCreatedAt: T,
      metadataEventId: LOW_ID,
    });
  });

  test.each([
    ['low first', [LOW_ID, HIGH_ID]],
    ['high first', [HIGH_ID, LOW_ID]],
  ])('a contact list keeps the lowest id (%s)', (_label, ids) => {
    const lists = ids.map((id) => ({
      id,
      pubkey: PK,
      kind: 3,
      content: '',
      created_at: T,
      tags: [['p', id === LOW_ID ? 'b'.repeat(64) : 'c'.repeat(64)]],
    }));
    const graph = socialGraphFromEvents(PK, lists);
    expect(graph.follows).toEqual(['b'.repeat(64)]);
    expect(graph.contactsEventId).toBe(LOW_ID);
  });
});

describe('entity cache: two verified kind-0s of one second', () => {
  const ingest = (
    cache: ReturnType<typeof createNostrEntityCache>,
    event: RawRelayEvent,
    source: 'primal' | 'relay',
  ) => {
    const { profiles, createdAt, eventId } = latestKind0([event]);
    cache.ingestVerifiedProfiles(profiles, createdAt, source, undefined, eventId);
  };

  // Every arrival order, with the lowest id held by the better- and by the
  // worse-ranked source: rank and order decide nothing.
  test.each([
    ['low from relay first, high from primal second', [[LOW, 'relay'], [HIGH, 'primal']]],
    ['high from primal first, low from relay second', [[HIGH, 'primal'], [LOW, 'relay']]],
    ['low from primal first, high from relay second', [[LOW, 'primal'], [HIGH, 'relay']]],
    ['high from relay first, low from primal second', [[HIGH, 'relay'], [LOW, 'primal']]],
  ] as const)('the lowest id stands: %s', (_label, arrivals) => {
    const cache = createNostrEntityCache();
    for (const [event, source] of arrivals) ingest(cache, event, source);
    expect(cache.getProfile(PK)).toMatchObject({
      name: 'low',
      lud16: 'low@pay.example',
      seenAt: T,
      eventId: LOW_ID,
      verified: true,
    });
  });

  test('the same event from a second, better-ranked source leaves the record as it is', () => {
    const cache = createNostrEntityCache();
    ingest(cache, LOW, 'relay');
    const held = cache.getProfile(PK);
    ingest(cache, LOW, 'primal');
    expect(cache.getProfile(PK)).toBe(held);
  });

  test('a later second still wins over a lower id', () => {
    const cache = createNostrEntityCache();
    ingest(cache, LOW, 'primal');
    ingest(cache, kind0({ name: 'newer' }, HIGH_ID, T + 1), 'relay');
    expect(cache.getProfile(PK)).toMatchObject({ name: 'newer', seenAt: T + 1 });
    // The newer event carries no address: the older one's is gone.
    expect(cache.getProfile(PK)?.lud16).toBeUndefined();
  });

  test('a record restored from disk with its id keeps the tie-break: the higher id of that second does not replace it', () => {
    const cache = createNostrEntityCache();
    // As `seedPersistedProfiles` restores an entry saved with the winner's id:
    // the lower-id event, which had removed the address.
    cache.ingestVerifiedProfiles({ [PK]: { name: 'low' } }, { [PK]: T }, 'cache', { [PK]: 1 }, { [PK]: LOW_ID });
    expect(cache.getProfile(PK)).toMatchObject({ name: 'low', verified: true, eventId: LOW_ID });
    ingest(cache, HIGH, 'relay');
    expect(cache.getProfile(PK)).toMatchObject({ name: 'low', eventId: LOW_ID });
    expect(cache.getProfile(PK)?.lud16).toBeUndefined();
  });

  test('a record restored WITHOUT an id is kept against any event of that second; a newer one replaces it', () => {
    const cache = createNostrEntityCache();
    // An entry saved before the id was kept: verified, dated, no id.
    cache.ingestVerifiedProfiles({ [PK]: { name: 'saved' } }, { [PK]: T }, 'cache', { [PK]: 1 });
    expect(cache.getProfile(PK)).toMatchObject({ name: 'saved', verified: true });
    expect(cache.getProfile(PK)?.eventId).toBeUndefined();
    // Which of the two it was saved from is not known, so neither may replace it.
    ingest(cache, HIGH, 'relay');
    ingest(cache, LOW, 'relay');
    expect(cache.getProfile(PK)).toMatchObject({ name: 'saved', seenAt: T });
    expect(cache.getProfile(PK)?.lud16).toBeUndefined();
    ingest(cache, kind0({ name: 'newer' }, HIGH_ID, T + 1), 'relay');
    expect(cache.getProfile(PK)).toMatchObject({ name: 'newer', seenAt: T + 1, eventId: HIGH_ID });
  });

  test('search hits carry the id, so a hit cannot displace the lowest id either', () => {
    const cache = createNostrEntityCache();
    ingest(cache, LOW, 'relay');
    ingestSearchHits(cache, profileSearchHitsFromKind0([HIGH]), 'primal');
    expect(cache.getProfile(PK)).toMatchObject({ name: 'low', eventId: LOW_ID });
    const other = createNostrEntityCache();
    ingestSearchHits(other, profileSearchHitsFromKind0([HIGH]), 'primal');
    ingest(other, LOW, 'relay');
    expect(other.getProfile(PK)).toMatchObject({ name: 'low', eventId: LOW_ID });
  });
});

describe('the verified mark has one writer', () => {
  test('a hint that carries the bookkeeping fields of a verified record gains nothing by it', () => {
    const cache = createNostrEntityCache();
    const dressedUp = {
      name: 'index',
      lud16: 'thief@evil.example',
      nip05: 'alice@evil.example',
      verified: true,
      seenAt: T + 5,
      eventId: LOW_ID,
      fetchedAt: Date.now(),
      srcRank: 99,
    };
    cache.ingestProfileHints({ [PK]: dressedUp as never }, 'nagg');
    const record = cache.getProfile(PK);
    expect(record).toMatchObject({ name: 'index', seenAt: 0 });
    expect(record?.verified).toBeUndefined();
    expect(record?.eventId).toBeUndefined();
    expect(record?.fetchedAt).toBeUndefined();
    expect(record?.lud16).toBeUndefined();
    expect(record?.nip05).toBeUndefined();
    // And it is still replaced whole by the first verified event.
    cache.ingestVerifiedProfiles({ [PK]: { name: 'real' } }, { [PK]: T }, 'relay', undefined, { [PK]: HIGH_ID });
    expect(cache.getProfile(PK)).toMatchObject({ name: 'real', verified: true, seenAt: T });
  });

  test('a name-and-picture seed cannot set it', () => {
    const cache = createNostrEntityCache();
    cache.ingestProfileInfos({ [PK]: { name: 'seed', verified: true, lud16: 'x@y.example' } as never }, 'nagg');
    const record = cache.getProfile(PK);
    expect(record?.verified).toBeUndefined();
    expect(record?.lud16).toBeUndefined();
  });
});

describe('across tiers: the read and the cache agree on the lowest id', () => {
  const tiers = (primalHas: RawRelayEvent[], relayHas: RawRelayEvent[]) => {
    const primal: PrimalConnection = {
      request: (): Promise<Result<RawPrimalEvent[], NaggError>> => Promise.resolve(ok(primalHas)),
    };
    const relay: RelayConnection = { request: () => Promise.resolve(ok(relayHas)) };
    return createNostrDataLayer({
      tiers: [
        createPrimalTier({ connection: primal, verifier: trustingVerifier }),
        createRelayTier({ connection: relay, verifier: trustingVerifier }),
      ],
    });
  };

  test.each([
    ['primal holds the lowest id', [LOW], [HIGH]],
    ['the relay holds the lowest id', [HIGH], [LOW]],
  ])('profiles: %s', async (_label, primalHas, relayHas) => {
    const layer = tiers(primalHas, relayHas);
    await layer.getProfiles({ pubkeys: [PK], refresh: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(layer.cache.getProfile(PK)).toMatchObject({ name: 'low', eventId: LOW_ID });
  });

  const list = (id: string, follow: string): RawRelayEvent => ({
    id,
    pubkey: PK,
    kind: 3,
    content: '',
    created_at: T,
    tags: [['p', follow]],
  });

  test.each([
    ['primal holds the lowest id', LOW_ID, HIGH_ID],
    ['the relay holds the lowest id', HIGH_ID, LOW_ID],
  ])('contact lists: %s', async (_label, primalId, relayId) => {
    const layer = tiers([list(primalId, primalId)], [list(relayId, relayId)]);
    let latest: string[] = [];
    const first = await layer.getSocialGraph({
      pubkey: PK,
      refresh: true,
      onUpdate: (graph) => {
        latest = graph.follows;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const follows = latest.length > 0 ? latest : first._unsafeUnwrap().follows;
    expect(follows).toEqual([LOW_ID]);
  });
});
