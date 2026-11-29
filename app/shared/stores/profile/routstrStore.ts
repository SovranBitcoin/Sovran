import { defineStore as create } from '@/shared/lib/persist/defineStore';
import { persist, type PersistOptions, type StateStorage } from 'zustand/middleware';
import { z } from 'zod';
import { createRoutstrPersistence } from '@/shared/lib/routstr/securePersistence';
import { mintLocalId } from '@/shared/lib/id';
import { storeLog } from '@/shared/lib/logger';
import { PersistedLineupSchema, type PersistedLineup } from '@/shared/lib/routstr/lineup';
import { persistConfig } from '@/shared/lib/persist/persistConfig';
import { tolerantRecord, tolerantArray } from '@/shared/lib/persist/tolerant';
import { normalizeNodeUrl } from '@/shared/lib/routstr/providers';

/**
 * The node a version-1 blob was talking to whenever its `nodeBaseUrl` was
 * `null`. Version 1 is the shape 0.1.3 shipped, and in that build `null` was
 * not "no provider": it was the built-in default, and every key minted under
 * it was issued by this node. The default has since been removed, so the fact
 * has to be written down while the blob can still be told apart from a later
 * one — see `migrate`.
 */
const RELEASED_DEFAULT_NODE = 'https://api.routstr.com';

export interface RoutstrMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  attachments?: { localUri: string; mimeType: string; width: number; height: number }[];
  /** The message this one answers or follows; `null` is the conversation root. */
  parentId?: string | null;
  thinkingDurationSec?: number;
  reasoningContent?: string;
  /** Whole sats this answer cost. */
  costSats?: number;
  modelSwitch?: { from: string; to: string };
  /** Sending when the app stopped; cleared on load. */
  pending?: boolean;
}

interface RoutstrSession {
  id: string;
  title: string;
  createdAt: number;
  messages: RoutstrMessage[];
  /** `parentId → activeChildId`: which sibling was shown at each branch. */
  activeChildren?: Record<string, string>;
}

/**
 * A Routstr credential this profile has held, kept so the sats behind it stay
 * reachable.
 *
 * A Routstr key is `sk-<sha256(token)>` — a row in ONE node's database — and it
 * is the only bearer instrument for whatever was deposited. Until now a 401
 * deleted it outright, which made that balance permanently unreachable; and
 * because a node repoint leaves the key addressed at a node that never issued
 * it, a 401 was exactly what a repoint produced.
 */
interface RoutstrAccount {
  apiKey: string;
  /** Issuing provider; old records use their map key when this is absent. */
  nodeBaseUrl?: string | null;
  /** Last balance this key was observed to hold, in msats. A hint for the UI,
   *  never a substitute for asking the node. */
  lastKnownBalanceMsats: number | null;
  archivedAt: number;
  /** Set once the balance has been swept back into the wallet. */
  reclaimedAt: number | null;
}

function withArchivedAccount(
  accounts: Record<string, RoutstrAccount>,
  nodeBaseUrl: string | null,
  apiKey: string,
  balanceMsats: number | null
): Record<string, RoutstrAccount> {
  const node = nodeBaseUrl ?? 'unknown';
  const entries = Object.entries(accounts);
  const match =
    entries.find(
      ([key, account]) => (account.nodeBaseUrl ?? key) === node && account.apiKey === apiKey
    ) ??
    // "Unknown" is the absence of a claim, not a competing one. A key already
    // filed under the node that issued it is the richer record, and a second
    // row for it under `unknown` would be one reclaim can never act on.
    (nodeBaseUrl == null ? entries.find(([, account]) => account.apiKey === apiKey) : undefined);
  const key = match?.[0] ?? (accounts[node] ? mintLocalId('routstr-account') : node);
  const existing = accounts[key];
  return {
    ...accounts,
    [key]: {
      apiKey,
      nodeBaseUrl: nodeBaseUrl ?? existing?.nodeBaseUrl ?? null,
      lastKnownBalanceMsats: existing?.lastKnownBalanceMsats ?? balanceMsats ?? null,
      archivedAt: existing?.archivedAt ?? Date.now(),
      reclaimedAt: existing?.reclaimedAt ?? null,
    },
  };
}

/** A payment in the window between spending and being paid back. */
interface PendingPayment {
  /** The token as sent. It is the lookup key the node refunds against. */
  encoded: string;
  nodeBaseUrl: string;
  /** Coco send operation, so a token the node never redeemed can be undone. */
  operationId: string;
  startedAt: number;
}

interface RoutstrState {
  /** Cashu token or persistent wallet key */
  apiKey: string | null;
  authMode: 'bearer' | 'x-cashu';
  /** Balance in msats */
  balance: number | null;
  /**
   * Superseded credentials, keyed by the node they are BELIEVED to belong to.
   *
   * The key is a hint, not a fact: a repoint can move `nodeBaseUrl` out from
   * under a credential before anything archives it, so the pairing recorded
   * here may be wrong. Reclaim must therefore try each archived key against
   * every node we know of rather than trusting this key — asking a node that
   * never issued it is free and answers `401 key_not_found`.
   */
  legacyAccounts: Record<string, RoutstrAccount>;
  /** What each party said about each provider. Saved; nothing reads it any more. */
  providerClaims: Record<string, ProviderRecord>;
  /** When each provider was last heard from, for eviction only. */
  providerSeenAt: Record<string, number>;
  /** The provider the user had pinned. `null` followed the served one. */
  userNodeBaseUrl: string | null;
  /**
   * Payments handed to a node whose change has not come home yet. Recorded
   * before sending, because the node's refund endpoint accepts the original
   * token: a payment written here can always be asked about again.
   */
  pendingPayments: Record<string, PendingPayment>;
  /** Whether the user is asked before spending. `migrate` at version 2 turned it back on. */
  confirmSpend: boolean;
  selectedModel: string | null;
  /** The last model lineup a 0.1.x build saved. */
  lastKnownLineup: PersistedLineup | null;
  /** Routstr's curated model list, as last fetched by a 0.1.x build. */
  curatedModels: CuratedModelsState | null;
  /** When a served lineup was last applied. */
  serverLineupAt: number | null;
  /** The node the live credential belongs to. */
  nodeBaseUrl: string | null;
  sessions: RoutstrSession[];
  currentSessionId: string | null;
}

interface CuratedModelsState {
  ids: string[];
  blacklistedNodes: string[];
  whitelistedNodes: string[];
  /** The event's `created_at`, in ms. */
  updatedAt: number;
  /** When this device fetched it, for the refresh TTL. */
  fetchedAt: number;
}

interface RoutstrActions {
  /** Mark an archived credential as swept. Keeps the row (the node may still
   *  hold dust, and a refund is idempotent) but stops it being retried. */
  markAccountReclaimed: (nodeBaseUrl: string) => void;
  /** Forget a payment whose change is home, or which was never taken. */
  settlePayment: (id: string) => void;
}

type RoutstrStore = RoutstrState & RoutstrActions;

// Tightly bounded + tolerant: one malformed attachment must never fail the
// whole-blob parse (which would wipe sessions AND the apiKey — the exact
// failure class documented on `createMergeWithSchema`). Invalid arrays
// collapse to [] and drop only the attachments, never the message.
const PersistedChatAttachment = z.object({
  localUri: z.string().max(2048),
  mimeType: z.string().max(64),
  width: z.number().int().nonnegative().catch(0),
  height: z.number().int().nonnegative().catch(0),
});

const PersistedRoutstrMessage = z.looseObject({
  id: z.string().max(128),
  // Deliberately bare: `role` is attribution — catching a bad value to
  // 'assistant' would re-attribute the user's text as model output and
  // replay it to the model as its own words. The per-message safeParse in
  // PersistedRoutstrMessages drops just the bad message instead of the blob.
  // ast-grep-ignore: persisted-enum-needs-catch
  role: z.enum(['user', 'assistant']),
  content: z.string().max(65_536),
  timestamp: z.number().int().nonnegative(),
  attachments: z
    .array(PersistedChatAttachment)
    .max(4)
    .optional()
    .catch(() => []),
  parentId: z.string().max(128).nullable().optional(),
  thinkingDurationSec: z.number().nonnegative().optional(),
  reasoningContent: z.string().max(65_536).optional(),
  costSats: z.number().int().nonnegative().optional(),
  modelSwitch: z.object({ from: z.string(), to: z.string() }).optional().catch(undefined),
  pending: z.boolean().optional(),
});

// A message whose role can't be trusted is dropped alone (a hole in the
// transcript beats mis-attributed model context); the rest of the session
// survives. Dropping a branch parent degrades branch nav for its children,
// which is the acceptable cost.
/**
 * Capacity ceilings, shared by the schema below and by `partialize`.
 *
 * They have to be one constant each, used at both ends. The schema said 1024
 * sessions and `createSession` prepended without a cap, so session 1025 made
 * the blob fail parse — and `createMergeWithSchema` is all-or-nothing, so the
 * next launch discarded the WHOLE store: the API key, every session and its
 * transcript, the last-known lineup and the node override. Tolerance cannot
 * help here (a `.max()` breach rejects the array itself, not an entry), so the
 * projection is what has to respect the ceiling.
 *
 * Sessions are newest-first, so the newest survive; messages are chronological,
 * so the tail does. Dropping the head of a transcript degrades branch nav for
 * whatever pointed at it, which is the cost `PersistedRoutstrMessages` already
 * accepts for a dropped parent.
 */
const MAX_PERSISTED_SESSIONS = 1024;
const MAX_PERSISTED_SESSION_MESSAGES = 10_000;

const PersistedRoutstrMessages = tolerantArray(
  PersistedRoutstrMessage,
  MAX_PERSISTED_SESSION_MESSAGES
);

/**
 * Archived credentials, bounded to what the schema accepts.
 *
 * The ceiling is applied here, like `boundedSessions`, so the blob is trimmed
 * at the one point where store state becomes persisted state rather than at
 * each writer. Eviction is deliberately NOT least-recently-used: a row is a
 * candidate only once it has been reclaimed, because the alternative is
 * deleting the one string that can reach a user's money. If every row is still
 * unreclaimed the record is left over its ceiling — an oversized blob is
 * recoverable; a deleted key is not.
 */
/**
 * Keep the directory bounded, dropping the least recently seen first.
 *
 * Plain recency is right here in a way it is not for `legacyAccounts`: a
 * provider row holds no money, so losing the stalest one costs a menu entry
 * that the next discovery pass restores.
 */
/** Keep the most recently heard-from providers, and say so when any are
 *  dropped. Eviction is silent data loss otherwise: the row simply stops
 *  existing, and re-discovery brings it back stripped of everything only one
 *  party ever said about it. */
function boundedClaims(
  claims: Record<string, ProviderRecord>,
  seenAt: Record<string, number>
): Record<string, ProviderRecord> {
  const entries = Object.entries(claims);
  if (entries.length <= MAX_KNOWN_PROVIDERS) return claims;
  storeLog.info('store.routstr.providers_evicted', {
    held: entries.length,
    bound: MAX_KNOWN_PROVIDERS,
    evicted: entries.length - MAX_KNOWN_PROVIDERS,
  });
  return Object.fromEntries(
    entries.sort(([a], [b]) => (seenAt[b] ?? 0) - (seenAt[a] ?? 0)).slice(0, MAX_KNOWN_PROVIDERS)
  );
}

function boundedAccounts(accounts: Record<string, RoutstrAccount>): Record<string, RoutstrAccount> {
  const entries = Object.entries(accounts);
  if (entries.length <= MAX_ARCHIVED_ACCOUNTS) return accounts;
  const reclaimed = entries
    .filter(([, a]) => a.reclaimedAt != null)
    .sort((a, b) => (a[1].reclaimedAt ?? 0) - (b[1].reclaimedAt ?? 0));
  const dropCount = Math.min(entries.length - MAX_ARCHIVED_ACCOUNTS, reclaimed.length);
  if (dropCount === 0) return accounts;
  const dropped = new Set(reclaimed.slice(0, dropCount).map(([key]) => key));
  storeLog.debug('store.routstr.accounts_evicted', { dropped: dropped.size });
  return Object.fromEntries(entries.filter(([key]) => !dropped.has(key)));
}

/**
 * The session list, bounded to what the schema accepts.
 *
 * Returns the SAME array when nothing exceeds a ceiling — which is every write
 * until a user has 1024 sessions or a 10,000-turn transcript. `persist` calls
 * `partialize` on every state change, so the common path stays a pair of length
 * checks and no allocation. (The serialisation that follows is already linear
 * in the whole persisted state, so even the scan costs nothing against it.)
 *
 * The active session is kept whichever end of the list it is at: trimming the
 * one the user is looking at would drop the turns they are adding right now.
 * Truncating a transcript also prunes `activeChildren` entries whose parent
 * went with the head, so branch navigation is left with no key pointing at a
 * message that is not there.
 */
function boundedSessions(
  sessions: RoutstrSession[],
  currentSessionId: string | null
): RoutstrSession[] {
  const tooMany = sessions.length > MAX_PERSISTED_SESSIONS;
  if (!tooMany && !sessions.some((s) => s.messages.length > MAX_PERSISTED_SESSION_MESSAGES)) {
    return sessions;
  }
  let kept = sessions;
  if (tooMany) {
    kept = sessions.slice(0, MAX_PERSISTED_SESSIONS);
    const active = sessions.find((session) => session.id === currentSessionId);
    if (active && !kept.includes(active)) kept = [...kept.slice(0, -1), active];
  }
  return kept.map((session) =>
    session.messages.length > MAX_PERSISTED_SESSION_MESSAGES ? truncateTranscript(session) : session
  );
}

/**
 * Keep the newest turns, and leave no branch reference aimed at a dropped one.
 *
 * Both halves matter. A retained message whose `parentId` went with the head
 * is an orphan `buildBranchIndex` cannot root, so its siblings collapse into
 * one arbitrary choice and the others become unreachable; re-parenting it to
 * null makes it a root, which is what it now is. An `activeChildren` entry
 * naming either a dropped parent or a dropped child is a saved branch choice
 * pointing at nothing.
 */
function truncateTranscript(session: RoutstrSession): RoutstrSession {
  const kept = session.messages.slice(-MAX_PERSISTED_SESSION_MESSAGES);
  const present = new Set(kept.map((message) => message.id));
  const messages = kept.map((message) =>
    message.parentId != null && !present.has(message.parentId)
      ? { ...message, parentId: null }
      : message
  );
  if (!session.activeChildren) return { ...session, messages };
  const activeChildren = Object.fromEntries(
    Object.entries(session.activeChildren).filter(
      ([parentId, childId]) => present.has(parentId) && present.has(childId)
    )
  );
  return { ...session, messages, activeChildren };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * The session list of an older blob, cut to the ceilings before the schema
 * reads it.
 *
 * Releases up to 0.1.0 saved every session and every turn with no limit, and
 * the schema turns down a list that is too long, which empties the whole
 * store, key included. A ceiling belongs on what is written. What is read has
 * to accept what any release wrote, so it is trimmed here, by the same rule
 * `partialize` uses.
 *
 * A session or turn that is not an object is left out: the trim reads their
 * fields, and the schema would have turned the blob down for a session like
 * that anyway.
 */
function releasedSessionsWithinCeilings(sessions: unknown, currentSessionId: unknown): unknown {
  if (!Array.isArray(sessions)) return sessions;
  const readable = sessions.flatMap((session: unknown) =>
    isRecord(session) && Array.isArray(session.messages)
      ? [{ ...session, messages: session.messages.filter(isRecord) }]
      : []
  );
  return boundedSessions(
    // Only the fields the trim reads are known here. The schema checks the rest.
    readable as unknown as RoutstrSession[],
    typeof currentSessionId === 'string' ? currentSessionId : null
  );
}

type Merge<S> = NonNullable<PersistOptions<S>['merge']>;

/**
 * Lets the store save only after a load has been accepted.
 *
 * A load that the schema turns down, or that throws, leaves the store on
 * defaults, and persist saves whatever the store holds: at once after a
 * migration, otherwise on the next change. Through this store's adapter a save
 * of defaults does more than replace the chat blob. It replaces the key and
 * the recovery tokens in the secure vault with empty values. So after a load
 * that was not accepted, saves are dropped until one is. What is stored stays
 * as it was, for a release that can read it.
 *
 * The cost is that nothing from that session is kept, a newly paid key
 * included. That is the same position the adapter already takes when it
 * cannot read the vault.
 */
function saveOnlyAfterAcceptedLoad(storage: StateStorage) {
  // Nothing has been read yet, so there is nothing a save could replace
  // unseen. The adapter refuses a save over a blob it never read.
  let load: 'accepted' | 'pending' | 'rejected' = 'accepted';
  let refusalLogged = false;
  /**
   * A save arrived while a load was in flight. It cannot be written yet: the
   * load may be turned down, and then it would be a save of defaults. It must
   * not be lost either, since it may carry a key paid for a moment ago. If the
   * load is accepted, the store is saved once more, as it then stands.
   *
   * An account switch never sets this. Its write barrier drops saves before
   * they reach here, on purpose: what is set mid-switch belongs to no account.
   */
  let savedDuringLoad = false;
  const gated: StateStorage = {
    getItem: (name) => {
      load = 'pending';
      refusalLogged = false;
      savedDuringLoad = false;
      return storage.getItem(name);
    },
    setItem: (name, value) => {
      if (load === 'accepted') return storage.setItem(name, value);
      if (load === 'pending') {
        savedDuringLoad = true;
        return;
      }
      if (!refusalLogged) {
        refusalLogged = true;
        storeLog.warn('store.routstr.write_refused', { reason: `load_${load}` });
      }
    },
    removeItem: (name) => storage.removeItem(name),
  };
  return {
    storage: gated,
    /**
     * Wraps `merge`, the one place that learns whether the blob was accepted.
     * `keep` is given the loaded state and the state from before it, when a
     * save was held back during the load, to carry over what must survive.
     */
    watching<S>(merge: Merge<S>, keep: (loaded: S, before: S) => S): Merge<S> {
      return (persisted, current) => {
        const merged = merge(persisted, current);
        // The schema merge hands back `current` itself when it turns a blob down.
        const turnedDown = isRecord(persisted) && merged === current;
        load = turnedDown ? 'rejected' : 'accepted';
        return !turnedDown && savedDuringLoad && merged !== current
          ? keep(merged, current)
          : merged;
      };
    },
    /** The load threw. Nothing was read, so nothing may be saved over it. */
    loadFailed() {
      load = 'rejected';
    },
    /** True once, after an accepted load during which a save was held back. */
    takeSaveOwed(): boolean {
      const owed = load === 'accepted' && savedDuringLoad;
      savedDuringLoad = false;
      return owed;
    },
  };
}

/**
 * What survives from the state the store held while a load was in flight.
 *
 * The stored blob wins for everything it holds, as in any load: it is the
 * account's history, and the state before it was defaults plus seconds of use.
 * Credentials are the exception, because each one is the only route to money
 * already paid. A key or a recovery token set during the load and missing from
 * the blob is kept. The stored key stays the live one; a key set during the
 * load becomes live only if the blob had none, and is otherwise archived,
 * where reclaim can reach it.
 */
function keepCredentialsSetDuringLoad(loaded: RoutstrStore, before: RoutstrStore): RoutstrStore {
  let legacyAccounts = loaded.legacyAccounts ?? {};
  for (const account of Object.values(before.legacyAccounts ?? {})) {
    legacyAccounts = withArchivedAccount(
      legacyAccounts,
      account.nodeBaseUrl ?? null,
      account.apiKey,
      account.lastKnownBalanceMsats ?? null
    );
  }
  const kept: RoutstrStore = {
    ...loaded,
    legacyAccounts,
    pendingPayments: { ...before.pendingPayments, ...loaded.pendingPayments },
  };
  if (!before.apiKey || before.apiKey === loaded.apiKey) return kept;
  if (loaded.apiKey === null) {
    return {
      ...kept,
      apiKey: before.apiKey,
      balance: before.balance,
      nodeBaseUrl: before.nodeBaseUrl ?? loaded.nodeBaseUrl,
    };
  }
  return {
    ...kept,
    legacyAccounts: withArchivedAccount(
      legacyAccounts,
      before.nodeBaseUrl,
      before.apiKey,
      before.balance
    ),
  };
}

const PersistedRoutstrSession = z.looseObject({
  id: z.string().max(128),
  title: z.string().max(512),
  createdAt: z.number().int().nonnegative(),
  messages: PersistedRoutstrMessages,
  activeChildren: z.record(z.string().max(128), z.string().max(128)).optional(),
});

/**
 * Archived credentials never expire on a clock. Eviction is balance-aware by
 * construction: only rows already reclaimed, or holding no key, are
 * candidates. A pure LRU here would delete the one string that can reach a
 * user's money, which is the failure this whole record exists to prevent.
 */
// nagg caps its own payload at 256 rows. Holding fewer than that meant a
// healthy network evicted rows the user could still see — and because
// eviction refreshes on every observation, WHICH rows was close to arbitrary.
// A record is a few hundred bytes; the bound is there to stop unbounded
// growth, not to be reached.
const MAX_KNOWN_PROVIDERS = 256;

/** One party's statement. Every field optional and tolerant: a source that
 *  starts sending a shape we did not expect costs that field, not the row. */
const PersistedProviderClaim = z.looseObject({
  name: z.string().max(200).optional().catch(undefined),
  description: z.string().max(2000).optional().catch(undefined),
  version: z.string().max(64).optional().catch(undefined),
  pubkey: z.string().max(128).optional().catch(undefined),
  /** Empty means it publishes no list, which reads as "any mint". */
  mints: tolerantArray(z.string().max(512), 32).optional().catch(undefined),
  /** True when its catalog carried at least one `tinfoil-` model. Absent until
   *  a catalog has been read for it — absence of evidence. */
  e2ee: z.boolean().optional().catch(undefined),
});

/** A source this build no longer knows is dropped rather than kept as an
 *  unranked claim: the ladder is the whole contract, and a claim outside it
 *  would have no standing to be shown by. */
const PersistedProviderRecord = z.looseObject({
  claims: z
    .partialRecord(
      z.enum(['self', 'announcement', 'aggregator', 'peer', 'catalog', 'legacy']),
      PersistedProviderClaim
    )
    .default({})
    .catch(() => ({})),
});

type ProviderRecord = z.infer<typeof PersistedProviderRecord>;

const MAX_ARCHIVED_ACCOUNTS = 32;

const PersistedRoutstrAccount = z.looseObject({
  apiKey: z.string().max(8192),
  nodeBaseUrl: z.string().max(512).nullable().default(null).catch(null),
  lastKnownBalanceMsats: z.number().nullable().default(null).catch(null),
  archivedAt: z.number().int().nonnegative().default(0).catch(0),
  reclaimedAt: z.number().int().nonnegative().nullable().default(null).catch(null),
});

// `tolerantRecord` rather than a bare `z.record` on purpose: under `z.record`
// one malformed row rejects the record, and through `createMergeWithSchema`
// the whole blob — so a single bad entry would take every OTHER provider's key
// with it. Here it loses one row.
const PersistedLegacyAccounts = tolerantRecord(z.string().max(512), PersistedRoutstrAccount);

const PersistedPendingPayment = z.looseObject({
  encoded: z.string().max(65_536),
  nodeBaseUrl: z.string().max(512),
  operationId: z.string().max(128),
  startedAt: z.number().int().nonnegative().default(0).catch(0),
});

const PersistedRoutstrStore = z.object({
  authMode: z.enum(['bearer', 'x-cashu']).default('bearer').catch('bearer'),
  serverLineupAt: z.number().int().nonnegative().nullable().default(null).catch(null),
  apiKey: z.string().max(8192).nullable().default(null),
  balance: z.number().nullable().default(null),
  selectedModel: z.string().max(256).nullable().default(null),
  sessions: z.array(PersistedRoutstrSession).max(MAX_PERSISTED_SESSIONS).default([]),
  currentSessionId: z.string().max(128).nullable().default(null),
  // Additive + tolerant (no version bump needed): a malformed snapshot
  // parses to null and the menu just re-derives on next fetch.
  lastKnownLineup: PersistedLineupSchema.nullable().default(null).catch(null),
  // Additive + tolerant: a malformed value parses to null and the app
  // falls back to the built-in default node.
  nodeBaseUrl: z.string().max(512).nullable().default(null).catch(null),
  // Additive.
  legacyAccounts: PersistedLegacyAccounts,
  // Additive + tolerant: a malformed value parses to null, which simply means
  // "follow nagg" — the default.
  userNodeBaseUrl: z.string().max(512).nullable().default(null).catch(null),
  // Additive + tolerant, same reasoning as `legacyAccounts`: one malformed
  // provider row must cost that row, not the directory.
  providerClaims: tolerantRecord(z.string().max(512), PersistedProviderRecord),
  providerSeenAt: tolerantRecord(z.string().max(512), z.number().int().nonnegative()),
  pendingPayments: tolerantRecord(z.string().max(128), PersistedPendingPayment),
  // Additive, and defaulting to ON: spending is the kind of thing that should
  // have to be turned off deliberately, never left off by a parse failure.
  confirmSpend: z.boolean().default(true).catch(true),
  // Additive + tolerant: a malformed list parses to null and the lineup derives
  // against the whole catalog until the relays answer again.
  curatedModels: z
    .object({
      ids: z.array(z.string().max(128)).max(512),
      blacklistedNodes: z.array(z.string().max(512)).max(256).default([]),
      whitelistedNodes: z.array(z.string().max(512)).max(256).default([]),
      updatedAt: z.number().int().nonnegative().default(0),
      fetchedAt: z.number().int().nonnegative().default(0),
    })
    .nullable()
    .default(null)
    .catch(null),
});

const acceptedLoad = saveOnlyAfterAcceptedLoad(
  createRoutstrPersistence({
    // On a first launch the store loads before account 0 has its row and finds
    // nothing. This is the same reload an account switch does.
    onFirstAccount: () => void useRoutstrStore.persist.rehydrate(),
  })
);

export const useRoutstrStore = create<RoutstrStore>({ name: 'routstr-store', scope: 'profile' })(
  persist(
    (set) => ({
      apiKey: null,
      authMode: 'bearer',
      balance: null,
      selectedModel: null,
      lastKnownLineup: null,
      curatedModels: null,
      serverLineupAt: null,
      nodeBaseUrl: null,
      userNodeBaseUrl: null,
      providerClaims: {},
      providerSeenAt: {},
      pendingPayments: {},
      confirmSpend: true,
      legacyAccounts: {},
      sessions: [],
      currentSessionId: null,

      markAccountReclaimed: (nodeBaseUrl) => {
        set((state) => {
          const existing = state.legacyAccounts[nodeBaseUrl];
          if (!existing) return state;
          storeLog.info('store.routstr.account_reclaimed', { node: nodeBaseUrl });
          return {
            legacyAccounts: {
              ...state.legacyAccounts,
              [nodeBaseUrl]: { ...existing, reclaimedAt: Date.now(), lastKnownBalanceMsats: 0 },
            },
          };
        });
      },

      settlePayment: (id) => {
        set((state) => {
          if (!Object.hasOwn(state.pendingPayments, id)) return state;
          const next = { ...state.pendingPayments };
          delete next[id];
          return { pendingPayments: next };
        });
      },
    }),
    persistConfig({
      name: 'routstr-store',
      storage: acceptedLoad.storage,
      // The adapter rebuilds the blob with its secrets; see `preserveUnreadable`.
      preserveUnreadable: false,
      schema: PersistedRoutstrStore,
      // v2: bring back the spend prompt for everyone who had turned it off.
      //
      // `confirmSpend: false` could only ever be written by the "Always allow"
      // button, and the settings toggle its own copy promised ("you can turn
      // this back on in settings") was never built. Removing the button
      // without this would leave exactly those users — the ones who opted out
      // — permanently unprompted before every spend, which is the opposite of
      // what removing it is for. The field is kept (not dropped) so the blob's
      // shape is unchanged and nothing else in it is at risk.
      //
      // v2 also names the issuer of a key that never had one recorded. A
      // version-1 blob with a key and no `nodeBaseUrl` was using the built-in
      // default node, which no longer exists as a default: left alone, the
      // key is archived under `unknown`, and reclaim never sends an
      // unknown-owner key anywhere. This is the last point at which the blob
      // can be told apart from one written after the default was removed, so
      // it is the only point at which the issuer can be recorded as a fact
      // rather than guessed. A blob that does name a node keeps that node.
      //
      // v3: split the single mutable provider record into per-source claims.
      //
      // Everything the old record held is folded into one `legacy` claim,
      // ranked below every real source so the first word from any of them
      // replaces it. A stored name equal to the provider's own hostname is
      // dropped on the way through: that is the fabrication this version
      // exists to stop, it is indistinguishable from a real name once stored,
      // and carrying it forward would let it outrank nothing while still
      // being shown. `seenAt` moves out to its own map — it is housekeeping,
      // and the row must not re-render because a probe said hello.
      version: 3,
      migrate: (state, version) => {
        const blob: Record<string, unknown> = { ...(state as Record<string, unknown> | null) };
        // Every released blob is older than this version, so every one of them
        // passes through here on its first load.
        blob.sessions = releasedSessionsWithinCeilings(blob.sessions, blob.currentSessionId);
        if (version < 2) {
          blob.confirmSpend = true;
          if (typeof blob.apiKey === 'string' && blob.apiKey && blob.nodeBaseUrl == null) {
            blob.legacyAccounts = withArchivedAccount(
              PersistedLegacyAccounts.catch({}).parse(blob.legacyAccounts),
              RELEASED_DEFAULT_NODE,
              blob.apiKey,
              typeof blob.balance === 'number' ? blob.balance : null
            );
          }
        }
        if (version < 3) {
          const legacy = (blob.knownProviders ?? {}) as Record<string, Record<string, unknown>>;
          const claims: Record<string, unknown> = {};
          const seenAt: Record<string, number> = {};
          for (const [baseUrl, provider] of Object.entries(legacy)) {
            if (!provider || typeof provider !== 'object') continue;
            const host = baseUrl.replace(/^https?:\/\//, '');
            const name = typeof provider.name === 'string' ? provider.name : undefined;
            claims[baseUrl] = {
              claims: {
                legacy: {
                  ...(name && name !== host ? { name } : {}),
                  ...(typeof provider.description === 'string'
                    ? { description: provider.description }
                    : {}),
                  ...(typeof provider.version === 'string' ? { version: provider.version } : {}),
                  ...(typeof provider.pubkey === 'string' ? { pubkey: provider.pubkey } : {}),
                  ...(Array.isArray(provider.mints) ? { mints: provider.mints } : {}),
                  ...(typeof provider.e2ee === 'boolean' ? { e2ee: provider.e2ee } : {}),
                },
              },
            };
            seenAt[baseUrl] = typeof provider.seenAt === 'number' ? provider.seenAt : 0;
          }
          blob.providerClaims = claims;
          blob.providerSeenAt = seenAt;
          delete blob.knownProviders;
        }
        return blob;
      },
      partialize: (state) => ({
        apiKey: state.apiKey,
        authMode: state.authMode,
        serverLineupAt: state.serverLineupAt,
        balance: state.balance,
        selectedModel: state.selectedModel,
        // The ceilings are applied HERE, not at each writer. Sessions grow in
        // one place but a session's messages are mirrored from
        // `conversationHistory` through several, and a cap repeated at every
        // writer is a cap that drifts. `partialize` is the one point where
        // store state becomes the persisted blob, so it is where the blob has
        // to be made to fit. Live state is untouched: the running session
        // keeps its full transcript for as long as the app is open.
        sessions: boundedSessions(state.sessions, state.currentSessionId),
        currentSessionId: state.currentSessionId,
        lastKnownLineup: state.lastKnownLineup,
        nodeBaseUrl: state.nodeBaseUrl,
        legacyAccounts: boundedAccounts(state.legacyAccounts),
        providerClaims: boundedClaims(state.providerClaims, state.providerSeenAt),
        providerSeenAt: state.providerSeenAt,
        userNodeBaseUrl: state.userNodeBaseUrl,
        // Age is not evidence of settlement. Keep the only recovery token
        // until the receive/refund path explicitly completes this payment.
        pendingPayments: state.pendingPayments,
        confirmSpend: state.confirmSpend,
        curatedModels: state.curatedModels,
      }),
      afterHydrate: (state, error) => {
        if (error) acceptedLoad.loadFailed();
        if (!state) return;
        state.nodeBaseUrl = state.nodeBaseUrl ?? state.lastKnownLineup?.nodeBaseUrl ?? null;
        // A pinned provider wins over whatever the last lineup left behind —
        // the point of pinning is that a background refresh cannot move the
        // user off it, and a relaunch is not an exception.
        if (
          state.userNodeBaseUrl &&
          state.lastKnownLineup &&
          normalizeNodeUrl(state.lastKnownLineup.nodeBaseUrl ?? '') !==
            normalizeNodeUrl(state.userNodeBaseUrl)
        ) {
          state.lastKnownLineup = null;
          state.serverLineupAt = null;
        }
        // Record the live credential in the archive on the way in, so it is
        // already recoverable before anything this session can clear it. A
        // blob written before `legacyAccounts` existed has no other way to
        // learn about its own key, and that key may be the only route back to
        // a balance sitting on a node the app has since been repointed away
        // from. Idempotent: an existing row is left alone.
        state.legacyAccounts ??= {};
        const liveKey = state.apiKey;
        if (liveKey) {
          state.legacyAccounts = withArchivedAccount(
            state.legacyAccounts,
            state.nodeBaseUrl,
            liveKey,
            state.balance
          );
        }
        // Drop transient `pending: true` flags — any user message marked
        // pending at persist time (e.g. app killed mid-send) resolves to
        // "not in flight" on the next launch so the user sees a static
        // check rather than a stuck spinner.
        for (const session of state.sessions ?? []) {
          for (const m of session.messages) {
            if (m.pending) m.pending = false;
          }
        }
      },
    })
  )
);

// Set here, not inside the options above, so that block keeps its shape.
// Persist reads `merge` when a load finishes, which is after this line has
// run. If it ever read it sooner, no load would count as accepted and the
// store would stop saving, which the upgrade tests would catch.
const schemaMerge = useRoutstrStore.persist.getOptions().merge;
if (schemaMerge) {
  useRoutstrStore.persist.setOptions({
    merge: acceptedLoad.watching(schemaMerge, keepCredentialsSetDuringLoad),
  });
}
// A save held back during a load that was then accepted: save now, once, what
// the store holds after the load. Otherwise a key paid for in that window
// would live in memory only, until some later change happened to save it.
useRoutstrStore.persist.onFinishHydration(() => {
  if (acceptedLoad.takeSaveOwed()) useRoutstrStore.setState({});
});
