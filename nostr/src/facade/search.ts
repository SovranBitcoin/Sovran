import type { SignedVertexRequest } from './vertex-request';
import type { NostrTier } from '@sovranbitcoin/schemas';
import { aggregateValue, type NaggProfilesEnvelope } from '../envelope';
import type { RequestControls } from '../timeout';
import type { ReadProvenance } from '../tiers';
import { kind0Fields, type ProfileMetadata } from './profiles';
import { stampSupersedes } from '../replaceable';

// ---------------------------------------------------------------------------
// Search surface — profile (kind-0) full-text search.
//
// nagg owns the gold path: its `/nostr/search` app-view is Vertex-pagerank
// ranked, so the nagg tier carries `rank`/`score`/follower counts. The raw-relay
// floor is NIP-50 (`{ kinds:[0], search }`): functional where a relay advertises
// NIP-50, empty where it doesn't — the honest, unranked fallback. Primal exposes
// a user-search verb too, but its exact name isn't pinned yet, so the Primal tier
// declares search unsupported for now (it simply skips the surface).
//
// Note/content search is intentionally NOT here: nagg serves it only over
// GraphQL (the facade nagg tier is REST), and the app has no content-search
// surface to consume it. Add it when both exist.
// ---------------------------------------------------------------------------

export type ProfileSearchHit = {
  pubkey: string;
  /** Present from nagg; the relay floor leaves it for the caller to derive. */
  npub?: string;
  metadata: ProfileMetadata;
  /**
   * `created_at` (unix seconds) of the kind-0 `metadata` was parsed from.
   * Present only when the tier returned the event itself AND verified it
   * (Primal, relays): the hit is then a real profile answer. Without it the
   * hit is a display hint and its `lud16` is never a payment destination.
   */
  metadataCreatedAt?: number;
  /** Id of that kind-0: breaks a tie between two events of one second (NIP-01, lowest id). */
  metadataEventId?: string;
  /** Vertex / app-view ranking; null on the relay floor (no global rank). */
  vertexFetchedAt?: number | null;
  vertexFresh?: boolean | null;
  rank?: number | null;
  score?: number | null;
  followers?: number | null;
  follows?: number | null;
  /** What the pubkey operates, per nagg identities (absent on lower tiers). */
  operatesMints?: string[];
  operatesAiProviders?: string[];
};

export type SearchRequest = RequestControls & {
  signedVertexRequest?: SignedVertexRequest;
  query: string;
  limit?: number;
  refresh?: boolean;
  /**
   * Aggregate reads paint at the first-paint gate and keep merging: each later
   * tier's hits are APPENDED (never reordered) and delivered here. Also fires
   * once more at settle with `provenance.complete === true`.
   */
  onUpdate?: (resolved: ResolvedProfileSearch) => void;
};

export type ProfileSearchBundle = { hits: ProfileSearchHit[]; vertexFresh?: boolean | null };

export type ResolvedProfileSearch = ProfileSearchBundle & { tier: NostrTier; provenance?: ReadProvenance };

/**
 * The ranked hits of a direct Vertex answer: rank and score from `providers`,
 * counts from the aggregates. A count the answer does not carry is null
 * (unknown). It brings no kind-0 and no `npub`.
 */
export function searchHitsFromEnvelope(envelope: NaggProfilesEnvelope): ProfileSearchHit[] {
  return envelope.pubkeys.map((pubkey) => {
    const vertex = envelope.providers[pubkey]?.vertex;
    const figure = (value: unknown) => (typeof value === 'number' ? value : null);
    return {
      pubkey,
      metadata: {},
      vertexFetchedAt: figure(vertex?.fetchedAt),
      vertexFresh: envelope.vertexFresh,
      rank: figure(vertex?.rank),
      score: figure(vertex?.score),
      followers: aggregateValue(envelope.aggregates, pubkey, 'followers') ?? null,
      follows: aggregateValue(envelope.aggregates, pubkey, 'following') ?? null,
    };
  });
}

/**
 * The kind-0 that stands per author (NIP-01: newest, then lowest id) → unranked
 * hits. The events must already be verified.
 */
export function profileSearchHitsFromKind0(
  events: ReadonlyArray<{ id?: string; pubkey?: string; kind: number; content?: string; created_at?: number }>,
): ProfileSearchHit[] {
  const byPubkey: Record<string, ProfileSearchHit> = {};
  for (const event of events) {
    if (event.kind !== 0 || typeof event.pubkey !== 'string') continue;
    const at = typeof event.created_at === 'number' ? event.created_at : 0;
    const id = typeof event.id === 'string' ? event.id : undefined;
    const held = byPubkey[event.pubkey];
    if (
      held &&
      !stampSupersedes({ createdAt: at, id }, { createdAt: held.metadataCreatedAt ?? 0, id: held.metadataEventId })
    ) {
      continue;
    }
    // An empty profile stands like any other: skipping it would leave the
    // older event, and the address it carried, as the answer.
    const metadata = kind0Fields(event.content);
    if (!metadata) continue;
    byPubkey[event.pubkey] = {
      pubkey: event.pubkey,
      metadata,
      ...(at > 0 ? { metadataCreatedAt: at } : {}),
      ...(at > 0 && id !== undefined ? { metadataEventId: id } : {}),
    };
  }
  return Object.values(byPubkey);
}
