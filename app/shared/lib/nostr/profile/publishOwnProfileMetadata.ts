import { registerAccountScoped } from '@/shared/lib/account/accountRegistry';
import { verifyNip05 } from 'wallet';
import type { NostrClient } from 'nostr/client';
import type { VerifiedEvent } from 'nostr-tools/pure';
import { Result, ResultAsync, err, ok, type Result as ResultType } from 'neverthrow';
import { facade, parseProfileMetadata, supersedes } from 'nostr';
import { withSkippedPersistWrites } from '@/shared/lib/cashu/profileScopedStorage';
import { nostrLog } from '@/shared/lib/logger';
import { buildNostrDataLayer } from '@/shared/lib/nostr/buildNostrDataLayer';
import type { PublishError, PublishResult } from '@/shared/lib/nostr/publish/types';
import {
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
/**
 * Whether an own kind-0 is dated further ahead of this device's clock than
 * the shared verifier allows any profile to be (`facade.MAX_FUTURE_SKEW_SEC`).
 * Such an event is not shown, not saved and not built on, the account's own
 * included: the newest date wins every merge, so it would stand over each
 * real update until its date came round, and an edit built on it would be
 * dated ahead too.
 */
export const ownProfileDatedAhead = (
  createdAt: number,
  nowSeconds = Math.floor(Date.now() / 1000)
) => createdAt > nowSeconds + facade.MAX_FUTURE_SKEW_SEC;

/** The confirmed own profile this device saved, unless it is dated ahead (an earlier build saved those). */
function savedOwnProfile(): OwnProfileSnapshot | null {
  const latest = useOwnProfileMetadataStore.getState().latest;
  return latest && !ownProfileDatedAhead(latest.createdAt) ? latest : null;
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
  // Refused before anything is touched: nothing saved, nothing shown, and
  // what the cache holds for this account stays as it is.
  if (ownProfileDatedAhead(snapshot.createdAt)) {
    nostrLog.warn('nostr.profile.ingest.dated_ahead', {
      deltaSeconds: snapshot.createdAt - Math.floor(Date.now() / 1000),
    });
    return;
  }
  const store = useOwnProfileMetadataStore.getState();
  // A saved snapshot dated ahead does not stand in the way of a real one.
  const saved = savedOwnProfile();
  if (saved?.eventId === snapshot.eventId) {
    store.clearOptimistic(snapshot.eventId);
    return;
  }
  // The relays' rule: the newer one, and of two from the same second the
  // lower id, whichever was seen first.
  if (saved && !standsOver(snapshot, saved)) return;
  const metadata = parseProfileMetadata(JSON.stringify(snapshot.content)) ?? {};
  useProfileStore
    .getState()
    .updateProfileMetadata(accountIndex, metadata.displayName ?? metadata.name, metadata.picture);
  // The snapshot is the account's own kind-0: one this app signed, or one
  // read back through `NostrClient`, which verifies. Written through the
  // cache's own merge, at the event's time and with its id: it replaces every
  // field of an entry it supersedes, removed fields included, and an entry
  // that already stands over it (a newer event another source returned) is
  // left alone. Nothing is evicted first, so a write the cache refuses cannot
  // leave the account without the entry it had.
  buildNostrDataLayer()?.cache.ingestVerifiedProfiles(
    { [pubkey]: metadata },
    { [pubkey]: snapshot.createdAt },
    'relay',
    undefined,
    { [pubkey]: snapshot.eventId }
  );
  // The store keeps the later-dated of two snapshots, so one dated ahead that
  // an earlier build saved would refuse every real profile until its date
  // came round. It is dropped here, as the profile cache drops such entries.
  if (store.latest && !saved) useOwnProfileMetadataStore.setState({ latest: null });
  store.setLatest(snapshot);
  store.clearOptimistic(snapshot.eventId);
}

export type OwnProfileLoadResult =
  { status: 'found'; snapshot: OwnProfileSnapshot } | { status: 'absent' | 'unavailable' };

/**
 * The profile for the editor's fields, from the pool within three seconds.
 * Only actual relay EOSE can establish absence; SDK timeouts cannot. A save
 * does not build on this alone: it reads the account's relays in full first.
 *
 * Every event the relays send is put through the shared verifier (id,
 * signature, author, kind, not dated ahead) BEFORE the newest is chosen, so
 * one that fails cannot hide a usable one. An event that fails still counts
 * as "the relays hold something": the answer is then `unavailable`, never
 * `absent`.
 */
export async function loadOwnProfileMetadata(
  client: NostrClient,
  pubkey: string
): Promise<OwnProfileLoadResult> {
  const remote = await ResultAsync.fromPromise(
    new Promise<OwnProfileLoadResult>((resolve) => {
      const relays = client.relayUrls();
      const answered = new Set<string>();
      const candidates: VerifiedEvent[] = [];
      let settled = false;
      const subscriptions: { stop(): void }[] = [];
      const complete = () => relays.length > 0 && answered.size === relays.length;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        for (const subscription of subscriptions) subscription.stop();
        const absent = candidates.length === 0 && complete();
        void facade.sharedEventVerifier
          .authentic(candidates, { authors: [pubkey], kinds: [0] })
          .then((verified) => {
            let snapshot: OwnProfileSnapshot | null = null;
            for (const event of verified) {
              const parsed = parseOwnProfileSnapshot(event);
              if (parsed && (!snapshot || standsOver(parsed, snapshot))) snapshot = parsed;
            }
            resolve(
              snapshot
                ? { status: 'found', snapshot }
                : { status: absent ? 'absent' : 'unavailable' }
            );
          });
      };
      const timer = setTimeout(finish, 3000);
      for (const url of relays) {
        subscriptions.push(
          client.subscribeRelay(url, [{ kinds: [0], authors: [pubkey] }], {
            onEvent: (event) => {
              if (!settled) candidates.push(event);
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
  const latest = activePubkey() === pubkey ? savedOwnProfile() : null;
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
const inFlight = new Map<string, ResultAsync<PublishResult, OwnProfilePublishError>>();

export function publishOwnProfileMetadata({
  client,
  pubkey,
  accountIndex,
  patch,
  initialLoad,
}: {
  client: NostrClient;
  pubkey: string;
  accountIndex: number;
  patch: OwnProfilePatch;
  initialLoad: OwnProfileLoadResult;
}): ResultAsync<PublishResult, OwnProfilePublishError> {
  const existing = inFlight.get(pubkey);
  if (existing) return existing;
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
    const nowSeconds = Math.floor(Date.now() / 1000);
    // What the relays read hold, what this device last confirmed and what the
    // editor opened on.
    const known = [
      remote,
      useOwnProfileMetadataStore.getState().latest,
      initialLoad.status === 'found' ? initialLoad.snapshot : null,
    ].filter((snapshot): snapshot is OwnProfileSnapshot => snapshot !== null);
    // One of them is dated so far ahead of this device's clock that an edit
    // dated after it (one second later, as relays require) would be beyond
    // what the verifier accepts: no client that checks dates would show it,
    // this one included. It is not a base. Nor is an older one a base beside
    // it: the relays would keep the later-dated profile, and the edit would
    // drop whatever that profile added. The save waits until the date has
    // come round (or a real profile has replaced the saved one).
    const ahead = known.find((snapshot) =>
      ownProfileDatedAhead(snapshot.createdAt + 1, nowSeconds)
    );
    if (ahead) {
      nostrLog.warn('nostr.profile.publish.clock_skew', {
        deltaSeconds: ahead.createdAt - nowSeconds,
      });
      return err({ type: 'base-unavailable' });
    }
    // The newest of them: the save never builds on an older one.
    const base = known.reduce<OwnProfileSnapshot | null>(
      (newest, snapshot) => (!newest || standsOver(snapshot, newest) ? snapshot : newest),
      null
    );
    // Relay sync can learn a newer base while identity verification or signing
    // awaits. Stop this save and let a retry read and patch that base afresh.
    const baseIsCurrent = () => {
      const saved = useOwnProfileMetadataStore.getState().latest;
      return !saved || (base !== null && !standsOver(saved, base));
    };
    const profile = useProfileStore.getState().getActiveProfile();
    if (
      !base &&
      (initialLoad.status !== 'absent' ||
        profile?.cachedDisplayName !== undefined ||
        profile?.cachedPicture !== undefined)
    )
      return err({ type: 'base-unavailable' });
    // Dated by this device's clock. One second past the base only when the
    // base is not older than now (two edits in a second, a clock a little
    // behind): the base is within the verifier's tolerance, so the edit is too.
    const createdAt = nextReplaceableCreatedAt(base?.createdAt, nowSeconds);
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
  const result = ResultAsync.fromPromise(
    Promise.resolve().then(run),
    (cause): OwnProfilePublishError => ({ type: 'unexpected', cause })
  )
    .andThen((value) => value)
    .mapErr((error) => {
      nostrLog.warn('nostr.profile.publish.failed', { type: error.type });
      return error;
    });
  inFlight.set(pubkey, result);
  void result.then(() => {
    if (eventId && isOwner()) useOwnProfileMetadataStore.getState().clearOptimistic(eventId);
    unsubscribe();
    inFlight.delete(pubkey);
  });
  return result;
}

registerAccountScoped(
  'nostr.profile-publish-flights',
  () => {
    inFlight.clear();
  },
  () => inFlight.size === 0
);
