/**
 * @fileoverview The notes a feed build authored (kind:1), saved per profile.
 * Nothing writes or reads them any more; the store stays registered so the
 * saved copy keeps loading under its released shape.
 */
import { defineStore as create } from '@/shared/lib/persist/defineStore';
import { persist } from 'zustand/middleware';
import { z } from 'zod';

import type { FeedEvent } from '@/shared/lib/nostr/nostrEventTypes';
import { createProfileScopedStorage } from '@/shared/lib/cashu/profileScopedStorage';
import { persistConfig } from '@/shared/lib/persist/persistConfig';

/** A note we authored is `pending` until publish is assured, then `local`
 *  until a relay/app-view echoes it back, then `confirmed`. */
type OwnContentStatus = 'pending' | 'local' | 'confirmed';

interface OwnContentEntry {
  /** The authored kind:1 event, in thread-renderable shape. */
  event: FeedEvent;
  /** Author pubkey — must match the active viewer to be read (profile isolation). */
  authorPubkey: string;
  status: OwnContentStatus;
  /** Epoch ms of the last status change (drives age-out + FIFO eviction). */
  updatedAt: number;
}

interface OwnContentStore {
  byId: Record<string, OwnContentEntry>;
}

const PersistedFeedEvent = z.looseObject({
  id: z.string().max(128),
  kind: z.number().int(),
  pubkey: z.string().max(128),
  // Read with no limit, as saved: 0.1.3 copied own notes in as they came, and
  // any limit here would discard every own note, unpublished ones included.
  content: z.string(),
  tags: z.array(z.array(z.string())),
  created_at: z.number().int().nonnegative(),
});

const PersistedOwnEntry = z.looseObject({
  event: PersistedFeedEvent,
  authorPubkey: z.string().max(128),
  // `.catch('local')`: an unknown future status must not wipe the own-content
  // blob. 'local' is the neutral fallback — the entry ages out via the cutoff
  // instead of overclaiming 'confirmed' or re-entering publish flows.
  status: z.enum(['pending', 'local', 'confirmed']).catch('local'),
  updatedAt: z.number().int().nonnegative(),
});

const PersistedOwnContentStore = z.object({
  byId: z.record(z.string().max(128), PersistedOwnEntry).default({}),
});

export const useOwnContentStore = create<OwnContentStore>({
  name: 'own-content-store',
  scope: 'profile',
})(
  persist(
    (): OwnContentStore => ({ byId: {} }),
    persistConfig({
      name: 'own-content-store',
      storage: createProfileScopedStorage(),
      schema: PersistedOwnContentStore,
      logKey: 'own_content',
      // Persist `pending` as `local`: an app-kill mid-publish should rehydrate
      // as a recoverable local copy, never a stuck pending. A live pending that
      // fails is removed (removeOwn) and so leaves storage too.
      partialize: (state) => ({
        byId: Object.fromEntries(
          Object.entries(state.byId).map(([id, entry]) => [
            id,
            entry.status === 'pending' ? { ...entry, status: 'local' as const } : entry,
          ])
        ),
      }),
    })
  )
);
