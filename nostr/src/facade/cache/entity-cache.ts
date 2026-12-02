import type { NostrTier } from "@sovranbitcoin/schemas";
import type { NaggProfileInfo } from "../../map/feed";
import type { ProfileMetadata } from "../profiles";
import type { ProfileStats } from "../profile-stats";
import {
  createNormalizingStore,
  fieldLevelMerge,
  type Merge,
  type NormalizingStore,
} from "./store";
import { createPendingSet, type PendingSet } from "./pending";
import { MAX_FUTURE_SKEW_SEC } from "../verify";
import { stampSupersedes } from "../../replaceable";

// ---------------------------------------------------------------------------
// Source ranking — when the SAME datum arrives from more than one transport,
// the higher-ranked source wins a field conflict (nagg > primal > relay). This
// applies to PROFILE fields and METRICS. `'cache'` is rank 0 — a cache-served read never
// outranks a real network source.
// ---------------------------------------------------------------------------

/** Which transport a cached datum came from. */
export type CacheSource = NostrTier;

const TIER_RANK: Record<string, number> = {
  nagg: 3,
  primal: 2,
  relay: 1,
  cache: 0,
};

/** Rank of a source; an unknown/absent source ranks lowest (0). */
export function sourceRank(source: CacheSource | undefined): number {
  return source ? (TIER_RANK[source] ?? 0) : 0;
}

// ---------------------------------------------------------------------------
// NostrEntityCache — the facade's shared, additive, in-memory entity store
//
// Every tier writes the entities it resolves (profiles, aggregate stats) into
// this one cache at ingest; every surface reads from it FIRST. So a profile
// loaded for search instantly renders a profile page, and stats stop snapping
// mid-session.
//
// BOUNDARY: this cache holds only NETWORK-FETCHED entities that any viewer would
// see. The viewer's OWN action state (which notes *I* liked/reposted) is NOT
// here — it stays authoritative in the app's nostrSocialStore/ownContentStore
// (ADR-0002) and is overlaid onto these entities at the call site. One owner each.
//
// PROFILE-SCOPED: the cache is per-active-profile. Switching identity must
// `clear()` it so one account never renders another's cached data.
// ---------------------------------------------------------------------------

/**
 * A profile, merged across sources. It is one of two things:
 *
 * - `verified`: the fields of a kind-0 whose id, signature and author were
 *   checked. `seenAt` is that event's `created_at`. This is the only kind of
 *   record that can carry `lud16`, `lud06` or `nip05`.
 * - a hint (`seenAt: 0`): display fields from somewhere that did not hand over
 *   a checked event (an index row, a saved copy from before records were
 *   marked, the account's own cached name). Shown until a verified event
 *   arrives; never a payment destination.
 */
export type CachedProfile = ProfileMetadata & {
  pubkey: string;
  /** Verified kind-0 `created_at` in unix seconds; 0 for a hint. */
  seenAt: number;
  /** The fields are those of a kind-0 whose id, signature and author were checked. */
  verified?: true;
  /**
   * Id of that kind-0, to break a tie between two events of one second
   * (NIP-01: the lowest id stands). Absent only on a record restored from an
   * entry saved before the id was kept.
   */
  eventId?: string;
  /** Epoch milliseconds of the latest settled metadata answer; seeds omit it. */
  fetchedAt?: number;
  /** Source rank (nagg>primal>relay): decides a conflict between two hints. Verified events are ordered by NIP-01 alone. */
  srcRank: number;
};

/**
 * A profile-header aggregate keyed by pubkey: counts, joined date, Vertex
 * reputation and what the pubkey operates. This is the ONE owner of "how
 * reputable / how followed is this person" — search hits, discovery rows, the
 * AI provider directory and the REST profile all write here, so a figure seen
 * on one surface is the figure every other surface shows.
 */
export type CachedProfileStats = ProfileStats;

/** A profile fetch that found nothing, and when to ask again. Memory only. */
export type ProfileMiss = {
  /** Epoch milliseconds before which the profile is not asked for again. */
  missUntil: number;
  /** Consecutive fetches in which every source answered and none had it. */
  misses: number;
  /**
   * Set to `missUntil` when that time passed. It changes nothing about the
   * miss; it exists so that the record changes, which is what tells a row
   * watching this key to look again.
   */
  wokenAt?: number;
};

/** Every source answered and none had the profile: 1 min, then 10 min, then 1 h. */
const MISS_BACKOFF_MS = [60_000, 600_000, 3_600_000] as const;
/** No source answered at all (offline, every tier down): ask again soon, and do not escalate. */
const FAILED_FETCH_RETRY_MS = 30_000;
/** A re-answer that changes nothing moves `fetchedAt` only in steps this big, so the record keeps its identity. */
const FETCHED_AT_GRANULARITY_MS = 5 * 60_000;

const DEFAULT_LIMITS = {
  profiles: 5000,
  profileStats: 2000,
} as const;

export type EntityCacheLimits = Partial<typeof DEFAULT_LIMITS>;

const PROFILE_BOOKKEEPING = new Set(['pubkey', 'seenAt', 'srcRank', 'fetchedAt', 'verified', 'eventId']);
/**
 * Fields that say where money goes or who someone is. Only a verified kind-0
 * may set them: an index row or a saved copy of unknown origin cannot.
 */
const VERIFIED_ONLY_FIELDS = ['lud16', 'lud06', 'nip05'] as const;

/** A caller's metadata with every bookkeeping field removed, whatever object it handed in. */
function profileFieldsOf(metadata: ProfileMetadata): ProfileMetadata {
  const fields: { [key: string]: unknown } = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (!PROFILE_BOOKKEEPING.has(key)) fields[key] = value;
  }
  return fields as ProfileMetadata;
}

function laterFetchedAt(existing: number | undefined, incoming: number | undefined): number | undefined {
  if (incoming === undefined) return existing;
  if (existing === undefined) return incoming;
  return incoming - existing >= FETCHED_AT_GRANULARITY_MS ? incoming : existing;
}

/**
 * Profile merge. A kind-0 is replaceable, so among verified events the one
 * that stands under NIP-01 wins the WHOLE value, and nothing else may add to
 * it: the newest `created_at`, and of two made in the same second the one
 * with the lowest id, whichever arrived first and whichever source sent it.
 *
 * - Verified over anything it supersedes, or over a hint: replaces every
 *   field; one it does not carry is ABSENT. That is what stops Send paying a
 *   Lightning address the person took down, and what heals a record a forged
 *   or stale source wrote.
 * - The same event again (two sources agreeing is the ordinary case): what is
 *   held stays; only the fetch time moves.
 * - A record restored without an id (saved before ids were kept): no event of
 *   that second replaces it; a strictly newer one does.
 * - Superseded verified event: ignored. It may not fill a blank: that blank
 *   is a removal.
 * - Hint onto a verified record: ignored, for the same reason.
 * - Hint onto a hint: fills blanks; a higher-ranked hint wins a conflict.
 */
const mergeProfile: Merge<CachedProfile> = (existing, patch) => {
  if (!existing) return fieldLevelMerge(undefined, patch);
  const incomingAt = patch.seenAt ?? 0;
  const incomingRank = patch.srcRank ?? 0;
  const fetchedAt = laterFetchedAt(existing.fetchedAt, patch.fetchedAt);

  const replaces =
    patch.verified === true &&
    stampSupersedes(
      { createdAt: incomingAt, id: patch.eventId },
      { createdAt: existing.seenAt, id: existing.eventId },
    );
  if (replaces) {
    const replaced: CachedProfile = {
      pubkey: existing.pubkey,
      seenAt: incomingAt,
      srcRank: incomingRank,
      verified: true,
      ...(patch.eventId !== undefined ? { eventId: patch.eventId } : {}),
    };
    for (const key in patch) {
      if (PROFILE_BOOKKEEPING.has(key)) continue;
      const value = patch[key as keyof CachedProfile];
      if (value !== undefined) replaced[key as keyof CachedProfile] = value as never;
    }
    if (fetchedAt !== undefined) replaced.fetchedAt = fetchedAt;
    return replaced;
  }

  const base: CachedProfile = { ...existing };
  if (fetchedAt !== undefined) base.fetchedAt = fetchedAt;
  // A superseded (or the same) verified event, or a hint over a verified record.
  if (patch.verified === true || existing.verified === true) return base;

  const incomingWins = incomingRank >= existing.srcRank;
  if (incomingWins) base.srcRank = incomingRank;
  for (const key in patch) {
    if (PROFILE_BOOKKEEPING.has(key)) continue;
    const value = patch[key as keyof CachedProfile];
    if (value === undefined) continue;
    if (incomingWins || base[key as keyof CachedProfile] === undefined) {
      base[key as keyof CachedProfile] = value as never;
    }
  }
  return base;
};

export interface NostrEntityCache {
  /** Stores exposed for granular subscription by a binding. Prefer the helpers below for writes. */
  readonly profiles: NormalizingStore<CachedProfile>;
  readonly profileStats: NormalizingStore<CachedProfileStats>;
  /** Which profile pubkeys have a fetch in flight (loading vs absent, for bindings). */
  readonly pendingProfiles: PendingSet;
  /** First metadata fetch settlement, including misses (memory-only). */
  readonly settledProfiles: NormalizingStore<{ settledAt: number }>;
  /** Profiles a fetch did not find, with when to ask again (memory-only). */
  readonly profileMisses: NormalizingStore<ProfileMiss>;

  /** Seed minimal name+picture (feed/notification profiles) as a hint, tagged by source. */
  ingestProfileInfos(
    infos: Record<string, NaggProfileInfo>,
    source: CacheSource,
  ): void;
  /**
   * Ingest the metadata of kind-0 events the CALLER HAS VERIFIED: id recomputed,
   * signature checked, author the one asked for (`EventVerifier.authentic`).
   * `createdAt` is each event's `created_at` (unix seconds); an entry without
   * one, or dated more than `MAX_FUTURE_SKEW_SEC` ahead, is dropped.
   * `fetchedAt` (epoch ms) restores when an entry was fetched; absent means
   * now. `eventId` is each event's id, which settles a tie between two events
   * of one second. This is the ONLY writer of the `verified` mark: no hint
   * path can set it.
   */
  ingestVerifiedProfiles(
    metadata: Record<string, ProfileMetadata>,
    createdAt: Readonly<Record<string, number | undefined>>,
    source: CacheSource,
    fetchedAt?: Readonly<Record<string, number | undefined>>,
    eventId?: Readonly<Record<string, string | undefined>>,
  ): void;
  /**
   * Ingest display hints: profile fields from anything that is not a verified
   * event. `lud16`, `lud06` and `nip05` are dropped, a hint never changes a
   * verified record, and it is not stamped as fetched, so the real kind-0 is
   * still asked for.
   */
  ingestProfileHints(metadata: Record<string, ProfileMetadata>, source: CacheSource): void;
  /**
   * A settled fetch did not return these pubkeys. `answered`: a source replied
   * and none had them (1 min → 10 min → 1 h). `failed`: no source replied (30 s).
   */
  recordProfileMisses(pubkeys: readonly string[], outcome: 'answered' | 'failed', now?: number): void;
  /** A fetch returned these pubkeys: forget any miss. */
  clearProfileMisses(pubkeys: readonly string[]): void;
  /** True while a recorded miss says not to ask for this profile again yet. */
  isProfileMissed(pubkey: string, now?: number): boolean;
  ingestProfileStats(stats: CachedProfileStats): void;

  getProfile(pubkey: string): CachedProfile | undefined;
  /** Split requested pubkeys into the ones we already hold vs the ones to fetch. */
  readProfiles(pubkeys: readonly string[]): {
    profiles: Record<string, CachedProfile>;
    missing: string[];
  };
  getProfileStats(pubkey: string): CachedProfileStats | undefined;

  /** Drop everything — call on profile switch to prevent cross-profile bleed. */
  clear(): void;
  /** `clear()` for a cache being thrown away: a read still in flight can no longer arm its miss timer. */
  dispose(): void;
}

export function createNostrEntityCache(
  limits: EntityCacheLimits = {},
): NostrEntityCache {
  const profiles = createNormalizingStore<CachedProfile>({
    name: 'profiles',
    maxEntries: limits.profiles ?? DEFAULT_LIMITS.profiles,
    merge: mergeProfile,
  });
  const profileStats = createNormalizingStore<CachedProfileStats>({
    name: 'profileStats',
    maxEntries: limits.profileStats ?? DEFAULT_LIMITS.profileStats,
  });

  const settledProfiles = createNormalizingStore<{ settledAt: number }>({
    name: 'settledProfiles',
    maxEntries: limits.profiles ?? DEFAULT_LIMITS.profiles,
  });
  const profileMisses = createNormalizingStore<ProfileMiss>({
    name: 'profileMisses',
    maxEntries: limits.profiles ?? DEFAULT_LIMITS.profiles,
  });
  // One timer for every miss. A row on screen reads "is it still missed?" from
  // the clock and looks again only when its record changes; when a miss runs
  // out nothing changes by itself, so the row would stay blank until it
  // remounted. The timer marks each miss as it expires, which notifies the
  // row watching it, and the row asks for the profile again.
  const missExpiries = new Map<string, number>();
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeAt = Infinity;
  let disposed = false;
  const armWake = () => {
    if (disposed) return;
    let earliest = Infinity;
    for (const until of missExpiries.values()) earliest = Math.min(earliest, until);
    if (earliest === wakeAt && wakeTimer) return;
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = null;
    wakeAt = earliest;
    if (!Number.isFinite(earliest)) return;
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      wakeAt = Infinity;
      const now = Date.now();
      for (const [pubkey, until] of [...missExpiries]) {
        if (until > now) continue;
        missExpiries.delete(pubkey);
        const miss = profileMisses.peek(pubkey);
        if (miss && miss.missUntil === until) profileMisses.set(pubkey, { wokenAt: until });
      }
      armWake();
    }, Math.max(0, earliest - Date.now()));
  };

  const pending = createPendingSet();
  const pendingProfiles: PendingSet = {
    ...pending,
    end(keys) {
      for (const key of keys) {
        if (pending.has(key) && !settledProfiles.has(key)) {
          settledProfiles.set(key, { settledAt: Date.now() });
        }
      }
      pending.end(keys);
    },
  };

  const clear = () => {
    profiles.clear();
    settledProfiles.clear();
    profileMisses.clear();
    missExpiries.clear();
    armWake();
    profileStats.clear();
  };

  return {
    profiles,
    profileStats,
    pendingProfiles,
    settledProfiles,
    profileMisses,

    ingestProfileInfos(infos, source) {
      const srcRank = sourceRank(source);
      profiles.setMany(
        Object.entries(infos).map(([pubkey, info]) => [
          pubkey,
          {
            pubkey,
            name: info.name,
            picture: info.picture,
            seenAt: 0,
            srcRank,
          },
        ]),
      );
    },
    ingestVerifiedProfiles(metadata, createdAt, source, fetchedAt, eventIds) {
      const srcRank = sourceRank(source);
      const now = Date.now();
      const latest = Math.floor(now / 1000) + MAX_FUTURE_SKEW_SEC;
      const entries: [string, Partial<CachedProfile>][] = [];
      for (const [pubkey, m] of Object.entries(metadata)) {
        const at = createdAt[pubkey];
        // No event time means no event; a future one would win every merge to come.
        if (typeof at !== 'number' || !(at > 0) || at > latest) continue;
        const given = fetchedAt?.[pubkey];
        const stamp = given !== undefined ? (given > 0 ? given : undefined) : now;
        const eventId = eventIds?.[pubkey];
        entries.push([
          pubkey,
          {
            // Only profile fields: a caller's object cannot carry the mark in.
            ...profileFieldsOf(m),
            pubkey,
            seenAt: at,
            srcRank,
            verified: true,
            ...(eventId !== undefined ? { eventId } : {}),
            ...(stamp !== undefined ? { fetchedAt: stamp } : {}),
          },
        ]);
      }
      profiles.setMany(entries);
    },
    ingestProfileHints(metadata, source) {
      const srcRank = sourceRank(source);
      profiles.setMany(
        Object.entries(metadata).map(([pubkey, m]) => {
          // Only profile fields, so nothing handed in can set `verified`,
          // an event id or a fetch time on a hint.
          const hint: Partial<CachedProfile> = { ...profileFieldsOf(m), pubkey, seenAt: 0, srcRank };
          for (const field of VERIFIED_ONLY_FIELDS) delete hint[field];
          return [pubkey, hint];
        }),
      );
    },
    clearProfileMisses(pubkeys) {
      for (const pubkey of pubkeys) {
        profileMisses.delete(pubkey);
        missExpiries.delete(pubkey);
      }
      armWake();
    },
    recordProfileMisses(pubkeys, outcome, now = Date.now()) {
      for (const pubkey of pubkeys) {
        const misses = profileMisses.peek(pubkey)?.misses ?? 0;
        const step =
          outcome === 'failed'
            ? FAILED_FETCH_RETRY_MS
            : MISS_BACKOFF_MS[Math.min(misses, MISS_BACKOFF_MS.length - 1)]!;
        const missUntil = now + step;
        profileMisses.set(pubkey, {
          missUntil,
          misses: outcome === 'failed' ? misses : misses + 1,
        });
        missExpiries.set(pubkey, missUntil);
      }
      armWake();
    },
    isProfileMissed(pubkey, now = Date.now()) {
      const miss = profileMisses.peek(pubkey);
      return !!miss && miss.missUntil > now;
    },
    ingestProfileStats(stats) {
      profileStats.set(stats.pubkey, stats);
    },

    getProfile(pubkey) {
      return profiles.get(pubkey);
    },
    readProfiles(pubkeys) {
      const out: Record<string, CachedProfile> = {};
      const missing: string[] = [];
      for (const pubkey of pubkeys) {
        const hit = profiles.get(pubkey);
        if (hit) out[pubkey] = hit;
        else missing.push(pubkey);
      }
      return { profiles: out, missing };
    },
    getProfileStats(pubkey) {
      return profileStats.get(pubkey);
    },

    clear,
    dispose() {
      clear();
      disposed = true;
    },
  };
}
