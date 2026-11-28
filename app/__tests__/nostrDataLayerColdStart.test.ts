/**
 * @jest-environment node
 *
 * Cold start of the profile cache (audit D3, D4): what a layer built before or
 * after the saved mirror has been read paints, what it refetches, and what the
 * write-behind is allowed to save. Same harness as nostrDataLayerMirror.test.ts:
 * the real data layer, entity cache and metadata store over an in-memory disk.
 */
import type { facade } from 'nostr';

import { accountHolders } from '@/shared/lib/account/accountRegistry';
import { buildNostrDataLayer } from '@/shared/lib/nostr/buildNostrDataLayer';
import { registerNostrDataLayer } from '@/shared/lib/nostr/dataLayerRegistry';
import { peekCachedLightningTarget } from '@/shared/lib/nostr/profileLightningTarget';
import { ingestProfileEvents } from '@/shared/lib/nostr/useEntityCache';
import { useNostrMetadataCache } from '@/shared/stores/global/nostrMetadataCache';

import { kind0 as signedKind0, person as signedPerson } from '../../nostr/__tests__/signedEvents';

const SAVED = Array.from({ length: 50 }, (_, index) => index.toString(16).padStart(64, '0'));
const NEW_CONTACT = 'f'.repeat(64);
const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

const mockDisk = new Map<string, string>();
/** Holds the store's read of the disk open, as a slow AsyncStorage does. */
let mockReleaseRead: (() => void) | null = null;
let mockHoldReads = false;

jest.mock('@/shared/lib/logger', () => ({
  log: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  storeLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  redactError: (error: unknown) => error,
}));
jest.mock('@/shared/lib/nostr/nostrTierConfig', () => ({
  getNostrTierConfig: () => ({
    primal: { enabled: false, urls: [] },
    relay: { enabled: true, relays: ['wss://relay.invalid'] },
  }),
}));
jest.mock('@/shared/stores/global/profileStore', () => {
  const useProfileStore = {
    getState: () => ({ getActiveProfile: () => ({ pubkey: 'a'.repeat(64) }) }),
  };
  return {
    useProfileStore,
    ...jest
      .requireActual<typeof import('./helpers/profileStoreMock')>('./helpers/profileStoreMock')
      .activeAccountReaders(() => useProfileStore.getState()),
  };
});
jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async (key: string) => {
      if (mockHoldReads) await new Promise<void>((resolve) => (mockReleaseRead = resolve));
      return mockDisk.get(key) ?? null;
    },
    setItem: async (key: string, value: string) => void mockDisk.set(key, value),
    removeItem: async (key: string) => void mockDisk.delete(key),
  }),
}));

const dataLayerHolder = () => accountHolders.find((entry) => entry.name === 'nostr.data-layer')!;

function layer(): facade.NostrDataLayer {
  const built = buildNostrDataLayer();
  if (!built) throw new Error('No data layer was built');
  return built;
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function saveToDisk(entries: Record<string, unknown>) {
  mockDisk.set(
    'nostr-metadata-cache',
    JSON.stringify({ state: { byPubkey: entries }, version: 0 })
  );
}

const savedEntries = (fetchedAt: number) =>
  Object.fromEntries(
    SAVED.map((pubkey, index) => [
      pubkey,
      {
        name: `saved-${index}`,
        lud16: `u${index}@example.com`,
        fetchedAt,
        createdAt: 1_700_000_000 + index,
        // Saved by a build that checks signatures, from a kind-0 it checked.
        verified: true,
      },
    ])
  );

const diskEntries = () =>
  JSON.parse(mockDisk.get('nostr-metadata-cache') ?? '{"state":{"byPubkey":{}}}').state
    .byPubkey as Record<string, { name?: string }>;

beforeEach(async () => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
  mockHoldReads = false;
  mockReleaseRead = null;
  await dataLayerHolder().dispose();
  mockDisk.clear();
  useNostrMetadataCache.setState({ byPubkey: {} });
  await useNostrMetadataCache.persist.rehydrate();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('a saved profile keeps its age across a cold start (D3)', () => {
  it('50 saved profiles fetched an hour ago are painted and none is refetched', async () => {
    saveToDisk(savedEntries(NOW - HOUR));
    await useNostrMetadataCache.persist.rehydrate();
    const built = layer();
    for (const pubkey of SAVED) {
      expect(built.cache.profiles.peek(pubkey)).toMatchObject({ fetchedAt: NOW - HOUR });
    }
    expect(built.ensureProfiles(SAVED)).toEqual([]);
  });

  it('only the profiles past the 24 h window are revalidated', async () => {
    const entries = savedEntries(NOW - HOUR);
    (entries[SAVED[0]!] as { fetchedAt: number }).fetchedAt = NOW - 25 * HOUR;
    (entries[SAVED[1]!] as { fetchedAt: number }).fetchedAt = 0;
    saveToDisk(entries);
    await useNostrMetadataCache.persist.rehydrate();
    expect(layer().ensureProfiles(SAVED).sort()).toEqual([SAVED[0], SAVED[1]].sort());
  });

  it('a saved event time is the merge order: an older copy fetched later does not replace it', async () => {
    saveToDisk(savedEntries(NOW - HOUR));
    await useNostrMetadataCache.persist.rehydrate();
    const built = layer();
    built.cache.ingestVerifiedProfiles(
      { [SAVED[3]!]: { name: 'older', lud16: 'old@example.com' } },
      { [SAVED[3]!]: 1_600_000_000 },
      'primal'
    );
    expect(built.cache.profiles.peek(SAVED[3]!)).toMatchObject({
      name: 'saved-3',
      lud16: 'u3@example.com',
    });
  });

  it('the event time survives the round trip to disk', async () => {
    const built = layer();
    built.cache.ingestVerifiedProfiles(
      { [NEW_CONTACT]: { name: 'new' } },
      { [NEW_CONTACT]: 1_750_000_000 },
      'relay'
    );
    jest.advanceTimersByTime(5_000);
    await settle();
    expect(diskEntries()[NEW_CONTACT]).toMatchObject({
      name: 'new',
      createdAt: 1_750_000_000,
      fetchedAt: NOW,
      verified: true,
    });
  });

  it('an entry saved before event times were kept still loads, as a hint any verified fetch replaces', async () => {
    saveToDisk({
      [SAVED[0]!]: { name: 'legacy entry', lud16: 'legacy@example.com', fetchedAt: NOW - HOUR },
    });
    await useNostrMetadataCache.persist.rehydrate();
    const built = layer();
    expect(built.cache.profiles.peek(SAVED[0]!)).toMatchObject({ name: 'legacy entry', seenAt: 0 });
    built.cache.ingestVerifiedProfiles(
      { [SAVED[0]!]: { name: 'fetched' } },
      { [SAVED[0]!]: 1_700_000_000 },
      'relay'
    );
    expect(built.cache.profiles.peek(SAVED[0]!)?.name).toBe('fetched');
    expect(built.cache.profiles.peek(SAVED[0]!)?.lud16).toBeUndefined();
  });
});

// Two verified kind-0s of one second: NIP-01 keeps the lower id. Here that one
// had removed the Lightning address and the higher-id one still carries it.
describe('the same-second tie-break survives a restart', () => {
  const PERSON = SAVED[7]!;
  const T = 1_750_000_000;
  const LOW_ID = '1'.repeat(64);
  const HIGH_ID = '9'.repeat(64);
  const higherIdEventAlone = (built: facade.NostrDataLayer) =>
    built.cache.ingestVerifiedProfiles(
      { [PERSON]: { name: 'high', lud16: 'old@pay.example' } },
      { [PERSON]: T },
      'relay',
      undefined,
      { [PERSON]: HIGH_ID }
    );

  it('the winning event id is saved and restored, so the higher-id event alone cannot replace the winner', async () => {
    const first = layer();
    higherIdEventAlone(first);
    first.cache.ingestVerifiedProfiles(
      { [PERSON]: { name: 'low' } },
      { [PERSON]: T },
      'relay',
      undefined,
      {
        [PERSON]: LOW_ID,
      }
    );
    jest.advanceTimersByTime(5_000);
    await settle();
    expect(diskEntries()[PERSON]).toMatchObject({ name: 'low', createdAt: T, eventId: LOW_ID });

    // Restart: a new layer over what is on disk.
    await dataLayerHolder().dispose();
    await useNostrMetadataCache.persist.rehydrate();
    const second = layer();
    registerNostrDataLayer(second);
    expect(second).not.toBe(first);
    expect(second.cache.profiles.peek(PERSON)).toMatchObject({ name: 'low', eventId: LOW_ID });
    higherIdEventAlone(second);
    expect(second.cache.profiles.peek(PERSON)).toMatchObject({ name: 'low', eventId: LOW_ID });
    expect(peekCachedLightningTarget(PERSON)).toBeNull();
  });

  it('an entry saved without an id is kept against an event of the same second, and replaced by a newer one', async () => {
    saveToDisk({
      [PERSON]: { name: 'low', fetchedAt: NOW - HOUR, createdAt: T, verified: true },
    });
    await useNostrMetadataCache.persist.rehydrate();
    const built = layer();
    registerNostrDataLayer(built);
    higherIdEventAlone(built);
    expect(built.cache.profiles.peek(PERSON)).toMatchObject({ name: 'low', seenAt: T });
    expect(peekCachedLightningTarget(PERSON)).toBeNull();
    built.cache.ingestVerifiedProfiles(
      { [PERSON]: { name: 'newer', lud16: 'new@pay.example' } },
      { [PERSON]: T + 1 },
      'relay',
      undefined,
      { [PERSON]: HIGH_ID }
    );
    expect(peekCachedLightningTarget(PERSON)).toBe('new@pay.example');
  });

  it('a saved id that is not an event id is dropped, not the entry', async () => {
    saveToDisk({
      [PERSON]: {
        name: 'low',
        fetchedAt: NOW - HOUR,
        createdAt: T,
        verified: true,
        eventId: 'nope',
      },
    });
    await useNostrMetadataCache.persist.rehydrate();
    const restored = layer().cache.profiles.peek(PERSON);
    expect(restored).toMatchObject({ name: 'low', verified: true });
    expect(restored?.eventId).toBeUndefined();
  });
});

// NIP-01 dates are whole seconds, and the saved mirror keeps only those. An
// event dated at a fraction would stand in memory and lose its date on disk.
describe('an event dated at a fraction of a second', () => {
  const who = signedPerson(21);
  const T = 1_750_000_000;
  const older = signedKind0(who, { name: 'erin', lud16: 'erin@pay.example' }, T);
  const fractionalEmpty = signedKind0(who, {}, T + 0.5);

  it('is refused, so the older address stands before and after a restart', async () => {
    const first = layer();
    registerNostrDataLayer(first);
    await ingestProfileEvents([older], [who.pubkey]);
    await ingestProfileEvents([fractionalEmpty], [who.pubkey]);
    expect(peekCachedLightningTarget(who.pubkey)).toBe('erin@pay.example');
    jest.advanceTimersByTime(5_000);
    await settle();
    expect(diskEntries()[who.pubkey]).toMatchObject({ createdAt: T, verified: true });

    await dataLayerHolder().dispose();
    await useNostrMetadataCache.persist.rehydrate();
    const second = layer();
    registerNostrDataLayer(second);
    expect(second).not.toBe(first);
    expect(second.cache.profiles.peek(who.pubkey)).toMatchObject({ verified: true, seenAt: T });
    await ingestProfileEvents([fractionalEmpty, older], [who.pubkey]);
    expect(peekCachedLightningTarget(who.pubkey)).toBe('erin@pay.example');
  });
});

// A mirror written by a build that did not check signatures can hold a forged
// kind-0: a relay's or a cache's answer was taken at its word, the newest date
// won, and the result was saved. These are the entries such a mirror holds.
describe('a saved mirror that was poisoned heals on load', () => {
  const VICTIM = SAVED[0]!;
  const THIEF = 'thief@evil.example';
  const FAR_FUTURE = Math.floor(NOW / 1000) + 10 * 365 * 86_400;

  it('an entry dated in the future is not restored at all, and the address Send reads is gone', async () => {
    saveToDisk({
      [VICTIM]: { name: 'victim', lud16: THIEF, fetchedAt: NOW - HOUR, createdAt: FAR_FUTURE },
    });
    await useNostrMetadataCache.persist.rehydrate();
    registerNostrDataLayer(layer());
    expect(layer().cache.profiles.peek(VICTIM)).toBeUndefined();
    expect(peekCachedLightningTarget(VICTIM)).toBeNull();
    // Nothing fresh stands in the way of the real profile being fetched.
    expect(layer().ensureProfiles([VICTIM])).toEqual([VICTIM]);
  });

  it('a future-dated entry marked verified is dropped all the same: no honest event has that date', async () => {
    saveToDisk({
      [VICTIM]: {
        name: 'victim',
        lud16: THIEF,
        fetchedAt: NOW - HOUR,
        createdAt: FAR_FUTURE,
        verified: true,
      },
    });
    await useNostrMetadataCache.persist.rehydrate();
    registerNostrDataLayer(layer());
    expect(peekCachedLightningTarget(VICTIM)).toBeNull();
  });

  it('the authentic kind-0, fetched after the heal, is the one that stands and is paid', async () => {
    saveToDisk({
      [VICTIM]: { name: 'victim', lud16: THIEF, fetchedAt: NOW - HOUR, createdAt: FAR_FUTURE },
    });
    await useNostrMetadataCache.persist.rehydrate();
    const built = layer();
    registerNostrDataLayer(built);
    // What a verified fetch writes. Before the heal the forged entry's date,
    // ten years ahead, beat this for good.
    built.cache.ingestVerifiedProfiles(
      { [VICTIM]: { name: 'victim', lud16: 'victim@real.example' } },
      { [VICTIM]: Math.floor(NOW / 1000) - 600 },
      'relay'
    );
    expect(peekCachedLightningTarget(VICTIM)).toBe('victim@real.example');
    jest.advanceTimersByTime(5_000);
    await settle();
    expect(diskEntries()[VICTIM]).toMatchObject({ lud16: 'victim@real.example', verified: true });
    expect(JSON.stringify(diskEntries())).not.toContain(THIEF);
  });

  it('an entry with a plausible date and no proof of a checked event keeps its name and loses its address', async () => {
    saveToDisk({
      [VICTIM]: {
        name: 'victim',
        picture: 'https://p/v.png',
        lud16: THIEF,
        lud06: 'lnurl1thief',
        nip05: 'victim@evil.example',
        fetchedAt: NOW - HOUR,
        createdAt: 1_700_000_000,
      },
    });
    await useNostrMetadataCache.persist.rehydrate();
    const built = layer();
    registerNostrDataLayer(built);
    const restored = built.cache.profiles.peek(VICTIM);
    // The row still paints.
    expect(restored).toMatchObject({ name: 'victim', picture: 'https://p/v.png', seenAt: 0 });
    expect(restored?.lud16).toBeUndefined();
    expect(restored?.lud06).toBeUndefined();
    expect(restored?.nip05).toBeUndefined();
    expect(restored?.verified).toBeUndefined();
    expect(peekCachedLightningTarget(VICTIM)).toBeNull();
    // It counts as never fetched, so the verified kind-0 is asked for at once.
    expect(built.ensureProfiles([VICTIM])).toEqual([VICTIM]);
  });

  it('a future-dated entry is removed from the disk by the next write, with the rest kept', async () => {
    saveToDisk({
      ...savedEntries(NOW - HOUR),
      [VICTIM]: { name: 'victim', lud16: THIEF, fetchedAt: NOW - HOUR, createdAt: FAR_FUTURE },
    });
    await useNostrMetadataCache.persist.rehydrate();
    const built = layer();
    built.cache.ingestVerifiedProfiles(
      { [NEW_CONTACT]: { name: 'new' } },
      { [NEW_CONTACT]: 1_750_000_000 },
      'relay'
    );
    jest.advanceTimersByTime(5_000);
    await settle();
    expect(diskEntries()[VICTIM]).toBeUndefined();
    expect(Object.keys(diskEntries())).toHaveLength(50);
    expect(JSON.stringify(diskEntries())).not.toContain(THIEF);
  });

  it('an entry saved from a verified event, with a past date, is restored whole with its address', async () => {
    saveToDisk(savedEntries(NOW - HOUR));
    await useNostrMetadataCache.persist.rehydrate();
    registerNostrDataLayer(layer());
    expect(layer().cache.profiles.peek(SAVED[4]!)).toMatchObject({ verified: true });
    expect(peekCachedLightningTarget(SAVED[4]!)).toBe('u4@example.com');
  });
});

describe('a layer built before the saved mirror has been read (D4)', () => {
  async function buildBeforeRead() {
    saveToDisk(savedEntries(NOW - HOUR));
    mockHoldReads = true;
    const reading = useNostrMetadataCache.persist.rehydrate();
    await settle();
    expect(useNostrMetadataCache.persist.hasHydrated()).toBe(false);
    const built = layer();
    return { built, reading };
  }

  it('paints the saved profiles as soon as the read finishes', async () => {
    const { built, reading } = await buildBeforeRead();
    expect(built.cache.profiles.peek(SAVED[0]!)).toBeUndefined();
    mockReleaseRead?.();
    await reading;
    await settle();
    for (const pubkey of SAVED) expect(built.cache.profiles.peek(pubkey)).toBeDefined();
    expect(built.ensureProfiles(SAVED)).toEqual([]);
  });

  it('does not write while the mirror is unread, so the saved 50 are not replaced by 1', async () => {
    const { built, reading } = await buildBeforeRead();
    built.cache.ingestVerifiedProfiles(
      { [NEW_CONTACT]: { name: 'new' } },
      { [NEW_CONTACT]: 1_750_000_000 },
      'relay'
    );
    jest.advanceTimersByTime(5_000);
    await settle();
    expect(Object.keys(diskEntries())).toHaveLength(50);

    mockReleaseRead?.();
    await reading;
    await settle();
    jest.advanceTimersByTime(5_000);
    await settle();
    const saved = diskEntries();
    expect(Object.keys(saved)).toHaveLength(51);
    expect(saved[NEW_CONTACT]).toMatchObject({ name: 'new' });
    expect(saved[SAVED[7]!]).toMatchObject({ name: 'saved-7' });
  });

  it('a write never drops a saved profile the cache does not hold', async () => {
    saveToDisk(savedEntries(NOW - HOUR));
    await useNostrMetadataCache.persist.rehydrate();
    const built = layer();
    // The cache lost one (LRU eviction); the mirror still has it.
    built.cache.profiles.delete(SAVED[9]!);
    built.cache.ingestProfileHints({ [NEW_CONTACT]: { name: 'new' } }, 'relay');
    jest.advanceTimersByTime(5_000);
    await settle();
    expect(diskEntries()[SAVED[9]!]).toMatchObject({ name: 'saved-9' });
    expect(Object.keys(diskEntries())).toHaveLength(51);
  });

  it('seeding from the mirror is not itself written back', async () => {
    saveToDisk(savedEntries(NOW - HOUR));
    await useNostrMetadataCache.persist.rehydrate();
    const before = mockDisk.get('nostr-metadata-cache');
    const setItem = jest.spyOn(mockDisk, 'set');
    layer();
    jest.advanceTimersByTime(10_000);
    await settle();
    expect(setItem).not.toHaveBeenCalled();
    expect(mockDisk.get('nostr-metadata-cache')).toBe(before);
  });
});
