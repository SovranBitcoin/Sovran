/**
 * Per-relay NIP-11 documents a feed build cached, keyed by normalized relay
 * URL. Nothing fetches or reads them any more; the store stays registered
 * under its released shape.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { z } from 'zod';
import { defineStore as create } from '@/shared/lib/persist/defineStore';
import { persist } from 'zustand/middleware';

import { RelayInformationSchema, type RelayInformation } from '@/shared/lib/nostr/nip11';
import { persistConfig } from '@/shared/lib/persist/persistConfig';

interface RelayMetadataEntry {
  info?: RelayInformation;
  /** Last successful fetch — freshness stamp for SWR. */
  fetchedAt?: number;
  /** Last failed fetch — negative-cache stamp. */
  failedAt?: number;
}

const PersistedRelayMetadataEntry = z.looseObject({
  info: RelayInformationSchema.optional().catch(undefined),
  fetchedAt: z.number().int().nonnegative().optional().catch(undefined),
  failedAt: z.number().int().nonnegative().optional().catch(undefined),
});

const PersistedRelayMetadataStore = z.object({
  byRelayUrl: z.record(z.string().max(2048), PersistedRelayMetadataEntry).default({}),
});

interface RelayMetadataState {
  byRelayUrl: Record<string, RelayMetadataEntry>;
}

export const useRelayMetadataStore = create<RelayMetadataState>({
  name: 'relay-metadata-store',
  scope: 'global',
})(
  persist(
    (): RelayMetadataState => ({ byRelayUrl: {} }),
    persistConfig({
      name: 'relay-metadata-store',
      storage: AsyncStorage,
      schema: PersistedRelayMetadataStore,
      logKey: 'relay_metadata',
      partialize: (state) => ({ byRelayUrl: state.byRelayUrl }),
    })
  )
);
