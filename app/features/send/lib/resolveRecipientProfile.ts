/**
 * @fileoverview Stage 2 of recipient resolution: hex pubkey → Nostr kind-0
 * profile, for the name, avatar and NIP-05 the payment flow shows.
 *
 * Stage 1 (NIP-05 → pubkey) is shipped by colada's default operation set; this
 * one has no default because relay wiring is app-specific. Returning null
 * on any failure is the contract: the machine's resolver treats it as
 * best-effort cosmetic data and does not block the flow.
 *
 * Outside the provider component's file: its try/catch is full of `??` and
 * `!!` value blocks, which React Compiler cannot lower.
 */
import { Metadata } from 'nostr-tools/kinds';
import type { NostrClient } from 'nostr/client';
import type { RecipientProfile } from 'wallet';

import { resolveIdentityName } from '@/shared/lib/identity';
import { paymentLog } from '@/shared/lib/logger';
import { buildNostrDataLayer } from '@/shared/lib/nostr/buildNostrDataLayer';
import { ingestProfileEvents } from '@/shared/lib/nostr/useEntityCache';

const RECIPIENT_PROFILE_TIMEOUT_MS = 5_000;

export async function resolveRecipientProfileFromRelays(
  client: NostrClient | undefined,
  pubkey: string,
  signal?: AbortSignal
): Promise<RecipientProfile | null> {
  paymentLog.debug('colada.adapter.resolve_recipient_profile.start', {
    pubkeyLength: pubkey.length,
  });
  if (!client) {
    paymentLog.debug('colada.adapter.resolve_recipient_profile.skipped', {
      reason: 'no_client',
    });
    return null;
  }
  if (signal?.aborted) {
    paymentLog.debug('colada.adapter.resolve_recipient_profile.skipped', {
      reason: 'aborted_before_fetch',
    });
    return null;
  }
  try {
    // The account this lookup belongs to, taken before the relays are read.
    const layer = buildNostrDataLayer();
    const filter = { kinds: [Metadata as number], authors: [pubkey], limit: 1 };
    const reads = await Promise.all(
      client
        .relayUrls()
        .map((url) => client.queryRelay(url, [filter], RECIPIENT_PROFILE_TIMEOUT_MS, signal))
    );
    // Aborted, or the account changed, while the relays or the checks ran:
    // what was collected is not this flow's any more, shown or cached.
    const stale = () => !!signal?.aborted || buildNostrDataLayer() !== layer;
    // Every event goes through the shared verifier and the profile that
    // stands is chosen only from those that passed. The same call writes it
    // to the entity cache at the event's own time, for every other surface.
    const events = reads.flatMap((read) => read.events);
    const standing = stale() ? null : await ingestProfileEvents(events, [pubkey], layer);
    const parsed = standing && !stale() ? standing.profiles[pubkey] : undefined;
    if (!parsed) {
      paymentLog.debug('colada.adapter.resolve_recipient_profile.skipped', {
        reason: 'not_found',
      });
      return null;
    }
    const displayName = resolveIdentityName({ pubkey, nostrProfile: parsed });
    if (!displayName) {
      paymentLog.debug('colada.adapter.resolve_recipient_profile.skipped', {
        reason: 'no_display_name',
      });
      return null;
    }
    paymentLog.debug('colada.adapter.resolve_recipient_profile.done', {
      hasAvatar: !!parsed.picture,
      hasNip05: !!parsed.nip05,
    });
    return {
      displayName,
      avatarUrl: parsed.picture ?? null,
      nip05: parsed.nip05 ?? null,
    };
  } catch (err) {
    paymentLog.warn('recipient.resolveProfile.threw', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
