import { registerAccountScoped } from '@/shared/lib/account/accountRegistry';
import { verifyNip05 } from 'wallet';
import type { NostrClient } from 'nostr/client';
import { Result, ResultAsync, err, ok, type Result as ResultType } from 'neverthrow';
import { parseProfileMetadata, supersedes } from 'nostr';
import { withSkippedPersistWrites } from '@/shared/lib/cashu/profileScopedStorage';
import { nostrLog } from '@/shared/lib/logger';
import { buildNostrDataLayer } from '@/shared/lib/nostr/buildNostrDataLayer';
import type { PublishError, PublishResult } from '@/shared/lib/nostr/publish/types';
import {
  MAX_FUTURE_SEC,
  nextReplaceableCreatedAt,
  publishToRelaysRead,
  readForEdit,
} from '@/shared/lib/nostr/ownReplaceableEvent';
import { activePubkey, useProfileStore } from '@/shared/stores/global/profileStore';
import {
  OwnProfileSnapshotSchema,
  useOwnProfileMetadataStore,
  type OwnProfileSnapshot,
  type OwnProfilePatch,
} from '@/shared/stores/profile/ownProfileMetadataStore';

export function applyProfilePatch(
  base: Record<string, unknown>,
  patch: OwnProfilePatch
): Record<string, unknown> {
  const content = { ...base };
  if (patch.name !== undefined) {
    content.display_name = patch.name;
    if (!Object.hasOwn(base, 'name') || base.name === base.display_name) content.name = patch.name;
  }
  for (const field of ['picture', 'lud16', 'nip05', 'about'] as const) {
    const value = patch[field];
    if (value === null) delete content[field];
    else if (value !== undefined) content[field] = value;
  }
  return content;
}
/** Which of two kind-0 snapshots stands, by the rule relays apply. */
const standsOver = (a: OwnProfileSnapshot, b: OwnProfileSnapshot) =>
  supersedes(
    { created_at: a.createdAt, id: a.eventId },
    { created_at: b.createdAt, id: b.eventId }
  );

export function parseOwnProfileSnapshot(event: {
  content: string;
  created_at?: number;
  id: string;
}): OwnProfileSnapshot | null {
  const json = Result.fromThrowable((): unknown => JSON.parse(event.content))();
  if (json.isErr()) return null;
  const parsed = OwnProfileSnapshotSchema.safeParse({
    content: json.value,
    createdAt: event.created_at,
    eventId: event.id,
  });
  return parsed.success ? parsed.data : null;
}

/** Replace the confirmed full kind-0, including fields intentionally removed. */
export function ingestOwnProfileMetadata(
  snapshot: OwnProfileSnapshot,
  pubkey: string,
  accountIndex: number
): void {
  const profile = useProfileStore.getState().getActiveProfile();
  if (profile?.pubkey !== pubkey || profile.accountIndex !== accountIndex) return;
  const store = useOwnProfileMetadataStore.getState();
  if (store.latest && snapshot.createdAt < store.latest.createdAt) return;
  if (store.latest?.eventId === snapshot.eventId) {
    store.clearOptimistic(snapshot.eventId);
    return;
  }
  const metadata = parseProfileMetadata(JSON.stringify(snapshot.content)) ?? {};
  useProfileStore
    .getState()
    .updateProfileMetadata(accountIndex, metadata.displayName ?? metadata.name, metadata.picture);
  const cache = buildNostrDataLayer()?.cache;
  // The cache's ordinary ingestion is additive and preserves undefined fields.
  // A full confirmed own kind-0 must also remove the old avatar/name fields.
  cache?.profiles.delete(pubkey);
  cache?.ingestProfileMetadata({ [pubkey]: metadata }, Date.now(), 'relay');
  store.setLatest(snapshot);
  store.clearOptimistic(snapshot.eventId);
}

export type OwnProfileLoadResult =
  { status: 'found'; snapshot: OwnProfileSnapshot } | { status: 'absent' | 'unavailable' };

/**
 * The profile for the editor's fields, from the pool within three seconds.
 * Only actual relay EOSE can establish absence; SDK timeouts cannot. A save
 * does not build on this alone: it reads the account's relays in full first.
 */
export async function loadOwnProfileMetadata(
  client: NostrClient,
  pubkey: string
): Promise<OwnProfileLoadResult> {
  const remote = await ResultAsync.fromPromise(
    new Promise<OwnProfileLoadResult>((resolve) => {
      const relays = client.relayUrls();
      const answered = new Set<string>();
      let snapshot: OwnProfileSnapshot | null = null;
      let sawEvent = false;
      let settled = false;
      const subscriptions: { stop(): void }[] = [];
      const complete = () => relays.length > 0 && answered.size === relays.length;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        for (const subscription of subscriptions) subscription.stop();
        resolve(
          snapshot
            ? { status: 'found', snapshot }
            : { status: !sawEvent && complete() ? 'absent' : 'unavailable' }
        );
      };
      const timer = setTimeout(finish, 3000);
      for (const url of relays) {
        subscriptions.push(
          client.subscribeRelay(url, [{ kinds: [0], authors: [pubkey] }], {
            onEvent: (event) => {
              if (settled) return;
              sawEvent = true;
              const parsed =
                event.pubkey === pubkey && event.kind === 0 ? parseOwnProfileSnapshot(event) : null;
              if (parsed && (!snapshot || standsOver(parsed, snapshot))) snapshot = parsed;
            },
            onEose: () => {
              answered.add(url);
              if (complete()) finish();
            },
          })
        );
      }
    }),
    () => null
  ).unwrapOr({ status: 'unavailable' } as const);
  const latest = activePubkey() === pubkey ? useOwnProfileMetadataStore.getState().latest : null;
  if (latest && (remote.status !== 'found' || standsOver(latest, remote.snapshot)))
    return { status: 'found', snapshot: latest };
  return remote;
}

type OwnProfilePublishError =
  | (PublishError & { cause?: unknown })
  | {
      type: 'profile-changed' | 'base-unavailable' | 'unexpected' | 'nip05-unverified';
      cause?: unknown;
    };
type OwnProfilePublishArgs = {
  client: NostrClient;
  pubkey: string;
  accountIndex: number;
  patch: OwnProfilePatch;
  initialLoad: OwnProfileLoadResult;
  /** After read, verify, sign and the optimistic overlay, before the relay
   *  publish; only the publish can fail after it. */
  onCommitted?: () => void;
};
type OwnProfilePublish = ResultAsync<PublishResult, OwnProfilePublishError>;
/** One signed-and-sent kind 0; callers whose edits it carries share its result. */
interface Flight {
  client: NostrClient;
  accountIndex: number;
  patch: OwnProfilePatch;
  initialLoad: OwnProfileLoadResult;
  committed: (() => void)[];
  /** Signed and shown: a caller joining now is told at once. */
  didCommit: boolean;
  result: OwnProfilePublish;
}
/** Per pubkey: the publish running now and at most one waiting behind it.
 *  A save made while one runs waits for it (and then reads it as its base),
 *  and later saves fold into the waiting one, so the newest edit is always
 *  the last published and none is dropped. */
const queues = new Map<string, { running?: Flight; queued?: Flight }>();
/** Edits signed and shown but never accepted by a relay, kept per pubkey so
 *  the user can send them again and the reopened editor shows them. */
const unsent = new Map<string, Omit<OwnProfilePublishArgs, 'onCommitted' | 'pubkey'>>();

const samePatch = (a: OwnProfilePatch, b: OwnProfilePatch) =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

/** The edits for this pubkey not yet confirmed by a relay, newest last. */
export function unsentOwnProfilePatch(pubkey: string): OwnProfilePatch | null {
  const queue = queues.get(pubkey);
  const patches = [unsent.get(pubkey)?.patch, queue?.running?.patch, queue?.queued?.patch].filter(
    (patch): patch is OwnProfilePatch => patch !== undefined
  );
  return patches.length ? Object.assign({}, ...patches) : null;
}

/** Send the last unsent edit again, under any newer save still on its way;
 *  null when there is none (or a newer save already took it over), so an old
 *  popup cannot publish an older edit. */
export function retryUnsentOwnProfile(pubkey: string): OwnProfilePublish | null {
  const draft = unsent.get(pubkey);
  if (!draft) return null;
  const patch = unsentOwnProfilePatch(pubkey) ?? draft.patch;
  return publishOwnProfileMetadata({ ...draft, patch, pubkey });
}

export function publishOwnProfileMetadata(args: OwnProfilePublishArgs): OwnProfilePublish {
  const { pubkey, patch, onCommitted } = args;
  const queue = queues.get(pubkey) ?? {};
  queues.set(pubkey, queue);
  const join = (flight: Flight) => {
    if (onCommitted && flight.didCommit) onCommitted();
    else if (onCommitted) flight.committed.push(onCommitted);
    return flight.result;
  };
  if (queue.queued) {
    // Fold into the waiting publish: the newest value of each field wins.
    Object.assign(queue.queued, {
      client: args.client,
      accountIndex: args.accountIndex,
      initialLoad: args.initialLoad,
      patch: { ...queue.queued.patch, ...patch },
    });
    return join(queue.queued);
  }
  // The same edit again (a double tap) is the publish already running.
  if (queue.running && samePatch(queue.running.patch, patch)) return join(queue.running);
  const flight: Flight = {
    client: args.client,
    accountIndex: args.accountIndex,
    patch,
    initialLoad: args.initialLoad,
    committed: onCommitted ? [onCommitted] : [],
    didCommit: false,
    result: undefined as never,
  };
  const running = queue.running;
  flight.result = ResultAsync.fromPromise(
    Promise.resolve(running?.result).then((result) => {
      // Only now is this the running publish; its fields are final.
      if (queue.queued === flight) queue.queued = undefined;
      queue.running = flight;
      // Only an earlier save that did not land goes out under these edits.
      const failed = result?.isErr() ? running?.patch : null;
      flight.patch = { ...unsent.get(pubkey)?.patch, ...failed, ...flight.patch };
      return runFlight(pubkey, flight);
    }),
    (cause): OwnProfilePublishError => ({ type: 'unexpected', cause })
  )
    .andThen((value) => value)
    .mapErr((error) => {
      nostrLog.warn('nostr.profile.publish.failed', { type: error.type });
      return error;
    });
  void flight.result.then(() => {
    if (queue.running === flight) queue.running = undefined;
    if (!queue.running && !queue.queued && queues.get(pubkey) === queue) queues.delete(pubkey);
  });
  if (running) queue.queued = flight;
  else queue.running = flight;
  return flight.result;
}

async function runFlight(
  pubkey: string,
  flight: Flight
): Promise<ResultType<PublishResult, OwnProfilePublishError>> {
  const { client, accountIndex, patch, initialLoad } = flight;
  let eventId: string | undefined;
  let changed = false;
  const isOwner = () =>
    !changed &&
    activePubkey() === pubkey &&
    useProfileStore.getState().getActiveProfile()?.accountIndex === accountIndex;
  const unsubscribe = useProfileStore.subscribe(() => {
    if (!isOwner()) {
      changed = true;
      if (eventId)
        withSkippedPersistWrites(() =>
          useOwnProfileMetadataStore.getState().clearOptimistic(eventId!)
        );
    }
  });
  const run = async (): Promise<ResultType<PublishResult, OwnProfilePublishError>> => {
    const signer = client.signer;
    if (!signer) return err({ type: 'no-signer' });
    if (!isOwner() || signer.pubkey !== pubkey) return err({ type: 'profile-changed' });
    // Build only on a complete read of the account's relays (a relay silent
    // read after read left out), as for every own list; anything less waits.
    const read = await readForEdit(client, pubkey, 0);
    if (!isOwner() || client.signer !== signer) return err({ type: 'profile-changed' });
    if (read.status === 'waiting') return err({ type: 'base-unavailable' });
    const remote = read.newest ? parseOwnProfileSnapshot(read.newest) : null;
    if (read.newest && !remote) return err({ type: 'base-unavailable' });
    // The newest of what the relays read hold, what this device last confirmed
    // and what the editor opened on: the save never builds on an older one.
    const latest = useOwnProfileMetadataStore.getState().latest;
    const base = [remote, latest, initialLoad.status === 'found' ? initialLoad.snapshot : null]
      .filter((snapshot): snapshot is OwnProfileSnapshot => snapshot !== null)
      .reduce<OwnProfileSnapshot | null>(
        (newest, snapshot) => (!newest || standsOver(snapshot, newest) ? snapshot : newest),
        null
      );
    // Relay sync can learn a newer base while identity verification or signing
    // awaits. Stop this save and let a retry read and patch that base afresh.
    const baseIsCurrent = () => {
      const known = useOwnProfileMetadataStore.getState().latest;
      return !known || (base !== null && !standsOver(known, base));
    };
    const profile = useProfileStore.getState().getActiveProfile();
    if (
      !base &&
      (initialLoad.status !== 'absent' ||
        profile?.cachedDisplayName !== undefined ||
        profile?.cachedPicture !== undefined)
    )
      return err({ type: 'base-unavailable' });
    const nowSeconds = Math.floor(Date.now() / 1000);
    const createdAt = nextReplaceableCreatedAt(base?.createdAt, nowSeconds);
    // A base dated ahead is still superseded by +1 (and logged): refusing it
    // would make every later edit unpublishable.
    if (base && base.createdAt > nowSeconds + MAX_FUTURE_SEC)
      nostrLog.warn('nostr.profile.publish.clock_skew', {
        deltaSeconds: base.createdAt - nowSeconds,
      });
    const content = applyProfilePatch(base?.content ?? {}, patch);
    // UI/cache status cannot authorize a changed identity. Verify the exact
    // claim and signing key afresh before creating any signed/public event.
    if (patch.nip05) {
      const verification = await verifyNip05(patch.nip05, pubkey);
      if (!isOwner() || client.signer !== signer) return err({ type: 'profile-changed' });
      if (verification.status !== 'verified') return err({ type: 'nip05-unverified' });
      content.nip05 = verification.identifier;
    }
    if (!baseIsCurrent()) return err({ type: 'base-unavailable' });
    const signed = Result.fromThrowable(
      () =>
        signer.sign({
          kind: 0,
          pubkey,
          created_at: createdAt,
          content: JSON.stringify(content),
          tags: [],
        }),
      (cause): OwnProfilePublishError => ({ type: 'sign-failed', cause })
    )();
    if (signed.isErr()) return err(signed.error);
    const event = signed.value;
    if (!isOwner() || event.pubkey !== pubkey || client.signer !== signer)
      return err({ type: 'profile-changed' });
    if (!baseIsCurrent()) return err({ type: 'base-unavailable' });
    eventId = event.id;
    useOwnProfileMetadataStore
      .getState()
      .setOptimistic({ ...patch, createdAt: event.created_at, eventId });
    // The editor opens on any unsent edit, so this newer one carries it: an
    // old Try again must not republish it over this edit.
    unsent.delete(pubkey);
    flight.didCommit = true;
    for (const committed of flight.committed) committed();
    nostrLog.info('nostr.profile.publish.start', {
      hasPicture: !!content.picture,
      nameChanged:
        patch.name !== undefined &&
        patch.name !== (base?.content.display_name ?? base?.content.name),
    });
    // Exactly the relays read: one that was not read may hold a newer profile.
    const result = await publishToRelaysRead(client, event, read.relays, 'optimistic');
    if (!isOwner() || client.signer !== signer) return err({ type: 'profile-changed' });
    if (result.isErr()) return err(result.error);
    if (isOwner())
      ingestOwnProfileMetadata(
        { content, createdAt: event.created_at, eventId },
        pubkey,
        accountIndex
      );
    nostrLog.info('nostr.profile.publish.ok', { accepted: result.value.accepted.length });
    return ok(result.value);
  };

  const result = await ResultAsync.fromPromise(
    Promise.resolve().then(run),
    (cause): OwnProfilePublishError => ({ type: 'unexpected', cause })
  ).andThen((value) => value);
  if (eventId && isOwner()) {
    useOwnProfileMetadataStore.getState().clearOptimistic(eventId);
    // Signed and shown, then refused by every relay: keep the edit to retry.
    if (result.isErr())
      unsent.set(pubkey, { client, accountIndex, patch: { ...patch }, initialLoad });
  }
  unsubscribe();
  return result;
}

registerAccountScoped(
  'nostr.profile-publish-flights',
  () => {
    queues.clear();
    unsent.clear();
  },
  () => queues.size === 0 && unsent.size === 0
);
