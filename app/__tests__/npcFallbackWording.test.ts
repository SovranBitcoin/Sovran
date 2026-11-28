/**
 * @jest-environment node
 *
 * What Send's amount menu says about the npub.cash fallback for a contact
 * whose saved profile is still awaiting its verified kind-0: the address the
 * saved copy carried is withheld, so the option must not say they never
 * published one. The description is the wallet's own, so a change to its
 * wording fails here.
 */
import { facade } from 'nostr';

import {
  recipientAddressUnsettled,
  withoutNoAddressClaim,
} from '@/features/send/lib/npcFallbackWording';
import { cachedProfileToMetadata } from '@/shared/stores/global/nostrMetadataCache';

import { getAvailableActions } from '../../wallet/src/screen-actions/availability';
import { deriveMintMethodCapabilityMapFromTrustedMints } from 'wallet';

const MINT = 'https://mint.example';
const PUBKEY = 'ab'.repeat(32);

const fallbackDescription = () =>
  getAvailableActions('amountEntry', {
    destination: 'meltQuote',
    meltTarget: 'npub1example@npub.cash',
    meltTargetIsNpcFallback: true,
    effectiveAmount: { value: 100, unit: 'sat' },
    unit: 'sat',
    methodContext: {
      trustedMintUrls: [MINT],
      mintBalances: { [MINT]: 1000 },
      mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints([
        {
          mintUrl: MINT,
          mintInfo: { nuts: { '5': { methods: [{ method: 'bolt11', unit: 'sat' }] } } },
        },
      ]),
    },
  }).next.variants?.find((variant) => variant.id === 'lightning')?.description;

const cached = (write: (cache: facade.NostrEntityCache) => void) => {
  const cache = facade.createNostrEntityCache();
  write(cache);
  return cachedProfileToMetadata(cache.getProfile(PUBKEY));
};

describe('the npub.cash fallback wording', () => {
  it('drops only the claim: the target and the caution to check they use it stay', () => {
    const description = fallbackDescription();
    expect(description).toContain("They haven't published a Lightning address");
    expect(withoutNoAddressClaim(description)).toBe(
      'Pay npub1example@npub.cash. npub.cash accepts payments for any Nostr key, but only they can claim it, so check they use it.'
    );
  });

  it('leaves any other description as it is', () => {
    expect(withoutNoAddressClaim('Pay alice@example.com over Lightning')).toBe(
      'Pay alice@example.com over Lightning'
    );
    expect(withoutNoAddressClaim(undefined)).toBeUndefined();
  });
});

describe('whether the app knows the recipient published no address', () => {
  it('a saved profile restored as a hint, its address withheld: not known', () => {
    const profile = cached((cache) =>
      cache.ingestProfileHints({ [PUBKEY]: { name: 'carol', lud16: 'carol@pay.example' } }, 'cache')
    );
    expect(profile?.lud16).toBeUndefined();
    expect(recipientAddressUnsettled(profile)).toBe(true);
  });

  it('a verified profile with no address: known, the wallet wording stands', () => {
    const profile = cached((cache) =>
      cache.ingestVerifiedProfiles(
        { [PUBKEY]: { name: 'carol' } },
        { [PUBKEY]: 1_700_000_000 },
        'relay'
      )
    );
    expect(recipientAddressUnsettled(profile)).toBe(false);
  });

  it('the verified profile arrived with an address after the fallback was chosen: the claim is false', () => {
    const profile = cached((cache) =>
      cache.ingestVerifiedProfiles(
        { [PUBKEY]: { name: 'carol', lud16: 'carol@pay.example' } },
        { [PUBKEY]: 1_700_000_000 },
        'relay'
      )
    );
    expect(recipientAddressUnsettled(profile)).toBe(true);
  });

  it('no profile at all keeps the wording as it was', () => {
    expect(recipientAddressUnsettled(undefined)).toBe(false);
  });
});
