/**
 * @jest-environment node
 *
 * The address Send pays for a contact, decided at the moment the pay screen is
 * prepared.
 *
 * `recheckContactLightningTarget` is the wallet's `recheckRecipientLightningTarget`
 * operation. The wallet machine pays the address it returns as `changed`,
 * stops on `removed` and `unverified`, and pays the address in hand otherwise
 * (wallet/__tests__/flows/recipient-address-recheck.test.ts). So the verdict
 * here IS the destination. The data layer, both tiers, the verifier and the
 * entity cache are the real ones; the Primal cache and the relays are scripted,
 * and can lie.
 */
import { err, ok } from 'neverthrow';
import { getEventHash } from 'nostr-tools/pure';
import { facade } from 'nostr';

import {
  noteProfileLightningTarget,
  recheckContactLightningTarget,
} from '@/features/send/lib/contactLightningTarget';
import { peekCachedLightningTarget } from '@/shared/lib/nostr/profileLightningTarget';
import { registerNostrDataLayer } from '@/shared/lib/nostr/dataLayerRegistry';

import { kind0, person, signed, type SignedEvent } from '../../nostr/__tests__/signedEvents';

let mockLayer: facade.NostrDataLayer | null;
jest.mock('@/shared/lib/nostr/buildNostrDataLayer', () => ({
  buildNostrDataLayer: () => mockLayer,
}));
jest.mock('@/shared/lib/logger', () => ({
  paymentLog: { info: jest.fn(), debug: jest.fn(), warn: jest.fn() },
}));

const NOW_SEC = 1_800_000_000;
const alice = person(11);
const mallory = person(12);
const OLD = 'alice@old.example';
const NEW = 'alice@new.example';
const THIEF = 'thief@evil.example';

/** A kind-0 for `pubkey` with a correct id and someone else's signature. */
function forgedFor(pubkey: string, fields: object, createdAt: number): SignedEvent {
  const unsigned = {
    pubkey,
    kind: 0,
    content: JSON.stringify(fields),
    created_at: createdAt,
    tags: [] as string[][],
  };
  return {
    ...unsigned,
    id: getEventHash(unsigned),
    sig: signed(mallory, 0, unsigned.content, createdAt).sig,
  };
}

type Source = SignedEvent[] | 'down';
const DOWN = err({ type: 'network' as const, message: 'down', cause: undefined });

function sources(primal: Source, relay: Source) {
  mockLayer = facade.createNostrDataLayer({
    tiers: [
      facade.primal.createPrimalTier({
        connection: { request: async () => (primal === 'down' ? DOWN : ok(primal)) },
      }),
      facade.relay.createRelayTier({
        connection: { request: async () => (relay === 'down' ? DOWN : ok(relay)) },
      }),
    ],
  });
  registerNostrDataLayer(mockLayer);
  return mockLayer;
}

/** The contact was picked with this address on their row: it is what the flow holds. */
async function payAliceAt(meltTarget: string, isNpcFallback = false) {
  noteProfileLightningTarget(alice.pubkey, meltTarget, isNpcFallback);
  const checking = recheckContactLightningTarget({ recipientPubkey: alice.pubkey, meltTarget });
  await jest.advanceTimersByTimeAsync(3_100);
  return checking;
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW_SEC * 1000 });
});
afterEach(() => {
  registerNostrDataLayer(null);
  jest.useRealTimers();
});

describe('the address is re-read from a fresh, verified profile', () => {
  it('still the same address: paid, and nothing to tell', async () => {
    sources([kind0(alice, { lud16: OLD }, NOW_SEC - 500)], []);
    expect(await payAliceAt(OLD)).toEqual({ status: 'unchanged' });
  });

  it('a changed address is the one paid, though the cache held the old one', async () => {
    // Primal still serves the old profile; only the relays have the new one.
    const layer = sources(
      [kind0(alice, { lud16: OLD }, NOW_SEC - 500)],
      [kind0(alice, { lud16: NEW }, NOW_SEC - 60)]
    );
    layer.cache.ingestVerifiedProfiles(
      { [alice.pubkey]: { lud16: OLD } },
      { [alice.pubkey]: NOW_SEC - 500 },
      'primal'
    );
    expect(peekCachedLightningTarget(alice.pubkey)).toBe(OLD);
    expect(await payAliceAt(OLD)).toEqual({ status: 'changed', meltTarget: NEW });
    expect(peekCachedLightningTarget(alice.pubkey)).toBe(NEW);
  });

  it('a removed address stops the payment: the newer kind-0 names none', async () => {
    sources(
      [kind0(alice, { lud16: OLD }, NOW_SEC - 500)],
      [kind0(alice, { name: 'alice' }, NOW_SEC - 60)]
    );
    expect(await payAliceAt(OLD)).toEqual({ status: 'removed' });
  });

  it('a removed address stays removed when a saved profile fetched within the day still shows it on the row', async () => {
    // Cold start: the mirror restored a verified profile fetched 20 h ago.
    const layer = sources([kind0(alice, { name: 'alice' }, NOW_SEC - 60)], []);
    layer.cache.ingestVerifiedProfiles(
      { [alice.pubkey]: { lud16: OLD } },
      { [alice.pubkey]: NOW_SEC - 86_000 },
      'cache',
      { [alice.pubkey]: (NOW_SEC - 20 * 3600) * 1000 }
    );
    // Fresh enough that no row refetches it.
    expect(layer.ensureProfiles([alice.pubkey])).toEqual([]);
    expect(await payAliceAt(OLD)).toEqual({ status: 'removed' });
  });
});

describe('a lying source does not choose the address', () => {
  const authentic = kind0(alice, { lud16: OLD }, NOW_SEC - 500);

  it('a forged newer kind-0 from a relay loses to the authentic one from Primal', async () => {
    sources([authentic], [forgedFor(alice.pubkey, { lud16: THIEF }, NOW_SEC - 10)]);
    expect(await payAliceAt(OLD)).toEqual({ status: 'unchanged' });
    expect(peekCachedLightningTarget(alice.pubkey)).toBe(OLD);
  });

  it('a forged newer kind-0 from Primal loses to the authentic one from a relay', async () => {
    sources([forgedFor(alice.pubkey, { lud16: THIEF }, NOW_SEC - 10)], [authentic]);
    expect(await payAliceAt(OLD)).toEqual({ status: 'unchanged' });
  });

  it('a forgery dated ten years ahead does not win either', async () => {
    sources([authentic], [forgedFor(alice.pubkey, { lud16: THIEF }, NOW_SEC + 10 * 365 * 86_400)]);
    expect(await payAliceAt(OLD)).toEqual({ status: 'unchanged' });
  });

  it('a profile signed by someone else and relabelled as theirs changes nothing', async () => {
    const relabelled = { ...kind0(mallory, { lud16: THIEF }, NOW_SEC - 10), pubkey: alice.pubkey };
    sources([authentic], [relabelled]);
    expect(await payAliceAt(OLD)).toEqual({ status: 'unchanged' });
  });

  it('the thief’s address on the row is replaced by the verified one before anything is paid', async () => {
    // The row carried an address no verified profile ever named.
    sources([authentic], []);
    expect(await payAliceAt(THIEF)).toEqual({ status: 'changed', meltTarget: OLD });
  });

  it('only forgeries anywhere, and the row’s address is the thief’s: nothing is paid', async () => {
    const forged = forgedFor(alice.pubkey, { lud16: THIEF }, NOW_SEC - 10);
    sources([forged], [forged]);
    expect(await payAliceAt(THIEF)).toEqual({ status: 'unverified' });
    expect(peekCachedLightningTarget(alice.pubkey)).toBeNull();
  });
});

describe('when the profile cannot be re-read', () => {
  it('offline, with the address from a verified kind-0: paid, and the user is told it was not re-checked', async () => {
    const layer = sources('down', 'down');
    layer.cache.ingestVerifiedProfiles(
      { [alice.pubkey]: { lud16: OLD } },
      { [alice.pubkey]: NOW_SEC - 500 },
      'relay'
    );
    expect(await payAliceAt(OLD)).toEqual({ status: 'unchecked' });
  });

  it('offline, and the verified kind-0 names a different address than the row: that one is paid', async () => {
    const layer = sources('down', 'down');
    layer.cache.ingestVerifiedProfiles(
      { [alice.pubkey]: { lud16: NEW } },
      { [alice.pubkey]: NOW_SEC - 500 },
      'relay'
    );
    expect(await payAliceAt(OLD)).toEqual({ status: 'changed', meltTarget: NEW });
  });

  it('offline, and only a hint is cached: nothing is paid', async () => {
    const layer = sources('down', 'down');
    layer.cache.ingestProfileHints({ [alice.pubkey]: { name: 'alice', lud16: THIEF } }, 'nagg');
    expect(await payAliceAt(THIEF)).toEqual({ status: 'unverified' });
  });

  it('the sources answer but none has their kind-0: the verified cached address is paid, flagged unchecked', async () => {
    const layer = sources([], []);
    layer.cache.ingestVerifiedProfiles(
      { [alice.pubkey]: { lud16: OLD } },
      { [alice.pubkey]: NOW_SEC - 500 },
      'relay'
    );
    expect(await payAliceAt(OLD)).toEqual({ status: 'unchecked' });
  });

  it('no data layer at all (every tier switched off), nothing verified: nothing is paid', async () => {
    mockLayer = null;
    expect(await payAliceAt(OLD)).toEqual({ status: 'unverified' });
  });

  it('a slow source is not waited on past three seconds', async () => {
    mockLayer = facade.createNostrDataLayer({
      tiers: [
        facade.relay.createRelayTier({ connection: { request: () => new Promise(() => {}) } }),
      ],
    });
    mockLayer.cache.ingestVerifiedProfiles(
      { [alice.pubkey]: { lud16: OLD } },
      { [alice.pubkey]: NOW_SEC - 500 },
      'relay'
    );
    noteProfileLightningTarget(alice.pubkey, OLD, false);
    let verdict: unknown;
    void recheckContactLightningTarget({ recipientPubkey: alice.pubkey, meltTarget: OLD }).then(
      (value) => (verdict = value)
    );
    await jest.advanceTimersByTimeAsync(2_900);
    expect(verdict).toBeUndefined();
    await jest.advanceTimersByTimeAsync(200);
    expect(verdict).toEqual({ status: 'unchecked' });
  });
});

describe('addresses that are not the contact’s published one', () => {
  it('an address the user typed is never re-read or replaced', async () => {
    sources([kind0(alice, { lud16: NEW }, NOW_SEC - 60)], []);
    noteProfileLightningTarget(alice.pubkey, OLD, false);
    // The flow's target is not the one taken from the profile.
    expect(
      await recheckContactLightningTarget({
        recipientPubkey: alice.pubkey,
        meltTarget: 'typed@example.com',
      })
    ).toEqual({ status: 'notApplicable' });
  });

  it('a person nobody started a profile payment to is not applicable', async () => {
    sources([], []);
    expect(
      await recheckContactLightningTarget({ recipientPubkey: mallory.pubkey, meltTarget: OLD })
    ).toEqual({ status: 'notApplicable' });
  });

  it('the npub.cash fallback stands while they have published nothing', async () => {
    sources([kind0(alice, { name: 'alice' }, NOW_SEC - 60)], []);
    expect(await payAliceAt('npub1alice@npub.cash', true)).toEqual({ status: 'unchanged' });
  });

  it('the npub.cash fallback stands offline too: it receives for any key', async () => {
    sources('down', 'down');
    expect(await payAliceAt('npub1alice@npub.cash', true)).toEqual({ status: 'unchanged' });
  });

  it('the npub.cash fallback gives way to an address they have published since', async () => {
    sources([kind0(alice, { lud16: NEW }, NOW_SEC - 60)], []);
    expect(await payAliceAt('npub1alice@npub.cash', true)).toEqual({
      status: 'changed',
      meltTarget: NEW,
    });
  });

  it('after a change, the new address is the one re-read at Pay', async () => {
    sources([kind0(alice, { lud16: NEW }, NOW_SEC - 60)], []);
    expect(await payAliceAt(OLD)).toEqual({ status: 'changed', meltTarget: NEW });
    const again = recheckContactLightningTarget({ recipientPubkey: alice.pubkey, meltTarget: NEW });
    await jest.advanceTimersByTimeAsync(3_100);
    expect(await again).toEqual({ status: 'unchanged' });
  });
});
