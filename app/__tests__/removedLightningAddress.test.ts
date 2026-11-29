/**
 * @jest-environment node
 *
 * Audit D6 (payment-relevant): a Lightning address the person REMOVED from
 * their profile must not be payable from the cache.
 *
 * The write for a profile resolved on Send stamped itself with `Date.now()` in milliseconds
 * as the merge order, about a thousand times any kind-0 `created_at`, so no
 * later fetch could replace it: for the rest of the session a newer profile
 * could only fill blanks, and Send read the old address through
 * `peekCachedLightningTarget`. The real entity cache and data layer run here.
 */
import { ok } from 'neverthrow';
import { facade } from 'nostr';

import { registerNostrDataLayer } from '@/shared/lib/nostr/dataLayerRegistry';
import {
  peekCachedLightningTarget,
  resolveProfileLightningTarget,
} from '@/shared/lib/nostr/profileLightningTarget';
import { ingestProfileEvents, ingestProfileHints } from '@/shared/lib/nostr/useEntityCache';
import { cachedProfileToMetadata } from '@/shared/stores/global/nostrMetadataCache';
import { overlayCachedProfile } from '@/features/search/hooks/useOverlaidContactSearch';

import { kind0 as signedKind0, person } from '../../nostr/__tests__/signedEvents';

jest.mock('@/features/payments/hooks/useContactSearch', () => ({ useContactSearch: jest.fn() }));
jest.mock('@/shared/hooks/useNostrProfileMetadata', () => ({
  useNostrProfileMetadataMany: jest.fn(),
}));

let mockLayer: facade.NostrDataLayer;
jest.mock('@/shared/lib/nostr/buildNostrDataLayer', () => ({
  buildNostrDataLayer: () => mockLayer,
}));

// The relays hold the recipient's own signed kind-0: nothing else is a profile.
const recipient = person(3);
const RECIPIENT = recipient.pubkey;
const T_OLD = 1_700_000_000;
const T_NEW = 1_700_086_400;

const kind0 = (content: Record<string, string>, createdAt: number) =>
  signedKind0(recipient, content, createdAt);

function layerWhereRelaysHold(event: ReturnType<typeof kind0>) {
  mockLayer = facade.createNostrDataLayer({
    tiers: [facade.relay.createRelayTier({ connection: { request: async () => ok([event]) } })],
    profileBatchWindowMs: 0,
  });
  registerNostrDataLayer(mockLayer);
  return mockLayer;
}

/** What the recipient lookup on Send does with the kind-0 events its relays returned. */
const resolvedOnSend = (...events: ReturnType<typeof kind0>[]) =>
  ingestProfileEvents(events, [RECIPIENT]);

afterEach(() => registerNostrDataLayer(null));

describe('a removed Lightning address is not paid from the cache', () => {
  it('a profile resolved on Send is replaced by a later fetch of the newer kind-0 that removed lud16', async () => {
    const layer = layerWhereRelaysHold(kind0({ name: 'carol' }, T_NEW));
    // What recipient resolution wrote earlier in the session.
    await resolvedOnSend(kind0({ name: 'carol', lud16: 'carol@old.example' }, T_OLD));
    expect(peekCachedLightningTarget(RECIPIENT)).toBe('carol@old.example');

    await layer.loadProfiles([RECIPIENT]);

    expect(peekCachedLightningTarget(RECIPIENT)).toBeNull();
    expect(await resolveProfileLightningTarget(RECIPIENT, null)).toBeNull();
    expect(layer.cache.getProfile(RECIPIENT)?.seenAt).toBe(T_NEW);
  });

  it('the newer kind-0 that removed lud16, resolved on Send, replaces what an earlier fetch cached', async () => {
    const layer = layerWhereRelaysHold(kind0({ name: 'carol', lud16: 'carol@old.example' }, T_OLD));
    await layer.loadProfiles([RECIPIENT]);
    expect(peekCachedLightningTarget(RECIPIENT)).toBe('carol@old.example');

    await resolvedOnSend(kind0({ name: 'carol' }, T_NEW));

    expect(peekCachedLightningTarget(RECIPIENT)).toBeNull();
  });

  it('an older copy fetched afterwards does not bring the removed address back', async () => {
    const layer = layerWhereRelaysHold(kind0({ name: 'carol', lud16: 'carol@old.example' }, T_OLD));
    await resolvedOnSend(kind0({ name: 'carol' }, T_NEW));

    await layer.loadProfiles([RECIPIENT]);

    expect(peekCachedLightningTarget(RECIPIENT)).toBeNull();
  });

  it('an address the person CHANGED is the one read', async () => {
    const layer = layerWhereRelaysHold(kind0({ lud16: 'carol@new.example' }, T_NEW));
    await resolvedOnSend(kind0({ lud16: 'carol@old.example' }, T_OLD));
    await layer.loadProfiles([RECIPIENT]);
    expect(peekCachedLightningTarget(RECIPIENT)).toBe('carol@new.example');
  });

  it('a write with no signed event behind it carries no address, yields to any real kind-0 and does not count as a fetch', () => {
    const layer = layerWhereRelaysHold(kind0({}, T_NEW));
    // The app-view own-profile refresh: fields, no signed event.
    ingestProfileHints({ [RECIPIENT]: { name: 'from app view', lud16: 'x@appview.example' } });
    // A hint is never a payment address.
    expect(peekCachedLightningTarget(RECIPIENT)).toBeNull();
    // Still owed a real fetch: not stamped as fetched.
    expect(layer.ensureProfiles([RECIPIENT])).toEqual([RECIPIENT]);
    layer.cache.ingestVerifiedProfiles(
      { [RECIPIENT]: { name: 'carol' } },
      { [RECIPIENT]: T_OLD },
      'relay'
    );
    expect(layer.cache.getProfile(RECIPIENT)?.name).toBe('carol');
    expect(peekCachedLightningTarget(RECIPIENT)).toBeNull();
  });

  it('search returns the old kind-0 and a newer EMPTY one: the row Send takes its address from has none', async () => {
    const older = kind0({ name: 'carol', lud16: 'carol@old.example' }, T_OLD);
    const cleared = kind0({}, T_NEW);
    mockLayer = facade.createNostrDataLayer({
      tiers: [
        facade.relay.createRelayTier({ connection: { request: async () => ok([older, cleared]) } }),
      ],
      profileBatchWindowMs: 0,
    });
    registerNostrDataLayer(mockLayer);
    // An earlier answer cached the address.
    await resolvedOnSend(older);
    expect(peekCachedLightningTarget(RECIPIENT)).toBe('carol@old.example');

    const found = (await mockLayer.searchProfiles({ query: 'carol' }))._unsafeUnwrap();

    const hit = found.hits[0]!;
    const row = overlayCachedProfile(
      { pubkey: RECIPIENT, npub: 'npub1row', ...hit.metadata },
      cachedProfileToMetadata(mockLayer.cache.getProfile(RECIPIENT))
    );
    expect(row.lud16).toBeUndefined();
    expect(peekCachedLightningTarget(RECIPIENT)).toBeNull();
    expect(mockLayer.cache.getProfile(RECIPIENT)).toMatchObject({ verified: true, seenAt: T_NEW });
  });
});
