import type { NostrTier } from '@sovranbitcoin/schemas';
import type { RequestControls } from '../timeout';
import type { ReadProvenance } from '../tiers';
import { stampSupersedes } from '../replaceable';

// ---------------------------------------------------------------------------
// Profiles surface — batch kind-0 metadata for a set of pubkeys.
//
// Returns FULL metadata (name/displayName/picture/banner/nip05/lud16/website/
// about), keyed by pubkey. Served by Primal (`user_infos`) → raw relays
// (`{kinds:[0], authors}`). nagg's `/nostr/profiles` is minimal ({name,picture})
// so the nagg tier does NOT implement this surface — the richer tiers cover it.
// ---------------------------------------------------------------------------

// The kind-0 content parser lives with the envelope module (the one v2 parser);
// re-exported here so the tiers and the app keep importing it from the facade.
export { parseProfileMetadata, type ProfileMetadata } from '../envelope';
import { parseProfileMetadata, type ProfileMetadata } from '../envelope';

export type ProfilesRequest = RequestControls & {
  pubkeys: string[];
  refresh?: boolean;
};

export type ProfilesBundle = {
  /** pubkey → metadata (only pubkeys a tier actually resolved). */
  profiles: Record<string, ProfileMetadata>;
  /**
   * pubkey → `created_at` (unix seconds) of the kind-0 the metadata came from.
   * A tier sets it ONLY for an event it verified (id recomputed, signature
   * checked, author one that was asked for): the facade takes its presence as
   * that evidence. A profile without one is cached as a display hint, which
   * can carry no payment address.
   */
  createdAt?: Record<string, number>;
  /** pubkey → id of that kind-0: breaks a tie between two events of one second (NIP-01, lowest id). */
  eventId?: Record<string, string>;
};

export type ResolvedProfiles = {
  tier: NostrTier;
  profiles: Record<string, ProfileMetadata>;
  createdAt?: Record<string, number>;
  eventId?: Record<string, string>;
  /** Aggregate reads: which tiers contributed, and whether every tier has settled. */
  provenance?: ReadProvenance;
};

type Kind0Like = { id?: string; pubkey?: string; kind: number; content?: string; created_at?: number };

/**
 * Reduce kind-0 events to the one that stands per pubkey (NIP-01: the newest,
 * and of two made in the same second the one with the lowest id, whatever
 * order they arrived in), keeping its `created_at` and id so a merge across
 * sources applies the same rule. The events must already be verified
 * (`EventVerifier.authentic`): the `created_at` this returns is what marks a
 * profile as backed by a checked event.
 *
 * A newest event whose content is an empty JSON object is kept as empty
 * metadata: the person cleared their profile, and that has to reach the cache
 * to remove what an older event said. Content that is not a JSON object is
 * skipped as before, so a corrupt event never hides a good older one.
 */
export function latestKind0(events: ReadonlyArray<Kind0Like>): Required<ProfilesBundle> {
  const createdAt: Record<string, number> = {};
  const eventId: Record<string, string> = {};
  const profiles: Record<string, ProfileMetadata> = {};
  for (const event of events) {
    if (event.kind !== 0 || typeof event.pubkey !== 'string') continue;
    const at = typeof event.created_at === 'number' ? event.created_at : 0;
    const id = typeof event.id === 'string' ? event.id : undefined;
    if (
      event.pubkey in profiles &&
      !stampSupersedes({ createdAt: at, id }, { createdAt: createdAt[event.pubkey] ?? 0, id: eventId[event.pubkey] })
    ) {
      continue;
    }
    const metadata = kind0Fields(event.content);
    if (!metadata) continue;
    if (at > 0) createdAt[event.pubkey] = at;
    else delete createdAt[event.pubkey];
    if (id !== undefined) eventId[event.pubkey] = id;
    else delete eventId[event.pubkey];
    profiles[event.pubkey] = metadata;
  }
  return { profiles, createdAt, eventId };
}

/**
 * The profile fields of a verified kind-0's content. A JSON object with no
 * profile field in it is an EMPTY profile (`{}`), not a missing one: every
 * field, the Lightning address included, is absent. `null` only for content
 * that is not a JSON object.
 */
export function kind0Fields(content: unknown): ProfileMetadata | null {
  const text = typeof content === 'string' ? content : '';
  return parseProfileMetadata(text) ?? (isEmptyJsonObject(text) ? {} : null);
}

function isEmptyJsonObject(content: string): boolean {
  try {
    const parsed: unknown = JSON.parse(content);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/** Reduce raw kind-0 events to the latest metadata per pubkey. */
export function profilesFromKind0(events: ReadonlyArray<Kind0Like>): Record<string, ProfileMetadata> {
  return latestKind0(events).profiles;
}
