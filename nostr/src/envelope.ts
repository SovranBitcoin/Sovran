import { z } from "zod";
import { NostrHexId } from "./schemas";
import type { NaggFeedEvent } from "./map/feed";

/** A number nagg could not establish is `null`, never 0 — kept as null here. */
const nullableNumber = z
  .number()
  .nullish()
  .transform((v): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null,
  );

/** Mint / provider URL lists; a real operator runs a handful, so 64 is generous. */
const stringList = z
  .array(z.string().max(512))
  .max(64)
  .nullish()
  .transform((v): string[] => v ?? []);

/**
 * One pubkey's identity group, as every nagg route that names a pubkey now
 * carries it under `identities[<hex>]`: the kind-0 fields it knows, the
 * operator's reach and Vertex figures, and what the pubkey operates. This is
 * the wire shape behind the entity cache's profile stats — a figure seen on
 * ANY route is the figure every surface shows.
 *
 * Tolerant per field: a route that omits a block (a mint-only deployment
 * has no `firstEventAt`) still parses, and a field nagg adds later passes.
 */

export const NaggIdentitySchema = z
  .object({
    pubkey: NostrHexId,
    npub: z.string().max(128).nullish(),
    profile: z
      .object({
        name: z.string().max(256).optional(),
        displayName: z.string().max(256).optional(),
        picture: z.string().max(2048).optional(),
        banner: z.string().max(2048).optional(),
        about: z.string().max(4096).optional(),
        nip05: z.string().max(256).optional(),
        nip05Valid: z.boolean().optional(),
        website: z.string().max(2048).optional(),
        lud16: z.string().max(256).optional(),
        lud06: z.string().max(2048).optional(),
      })
      .passthrough()
      .nullish(),
    reach: z
      .object({
        followers: nullableNumber,
        follows: nullableNumber,
        source: z.enum(["graph", "vertex", "relays"]).nullish(),
      })
      .nullish()
      .transform((v) => v ?? { followers: null, follows: null, source: null }),
    vertex: z
      .object({
        rank: nullableNumber,
        score: nullableNumber,
        fetchedAt: nullableNumber,
      })
      .nullish()
      .transform((v) => v ?? { rank: null, score: null, fetchedAt: null }),
    operates: z
      .object({ mints: stringList, aiProviders: stringList })
      .nullish()
      .transform((v) => v ?? { mints: [], aiProviders: [] }),
    firstEventAt: nullableNumber,
  })
  .passthrough();

/**
 * Keyed by hex pubkey. One malformed entry (a bad key, an oversized field)
 * is dropped rather than failing the whole response — a route's payload must
 * not disappear because one operator's profile is odd. Capped at 512 entries;
 * no route names more pubkeys than that.
 */
export const NaggIdentitiesSchema = z
  .record(z.string().max(64), NaggIdentitySchema.optional().catch(undefined))
  .nullish()
  .transform((v): Record<string, NaggIdentity> => {
    const out: Record<string, NaggIdentity> = {};
    if (!v) return out;
    let n = 0;
    for (const [key, identity] of Object.entries(v)) {
      if (!identity || !NostrHexId.safeParse(key).success || n >= 512) continue;
      out[key] = identity;
      n += 1;
    }
    return out;
  });

export type NaggAggregates = Record<
  string,
  Record<string, Record<string, number>>
>;
export type NaggIdentity = z.infer<typeof NaggIdentitySchema>;

/** A direct Vertex answer (`directVertexToProfilesEnvelope`), as profile and search callers read it. */
export type NaggProfilesEnvelope = {
  order: string[];
  orderBy: "created_at" | "rank";
  events: NaggFeedEvent[];
  identities: Record<string, NaggIdentity>;
  /** Complete ranked pubkey list. */
  pubkeys: string[];
  /** Per-provider figures: `providers[pubkey].vertex.{rank,score,fetchedAt}`. */
  providers: Record<string, Record<string, Record<string, unknown>>>;
  aggregates: NaggAggregates;
  vertexFresh?: boolean | null;
};

// ---------------------------------------------------------------------------
// Aggregate rules — server rule names → the friendly fields the facade exposes
// ---------------------------------------------------------------------------

export const AGGREGATE_RULES = {
  /** Followers: distinct authors whose latest kind-3 p-tags the pubkey. */
  followers: { rule: "k3_p_latest", metric: "actors" },
  /** Following: p-tag count of the pubkey's own latest kind-3. */
  following: { rule: "k3_author_latest", metric: "sources" },
} as const;

export type AggregateRuleName = keyof typeof AGGREGATE_RULES;

/**
 * Raw accessor: the value of one rule metric for one target (event id or
 * pubkey), or `undefined` when the server omitted it (zero values are omitted).
 */
export function aggregateValue(
  aggregates: NaggAggregates,
  targetId: string,
  name: AggregateRuleName,
): number | undefined {
  const { rule, metric } = AGGREGATE_RULES[name];
  return aggregates[targetId]?.[rule]?.[metric];
}

// ---------------------------------------------------------------------------
// Profiles — kind-0 extraction
// ---------------------------------------------------------------------------

export type ProfileMetadata = {
  name?: string;
  displayName?: string;
  picture?: string;
  banner?: string;
  nip05?: string;
  lud16?: string;
  /** Legacy LNURL-pay (`lnurl1…`) payment target; `lud16` wins when both are set. */
  lud06?: string;
  website?: string;
  about?: string;
};

/**
 * Parse a kind-0 event's `content` JSON into ProfileMetadata. Tolerant: unknown
 * fields ignored, `display_name`/`displayName` both accepted, null on bad JSON.
 */
export function parseProfileMetadata(content: string): ProfileMetadata | null {
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch {
    return null;
  }
  if (typeof json !== "object" || json === null) return null;
  const o = json as Record<string, unknown>;
  const str = (v: unknown): string | undefined =>
    typeof v === "string" && v ? v : undefined;
  const metadata: ProfileMetadata = {
    name: str(o.name),
    displayName: str(o.display_name) ?? str(o.displayName),
    picture: str(o.picture),
    banner: str(o.banner),
    nip05: str(o.nip05),
    lud16: str(o.lud16),
    lud06: str(o.lud06),
    website: str(o.website),
    about: str(o.about),
  };
  // Drop a profile that carried nothing useful.
  return Object.values(metadata).some((v) => v !== undefined) ? metadata : null;
}
