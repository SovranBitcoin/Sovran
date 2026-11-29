/**
 * @jest-environment node
 *
 * The recipient lookup on Send: the name, avatar and NIP-05 the payment flow
 * shows for a pubkey, read from the account's relays. A relay is somebody's
 * server, so what it returns is checked like any other profile (id, signature,
 * author, kind, not dated ahead) BEFORE the newest is chosen: an event that
 * fails must neither be shown nor hide the real one. The verifier, the cache
 * and the events are real; only the relays are scripted.
 */
import { facade } from 'nostr';
import type { NostrClient } from 'nostr/client';

import { resolveRecipientProfileFromRelays } from '@/features/send/lib/resolveRecipientProfile';

import { kind0 as signedKind0, person, type SignedEvent } from '../../nostr/__tests__/signedEvents';

let mockLayer: facade.NostrDataLayer;
jest.mock('@/shared/lib/nostr/buildNostrDataLayer', () => ({
  buildNostrDataLayer: () => mockLayer,
}));

const carol = person(3);
const mallory = person(4);
const NOW = Math.floor(Date.now() / 1000);
const AHEAD = NOW + facade.MAX_FUTURE_SKEW_SEC + 60;

const kind0 = (fields: Record<string, string>, createdAt: number, who = carol) =>
  signedKind0(who, fields, createdAt);

/** A client whose relays each return what the script says, in order. */
function clientWhoseRelaysHold(...perRelay: SignedEvent[][]): NostrClient {
  const urls = perRelay.map((_, index) => `wss://relay-${index}.example/`);
  return {
    relayUrls: () => urls,
    queryRelay: async (url: string) => ({ events: perRelay[urls.indexOf(url)] ?? [], eose: true }),
  } as unknown as NostrClient;
}

const lookup = (...perRelay: SignedEvent[][]) =>
  resolveRecipientProfileFromRelays(clientWhoseRelaysHold(...perRelay), carol.pubkey);

beforeEach(() => {
  mockLayer = facade.createNostrDataLayer({ tiers: [] });
});

const usable = kind0(
  { name: 'carol', nip05: 'carol@real.example', lud16: 'carol@pay.example' },
  NOW - 500
);

describe('a kind-0 dated ahead of this device', () => {
  const ahead = kind0(
    { name: 'not carol', nip05: 'carol@evil.example', lud16: 'thief@evil.example' },
    AHEAD
  );

  it.each([
    ['from the first relay', [[ahead], [usable]]],
    ['from the last relay', [[usable], [ahead]]],
    ['beside the usable one on one relay', [[ahead, usable]]],
  ])(
    'does not hide the usable profile, and supplies nothing shown (%s)',
    async (_label, relays) => {
      expect(await lookup(...relays)).toEqual({
        displayName: 'carol',
        avatarUrl: null,
        nip05: 'carol@real.example',
      });
      expect(mockLayer.cache.getProfile(carol.pubkey)).toMatchObject({
        lud16: 'carol@pay.example',
        seenAt: usable.created_at,
        eventId: usable.id,
        verified: true,
      });
    }
  );

  it('alone, resolves nobody and caches nothing', async () => {
    expect(await lookup([ahead])).toBeNull();
    expect(mockLayer.cache.getProfile(carol.pubkey)).toBeUndefined();
  });
});

describe('an event that is not the recipient’s own', () => {
  it('altered content under the real id and signature is not shown', async () => {
    const newer = kind0({ name: 'carol', nip05: 'carol@real.example' }, NOW - 10);
    const altered = {
      ...newer,
      content: JSON.stringify({ name: 'forged', nip05: 'carol@evil.example' }),
    };
    expect(await lookup([altered], [usable])).toMatchObject({
      displayName: 'carol',
      nip05: 'carol@real.example',
    });
    expect(mockLayer.cache.getProfile(carol.pubkey)?.eventId).toBe(usable.id);
  });

  it('a newer profile signed by someone else is not shown under the recipient', async () => {
    const theirs = kind0({ name: 'mallory', nip05: 'mallory@evil.example' }, NOW - 10, mallory);
    expect(await lookup([theirs, usable])).toMatchObject({
      displayName: 'carol',
      nip05: 'carol@real.example',
    });
    expect(mockLayer.cache.getProfile(mallory.pubkey)).toBeUndefined();
  });
});

describe('what stands among the recipient’s own events', () => {
  it('the newest: a NIP-05 the person removed is not shown', async () => {
    const newest = kind0({ name: 'carol' }, NOW - 10);
    expect(await lookup([usable], [newest])).toEqual({
      displayName: 'carol',
      avatarUrl: null,
      nip05: null,
    });
    expect(mockLayer.cache.getProfile(carol.pubkey)?.lud16).toBeUndefined();
  });

  it('of two from the same second, the lowest id, whichever relay answered first', async () => {
    const one = kind0({ name: 'one' }, NOW - 20);
    const other = kind0({ name: 'other' }, NOW - 20);
    const [low] = [one, other].sort((a, b) => (a.id < b.id ? -1 : 1));
    const expected = JSON.parse(low!.content).name;
    expect((await lookup([one], [other]))?.displayName).toBe(expected);
    mockLayer = facade.createNostrDataLayer({ tiers: [] });
    expect((await lookup([other], [one]))?.displayName).toBe(expected);
    expect(mockLayer.cache.getProfile(carol.pubkey)?.eventId).toBe(low!.id);
  });
});
