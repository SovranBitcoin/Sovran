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

/**
 * The kind-0 text fields Sovran reads, with the longest value kept for each;
 * a longer one reads as absent. One table for the nagg and relay paths.
 */
const PROFILE_TEXT_MAX = {
  name: 256,
  displayName: 256,
  picture: 2048,
  banner: 2048,
  nip05: 256,
  lud16: 256,
  /** Legacy LNURL-pay (`lnurl1…`) payment target; `lud16` wins when both are set. */
  lud06: 2048,
  website: 2048,
  about: 4096,
} as const;

const profileText = (max: number) =>
  z.string().max(max).optional().catch(undefined);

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
 * has no `firstEventAt`) still parses, a profile field that is null, the
 * wrong type or over its ceiling reads as absent, and a field nagg adds later
 * is dropped rather than carried uncapped.
 */

export const NaggIdentitySchema = z.object({
  pubkey: NostrHexId,
  npub: z.string().max(128).nullish(),
  profile: z
    .object({
      name: profileText(PROFILE_TEXT_MAX.name),
      displayName: profileText(PROFILE_TEXT_MAX.displayName),
      picture: profileText(PROFILE_TEXT_MAX.picture),
      banner: profileText(PROFILE_TEXT_MAX.banner),
      about: profileText(PROFILE_TEXT_MAX.about),
      nip05: profileText(PROFILE_TEXT_MAX.nip05),
      nip05Valid: z.boolean().optional().catch(undefined),
      website: profileText(PROFILE_TEXT_MAX.website),
      lud16: profileText(PROFILE_TEXT_MAX.lud16),
      lud06: profileText(PROFILE_TEXT_MAX.lud06),
    })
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
});

/**
 * Keyed by hex pubkey. One malformed entry (a bad key, an oversized field)
 * is dropped rather than failing the whole response — a route's payload must
 * not disappear because one operator's profile is odd. Capped at 512 entries;
 * no route names more pubkeys than that.
 */
export const NaggIdentitiesSchema = z
  .record(z.string(), NaggIdentitySchema.optional().catch(undefined))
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

export type ProfileMetadata = {
  -readonly [K in keyof typeof PROFILE_TEXT_MAX]?: string;
};

/**
 * Parse a kind-0 event's `content` JSON into ProfileMetadata. Tolerant: unknown
 * fields ignored, a field over its `PROFILE_TEXT_MAX` ceiling read as absent,
 * `display_name`/`displayName` both accepted, null on bad JSON.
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
  const str = (v: unknown, key: keyof ProfileMetadata): string | undefined =>
    typeof v === "string" && v && v.length <= PROFILE_TEXT_MAX[key]
      ? v
      : undefined;
  const metadata: ProfileMetadata = {
    name: str(o.name, "name"),
    displayName:
      str(o.display_name, "displayName") ?? str(o.displayName, "displayName"),
    picture: str(o.picture, "picture"),
    banner: str(o.banner, "banner"),
    nip05: str(o.nip05, "nip05"),
    lud16: str(o.lud16, "lud16"),
    lud06: str(o.lud06, "lud06"),
    website: str(o.website, "website"),
    about: str(o.about, "about"),
  };
  // Drop a profile that carried nothing useful.
  return Object.values(metadata).some((v) => v !== undefined) ? metadata : null;
}
