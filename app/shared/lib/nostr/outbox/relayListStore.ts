/**
 * @fileoverview Profile-scoped NIP-65 relay-list store.
 *
 * Holds the active profile's own `kind:10002` relay entries (read/write
 * markers), the `created_at` of the list last ingested/published
 * (last-writer-wins), whether a list has ever been published for this profile,
 * and where the current state came from. Isolated per pubkey by
 * `createProfileScopedStorage` (no cross-profile bleed).
 */
import { defineStore as create } from '@/shared/lib/persist/defineStore';
import { persist } from 'zustand/middleware';
import { z } from 'zod';

import { createProfileScopedStorage } from '@/shared/lib/cashu/profileScopedStorage';
import { storeLog } from '@/shared/lib/logger';
import { persistConfig } from '@/shared/lib/persist/persistConfig';
import { DEFAULT_RELAYS } from '@/shared/lib/nostr/outbox/defaults';
import type { RelayListEntry } from '@/shared/lib/nostr/outbox/nip65';

/**
 * Where the entries came from. `local` is a proposal an older release saved
 * when its settings edited this list in place: nothing writes it now, and it
 * is kept until the person reviews it in Network settings.
 */
type RelayListSource = 'default' | 'relay' | 'local';

interface RelayListState {
  entries: RelayListEntry[];
  /** created_at of the last ingested/published list (epoch seconds). */
  updatedAt: number;
  /** True once a `kind:10002` has been published for this profile. */
  hasPublished: boolean;
  source: RelayListSource;
  /**
   * In memory only, never saved: the account whose relay list this session's
   * sync has discovered, by finding it or by the relays answering there is
   * none (the defaults are then its real list). A saved list may be stale.
   */
  discoveredFor: string | null;
}

interface RelayListActions {
  /** Ingest a relay list parsed from a relay event (last-writer-wins). */
  setFromRelay: (entries: RelayListEntry[], createdAtSec: number) => void;
  /** A list dated `createdAtSec` holding `entries` was accepted by a relay: it is the saved list. */
  markPublished: (createdAtSec: number, entries: RelayListEntry[]) => void;
  /** This session's sync has the relays' answer about `pubkey`'s relay list. */
  markDiscovered: (pubkey: string) => void;
}

type RelayListStore = RelayListState & RelayListActions;

const entrySchema = z.object({
  url: z.string(),
  read: z.boolean(),
  write: z.boolean(),
});

/**
 * Network settings refuses a new relay once its draft holds this many. Not a
 * limit on what is read: 0.1.3 appended with no cap, so a saved list may be
 * longer, and the reader takes it whole (a limit there would discard the
 * whole configuration). A list from a relay is taken whole too.
 */
export const MAX_RELAYS = 64;

const PersistedRelayListStore = z.object({
  entries: z.array(entrySchema).default([]),
  updatedAt: z.number().default(0),
  hasPublished: z.boolean().default(false),
  // `.catch('default')`: unknown provenance degrades to "unpinned" — the
  // next ingested kind:10002 wins (last-writer guard only applies to
  // source==='relay'), converging with the relay copy. Without it one bad
  // value wipes the whole store, entries included.
  source: z.enum(['default', 'relay', 'local']).default('default').catch('default'),
});

export function defaultEntries(): RelayListEntry[] {
  return DEFAULT_RELAYS.map((url) => ({ url, read: true, write: true }));
}

export const useRelayListStore = create<RelayListStore>({
  name: 'nostr-relay-list-store',
  scope: 'profile',
})(
  persist(
    (set, get) => ({
      entries: [],
      updatedAt: 0,
      hasPublished: false,
      source: 'default',
      discoveredFor: null,

      setFromRelay: (entries, createdAtSec) => {
        // Last-writer-wins: ignore an older or equal list than what we hold.
        if (createdAtSec <= get().updatedAt && get().source === 'relay') return;
        storeLog.info('nostr.relays.ingested', { count: entries.length, createdAtSec });
        set({ entries, updatedAt: createdAtSec, source: 'relay', hasPublished: true });
      },

      markPublished: (createdAtSec, entries) => {
        set({ entries, updatedAt: createdAtSec, hasPublished: true, source: 'relay' });
      },

      markDiscovered: (pubkey) => {
        set({ discoveredFor: pubkey });
      },
    }),
    persistConfig({
      name: 'nostr-relay-list-store',
      storage: createProfileScopedStorage(),
      schema: PersistedRelayListStore,
      logKey: 'nostr_relay_list',
      partialize: (state) => ({
        entries: state.entries,
        updatedAt: state.updatedAt,
        hasPublished: state.hasPublished,
        source: state.source,
      }),
    })
  )
);

/**
 * The active profile's write relays, or the default bootstrap set when the
 * profile has no list yet. Read outside React via `getState()`.
 */
export function getOwnWriteRelays(): string[] {
  const { entries } = useRelayListStore.getState();
  const write = entries.filter((e) => e.write).map((e) => e.url);
  return write.length > 0 ? write : [...DEFAULT_RELAYS];
}

/**
 * `getOwnWriteRelays` once this session's sync has discovered the account's
 * relay list, otherwise `null`. A list saved by an earlier session is not
 * enough: the account may have moved to other relays since, and a store that
 * has not loaded reads as the defaults; either may not be where its lists are.
 */
export function getKnownOwnWriteRelays(pubkey: string): string[] | null {
  if (!useRelayListStore.persist.hasHydrated()) return null;
  return useRelayListStore.getState().discoveredFor === pubkey ? getOwnWriteRelays() : null;
}
