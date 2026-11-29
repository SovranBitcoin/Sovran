import { defineStore as create } from '@/shared/lib/persist/defineStore';
import { supersedes } from 'nostr';
import { persist } from 'zustand/middleware';
import { z } from 'zod';

import { createProfileScopedStorage } from '@/shared/lib/cashu/profileScopedStorage';
import { storeLog } from '@/shared/lib/logger';
import { persistConfig } from '@/shared/lib/persist/persistConfig';
import { tolerantRecord } from '@/shared/lib/persist/tolerant';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One of our own actions on a target event (the `ownEventId` is OUR reaction / repost / reply). */
type EngagementAction = { ownEventId?: string };

/**
 * What we did to a post (feed builds only). Saved; nothing reads it any more.
 */
type EngagementRecord = {
  liked?: EngagementAction;
  reposted?: EngagementAction;
  replied?: EngagementAction;
  /** Newest contributing action's `created_at` (unix seconds), for the recency cap. */
  updatedAt: number;
};

/** Recency cap the v2 migration applies to the folded engagement map. */
const MAX_ENGAGEMENT_ENTRIES = 5000;

/**
 * One person's follow as the person last asked for it. `pending: true` is an
 * intent not yet published in a follow list: a desired state, also after a
 * restart, never proof that a publish is running (that lives in memory, in
 * `followSync`). `pending: false` is only in data older releases wrote; it is
 * shown until the follow list agrees with it.
 */
type FollowOptimisticState = {
  value: boolean;
  pending: boolean;
  updatedAt: number;
};

/**
 * What the saved fields say about the account's own follow list.
 *
 * - `unknown`: no list and no seed was ever loaded for the account.
 * - `known`: a list (from relays) or a seed (from nagg or Primal) was loaded;
 *   `updatedAt` is the newest one's `created_at`, and `eventId` the id of the
 *   list behind it when this session took that list in. The saved fields hold
 *   no id, so after a restart, and after a seed, it is not known.
 *
 * Decoded from the saved fields, which stay as they are. The saved raw tags
 * are never a base for a publish: the stamp is shared with seeds, so they can
 * be older than `updatedAt` says. `followSync` builds only on the list a
 * complete relay read just returned.
 */
export type ContactList =
  { status: 'unknown' } | { status: 'known'; updatedAt: number; eventId: string | undefined };

type EngagementOptimisticState = {
  value: boolean;
  pending: boolean;
  delta: number;
  expectedCount?: number;
  relatedEventId?: string;
  updatedAt: number;
};

/** An unsettled zap a released build recorded. Saved; nothing reads it any more. */
type ZapOptimisticState = {
  deltaSats: number;
  pending: boolean;
  expectedSats?: number;
  updatedAt: number;
};

/** A post a released build zapped. Saved; nothing reads it any more. */
type ZappedRecord = {
  totalSats: number;
  updatedAt: number;
};

interface NostrSocialState {
  contactsTags: string[][];
  contactsContent: string;
  /** unix seconds (kind-3 `created_at`); persisted under this name */
  contactsUpdatedAt: number;
  followingPubkeys: Record<string, true>;
  /**
   * In memory only, never saved: the id of the relay list whose `tags` are
   * `contactsTags`, so a list from the same second can be told apart (the
   * lower id wins). It names the held list only while `tags` is the very array
   * the store holds: a load from storage replaces that array, a seed clears it.
   */
  contactsEvent: { id: string; tags: string[][] } | null;

  engagementByEventId: Record<string, EngagementRecord>;
  deletedRepostOriginalIds: Record<string, number>;
  /** Notes we asked relays to delete (value = requestedAt ms). */
  deletedNoteIds: Record<string, number>;

  optimisticFollowsByPubkey: Record<string, FollowOptimisticState>;
  optimisticLikesByEventId: Record<string, EngagementOptimisticState>;
  optimisticRepostsByEventId: Record<string, EngagementOptimisticState>;
  optimisticZapsByEventId: Record<string, ZapOptimisticState>;
  zappedByEventId: Record<string, ZappedRecord>;
}

interface NostrSocialActions {
  setContactsFromRelay: (params: {
    tags: string[][];
    content: string;
    createdAtSec: number;
    eventId: string;
  }) => void;
  /**
   * Seed the read-side follow set from the tiered facade's social-graph bundle
   * (nagg → Primal → relay). Read-only accelerator: it sets `followingPubkeys`
   * and bumps the LWW gate but NEVER writes `contactsTags`/`content` — the
   * facade's parsed `follows` drop the relay hints and petnames, so only a raw
   * kind-3 can be built on (see `followSync`). LWW-gated by the kind-3
   * `created_at` so a facade seed and a relay delta can't fight — the newer
   * contact list wins.
   */
  seedFollowsFromFacade: (params: { follows: string[]; createdAtSec: number }) => void;
  /** Record the person's tap; `followSync` publishes it. */
  setFollowIntent: (pubkey: string, value: boolean) => void;
  /** Drop the given intents, each only if no newer tap replaced it. */
  settleFollowIntents: (intents: Record<string, FollowOptimisticState>) => void;
  clearSettledFollowOptimistic: () => void;
}

type NostrSocialStore = NostrSocialState & NostrSocialActions;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The id of the held list, when this session took it in. */
function heldContactsEventId(state: NostrSocialState): string | undefined {
  return state.contactsEvent?.tags === state.contactsTags ? state.contactsEvent.id : undefined;
}

function extractFollowingFromTags(tags: string[][]): Record<string, true> {
  const map: Record<string, true> = {};
  for (const tag of tags) {
    if (tag[0] === 'p' && tag[1]) {
      map[tag[1]] = true;
    }
  }
  return map;
}

function sameKeys(a: Record<string, true>, b: Record<string, true>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => b[key]);
}

/**
 * Whether `tags` and `content` are the list the store holds: the same follows
 * and, unless the saved tags are an older list's left under a seed (their
 * follows are not the held ones), the same tags and content.
 */
function holdsHeldList(state: NostrSocialState, tags: string[][], content: string): boolean {
  if (!sameKeys(extractFollowingFromTags(tags), state.followingPubkeys)) return false;
  if (!sameKeys(extractFollowingFromTags(state.contactsTags), state.followingPubkeys)) return true;
  return (
    state.contactsContent === content && JSON.stringify(state.contactsTags) === JSON.stringify(tags)
  );
}

/** Delete a key from a record immutably. */
function omitKey<V>(record: Record<string, V>, key: string): Record<string, V> {
  const next = { ...record };
  delete next[key];
  return next;
}

/** Set a timestamped optimistic entry for a given map key. */
function withOptimisticEntry<V extends { updatedAt: number }>(
  map: Record<string, V>,
  key: string,
  params: Omit<V, 'updatedAt'>
): Record<string, V> {
  return { ...map, [key]: { ...params, updatedAt: Date.now() } as unknown as V };
}

/** Keep only the `max` most-recent entries (by `updatedAt`); no-op under the cap. */
function capByRecency<V extends { updatedAt: number }>(
  map: Record<string, V>,
  max: number
): Record<string, V> {
  const keys = Object.keys(map);
  if (keys.length <= max) return map;
  const kept = keys.sort((a, b) => map[b].updatedAt - map[a].updatedAt).slice(0, max);
  const next: Record<string, V> = {};
  for (const key of kept) next[key] = map[key];
  return next;
}

// --- persisted-shape migration (v1 → v2) -----------------------------------

type LegacyEngagementAction = {
  reactionEventId?: string;
  repostEventId?: string;
  replyEventId?: string;
  updatedAt?: number;
};
type LegacyV1 = {
  likesByEventId?: Record<string, LegacyEngagementAction>;
  repostsByEventId?: Record<string, LegacyEngagementAction>;
  repliedByEventId?: Record<string, LegacyEngagementAction>;
  engagementByEventId?: Record<string, EngagementRecord>;
  [k: string]: unknown;
};

/**
 * v1 → v2: fold the three legacy parallel maps (likes/reposts/repliedByEventId)
 * into the unified `engagementByEventId`. Without this, the v1 blob's old keys
 * are stripped by the schema merge and engagement state silently resets until a
 * slow relay backfill re-derives it (dropping anything older than the backfill
 * window). The values are 1:1 field-compatible, so the fold is lossless.
 */
function v1ToV2(state: unknown): unknown {
  const s = (state ?? {}) as LegacyV1;
  if (!s.likesByEventId && !s.repostsByEventId && !s.repliedByEventId) return s; // already v2 / fresh

  const merged: Record<string, EngagementRecord> = { ...(s.engagementByEventId ?? {}) };
  const fold = (
    map: Record<string, LegacyEngagementAction> | undefined,
    field: 'liked' | 'reposted' | 'replied',
    idKey: 'reactionEventId' | 'repostEventId' | 'replyEventId'
  ) => {
    for (const [target, entry] of Object.entries(map ?? {})) {
      const at = entry.updatedAt ?? 0;
      const rec = merged[target] ?? { updatedAt: 0 };
      merged[target] = {
        ...rec,
        [field]: entry[idKey] ? { ownEventId: entry[idKey] } : {},
        updatedAt: Math.max(rec.updatedAt, at),
      };
    }
  };
  fold(s.likesByEventId, 'liked', 'reactionEventId');
  fold(s.repostsByEventId, 'reposted', 'repostEventId');
  fold(s.repliedByEventId, 'replied', 'replyEventId');

  // Dropped on purpose: the three per-action maps are folded into
  // `engagementByEventId` above and must not survive into v2.
  const {
    likesByEventId: _likes,
    repostsByEventId: _reposts,
    repliedByEventId: _replied,
    ...rest
  } = s;
  return { ...rest, engagementByEventId: capByRecency(merged, MAX_ENGAGEMENT_ENTRIES) };
}

/** Per-store SHAPE migration (vs the cross-store dataMigrations registry). */
export function migrateNostrSocialStore(state: unknown, version: number): unknown {
  let s = state;
  if (version < 2) s = v1ToV2(s);
  return s;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

const INITIAL_STATE: NostrSocialState = {
  contactsTags: [],
  contactsContent: '',
  contactsUpdatedAt: 0,
  followingPubkeys: {},
  contactsEvent: null,
  engagementByEventId: {},
  deletedRepostOriginalIds: {},
  deletedNoteIds: {},
  optimisticFollowsByPubkey: {},
  optimisticLikesByEventId: {},
  optimisticRepostsByEventId: {},
  optimisticZapsByEventId: {},
  zappedByEventId: {},
};

// Bounded schemas - `nostrSocialStore` persists up to three optimistic maps
// that grow unbounded if the user hammers reactions/follows offline. The .max()
// caps below stop a runaway blob from hanging rehydrate; if the limits are hit
// the merge falls back to defaults.
const PersistedEngagementAction = z.looseObject({
  ownEventId: z.string().max(128).optional(),
});
const PersistedEngagementRecord = z.looseObject({
  liked: PersistedEngagementAction.optional(),
  reposted: PersistedEngagementAction.optional(),
  replied: PersistedEngagementAction.optional(),
  updatedAt: z.number().int().nonnegative(),
});
const PersistedFollowOptimistic = z.looseObject({
  value: z.boolean(),
  pending: z.boolean(),
  updatedAt: z.number().int().nonnegative(),
});
const PersistedEngagementOptimistic = z.looseObject({
  value: z.boolean(),
  pending: z.boolean(),
  delta: z.number(),
  expectedCount: z.number().int().optional(),
  relatedEventId: z.string().max(128).optional(),
  updatedAt: z.number().int().nonnegative(),
});

const PersistedZapOptimistic = z.looseObject({
  deltaSats: z.number(),
  pending: z.boolean(),
  expectedSats: z.number().int().optional(),
  updatedAt: z.number().int().nonnegative(),
});

const PersistedZappedRecord = z.looseObject({
  totalSats: z.number(),
  updatedAt: z.number().int().nonnegative(),
});

const PersistedNostrSocialStore = z.object({
  // The newest own kind-3, read with no limit, as it was saved: 0.1.3 stored
  // it as the relay sent it, and any limit here would discard the whole
  // journal. It is what the next follow or unfollow is built from, so it is
  // never clipped, reordered or filtered.
  contactsTags: z.array(z.array(z.string())).default([]),
  contactsContent: z.string().default(''),
  contactsUpdatedAt: z.number().int().nonnegative().default(0),
  // Tolerant: the follow set is a set — the `true` carries no information, so
  // a corrupt value has nothing to fall back to. Bare, one bad entry would
  // reject the blob and take contactsTags, the engagement map and the deleted
  // -note ids with it; contained, it costs exactly the one follow.
  followingPubkeys: tolerantRecord(z.string().max(128), z.literal(true)),
  engagementByEventId: z.record(z.string().max(128), PersistedEngagementRecord).default({}),
  deletedRepostOriginalIds: z
    .record(z.string().max(128), z.number().int().nonnegative())
    .default({}),
  deletedNoteIds: z.record(z.string().max(128), z.number().int().nonnegative()).default({}),
  optimisticFollowsByPubkey: z.record(z.string().max(128), PersistedFollowOptimistic).default({}),
  optimisticLikesByEventId: z
    .record(z.string().max(128), PersistedEngagementOptimistic)
    .default({}),
  optimisticRepostsByEventId: z
    .record(z.string().max(128), PersistedEngagementOptimistic)
    .default({}),
  optimisticZapsByEventId: z.record(z.string().max(128), PersistedZapOptimistic).default({}),
  zappedByEventId: z.record(z.string().max(128), PersistedZappedRecord).default({}),
});

export const useNostrSocialStore = create<NostrSocialStore>({
  name: 'nostr-social-store',
  scope: 'profile',
})(
  persist(
    (set) => ({
      ...INITIAL_STATE,

      // ---- contacts ----

      setContactsFromRelay: ({ tags, content, createdAtSec, eventId }) => {
        set((state) => {
          // Of two lists from the same second the lower id wins, as on relays.
          // Without the held list's id (loaded from storage, or a seed) only
          // the held list itself is taken, which records its id; any other
          // could be the one relays drop, and building on it would lose follows.
          const held = heldContactsEventId(state);
          const sameSecondKept =
            createdAtSec === state.contactsUpdatedAt &&
            (held === undefined
              ? !holdsHeldList(state, tags, content)
              : !supersedes(
                  { created_at: createdAtSec, id: eventId },
                  { created_at: createdAtSec, id: held }
                ));
          if (createdAtSec < state.contactsUpdatedAt || sameSecondKept) {
            storeLog.debug('social.contacts.stale', {
              createdAtSec,
              current: state.contactsUpdatedAt,
            });
            return state;
          }
          const following = extractFollowingFromTags(tags);
          storeLog.info('social.contacts.set', {
            tagCount: tags.length,
            followingCount: Object.keys(following).length,
            createdAtSec,
          });
          return {
            contactsTags: tags,
            contactsContent: content,
            contactsUpdatedAt: createdAtSec,
            followingPubkeys: following,
            contactsEvent: { id: eventId, tags },
          };
        });
      },

      seedFollowsFromFacade: ({ follows, createdAtSec }) => {
        set((state) => {
          // LWW: skip when the authoritative kind-3 (relay sub) already landed
          // an equal-or-newer list. The relay path's own guard uses `<`, so an
          // equal `created_at` there still fills the raw `contactsTags` we leave
          // untouched here.
          if (createdAtSec <= state.contactsUpdatedAt) {
            storeLog.debug('social.contacts.seed.stale', {
              createdAtSec,
              current: state.contactsUpdatedAt,
            });
            return state;
          }
          const following = extractFollowingFromTags(follows.map((pk) => ['p', pk]));
          storeLog.info('social.contacts.seed', {
            followingCount: Object.keys(following).length,
            createdAtSec,
          });
          // Read side only — no `contactsTags`/`content`; the relay sub owns those.
          return {
            followingPubkeys: following,
            contactsUpdatedAt: createdAtSec,
            contactsEvent: null,
          };
        });
      },

      // ---- follow optimistic ----

      setFollowIntent: (pubkey, value) => {
        storeLog.debug('social.follow.intent', { pubkey: pubkey.slice(0, 8), value });
        set((state) => ({
          optimisticFollowsByPubkey: withOptimisticEntry(state.optimisticFollowsByPubkey, pubkey, {
            value,
            pending: true,
          }),
        }));
      },

      settleFollowIntents: (intents) => {
        set((state) => {
          let next = state.optimisticFollowsByPubkey;
          for (const [pubkey, intent] of Object.entries(intents)) {
            const current = next[pubkey];
            if (current?.value === intent.value && current.updatedAt === intent.updatedAt)
              next = omitKey(next, pubkey);
          }
          if (next === state.optimisticFollowsByPubkey) return state;
          storeLog.debug('social.follow.intent.settled', {
            settled: Object.keys(state.optimisticFollowsByPubkey).length - Object.keys(next).length,
          });
          return { optimisticFollowsByPubkey: next };
        });
      },

      clearSettledFollowOptimistic: () => {
        set((state) => {
          const next: Record<string, FollowOptimisticState> = {};
          for (const [pubkey, opt] of Object.entries(state.optimisticFollowsByPubkey)) {
            if (opt.pending || opt.value !== !!state.followingPubkeys[pubkey]) {
              next[pubkey] = opt;
            }
          }
          const cleared =
            Object.keys(state.optimisticFollowsByPubkey).length - Object.keys(next).length;
          if (cleared > 0)
            storeLog.debug('social.follow.settled.clear', {
              cleared,
              remaining: Object.keys(next).length,
            });
          return { optimisticFollowsByPubkey: next };
        });
      },
    }),
    persistConfig({
      name: 'nostr-social-store',
      storage: createProfileScopedStorage(),
      schema: PersistedNostrSocialStore,
      logKey: 'nostr_social',
      version: 2,
      migrate: migrateNostrSocialStore,
      partialize: (state) => ({
        contactsTags: state.contactsTags,
        contactsContent: state.contactsContent,
        contactsUpdatedAt: state.contactsUpdatedAt,
        followingPubkeys: state.followingPubkeys,
        engagementByEventId: state.engagementByEventId,
        deletedRepostOriginalIds: state.deletedRepostOriginalIds,
        deletedNoteIds: state.deletedNoteIds,
        optimisticFollowsByPubkey: state.optimisticFollowsByPubkey,
        optimisticLikesByEventId: state.optimisticLikesByEventId,
        optimisticRepostsByEventId: state.optimisticRepostsByEventId,
        optimisticZapsByEventId: state.optimisticZapsByEventId,
        zappedByEventId: state.zappedByEventId,
      }),
    })
  )
);

// ---------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------

export function selectContactList(state: NostrSocialState): ContactList {
  const loaded =
    state.contactsUpdatedAt > 0 ||
    state.contactsTags.length > 0 ||
    !!state.contactsContent ||
    Object.keys(state.followingPubkeys).length > 0;
  return loaded
    ? { status: 'known', updatedAt: state.contactsUpdatedAt, eventId: heldContactsEventId(state) }
    : { status: 'unknown' };
}

/** Follows and unfollows the person asked for that no published list holds yet. */
export function selectFollowIntents(
  state: NostrSocialState
): Record<string, FollowOptimisticState> {
  const intents: Record<string, FollowOptimisticState> = {};
  for (const [pubkey, entry] of Object.entries(state.optimisticFollowsByPubkey))
    if (entry.pending) intents[pubkey] = entry;
  return intents;
}

export const selectIsFollowingPubkey = (pubkey: string) => (state: NostrSocialStore) => {
  const optimistic = state.optimisticFollowsByPubkey[pubkey];
  if (optimistic) return optimistic.value;
  return !!state.followingPubkeys[pubkey];
};
