/**
 * @fileoverview Re-reads a contact's Lightning address at the moment it is
 * about to be paid.
 *
 * Paying a person pays the address in their kind-0 profile. The address a
 * send flow starts with came from the entity cache or from the row the person
 * was picked from: it can be a day old, and people change and remove
 * addresses. So when the pay screen is prepared, beside the melt quote, the
 * wallet asks here (`recheckRecipientLightningTarget`) and the profile is read
 * again from every source, signature-checked, within a short timeout.
 *
 * Only an address the app itself took from a profile is re-read. One the user
 * typed or scanned is theirs to choose and is never swapped for another.
 */
import { extractLightningTarget, type RecipientLightningTargetCheck } from 'wallet';

import { buildNostrDataLayer } from '@/shared/lib/nostr/buildNostrDataLayer';
import { paymentLog } from '@/shared/lib/logger';

/** How long the profile read may take before the address is paid on the cached, verified copy. */
const RECHECK_TIMEOUT_MS = 3_000;

/**
 * Per person: the Lightning target this app last put into a send flow for
 * them from their profile, or the npub.cash address it chose because they had
 * published none. A flow whose target is not the one noted here was given its
 * address by the user.
 */
const profileTargets = new Map<string, { target: string; isNpcFallback: boolean }>();

/** Called where a flow is started with an address taken from a profile. */
export function noteProfileLightningTarget(
  pubkey: string,
  target: string,
  isNpcFallback: boolean
): void {
  profileTargets.set(pubkey, { target, isNpcFallback });
}

export async function recheckContactLightningTarget(request: {
  recipientPubkey: string;
  meltTarget: string;
}): Promise<RecipientLightningTargetCheck> {
  const { recipientPubkey, meltTarget } = request;
  const noted = profileTargets.get(recipientPubkey);
  if (noted?.target !== meltTarget) return { status: 'notApplicable' };

  const layer = buildNostrDataLayer();
  const read = layer
    ? await layer.refreshProfile(recipientPubkey, { timeoutMs: RECHECK_TIMEOUT_MS })
    : { outcome: 'unreachable' as const, profile: undefined };
  // Only ever a verified kind-0: a hint or an index row is not returned.
  const published = read.profile ? extractLightningTarget(read.profile) : null;
  paymentLog.info('send.contact.address_rechecked', {
    outcome: read.outcome,
    hasVerifiedProfile: !!read.profile,
    hasPublishedTarget: !!published,
    wasNpcFallback: noted.isNpcFallback,
  });

  const changedTo = (target: string): RecipientLightningTargetCheck => {
    // The flow now holds this address: it is the one re-read at Pay.
    profileTargets.set(recipientPubkey, { target, isNpcFallback: false });
    return { status: 'changed', meltTarget: target };
  };

  if (noted.isNpcFallback) {
    // npub.cash was the app's choice because they had published nothing. It
    // receives for any Nostr key, so there is nothing of theirs to confirm,
    // but an address they have published since is where they asked to be paid.
    return published ? changedTo(published) : { status: 'unchanged' };
  }
  // Nothing signature-checked says this address is theirs.
  if (!read.profile) return { status: 'unverified' };
  // Their profile, as last verified, names no address: it was removed.
  if (!published) return { status: 'removed' };
  if (published !== meltTarget) return changedTo(published);
  return { status: read.outcome === 'fresh' ? 'unchanged' : 'unchecked' };
}
