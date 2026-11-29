import type { ResolvedSocialGraph } from "../social-graph";
import type { ResolvedProfiles } from "../profiles";
import type { ResolvedProfileStats } from "../profile-stats";
import type { ProfileSearchHit } from "../search";
import type { NaggIdentity } from "../../envelope";
import type { ProfileMetadata } from "../profiles";
import type { CacheSource } from "./entity-cache";
import type { NostrEntityCache } from "./entity-cache";

// ---------------------------------------------------------------------------
// Write-through ingest — populate the shared entity cache from a resolved read.
//
// Every surface read flows its entities through here so a later, different read
// can serve them instantly. The extraction is the only place that knows a
// surface's shape; the cache itself stays surface-agnostic.
// ---------------------------------------------------------------------------

/**
 * Split an answer into what a tier verified and what it did not. A tier puts
 * a `created_at` beside a profile only for a kind-0 it VERIFIED (id, signature,
 * author); a profile without one is a display hint.
 */
function ingestByEvidence(
  cache: NostrEntityCache,
  metadata: Readonly<Record<string, ProfileMetadata>>,
  createdAt: Readonly<Record<string, number | undefined>> | undefined,
  eventId: Readonly<Record<string, string | undefined>> | undefined,
  source: CacheSource,
): void {
  const verified: Record<string, ProfileMetadata> = {};
  const hints: Record<string, ProfileMetadata> = {};
  for (const [pubkey, profile] of Object.entries(metadata)) {
    if ((createdAt?.[pubkey] ?? 0) > 0) verified[pubkey] = profile;
    else hints[pubkey] = profile;
  }
  if (Object.keys(verified).length > 0) {
    cache.ingestVerifiedProfiles(verified, createdAt ?? {}, source, undefined, eventId);
  }
  if (Object.keys(hints).length > 0) cache.ingestProfileHints(hints, source);
}

export function ingestSocialGraph(
  cache: NostrEntityCache,
  graph: ResolvedSocialGraph,
): void {
  cache.ingestProfileInfos(graph.profiles, graph.tier);
}

export function ingestProfiles(
  cache: NostrEntityCache,
  resolved: ResolvedProfiles,
): void {
  ingestByEvidence(cache, resolved.profiles, resolved.createdAt, resolved.eventId, resolved.tier);
}

export function ingestProfileStats(
  cache: NostrEntityCache,
  resolved: ResolvedProfileStats,
): void {
  if (resolved.metadata) {
    ingestByEvidence(
      cache,
      { [resolved.pubkey]: resolved.metadata },
      { [resolved.pubkey]: resolved.metadataCreatedAt },
      { [resolved.pubkey]: resolved.metadataEventId },
      resolved.tier,
    );
  }
  cache.ingestProfileStats({
    pubkey: resolved.pubkey,
    metadata: resolved.metadata,
    metadataCreatedAt: resolved.metadataCreatedAt,
    metadataEventId: resolved.metadataEventId,
    followersCount: resolved.followersCount,
    followingCount: resolved.followingCount,
    noteCount: resolved.noteCount,
    joinedAtSec: resolved.joinedAtSec,
    score: resolved.score,
    rank: resolved.rank,
    vertexFetchedAt: resolved.vertexFetchedAt,
    operatesMints: resolved.operatesMints,
    operatesAiProviders: resolved.operatesAiProviders,
  });
}

/**
 * Search hits carry the same header figures a profile page shows — rank,
 * score, follower and following counts — plus whatever kind-0 fields nagg had.
 * Write them through so the figures survive the search: before this, a score
 * shown in the results list was gone the moment the row was tapped.
 *
 * A `null` figure is "the tier could not measure it" and is NOT written; the
 * field-level merge then keeps whatever another source already knew.
 */
export function ingestSearchHits(
  cache: NostrEntityCache,
  hits: readonly ProfileSearchHit[],
  source: CacheSource,
): void {
  const seeds: Record<string, ProfileSearchHit["metadata"]> = {};
  const events: Record<string, ProfileSearchHit["metadata"]> = {};
  const createdAt: Record<string, number> = {};
  const eventId: Record<string, string> = {};
  for (const hit of hits) {
    if (hit.metadataCreatedAt !== undefined && hit.metadataCreatedAt > 0) {
      // A verified event is ingested even when it is empty: an empty profile
      // removes what an older event said, the Lightning address included.
      events[hit.pubkey] = hit.metadata;
      createdAt[hit.pubkey] = hit.metadataCreatedAt;
      if (hit.metadataEventId !== undefined) eventId[hit.pubkey] = hit.metadataEventId;
    } else if (Object.keys(hit.metadata).length > 0) {
      seeds[hit.pubkey] = hit.metadata;
    }
    const stats = {
      pubkey: hit.pubkey,
      followersCount: numberOrUndefined(hit.followers),
      followingCount: numberOrUndefined(hit.follows),
      score: numberOrUndefined(hit.score),
      rank: numberOrUndefined(hit.rank),
      vertexFetchedAt: numberOrUndefined(hit.vertexFetchedAt),
      operatesMints: hit.operatesMints,
      operatesAiProviders: hit.operatesAiProviders,
    };
    if (
      stats.followersCount === undefined &&
      stats.followingCount === undefined &&
      stats.score === undefined &&
      stats.rank === undefined &&
      stats.operatesMints === undefined &&
      stats.operatesAiProviders === undefined
    ) {
      continue;
    }
    cache.ingestProfileStats(stats);
  }
  if (Object.keys(events).length > 0) {
    // The tier returned the kind-0 itself and verified it (Primal, relays):
    // cached whole, at its event time. But it is NOT stamped as fetched. A
    // search index answers with the copy it happens to hold, which can be
    // older than the person's current profile, and a record counted as fresh
    // is not asked for again for a day. Left unstamped, the result rows ask
    // every source for these people once, in one batched request.
    const neverFetched = Object.fromEntries(Object.keys(events).map((pubkey) => [pubkey, 0]));
    cache.ingestVerifiedProfiles(events, createdAt, source, neverFetched, eventId);
  }
  if (Object.keys(seeds).length > 0) {
    // An index entry with no verified event behind it: a display hint. It
    // carries no payment address and never changes a verified record.
    cache.ingestProfileHints(seeds, source);
  }
}

/**
 * nagg's `identities` map, from whichever route carried it (profile, search,
 * discovery, reviews, mint info, the AI provider directory): each entry's
 * figures go to the profile stats and its kind-0 fields go in as a display
 * hint (name, picture; never a payment address). One writer for every route, so the six shapes
 * those routes used to spell an operator in collapse into one cache entry.
 */
export function ingestIdentities(
  cache: NostrEntityCache,
  identities: Readonly<Record<string, NaggIdentity>>,
  source: CacheSource,
): void {
  const metadata: Record<string, ProfileMetadata> = {};
  for (const [key, identity] of Object.entries(identities)) {
    const pubkey = identity.pubkey || key;
    cache.ingestProfileStats({
      pubkey,
      followersCount: numberOrUndefined(identity.reach.followers),
      followingCount: numberOrUndefined(identity.reach.follows),
      score: numberOrUndefined(identity.vertex.score),
      rank: numberOrUndefined(identity.vertex.rank),
      vertexFetchedAt: numberOrUndefined(identity.vertex.fetchedAt),
      joinedAtSec: numberOrUndefined(identity.firstEventAt),
      operatesMints: identity.operates.mints,
      operatesAiProviders: identity.operates.aiProviders,
    });
    const profile = identity.profile;
    if (profile && Object.keys(profile).length > 0) {
      metadata[pubkey] = {
        ...(profile.name ? { name: profile.name } : {}),
        ...(profile.displayName ? { displayName: profile.displayName } : {}),
        ...(profile.picture ? { picture: profile.picture } : {}),
        ...(profile.banner ? { banner: profile.banner } : {}),
        ...(profile.about ? { about: profile.about } : {}),
        ...(profile.nip05 ? { nip05: profile.nip05 } : {}),
        ...(profile.website ? { website: profile.website } : {}),
        ...(profile.lud16 ? { lud16: profile.lud16 } : {}),
        ...(profile.lud06 ? { lud06: profile.lud06 } : {}),
      };
    }
  }
  if (Object.keys(metadata).length > 0) {
    // No verified kind-0 travels with it: a display hint. The cache drops the
    // payment and identity fields.
    cache.ingestProfileHints(metadata, source);
  }
}

function numberOrUndefined(
  value: number | null | undefined,
): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}
