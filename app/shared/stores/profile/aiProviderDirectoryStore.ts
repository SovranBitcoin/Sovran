import { defineStore as create } from '@/shared/lib/persist/defineStore';
import { persist } from 'zustand/middleware';
import { z } from 'zod';

import { createProfileScopedStorage } from '@/shared/lib/cashu/profileScopedStorage';
import { persistConfig } from '@/shared/lib/persist/persistConfig';
import { tolerantArray } from '@/shared/lib/persist/tolerant';
import type { ServerProvider } from '@/shared/lib/routstr/providers';

/**
 * @fileoverview The AI provider directory a 0.1.x build saved. Nothing writes
 * or reads it any more; the store stays registered under its released shape.
 */

/** nagg caps its own payload at 256 rows; match it rather than guess. */
const MAX_PROVIDERS = 256;

const PersistedServerProvider = z.looseObject({
  baseUrl: z.string().min(1).max(512),
  name: z.string().max(200).optional().catch(undefined),
  pubkey: z.string().max(128).optional().catch(undefined),
  /** Absent when nagg could not resolve the operator's reach. A measured zero
   *  is a different fact and survives as `0`. */
  followers: z.number().int().nonnegative().optional().catch(undefined),
  followersSource: z.enum(['graph', 'vertex', 'relays']).optional().catch(undefined),
  modelCount: z.number().int().nonnegative().optional().catch(undefined),
  encryptedModelCount: z.number().int().nonnegative().optional().catch(undefined),
  minMessageSats: z.number().int().positive().optional().catch(undefined),
  mints: z
    .array(z.string().max(512))
    .max(64)
    .default([])
    .catch(() => []),
  status: z.enum(['online', 'offline', 'unknown']).default('unknown').catch('unknown'),
  latencyMs: z.number().nonnegative().optional().catch(undefined),
});

const PersistedAiProviderDirectory = z.object({
  providers: tolerantArray(PersistedServerProvider, MAX_PROVIDERS).default([]),
  /** Epoch ms of the read that produced `providers`, or `null` when nothing
   *  has ever been read. Never a `Date` — this blob is JSON. */
  fetchedAt: z.number().int().nonnegative().nullable().default(null).catch(null),
});

interface AiProviderDirectoryState {
  providers: ServerProvider[];
  fetchedAt: number | null;
}

export const useAiProviderDirectoryStore = create<AiProviderDirectoryState>({
  name: 'ai-provider-directory-store',
  scope: 'profile',
})(
  persist(
    (): AiProviderDirectoryState => ({
      providers: [],
      fetchedAt: null,
    }),
    persistConfig({
      name: 'ai-provider-directory-store',
      storage: createProfileScopedStorage(),
      schema: PersistedAiProviderDirectory,
      logKey: 'ai_provider_directory',
      partialize: (state) => ({
        providers: state.providers,
        fetchedAt: state.fetchedAt,
      }),
    })
  )
);
