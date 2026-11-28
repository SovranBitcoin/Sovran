/**
 * Shared cache for *counterparty* Nostr kind-0 metadata. Sibling to
 * `profileStore` (which owns the user's *own* accounts and their wallet
 * state) — kept separate so the contact graph doesn't bloat the active
 * profile's serialized state and confuse its semantics.
 *
 * Not read for rendering: it is the durable, write-behind mirror of the
 * nagg-ts entity cache, which screens read (`useCachedNostrProfile`,
 * `useProfileRecordsMany`). `buildNostrDataLayer` boot-seeds that cache from
 * here, keeping each entry's fetch time and event time, and writes its
 * snapshot back. Entries older than `NOSTR_METADATA_STALE_TTL_MS` are
 * revalidated by `useNostrProfileMetadata`; fresher ones are not refetched.
 *
 * Persisted blob is profile-scoped via `createProfileScopedStorage` so
 * profile-A's contact metadata doesn't leak into profile-B's view.
 */

import { defineStore as create } from '@/shared/lib/persist/defineStore';
import { persist } from 'zustand/middleware';
import { z } from 'zod';
import type { facade } from 'nostr';
import { createProfileScopedStorage } from '@/shared/lib/cashu/profileScopedStorage';
import { storeLog } from '@/shared/lib/logger';
import { persistConfig } from '@/shared/lib/persist/persistConfig';

export interface NostrProfileMetadata {
  displayName?: string;
  name?: string;
  picture?: string;
  banner?: string;
  nip05?: string;
  lud16?: string;
  lud06?: string;
  website?: string;
  about?: string;
  /** ms since epoch. `0` marks an entry as immediately stale (search seeds). */
  fetchedAt: number;
  /**
   * `created_at` (unix seconds) of the kind-0 these fields came from, when
   * known. Saved so a cold start restores the profile at its real merge order:
   * a relay's older copy then cannot replace it. Absent on entries saved
   * before it was kept, and on seeds.
   */
  createdAt?: number;
  /**
   * The fields are those of a kind-0 whose id, signature and author were
   * checked before it was cached. Absent on an entry saved before records
   * were marked, and on a hint: such an entry is restored as display fields
   * only, with no payment address, and its real kind-0 is fetched again.
   */
  verified?: boolean;
  /**
   * Id of that kind-0. Saved so the NIP-01 tie-break between two events of one
   * second (the lowest id stands) holds across a restart. Absent on an entry
   * saved before it was kept: such an entry is not replaced by any event of
   * its own second, only by a newer one.
   */
  eventId?: string;
}

export const NOSTR_METADATA_STALE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 500;

/** `records` itself when under the cap; otherwise a copy without the oldest tenth. */
function capEntries(
  records: Record<string, NostrProfileMetadata>
): Record<string, NostrProfileMetadata> {
  if (Object.keys(records).length <= MAX_ENTRIES) return records;
  const evictCount = Math.floor(MAX_ENTRIES * 0.1);
  const sorted = Object.entries(records).sort((a, b) => a[1].fetchedAt - b[1].fetchedAt);
  const kept = Object.fromEntries(sorted.slice(evictCount));
  storeLog.debug('store.nostr_metadata.evicted', {
    evicted: evictCount,
    remaining: Object.keys(kept).length,
  });
  return kept;
}

interface NostrMetadataCacheState {
  /**
   * Durable mirror of the single owner (the nagg-ts entity cache). NOT read for
   * rendering — surfaces read the owner via `useCachedNostrProfile` /
   * `useProfileRecord`. This store only persists the owner's snapshot
   * (`persistOwnerSnapshot`, write-behind) so cold-start can boot-seed it back.
   */
  byPubkey: Record<string, NostrProfileMetadata>;

  /** Replace the persisted mirror with the owner's current snapshot (capped). */
  persistOwnerSnapshot: (records: Record<string, NostrProfileMetadata>) => void;

  clear: () => void;
}

/**
 * The kind-0 profile fields, with the length caps that bound what a relay can
 * push into the persisted cache. Each field is `.catch(undefined)`: one
 * oversized or malformed value drops THAT field, never the entry and never the
 * whole persisted blob (the standard merge discards everything on a single
 * parse failure — one 3 KB picture URL used to wipe every cached name on boot).
 * Declared once and spread into both schemas below: the wire parse and the
 * persisted validator have to accept the same fields at the same caps, and one
 * shared object is what makes that structural rather than a "keep these in
 * sync" comment.
 */
const NOSTR_PROFILE_FIELDS = {
  displayName: z.string().max(512).optional().catch(undefined),
  name: z.string().max(512).optional().catch(undefined),
  picture: z.string().max(2048).optional().catch(undefined),
  banner: z.string().max(2048).optional().catch(undefined),
  nip05: z.string().max(512).optional().catch(undefined),
  lud16: z.string().max(512).optional().catch(undefined),
  lud06: z.string().max(2048).optional().catch(undefined),
  website: z.string().max(2048).optional().catch(undefined),
  about: z.string().max(4096).optional().catch(undefined),
};

const PersistedNostrMetadataEntry = z.looseObject({
  ...NOSTR_PROFILE_FIELDS,
  fetchedAt: z.number().int().nonnegative(),
  createdAt: z.number().int().positive().optional().catch(undefined),
  verified: z.boolean().optional().catch(undefined),
  eventId: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional()
    .catch(undefined),
});

const PersistedNostrMetadataCache = z.object({
  byPubkey: z.record(z.string().max(128), PersistedNostrMetadataEntry).default({}),
});

export const useNostrMetadataCache = create<NostrMetadataCacheState>({
  name: 'nostr-metadata-cache',
  scope: 'profile',
})(
  persist(
    (set) => ({
      byPubkey: {},

      persistOwnerSnapshot: (records) => set({ byPubkey: capEntries(records) }),

      clear: () => set({ byPubkey: {} }),
    }),
    persistConfig({
      name: 'nostr-metadata-cache',
      storage: createProfileScopedStorage(),
      schema: PersistedNostrMetadataCache,
      logKey: 'nostr_metadata',
      partialize: (state) => ({ byPubkey: state.byPubkey }),
    })
  )
);

/**
 * Map the single owner's CachedProfile (nagg-ts entity cache) to this module's
 * NostrProfileMetadata. Fetch time is independent of the merge rank. One place,
 * so the non-feed hooks and the persistence sidecar agree on the shape.
 */
export function cachedProfileToMetadata(
  record: facade.CachedProfile | undefined
): NostrProfileMetadata | undefined {
  if (!record) return undefined;
  return {
    name: record.name,
    displayName: record.displayName,
    picture: record.picture,
    banner: record.banner,
    nip05: record.nip05,
    lud16: record.lud16,
    lud06: record.lud06,
    website: record.website,
    about: record.about,
    fetchedAt: record.fetchedAt ?? 0,
    // Only a verified kind-0 has an event time; a hint has none (`seenAt` 0).
    ...(record.verified && record.seenAt > 0
      ? {
          createdAt: record.seenAt,
          verified: true,
          ...(record.eventId !== undefined ? { eventId: record.eventId } : {}),
        }
      : {}),
  };
}

// `useCachedNostrProfile` lives in `useEntityCache` (it reads the entity-cache
// owner) so this store stays a light, dependency-free leaf — importing the
// data-layer graph here would drag it into every store consumer.
