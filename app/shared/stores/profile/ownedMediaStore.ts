/**
 * @fileoverview `ownedMediaStore` — a durable, per-profile ledger of every
 * Blossom blob we own (images + other blossom-hosted links in our posts).
 *
 * Why a separate store from `ownContentStore`: that one is a bounded render
 * cache (FIFO-capped at 200, 24h local age-out) on the assumption evicted notes
 * are refetchable from relays. That assumption breaks for a DELETED post — the
 * kind:5 makes relays drop it — so its blob URLs would be lost, and a failed
 * blob deletion could never be retried. This store therefore NEVER prunes: a
 * blob entry is the only durable record of a URL we may still need to delete or
 * verify. Keyed by `host|sha256`: the sha dedups the same bytes across URLs and
 * clients, but the host is part of the key because the same bytes uploaded to
 * two Blossom servers are two independent blobs — deleting from one must not
 * mark the copy on the other as gone (deleteState is per-host).
 *
 * Blobs arrive from a profile picture upload (`recordBlobs`). `deleteState` and
 * `lastCheckedAt` were written by feed builds and are kept as they were saved.
 */
import { defineStore as create } from '@/shared/lib/persist/defineStore';
import { persist } from 'zustand/middleware';
import { z } from 'zod';

import { createProfileScopedStorage } from '@/shared/lib/cashu/profileScopedStorage';
import { storeLog } from '@/shared/lib/logger';
import { type OwnedBlob } from '@/shared/lib/nostr/media/ownedBlobs';
import { persistConfig } from '@/shared/lib/persist/persistConfig';
import { tolerantRecord } from '@/shared/lib/persist/tolerant';

/** `deleted` is the only ✓ state; everything else renders ✗ on the media page. */
type BlobDeleteState = 'live' | 'delete-requested' | 'deleted' | 'delete-failed';

/** Ledger key: a blob is identified by the host it lives on AND its content hash. */
function blobKey(host: string, sha256: string): string {
  return `${host}|${sha256}`;
}

interface OwnedBlobEntry {
  sha256: string;
  url: string;
  host: string;
  mimeType?: string;
  purpose?: 'avatar' | 'post';
  /** Notes that referenced this blob (dedup set). */
  sourceNoteIds: string[];
  firstSeen: number;
  lastSeen: number;
  deleteState: BlobDeleteState;
  /** Last on-demand existence probe (ms), set by `markChecked`. */
  lastCheckedAt?: number;
}

interface OwnedMediaStore {
  byBlob: Record<string, OwnedBlobEntry>;
  /** Upsert blobs; merges note ids + refreshes lastSeen, never downgrades deleteState. */
  recordBlobs: (blobs: OwnedBlob[], sourceNoteId?: string, purpose?: 'avatar' | 'post') => void;
}

const INITIAL: { byBlob: Record<string, OwnedBlobEntry> } = { byBlob: {} };

const PersistedEntry = z.looseObject({
  sha256: z.string().max(64),
  url: z.string().max(2048),
  host: z.string().max(512),
  mimeType: z.string().max(256).optional(),
  purpose: z.enum(['avatar', 'post']).optional().catch(undefined),
  sourceNoteIds: z.array(z.string().max(128)).max(2000).default([]),
  firstSeen: z.number().int().nonnegative(),
  lastSeen: z.number().int().nonnegative(),
  // Deliberately bare: `deleteState` encodes deletion intent — catching an
  // unknown state to 'live' resurfaces media the user may have deleted. The
  // per-entry safeParse below drops just the bad row; a genuinely live blob
  // is re-recorded by `recordBlobs` the next time it's seen in an own post.
  // ast-grep-ignore: persisted-enum-needs-catch
  deleteState: z.enum(['live', 'delete-requested', 'deleted', 'delete-failed']),
  lastCheckedAt: z.number().int().nonnegative().optional(),
});

const PersistedOwnedMediaStore = z.object({
  // An entry with an unrecognized `deleteState` (written by a newer build) is
  // dropped alone instead of failing the whole-blob parse, which would
  // discard the entire ownership ledger.
  byBlob: tolerantRecord(z.string().max(600), PersistedEntry),
});

export const useOwnedMediaStore = create<OwnedMediaStore>({
  name: 'owned-media-store',
  scope: 'profile',
})(
  persist(
    (set) => ({
      ...INITIAL,

      recordBlobs: (blobs, sourceNoteId, purpose = 'post') => {
        if (blobs.length === 0) return;
        set((state) => {
          const now = Date.now();
          const byBlob = { ...state.byBlob };
          let added = 0;
          for (const blob of blobs) {
            const key = blobKey(blob.host, blob.sha256);
            const existing = byBlob[key];
            if (existing) {
              const sourceNoteIds =
                sourceNoteId && !existing.sourceNoteIds.includes(sourceNoteId)
                  ? [...existing.sourceNoteIds, sourceNoteId]
                  : existing.sourceNoteIds;
              byBlob[key] = {
                ...existing,
                // Prefer a known mime / url if we now have a richer one.
                url: blob.url || existing.url,
                mimeType: existing.mimeType ?? blob.mimeType,
                sourceNoteIds,
                purpose,
                lastSeen: now,
              };
            } else {
              added += 1;
              byBlob[key] = {
                sha256: blob.sha256,
                url: blob.url,
                host: blob.host,
                mimeType: blob.mimeType,
                purpose,
                sourceNoteIds: sourceNoteId ? [sourceNoteId] : [],
                firstSeen: now,
                lastSeen: now,
                deleteState: 'live',
              };
            }
          }
          if (added > 0) storeLog.info('ownedmedia.recorded', { added, total: blobs.length });
          return { byBlob };
        });
      },
    }),
    persistConfig({
      name: 'owned-media-store',
      storage: createProfileScopedStorage(),
      schema: PersistedOwnedMediaStore,
      logKey: 'owned_media',
      partialize: (state) => ({ byBlob: state.byBlob }),
    })
  )
);
