/**
 * @fileoverview Profile Store
 *
 * Manages multiple profiles (accounts) derived from the same master mnemonic.
 * Each profile is identified by an account index (0, 1, 2, ...) which produces
 * unique Nostr keys (NIP-06) and Cashu seeds (NUT-13).
 *
 * This store is global (not profile-scoped) — it tracks which profiles exist
 * and which one is currently active.
 */

import { defineStore as create } from '@/shared/lib/persist/defineStore';
import { persist } from 'zustand/middleware';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { z } from 'zod';
import { registerActiveAccount } from '@/shared/lib/account/accountRegistry';
import { storeLog } from '@/shared/lib/logger';
import { persistConfig } from '@/shared/lib/persist/persistConfig';

export interface ProfileEntry {
  /**
   * For derived profiles: sequential BIP-44 account index (0, 1, 2, ...).
   * For imported profiles: deterministic 31-bit int from npub bytes.
   */
  accountIndex: number;
  /** Nostr public key (hex) — used for deterministic avatar rendering */
  pubkey: string;
  /** Timestamp when this profile was added */
  addedAt: number;
  /** Last-known balance in sats (updated while profile is active) */
  cachedBalanceSats?: number;
  /**
   * `'derived'` — keys derived from root mnemonic (default / backward compat).
   * `'imported'` — Nostr identity from an imported nsec; Cashu uses chain 1.
   */
  source?: 'derived' | 'imported';
  /**
   * BIP-32 external chain index for Cashu derivation.
   * Implicitly 0 when undefined (derived profiles). Must be 1+ for imported.
   */
  externalChain?: number;
  /** Cached Nostr kind-0 display name (display_name or name) */
  cachedDisplayName?: string;
  /** Cached Nostr kind-0 profile picture URL */
  cachedPicture?: string;
  /**
   * True once this install has opened this account's wallet database. Absent
   * on a row written by a release that did not record it, and on a new row.
   * See `walletDatabaseRecord.ts`.
   */
  walletDatabaseCreated?: boolean;
  /**
   * Imported accounts only: `hashMnemonic` of the recovery phrase this
   * account's wallet was made from. An imported account's identity is its own
   * key, but its wallet is derived from the phone's recovery phrase, and
   * nothing else records which one. Without it, a recovery with a different
   * phrase would quietly give the account a different wallet. Kept here and
   * not in the keychain because it is needed exactly when the keychain cannot
   * be read. It is 64 bits of a hash, not the phrase. It does let someone who
   * already holds most of the phrase confirm a guess, as the public key of
   * any account made from the phrase already does.
   */
  walletPhraseFingerprint?: string;
}

interface ProfileState {
  /** The currently active account index */
  activeAccountIndex: number;
  /** All known profiles */
  profiles: ProfileEntry[];
}

interface ProfileActions {
  /**
   * Record a profile. Returns whether it is in the list afterwards — `true`
   * for a fresh add AND for one already present, `false` when another key
   * already holds this account index, or when the list is at `MAX_PROFILES`
   * and this one is new. Callers must not assume success:
   * proceeding to switch into a profile that was refused leaves the app
   * running as an account the store does not know about.
   */
  addProfile: (
    accountIndex: number,
    pubkey: string,
    source?: 'derived' | 'imported',
    externalChain?: number
  ) => boolean;
  repairDerivedSource: (accountIndex: number, verifiedPubkey: string) => boolean;
  /**
   * Record which recovery phrase an imported account's wallet was made from.
   * Written once: a fingerprint already recorded is evidence and is never
   * replaced.
   */
  recordWalletPhraseFingerprint: (pubkey: string, fingerprint: string) => void;
  /** Set the active account index (caller is responsible for cleanup/resetStages before this) */
  switchProfile: (accountIndex: number) => boolean;
  /** Get the next available account index (only considers derived profiles) */
  getNextAccountIndex: () => number;
  /** Update the cached balance for a profile (called by ProfileBalanceSync) */
  updateProfileBalance: (accountIndex: number, balanceSats: number) => void;
  /** Update cached Nostr kind-0 metadata for a profile */
  updateProfileMetadata: (accountIndex: number, displayName?: string, picture?: string) => void;
  /** Record, or forget, that these accounts' wallet databases exist on this install. */
  setWalletDatabaseCreated: (accountIndexes: readonly number[], created: boolean) => void;
  /** Check if a pubkey is already used by any profile */
  hasPubkey: (pubkey: string) => boolean;
  /** Get the active profile entry */
  getActiveProfile: () => ProfileEntry | undefined;
}

type ProfileStore = ProfileState & ProfileActions;

/** Longest cached name kept: a longer one is clipped when saved. */
const MAX_CACHED_DISPLAY_NAME = 512;
/** Longest cached picture URL kept: a longer one is not saved, since a clipped URL is a different URL. */
const MAX_CACHED_PICTURE_URL = 2048;

const PersistedProfileEntry = z.looseObject({
  accountIndex: z.number().int(),
  pubkey: z.string().max(128),
  addedAt: z.number().int().nonnegative(),
  cachedBalanceSats: z.number().int().nonnegative().optional(),
  // `source` drives custody: 'imported' loads the nsec from SecureStore,
  // anything else silently derives keys from the seed (NostrKeysProvider).
  // A MISSING value historically means derived — `.optional()` preserves
  // that. A PRESENT-but-unknown value (newer build) must fail CLOSED:
  // `.catch('imported')` routes key loading through SecureStore, which
  // errors visibly if no nsec exists, instead of deriving a different
  // identity from the seed. Rejecting the entry would discard the entire
  // global profile store, including coco migration completion flags.
  source: z.enum(['derived', 'imported']).catch('imported').optional(),
  externalChain: z.number().int().nonnegative().optional(),
  // A label too long to read is read as absent: 0.1.3 saved kind-0 labels
  // with no limit, and rejecting one would discard every account in the list.
  // New labels are held to the limit by `updateProfileMetadata`.
  cachedDisplayName: z.string().max(MAX_CACHED_DISPLAY_NAME).optional().catch(undefined),
  cachedPicture: z.string().max(MAX_CACHED_PICTURE_URL).optional().catch(undefined),
  // Absent means not recorded, which never asks for a restore. An unreadable
  // value is read the same way; rejecting it would discard the whole store.
  walletDatabaseCreated: z.boolean().optional().catch(undefined),
  // Absent means not recorded, which checks nothing. An unreadable value is
  // read the same way; rejecting it would discard the whole store.
  walletPhraseFingerprint: z.string().max(64).optional().catch(undefined),
});

/**
 * Profile ceiling, enforced by `addProfile` and nowhere else.
 *
 * The schema must not carry it. `createMergeWithSchema` is all-or-nothing, so a
 * list the schema rejects costs the GLOBAL profile store: every profile the
 * user has, and the active index with them. Early releases appended without a
 * cap, so a stored list may already be longer than this; it has to load.
 * Refusing one more profile costs one profile.
 */
export const MAX_PROFILES = 64;

const PersistedProfileStore = z.object({
  activeAccountIndex: z.number().int().default(0),
  profiles: z.array(PersistedProfileEntry).default([]),
});

/**
 * Persisted schema version. Exported so the profile-session orchestrator —
 * which hand-writes the blob during a profile switch — stamps the same
 * version the store declares, instead of forcing a needless migrate on every
 * restart.
 */
export const PROFILE_STORE_PERSIST_VERSION = 2;

type V2Persisted = {
  activeAccountIndex: number;
  profiles: ProfileEntry[];
};

/**
 * v1 → v2: drop `cocoMigrationComplete`, the per-account Redux→Coco flag that
 * left the app with the migration it gated. Every existing install still has
 * the key in its blob; strip it here so the v2 schema sees the current shape.
 *
 * Append-only chain — zustand only calls migrate on a version mismatch.
 */
function migrateProfileStore(state: unknown, version: number): V2Persisted {
  if (version < 2 && state && typeof state === 'object') {
    const { cocoMigrationComplete: _dropped, ...rest } = state as Record<string, unknown>;
    return rest as V2Persisted;
  }
  return state as V2Persisted;
}

// One-slot memo for `selectActiveProfile`, keyed on the two inputs it reads.
let memoProfiles: ProfileEntry[] | undefined;
let memoActiveAccountIndex: number | undefined;
let memoActiveProfile: ProfileEntry | undefined;

/**
 * The active profile entry, as a selector: `useProfileStore(selectActiveProfile)`.
 *
 * A zustand selector runs on every store update, so it must not walk the list
 * each time. This scans only when the list or the active index is a different
 * value from the last call, and otherwise hands back the entry it already
 * found — the same reference, since the store's writers keep an untouched
 * entry's identity.
 */
export function selectActiveProfile(
  state: Pick<ProfileState, 'profiles' | 'activeAccountIndex'>
): ProfileEntry | undefined {
  if (state.profiles !== memoProfiles || state.activeAccountIndex !== memoActiveAccountIndex) {
    memoProfiles = state.profiles;
    memoActiveAccountIndex = state.activeAccountIndex;
    memoActiveProfile = state.profiles.find((p) => p.accountIndex === state.activeAccountIndex);
  }
  return memoActiveProfile;
}

/** The active account's key, as a selector. */
export const selectActivePubkey = (state: Pick<ProfileState, 'profiles' | 'activeAccountIndex'>) =>
  selectActiveProfile(state)?.pubkey;

export const useProfileStore = create<ProfileStore>({ name: 'profile-store', scope: 'global' })(
  persist(
    (set, get) => ({
      activeAccountIndex: 0,
      profiles: [],

      addProfile: (
        accountIndex: number,
        pubkey: string,
        source?: 'derived' | 'imported',
        externalChain?: number
      ) => {
        storeLog.info('store.profile.add', { accountIndex, source, externalChain });
        const existing = get().profiles;
        const atIndex = existing.find((p) => p.accountIndex === accountIndex);
        if (atIndex) {
          // Same index AND same key: already recorded, so the caller's request
          // is satisfied. A different key at that index is NOT this profile —
          // saying `true` would let a create restart into somebody else's
          // identity — and it is not ours to overwrite either.
          const same = atIndex.pubkey === pubkey;
          storeLog.debug(
            same ? 'store.profile.add.skip_duplicate' : 'store.profile.add.index_taken',
            { accountIndex }
          );
          return same;
        }
        if (existing.length >= MAX_PROFILES) {
          storeLog.warn('store.profile.add.at_capacity', {
            accountIndex,
            max: MAX_PROFILES,
          });
          return false;
        }
        set((state) => {
          if (state.profiles.some((p) => p.accountIndex === accountIndex)) return state;
          const effectiveChain = externalChain ?? (source === 'imported' ? 1 : undefined);
          return {
            profiles: [
              ...state.profiles,
              {
                accountIndex,
                pubkey,
                addedAt: Date.now(),
                ...(source ? { source } : {}),
                ...(effectiveChain != null && effectiveChain >= 1
                  ? { externalChain: effectiveChain }
                  : {}),
              },
            ],
          };
        });
        return true;
      },

      repairDerivedSource: (accountIndex, verifiedPubkey) => {
        const profile = get().profiles.find((p) => p.accountIndex === accountIndex);
        if (profile?.source !== 'imported' || profile.pubkey !== verifiedPubkey) return false;
        set((state) => ({
          profiles: state.profiles.map((p) =>
            p === profile ? { ...p, source: 'derived', externalChain: 0 } : p
          ),
        }));
        storeLog.info('profile.source.repaired');
        return true;
      },

      recordWalletPhraseFingerprint: (pubkey, fingerprint) => {
        const profile = get().profiles.find((p) => p.pubkey === pubkey);
        if (profile?.source !== 'imported' || profile.walletPhraseFingerprint) return;
        set((state) => ({
          profiles: state.profiles.map((p) =>
            p === profile ? { ...p, walletPhraseFingerprint: fingerprint } : p
          ),
        }));
        storeLog.info('profile.wallet_phrase_fingerprint.recorded');
      },

      switchProfile: (accountIndex: number) => {
        const { profiles } = get();
        // Only switch if the profile exists
        if (!profiles.some((p) => p.accountIndex === accountIndex)) {
          storeLog.warn('store.profile.unknown_profile', { accountIndex });
          return false;
        }
        storeLog.info('store.profile.switch', { accountIndex });
        set({ activeAccountIndex: accountIndex });
        return true;
      },

      getNextAccountIndex: () => {
        const { profiles } = get();
        const derived = profiles.filter((p) => p.source !== 'imported');
        if (derived.length === 0) return 0;
        const maxIndex = Math.max(...derived.map((p) => p.accountIndex));
        return maxIndex + 1;
      },

      updateProfileBalance: (accountIndex: number, balanceSats: number) => {
        storeLog.debug('store.profile.update_balance', { accountIndex, balanceSats });
        set((state) => ({
          profiles: state.profiles.map((p) =>
            p.accountIndex === accountIndex ? { ...p, cachedBalanceSats: balanceSats } : p
          ),
        }));
      },

      updateProfileMetadata: (accountIndex: number, displayName?: string, picture?: string) => {
        storeLog.debug('store.profile.update_metadata', { accountIndex });
        set((state) => ({
          profiles: state.profiles.map((p) =>
            p.accountIndex === accountIndex
              ? {
                  ...p,
                  cachedDisplayName: displayName?.slice(0, MAX_CACHED_DISPLAY_NAME),
                  cachedPicture:
                    picture !== undefined && picture.length <= MAX_CACHED_PICTURE_URL
                      ? picture
                      : undefined,
                }
              : p
          ),
        }));
      },

      setWalletDatabaseCreated: (accountIndexes, created) => {
        const changes = (p: ProfileEntry) =>
          accountIndexes.includes(p.accountIndex) && (p.walletDatabaseCreated === true) !== created;
        // Nothing to change is the usual case at startup, and every `set` is
        // a save of the whole list.
        if (!get().profiles.some(changes)) return;
        set((state) => ({
          profiles: state.profiles.map((p) =>
            changes(p) ? { ...p, walletDatabaseCreated: created } : p
          ),
        }));
      },

      hasPubkey: (pubkey: string) => {
        return get().profiles.some((p) => p.pubkey === pubkey);
      },

      getActiveProfile: () => selectActiveProfile(get()),
    }),
    persistConfig({
      name: 'profile-store',
      storage: AsyncStorage,
      schema: PersistedProfileStore,
      version: PROFILE_STORE_PERSIST_VERSION,
      migrate: migrateProfileStore,
      partialize: (state) => ({
        activeAccountIndex: state.activeAccountIndex,
        profiles: state.profiles,
      }),
      afterHydrate: (state) => {
        if (!state || state.profiles.length === 0) return;
        if (state.profiles.some((p) => p.accountIndex === state.activeAccountIndex)) return;
        // The schema cannot express "the active index is one of these", and a
        // refine that could would discard the whole blob — the failure this
        // store is most exposed to. Repair instead: an active index with no
        // profile behind it makes `activePubkey()` undefined, and
        // `createProfileScopedStorage` then falls back to the BARE key, so
        // every profile-scoped store silently reads and writes unscoped state
        // shared across profiles.
        const fallback = state.profiles[0].accountIndex;
        storeLog.warn('store.profile.active_index_repaired', {
          from: state.activeAccountIndex,
          to: fallback,
        });
        useProfileStore.setState({ activeAccountIndex: fallback });
      },
    })
  )
);

/** The active account's key now. Compared with a key taken earlier, it asks about this moment only. */
export const activePubkey = (): string | undefined =>
  selectActivePubkey(useProfileStore.getState());
registerActiveAccount(activePubkey);

/** Watches that `pubkey` stays the active account; switching away and back still counts as changed. */
export function captureActiveProfile(pubkey: string) {
  const initial = useProfileStore.getState();
  let current = selectActivePubkey(initial) === pubkey;
  const dispose = useProfileStore.subscribe((state) => {
    if (
      state.activeAccountIndex !== initial.activeAccountIndex ||
      selectActivePubkey(state) !== pubkey
    )
      current = false;
  });
  return {
    check: () => {
      if (!current) throw new Error('Profile changed');
    },
    dispose,
  };
}
