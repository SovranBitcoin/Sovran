/**
 * @fileoverview Profile-scoped Blossom media server config.
 *
 * Where profile pictures are uploaded. Defaults to a public Blossom server;
 * an install may have saved another one. Blossom (sha256-addressed blobs) is the default
 * because the content address maps directly to the imeta `x` field and the user
 * can point at any server (including self-hosted).
 */
import { defineStore as create } from '@/shared/lib/persist/defineStore';
import { persist } from 'zustand/middleware';
import { z } from 'zod';

import { createProfileScopedStorage } from '@/shared/lib/cashu/profileScopedStorage';
import { persistConfig } from '@/shared/lib/persist/persistConfig';

/** Default Blossom server (BUD-02). */
export const DEFAULT_BLOSSOM_SERVER = 'https://blossom.primal.net';

interface MediaServerState {
  server: string;
}

const PersistedMediaServerStore = z.object({
  server: z.url().default(DEFAULT_BLOSSOM_SERVER),
});

export const useMediaServerStore = create<MediaServerState>({
  name: 'nostr-media-server-store',
  scope: 'profile',
})(
  persist(
    () => ({ server: DEFAULT_BLOSSOM_SERVER }),
    persistConfig({
      name: 'nostr-media-server-store',
      storage: createProfileScopedStorage(),
      schema: PersistedMediaServerStore,
      logKey: 'nostr_media_server',
      partialize: (state) => ({ server: state.server }),
    })
  )
);

/** The active Blossom server, read outside React. */
export function getMediaServer(): string {
  return useMediaServerStore.getState().server;
}
