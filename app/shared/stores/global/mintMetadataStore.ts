/**
 * Unified per-mint metadata cache — the single owner of every cacheable mint
 * presentation field (identity / reviews-aggregate / audit / social).
 *
 * Consolidates four previously-separate stores (`mintInfoCache`,
 * `auditMintStore`, `mintProfileStore`, `kymMintStore`) that each cached a
 * slice of the same mint and were wired as independent colada injection
 * points. They are merged here, keyed by normalized mint URL, with a
 * **per-source timestamp** so each group keeps its own SWR cadence:
 *
 *   identity 24h · reviews 60m · audit 60m · social 30m
 *
 * Discipline (keeps this on the right side of `sovran-data/caching.md`, which
 * warns against a scattered "enrichment bag"): this is a single-writer
 * per-source FETCH cache. The only writers are `getCachedMintInfo`,
 * `getMintCatalog`, the discover seed (`upsertFromDiscover`) and the manager
 * attach below — screens read, they do not write ad-hoc derived fields.
 *
 * Raw `info` (NUT-06) and `auditData` blobs are retained verbatim because
 * rebalance routing builds its swap graph from `auditData.swaps` (and
 * `selectMintAudit` falls back to the blob for a mint nagg has no audit for),
 * and operator-pubkey extraction needs the full NUT-06 contact array. "Cache
 * the aggregate, not the rows" applies strictly to KYM review rows, which are
 * never persisted here — only their `averageScore` / `reviewCount`.
 *
 * Host-scoped (same mint serves the same metadata to everyone) → bare
 * `AsyncStorage`, matching the stores it replaces.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { Manager } from '@cashu/coco-core';
import type { GetInfoResponse } from '@cashu/cashu-ts';
import { z } from 'zod';
import { copyEntries, ownEntry, setOwnEntry, withOwnEntry } from '@/shared/lib/ownEntry';
import { dataResetGeneration } from '@/shared/lib/account/dataResetFence';
import { defineStore as create } from '@/shared/lib/persist/defineStore';
import { whenLoaded } from '@/shared/lib/persist/hydrationOutcome';
import { persist, subscribeWithSelector } from 'zustand/middleware';

import { auditGroupFromDiscover } from '@/features/mint/lib/auditInfo';
import { auditScoreFromOps } from '@/features/mint/lib/auditScore';
import type { LegacyMintAudit, MintMetadataEntry } from './mintMetadataTypes';
import type { DiscoverMint } from '@/shared/lib/apiClient';
import { evictLruOverCap } from '@/shared/lib/cache/evictLruOverCap';
import {
  AuditObservationsSchema,
  mergeAuditObservations,
  type AuditObservationUpdate,
} from '@/shared/lib/cashu/auditors/observation';
import { storeLog } from '@/shared/lib/logger';
import { persistConfig } from '@/shared/lib/persist/persistConfig';
import { normalizeMintUrlKey } from '@/shared/lib/url';
import { isAbortError } from 'wallet/safeFetch';

const MAX_ENTRIES = 200;

/** Freshness groups. Each stamps its own `*At` and revalidates independently. */
type MintMetaGroup = 'identity' | 'reviews' | 'audit' | 'social';

/** Per-group default staleness windows — preserve the four old stores' TTLs. */
const MINT_META_TTL_MIN: Record<MintMetaGroup, number> = {
  identity: 24 * 60,
  reviews: 60,
  audit: 60,
  social: 30,
};

const GROUP_STAMP: Record<MintMetaGroup, 'identityAt' | 'reviewsAt' | 'auditAt' | 'socialAt'> = {
  identity: 'identityAt',
  reviews: 'reviewsAt',
  audit: 'auditAt',
  social: 'socialAt',
};

interface MintMetadataState {
  byMintUrl: Record<string, MintMetadataEntry>;
  /** One-shot latch: legacy four-store import has run and old keys were removed. */
  legacyMigrated: boolean;

  getCached: (mintUrl: string) => MintMetadataEntry | undefined;
  mergeCached: (
    mintUrl: string,
    partial: Partial<MintMetadataEntry>,
    groups: MintMetaGroup[]
  ) => void;
  isStale: (
    mintUrl: string,
    group: MintMetaGroup,
    maxAgeMinutes?: number,
    nowMs?: number
  ) => boolean;

  // Thin group setters — 1:1 replacements for the old stores' `setCached`.
  setIdentity: (mintUrl: string, info: GetInfoResponse) => void;
  setAudit: (mintUrl: string, auditData: LegacyMintAudit, info?: GetInfoResponse) => void;
  setReviewsAggregate: (
    mintUrl: string,
    averageScore: number | null,
    reviewCount: number,
    favouriteCount?: number
  ) => void;
  setSocial: (
    mintUrl: string,
    /** Undefined when no source could count (kept from the previous entry). */
    followers: number | undefined,
    reputation: number | null,
    extra?: { operatorPubkey?: string; operatorNpub?: string; vertexRank?: number }
  ) => void;

  /**
   * Record a `/v1/info` verdict. A stamp older than the one held is ignored,
   * whoever made it, so a probe from this phone and a status from nagg's
   * sweep resolve by recency rather than by source.
   */
  setLiveness: (
    mintUrl: string,
    status: 'online' | 'offline',
    source: 'probe' | 'nagg',
    atMs?: number
  ) => void;

  /**
   * Record auditor readings for one mint, per source, newer winning. Leaves
   * every freshness stamp alone: a lazy per-mint read is not a discovery pass.
   */
  recordAuditObservations: (mintUrl: string, updates: readonly AuditObservationUpdate[]) => void;

  /** Bulk upsert from a nagg `/nostr/mint/discover` response. */
  upsertFromDiscover: (mints: DiscoverMint[]) => void;
  clear: () => void;
}

/** Longest mint name, icon URL and description kept from a mint's NUT-06 info. */
const MAX_DISPLAY_NAME = 256;
const MAX_ICON_URL = 2048;
const MAX_DESCRIPTION = 4096;

// Envelope-only validation: `info` / `auditData` are upstream wire shapes whose
// strict definition lives in cashu-ts / the auditor; treat them as `unknown` on
// rehydrate and let consumers re-fetch on a miss.
const PersistedMintMetadataEntry = z.looseObject({
  info: z.unknown().optional(),
  // Additive optional field (persist-safe): untrusted upstream wire shape,
  // envelope-only like `info`.
  nuts: z.record(z.string(), z.unknown()).optional(),
  // A value too long to read is read as absent for this mint: 0.1.3 saved a
  // mint's NUT-06 identity with no limit, and rejecting it would discard every
  // mint's metadata. New values are held to the limits by `identityFromInfo`.
  displayName: z.string().max(MAX_DISPLAY_NAME).optional().catch(undefined),
  iconUrl: z.string().max(MAX_ICON_URL).optional().catch(undefined),
  description: z.string().max(MAX_DESCRIPTION).optional().catch(undefined),
  supportedUnits: z.array(z.string().max(16)).max(64).optional(),
  identityAt: z.number().int().nonnegative().optional(),
  averageScore: z.number().nullable().optional(),
  reviewCount: z.number().int().nonnegative().optional(),
  favouriteCount: z.number().int().nonnegative().optional(),
  reviewsAt: z.number().int().nonnegative().optional(),
  auditData: z.unknown().optional(),
  auditScore: z.number().nullable().optional(),
  auditState: z.string().max(32).optional(),
  nMints: z.number().int().optional(),
  nMelts: z.number().int().optional(),
  nErrors: z.number().int().optional(),
  auditAt: z.number().int().nonnegative().optional(),
  uptime24h: z.number().optional().catch(undefined),
  avgLatencyMs: z.number().optional().catch(undefined),
  auditSource: z.enum(['ucash', '8333']).optional().catch(undefined),
  auditUpdatedAt: z
    .union([z.number(), z.string().max(128)])
    .optional()
    .catch(undefined),
  contactFollowers: z.number().int().nonnegative().optional(),
  contactReputation: z.number().nullable().optional(),
  operatorPubkey: z.string().max(128).optional(),
  operatorNpub: z.string().max(128).optional(),
  vertexRank: z.number().optional(),
  socialAt: z.number().int().nonnegative().optional(),
  // liveness — additive, tolerant: a shape drift here costs the field, never the store.
  liveness: z.enum(['online', 'offline']).optional().catch(undefined),
  livenessAt: z.number().int().nonnegative().optional().catch(undefined),
  livenessSource: z.enum(['probe', 'nagg']).optional().catch(undefined),
  // per-source auditor readings — additive, tolerant twice over: a reading that
  // does not parse costs that reading, and a map that does not parse costs the
  // field, never the mint's row (rebalance reads `auditData.swaps` beside it).
  auditObservations: AuditObservationsSchema.optional().catch(undefined),
});

const PersistedMintMetadataStore = z.object({
  byMintUrl: z.record(z.string().max(2048), PersistedMintMetadataEntry).default({}),
  legacyMigrated: z.boolean().default(false),
});

/** True when the entry is missing, the group was never stamped, or its stamp is older than the window. */
export function isMintMetaGroupStale(
  entry: MintMetadataEntry | undefined,
  group: MintMetaGroup,
  nowMs: number,
  maxAgeMinutes: number = MINT_META_TTL_MIN[group]
): boolean {
  const stampedAt = entry?.[GROUP_STAMP[group]];
  if (!entry || typeof stampedAt !== 'number') return true;
  return (nowMs - stampedAt) / (1000 * 60) > maxAgeMinutes;
}

/** Most-recent touch across all groups — drives LRU eviction. */
function lastTouched(entry: MintMetadataEntry): number {
  return Math.max(
    entry.identityAt ?? 0,
    entry.reviewsAt ?? 0,
    entry.auditAt ?? 0,
    entry.socialAt ?? 0
  );
}

function evictIfOverCap(byMintUrl: Record<string, MintMetadataEntry>): void {
  const trimmed = evictLruOverCap(byMintUrl, MAX_ENTRIES, lastTouched);
  if (trimmed) storeLog.debug('store.mint_metadata.evicted', trimmed);
}

/**
 * Identity convenience scalars projected from a raw NUT-06 blob, within the
 * limits the store reads: a long name or description is clipped, and an icon
 * URL over the limit is not saved, since a clipped URL points somewhere else.
 */
function identityFromInfo(info: GetInfoResponse): Partial<MintMetadataEntry> {
  const { name, icon_url: iconUrl, description } = info;
  return {
    info,
    ...(typeof name === 'string' && name ? { displayName: name.slice(0, MAX_DISPLAY_NAME) } : {}),
    ...(typeof iconUrl === 'string' && iconUrl && iconUrl.length <= MAX_ICON_URL
      ? { iconUrl }
      : {}),
    ...(typeof description === 'string' && description
      ? { description: description.slice(0, MAX_DESCRIPTION) }
      : {}),
  };
}

/** Audit scalars projected from a raw auditor response. */
function auditScalarsFrom(auditData: LegacyMintAudit): Partial<MintMetadataEntry> {
  const counts = {
    nMints: auditData.n_mints,
    nMelts: auditData.n_melts,
    nErrors: auditData.n_errors,
  };
  return {
    auditData,
    auditScore: auditScoreFromOps(counts).score,
    auditState: auditData.state,
    ...counts,
  };
}

export const useMintMetadataStore = create<MintMetadataState>({
  name: 'mint-metadata-store',
  scope: 'global',
})(
  subscribeWithSelector(
    persist(
      (set, get) => ({
        byMintUrl: {},
        legacyMigrated: false,

        getCached: (mintUrl) => ownEntry(get().byMintUrl, normalizeMintUrlKey(mintUrl)),

        mergeCached: (mintUrl, partial, groups) => {
          const key = normalizeMintUrlKey(mintUrl);
          const now = Date.now();
          const stamps: Partial<MintMetadataEntry> = {};
          for (const g of groups) stamps[GROUP_STAMP[g]] = now;
          set((state) => {
            const next = withOwnEntry(state.byMintUrl, key, {
              ...ownEntry(state.byMintUrl, key),
              ...partial,
              ...stamps,
            });
            evictIfOverCap(next);
            return { byMintUrl: next };
          });
        },

        isStale: (mintUrl, group, maxAgeMinutes, nowMs = Date.now()) =>
          isMintMetaGroupStale(
            ownEntry(get().byMintUrl, normalizeMintUrlKey(mintUrl)),
            group,
            nowMs,
            maxAgeMinutes
          ),

        setIdentity: (mintUrl, info) => {
          get().mergeCached(mintUrl, identityFromInfo(info), ['identity']);
        },

        setAudit: (mintUrl, auditData, info) => {
          const partial: Partial<MintMetadataEntry> = auditScalarsFrom(auditData);
          const groups: MintMetaGroup[] = ['audit'];
          if (info) {
            Object.assign(partial, identityFromInfo(info));
            groups.push('identity');
          }
          get().mergeCached(mintUrl, partial, groups);
        },

        setReviewsAggregate: (mintUrl, averageScore, reviewCount, favouriteCount) => {
          get().mergeCached(
            mintUrl,
            {
              averageScore,
              reviewCount,
              ...(favouriteCount !== undefined ? { favouriteCount } : {}),
            },
            ['reviews']
          );
        },

        setSocial: (mintUrl, followers, reputation, extra) => {
          // A `null` reputation is "looked, not measured": recorded as such
          // when nothing better is known, but — the same guard the discovery
          // path applies — never over a reputation already resolved.
          const resolved = get().getCached(mintUrl)?.contactReputation;
          const keepResolved = reputation === null && typeof resolved === 'number';
          get().mergeCached(
            mintUrl,
            {
              ...(followers !== undefined ? { contactFollowers: followers } : {}),
              ...(keepResolved ? {} : { contactReputation: reputation }),
              ...(extra?.operatorPubkey ? { operatorPubkey: extra.operatorPubkey } : {}),
              ...(extra?.operatorNpub ? { operatorNpub: extra.operatorNpub } : {}),
              ...(extra?.vertexRank !== undefined ? { vertexRank: extra.vertexRank } : {}),
            },
            ['social']
          );
        },

        setLiveness: (mintUrl, status, source, atMs = Date.now()) => {
          const key = normalizeMintUrlKey(mintUrl);
          const held = ownEntry(get().byMintUrl, key)?.livenessAt;
          if (typeof held === 'number' && held > atMs) return;
          set((state) => ({
            byMintUrl: withOwnEntry(state.byMintUrl, key, {
              ...(ownEntry(state.byMintUrl, key) ?? {}),
              liveness: status,
              livenessAt: atMs,
              livenessSource: source,
            }),
          }));
        },

        recordAuditObservations: (mintUrl, updates) => {
          if (updates.length === 0) return;
          const key = normalizeMintUrlKey(mintUrl);
          if (!key) return;
          set((state) => {
            const prev = ownEntry(state.byMintUrl, key) ?? {};
            const next = withOwnEntry(state.byMintUrl, key, {
              ...prev,
              auditObservations: mergeAuditObservations(prev.auditObservations, updates),
            });
            evictIfOverCap(next);
            return { byMintUrl: next };
          });
        },

        upsertFromDiscover: (mints) => {
          const now = Date.now();
          set((state) => {
            const next = copyEntries(state.byMintUrl);
            for (const m of mints) {
              const key = normalizeMintUrlKey(m.mintUrl);
              const prev = ownEntry(next, key) ?? {};
              // nagg's own probe verdict, stamped with ITS check time so a
              // fresher local probe is never overwritten by an older sweep.
              const naggCheckedAt = m.checkedAt ? Date.parse(m.checkedAt) : Number.NaN;
              const naggAt = Number.isFinite(naggCheckedAt) ? naggCheckedAt : now;
              const livenessGroup =
                (m.status === 'online' || m.status === 'offline') &&
                !(typeof prev.livenessAt === 'number' && prev.livenessAt > naggAt)
                  ? { liveness: m.status, livenessAt: naggAt, livenessSource: 'nagg' as const }
                  : {};
              // Stamp a group's `*At` ONLY when this row actually carried that
              // group's data — otherwise `isStale` lies and a consumer skips a
              // needed refetch.
              const auditGroup = auditGroupFromDiscover(m);
              // A follower COUNT alone is not "social resolved": `resolveNostrProfile`
              // reads the `social` group to decide whether the operator-profile
              // fetch (which yields reputation) can be skipped. A discover row that
              // carries followers but no reputation/operator identity must leave
              // `social` stale so that fetch still runs — otherwise reputation
              // never resolves. Followers are still written below for display.
              const hasSocial =
                typeof m.vertexScore === 'number' ||
                m.operatorPubkey !== undefined ||
                m.operatorNpub !== undefined ||
                m.vertexRank !== undefined;
              setOwnEntry(next, key, {
                ...prev,
                // identity scalars + the nuts capability map — discover still
                // does NOT carry the full NUT-06 `info` blob, so do NOT stamp
                // `identityAt` (that would make `getCachedMintInfo` treat an
                // aging `info` as fresh for 24h). `nuts` is refreshed on every
                // discover pass regardless.
                ...(m.name ? { displayName: m.name } : {}),
                ...(m.iconUrl ? { iconUrl: m.iconUrl } : {}),
                ...(m.description ? { description: m.description } : {}),
                ...(m.supportedUnits ? { supportedUnits: m.supportedUnits } : {}),
                ...(m.nuts ? { nuts: m.nuts } : {}),
                // A scored aggregate refreshes stale reviews (F3); unknown is
                // not a reason to erase a score or suppress a needed read.
                ...(typeof m.averageScore === 'number' || m.reviewCount === 0
                  ? { averageScore: m.averageScore ?? null, reviewsAt: now }
                  : {}),
                ...(m.reviewCount !== undefined ? { reviewCount: m.reviewCount } : {}),
                ...(m.favouriteCount !== undefined ? { favouriteCount: m.favouriteCount } : {}),
                // audit — the whole group at once. Its `undefined` keys are
                // deliberate: they drop what the previous auditor's row left
                // behind (a mint moving from ucash to 8333 loses its latency).
                ...(auditGroup ? { ...auditGroup, auditAt: now } : {}),
                // social — guard reputation on a real number so a `null`
                // ("unknown") row can't clobber a previously-resolved reputation.
                ...(m.followers !== undefined ? { contactFollowers: m.followers } : {}),
                ...(typeof m.vertexScore === 'number' ? { contactReputation: m.vertexScore } : {}),
                ...(m.operatorPubkey ? { operatorPubkey: m.operatorPubkey } : {}),
                ...(m.operatorNpub ? { operatorNpub: m.operatorNpub } : {}),
                ...(m.vertexRank !== undefined ? { vertexRank: m.vertexRank } : {}),
                ...(hasSocial ? { socialAt: now } : {}),
                ...livenessGroup,
                ...(m.auditObservations
                  ? {
                      auditObservations: mergeAuditObservations(
                        prev.auditObservations,
                        m.auditObservations
                      ),
                    }
                  : {}),
              });
            }
            evictIfOverCap(next);
            return { byMintUrl: next };
          });
          storeLog.debug('store.mint_metadata.upsert_discover', { count: mints.length });
        },

        clear: () => {
          storeLog.info('store.mint_metadata.clear');
          set({ byMintUrl: {} });
        },
      }),
      persistConfig({
        name: 'mint-metadata-store',
        storage: AsyncStorage,
        schema: PersistedMintMetadataStore,
        logKey: 'mint_metadata',
        partialize: (state) => ({
          byMintUrl: state.byMintUrl,
          legacyMigrated: state.legacyMigrated,
        }),
        afterHydrate: (state, error) => {
          if (error || state?.legacyMigrated) return;
          void migrateLegacyMintCaches();
        },
      })
    )
  )
);

// ---------------------------------------------------------------------------
// Cached NUT-06 fetch (SWR) — re-homed verbatim from `mintInfoCache`. Reads the
// identity group, 24h window, dedupes concurrent fetches, writes via setIdentity.
// ---------------------------------------------------------------------------

const IDENTITY_STALE_TTL_MS = MINT_META_TTL_MIN.identity * 60 * 1000;

/** Module-level promise dedupe so concurrent miss/refresh fetches collapse to one HTTP. */
const inflight = new Map<string, Promise<GetInfoResponse>>();

/**
 * SWR fetch:
 *   - cached + fresh → resolve synchronously with the cached value
 *   - cached + stale → resolve with the cached value, kick off background refresh
 *   - miss          → await the fetcher, write through, resolve with the result
 *
 * `fetcher` receives the original `mintUrl` (not the normalized key) so coco's
 * own `normalizeMintUrl` runs unchanged inside `Manager.mint.getMintInfo`.
 */
export async function getCachedMintInfo(
  fetcher: (mintUrl: string) => Promise<GetInfoResponse>,
  mintUrl: string
): Promise<GetInfoResponse> {
  const key = normalizeMintUrlKey(mintUrl);
  const entry = ownEntry(useMintMetadataStore.getState().byMintUrl, key);
  const now = Date.now();
  // `info` rehydrates as `unknown`; anything that is not an object is a miss.
  const cachedInfo =
    typeof entry?.info === 'object' && entry.info !== null && !Array.isArray(entry.info)
      ? entry.info
      : undefined;
  const isFresh =
    !!cachedInfo &&
    typeof entry?.identityAt === 'number' &&
    now - entry.identityAt <= IDENTITY_STALE_TTL_MS;

  if (cachedInfo && isFresh) {
    storeLog.debug('store.mint_metadata.info.hit_fresh', {
      key,
      ageMs: now - (entry?.identityAt ?? 0),
    });
    return cachedInfo;
  }

  if (cachedInfo) {
    storeLog.info('store.mint_metadata.info.hit_stale', { key });
    refreshInBackground(fetcher, mintUrl);
    return cachedInfo;
  }

  storeLog.info('store.mint_metadata.info.miss', { key });
  return fetchAndCache(fetcher, mintUrl);
}

function fetchAndCache(
  fetcher: (mintUrl: string) => Promise<GetInfoResponse>,
  mintUrl: string
): Promise<GetInfoResponse> {
  const key = normalizeMintUrlKey(mintUrl);
  const existing = inflight.get(key);
  if (existing) return existing;

  // An answer landing before the store loaded, or after Delete All cleared
  // storage, would write over what is saved. The generation is compared in the
  // same step as the write, so Delete All cannot slip in between.
  const generation = dataResetGeneration();
  const storeLoaded = () => whenLoaded(useMintMetadataStore, { orFailed: true, timeoutMs: 10_000 });
  const p = (async () => {
    try {
      const info = await fetcher(mintUrl);
      if ((await storeLoaded()) && dataResetGeneration() === generation) {
        useMintMetadataStore.getState().setIdentity(mintUrl, info);
        // The selector's identity refresh already paid for this round trip; let
        // it stand as the liveness mark too, so the sweep skips this mint.
        useMintMetadataStore.getState().setLiveness(mintUrl, 'online', 'probe');
      }
      storeLog.info('store.mint_metadata.info.fetch_success', {
        key,
        hasName: typeof info.name === 'string' && info.name.length > 0,
      });
      return info;
    } catch (err) {
      if (!isAbortError(err) && (await storeLoaded()) && dataResetGeneration() === generation) {
        useMintMetadataStore.getState().setLiveness(mintUrl, 'offline', 'probe');
      }
      storeLog.warn('store.mint_metadata.info.fetch_failed', {
        key,
        error: err instanceof Error ? err : new Error(String(err)),
      });
      throw err;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}

function refreshInBackground(
  fetcher: (mintUrl: string) => Promise<GetInfoResponse>,
  mintUrl: string
): void {
  const key = normalizeMintUrlKey(mintUrl);
  if (inflight.has(key)) return;
  fetchAndCache(fetcher, mintUrl).catch((err) => {
    storeLog.warn('store.mint_metadata.info.swr_refresh_failed', {
      key,
      error: err instanceof Error ? err : new Error(String(err)),
    });
  });
}

/**
 * Subscribe a coco `Manager` so `mint:added` / `mint:updated` events revalidate
 * the identity group. The event is only a trigger: the entry is refilled
 * through this cache's own fetcher (`manager.mint.getMintInfo`, the same one
 * `getCachedMintInfo` callers pass), never by copying the event payload.
 * Wire once per manager in `CocoProvider`.
 */
export function attachMintMetadataToManager(manager: Manager): () => void {
  const fetcher = (mintUrl: string) => manager.mint.getMintInfo(mintUrl);
  const makeHandler =
    (_eventName: 'mint:added' | 'mint:updated') =>
    ({ mint }: { mint: { mintUrl: string } }) => {
      if (mint?.mintUrl) refreshInBackground(fetcher, mint.mintUrl);
    };

  const addedHandler = makeHandler('mint:added');
  const updatedHandler = makeHandler('mint:updated');
  storeLog.info('store.mint_metadata.attach_manager');
  manager.on('mint:added', addedHandler);
  manager.on('mint:updated', updatedHandler);
  return () => {
    storeLog.info('store.mint_metadata.detach_manager');
    manager.off('mint:added', addedHandler);
    manager.off('mint:updated', updatedHandler);
  };
}

// ---------------------------------------------------------------------------
// One-time legacy import. Reads the four old AsyncStorage blobs, merges them
// into the unified store keyed by normalized mint URL, sets the `legacyMigrated`
// latch (persisted → idempotent across the every-launch `afterHydrate` firing),
// then removes the old keys. No permanent fallback read — a one-shot migration.
// ---------------------------------------------------------------------------

const LEGACY_KEYS = [
  'mint-info-cache',
  'audit-mint-store',
  'mint-profile-store',
  'kym-mint-store',
] as const;

// Legacy blobs are storage reads: every shape below is parsed, never cast.
// Field-level `.catch(undefined)` keeps the rest of an entry when one field is
// malformed; an entry that isn't an object at all is skipped.
const LegacyRecord = z.record(z.string(), z.unknown()).optional().catch(undefined);

const LegacyEnvelope = z.object({
  state: z.object({ byMintUrl: LegacyRecord, cache: LegacyRecord }).optional().catch(undefined),
});

const legacyTimestamp = z.number().optional().catch(undefined);

/**
 * The NUT-06 fields the import projects. The full `GetInfoResponse` shape is
 * owned by cashu-ts; like `apiClient`'s `MintInfoSpine`, only the fields read
 * here are validated and the rest passes through verbatim.
 */
const LegacyMintInfo = z.looseObject({
  name: z.string().optional().catch(undefined),
  icon_url: z.string().optional().catch(undefined),
  description: z.string().optional().catch(undefined),
});

/** Auditor fields `auditScalarsFrom` / `selectMintAudit` read. */
const LegacyAuditData = z.looseObject({
  url: z.string(),
  name: z.string(),
  state: z.string(),
  n_mints: z.number(),
  n_melts: z.number(),
  n_errors: z.number(),
  swaps: z.array(z.looseObject({ state: z.string() })),
});

const LegacyInfoCacheEntry = z.object({
  info: LegacyMintInfo.optional().catch(undefined),
  fetchedAt: legacyTimestamp,
});

const LegacyAuditCacheEntry = z.object({
  auditData: LegacyAuditData.optional().catch(undefined),
  mintInfo: LegacyMintInfo.optional().catch(undefined),
  timestamp: legacyTimestamp,
});

const LegacyProfileCacheEntry = z.object({
  followers: z.number().optional().catch(undefined),
  reputation: z.number().nullable().optional().catch(undefined),
  timestamp: legacyTimestamp,
});

const LegacyKymCacheEntry = z.object({
  score: z.number().nullable().optional().catch(undefined),
  recommendations: z.array(z.unknown()).optional().catch(undefined),
  timestamp: legacyTimestamp,
});

function parseEnvelope(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    // Unreadable legacy blob: nothing to import from it.
    return {};
  }
  const parsed = LegacyEnvelope.safeParse(json);
  if (!parsed.success) return {};
  return parsed.data.state?.byMintUrl ?? parsed.data.state?.cache ?? {};
}

/** Parse each legacy entry with `schema`, skipping entries that aren't objects. */
function legacyEntries<T>(source: Record<string, unknown>, schema: z.ZodType<T>): [string, T][] {
  return Object.entries(source).flatMap(([k, v]) => {
    const parsed = schema.safeParse(v);
    return parsed.success ? [[k, parsed.data] as [string, T]] : [];
  });
}

// Spine-validated above; the full NUT-06 / auditor types are owned upstream.
const asMintInfo = (info: z.infer<typeof LegacyMintInfo>) => info as GetInfoResponse;
const asAuditData = (audit: z.infer<typeof LegacyAuditData>) => audit as LegacyMintAudit;

export async function migrateLegacyMintCaches(): Promise<void> {
  if (useMintMetadataStore.getState().legacyMigrated) return;
  // Batch AsyncStorage APIs may be absent under some test mocks; without them
  // there is nothing to import — skip without latching so a real launch retries.
  if (typeof AsyncStorage.multiGet !== 'function') {
    storeLog.warn('store.mint_metadata.migrate.skipped_no_batch_api');
    return;
  }
  let pairs: [string, string | null][];
  try {
    pairs = (await AsyncStorage.multiGet([...LEGACY_KEYS])) as [string, string | null][];
  } catch (err) {
    storeLog.warn('store.mint_metadata.migrate.read_failed', {
      error: err instanceof Error ? err : new Error(String(err)),
    });
    return;
  }
  const byKey = Object.fromEntries(pairs);
  const info = parseEnvelope(byKey['mint-info-cache']);
  const audit = parseEnvelope(byKey['audit-mint-store']);
  const profile = parseEnvelope(byKey['mint-profile-store']);
  const kym = parseEnvelope(byKey['kym-mint-store']);

  const merged: Record<string, MintMetadataEntry> = {};
  const ensure = (k: string): MintMetadataEntry => (merged[k] ??= {});

  for (const [k, e] of legacyEntries(info, LegacyInfoCacheEntry)) {
    const entry = ensure(k);
    if (e.info) Object.assign(entry, identityFromInfo(asMintInfo(e.info)));
    entry.identityAt = e.fetchedAt;
  }
  for (const [k, e] of legacyEntries(audit, LegacyAuditCacheEntry)) {
    const entry = ensure(k);
    if (e.auditData) Object.assign(entry, auditScalarsFrom(asAuditData(e.auditData)));
    if (e.mintInfo && entry.info === undefined) {
      Object.assign(entry, identityFromInfo(asMintInfo(e.mintInfo)));
    }
    entry.auditAt = e.timestamp;
  }
  for (const [k, e] of legacyEntries(profile, LegacyProfileCacheEntry)) {
    const entry = ensure(k);
    if (e.followers !== undefined) entry.contactFollowers = e.followers;
    if (e.reputation !== undefined) entry.contactReputation = e.reputation;
    entry.socialAt = e.timestamp;
  }
  for (const [k, e] of legacyEntries(kym, LegacyKymCacheEntry)) {
    const entry = ensure(k);
    entry.averageScore = e.score ?? null;
    entry.reviewCount = e.recommendations?.length ?? 0;
    entry.reviewsAt = e.timestamp;
    // recommendations (raw review rows) are intentionally dropped.
  }

  const count = Object.keys(merged).length;
  useMintMetadataStore.setState((state) => {
    const next = { ...state.byMintUrl };
    // Existing in-memory data wins: live writers (`getCachedMintInfo`,
    // `mint:added`, `upsertFromDiscover`) can populate `byMintUrl` with CURRENT
    // data during the async `multiGet` window above; spreading the legacy blob
    // first and the existing entry last keeps that fresher data.
    for (const [k, e] of Object.entries(merged)) next[k] = { ...e, ...next[k] };
    evictIfOverCap(next);
    return { byMintUrl: next, legacyMigrated: true };
  });
  storeLog.info('store.mint_metadata.migrate.done', { mints: count });

  try {
    await AsyncStorage.multiRemove([...LEGACY_KEYS]);
  } catch (err) {
    storeLog.warn('store.mint_metadata.migrate.cleanup_failed', {
      error: err instanceof Error ? err : new Error(String(err)),
    });
  }
}

/** Selector hook: re-renders only when this mint's entry changes. */
export function useCachedMintMetadata(
  mintUrl: string | null | undefined
): MintMetadataEntry | undefined {
  return useMintMetadataStore((s) =>
    mintUrl ? ownEntry(s.byMintUrl, normalizeMintUrlKey(mintUrl)) : undefined
  );
}
