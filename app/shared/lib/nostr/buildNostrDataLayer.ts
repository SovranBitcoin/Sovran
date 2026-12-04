import { isLegacyMockProfile } from '@/shared/stores/runtime/legacyMockProfiles';
import { setNostrLogger, facade, type NostrLogger } from 'nostr';

import { registerAccountScoped } from '@/shared/lib/account/accountRegistry';
import { log } from '@/shared/lib/logger';
import { onceLoaded } from '@/shared/lib/persist/hydrationOutcome';
import { getNostrTierConfig } from '@/shared/lib/nostr/nostrTierConfig';
import { registerNostrDataLayer } from '@/shared/lib/nostr/dataLayerRegistry';
import { activePubkey, useProfileStore } from '@/shared/stores/global/profileStore';
import {
  cachedProfileToMetadata,
  useNostrMetadataCache,
  type NostrProfileMetadata,
} from '@/shared/stores/global/nostrMetadataCache';

// Debounce window for mirroring the entity cache to durable storage. Coarse
// enough that active browsing doesn't thrash AsyncStorage; fine enough that a
// freshly-seen contact persists well before the next cold start.
const WRITE_BEHIND_DEBOUNCE_MS = 5_000;

// ---------------------------------------------------------------------------
// The tier-selecting Nostr data-layer facade — a PROFILE-SCOPED SINGLETON.
//
// One shared facade (and therefore one shared entity cache) is memoised per
// active profile + tier configuration. Every caller — feed, thread, DM, profile
// search — gets the SAME instance, so a profile fetched for search instantly
// renders in the feed, and a note seen in the feed opens as a thread with no
// refetch. (Previously each call built a fresh facade with a fresh cache, so the
// cache never accumulated across reads.)
//
// On an account switch the layer is disposed through the account registry while
// the old account still owns its storage: its pending profile snapshot is
// written there, its listener is removed and its cache is cleared. A rebuild
// that finds a different pubkey (the first account being created, or a layer
// built again after the dispose) drops the old snapshot instead of writing it,
// because the profile-scoped mirror is by then the new account's. One account
// never serves or stores another's cached data (ADR-0002). Tier toggles (Settings → Network) likewise
// rebuild, so a disabled tier drops out of the nagg → Primal → relay chain.
// ---------------------------------------------------------------------------

let loggerBridged = false;

/** Route the `nostr` package's structured logs into the app logger so the tier trace is visible. */
function bridgeNostrLoggerOnce(): void {
  if (loggerBridged) return;
  loggerBridged = true;
  const bridge: NostrLogger = {
    debug: (event, data) => log.debug(event, data),
    info: (event, data) => log.info(event, data),
    warn: (event, data) => log.warn(event, data),
  };
  setNostrLogger(bridge);
}

type TierConfig = ReturnType<typeof getNostrTierConfig>;

/** Assemble a fresh facade whose tiers reflect the enable/disable toggles. */
function assembleLayer(config: TierConfig): facade.NostrDataLayer | null {
  const tiers: facade.NostrTierStrategy[] = [];

  if (config.primal.enabled) {
    const connection = facade.primal.createPrimalWebSocketConnection({
      url: config.primal.urls,
    });
    tiers.push(facade.primal.createPrimalTier({ connection }));
  }

  if (config.relay.enabled) {
    const connection = facade.relay.createRelayPoolConnection({ relays: [...config.relay.relays] });
    tiers.push(facade.relay.createRelayTier({ connection }));
  }

  if (tiers.length === 0) {
    log.warn('nostr.facade.no_tiers_enabled');
    return null;
  }
  return facade.createNostrDataLayer({ tiers });
}

/** The tiers a layer was built from, copied so a later edit of the source cannot hide a change. */
function snapshotTiers(config: TierConfig) {
  return {
    primalEnabled: config.primal.enabled,
    primalUrls: [...config.primal.urls],
    relayEnabled: config.relay.enabled,
    relays: [...config.relay.relays],
  };
}

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((value, index) => value === b[index]);

function sameTiers(held: ReturnType<typeof snapshotTiers>, config: TierConfig): boolean {
  return (
    held.primalEnabled === config.primal.enabled &&
    held.relayEnabled === config.relay.enabled &&
    sameList(held.primalUrls, config.primal.urls) &&
    sameList(held.relays, config.relay.relays)
  );
}

type LayerMemo = {
  layer: facade.NostrDataLayer;
  tiers: ReturnType<typeof snapshotTiers>;
  pubkey: string | undefined;
  /**
   * Removes the profile-cache write-behind listener. `write` saves a pending
   * snapshot first; `drop` discards it, for when the mirror is no longer this
   * layer's account's.
   */
  teardownPersistence: (pending: 'write' | 'drop') => void;
};

let memo: LayerMemo | null = null;

/**
 * Seed the entity cache (the single profile owner) from the persisted mirror,
 * so non-feed surfaces (DMs, contacts, signer) render saved names and avatars
 * on cold start before any fetch.
 *
 * What is restored depends on what the saved entry can show for itself:
 *
 * - Saved from a verified kind-0 (`verified`, with the event's `created_at`):
 *   restored whole at its real merge order, with the event's id where it was
 *   saved (the same-second tie-break) and with the time it was fetched,
 *   so a profile saved an hour ago is still fresh and is NOT refetched (only
 *   entries past the 24 h window are).
 * - Dated in the future: dropped. The newest date wins a merge, so such an
 *   entry would beat every real update to come; no honest event has one.
 * - Anything else (saved before entries were marked, or never an event):
 *   restored as a display hint. Names and avatars still paint, but it carries
 *   no Lightning address or NIP-05, counts as never fetched, and the verified
 *   kind-0 that is then fetched replaces it whole. That is how a mirror
 *   written by a build that did not check signatures heals.
 */
function seedPersistedProfiles(layer: facade.NostrDataLayer): void {
  const byPubkey = useNostrMetadataCache.getState().byPubkey;
  const verified: Record<string, facade.ProfileMetadata> = {};
  const hints: Record<string, facade.ProfileMetadata> = {};
  const createdAt: Record<string, number> = {};
  const fetchedAt: Record<string, number> = {};
  const eventId: Record<string, string> = {};
  const latest = Math.floor(Date.now() / 1000) + facade.MAX_FUTURE_SKEW_SEC;
  let dropped = 0;
  for (const [pubkey, entry] of Object.entries(byPubkey)) {
    if (isLegacyMockProfile(pubkey, entry)) continue;
    const {
      fetchedAt: savedFetchedAt,
      createdAt: savedCreatedAt,
      verified: savedVerified,
      eventId: savedEventId,
      ...rest
    } = entry;
    if (savedCreatedAt !== undefined && savedCreatedAt > latest) {
      dropped += 1;
      continue;
    }
    if (savedVerified === true && savedCreatedAt !== undefined) {
      verified[pubkey] = rest;
      createdAt[pubkey] = savedCreatedAt;
      fetchedAt[pubkey] = savedFetchedAt;
      if (savedEventId !== undefined) eventId[pubkey] = savedEventId;
    } else {
      hints[pubkey] = rest;
    }
  }
  const counts = {
    verified: Object.keys(verified).length,
    hints: Object.keys(hints).length,
    dropped,
  };
  if (counts.verified + counts.hints + dropped === 0) return;
  layer.cache.ingestVerifiedProfiles(verified, createdAt, 'cache', fetchedAt, eventId);
  layer.cache.ingestProfileHints(hints, 'cache');
  log.debug('nostr.facade.profiles_boot_seeded', counts);
}

/**
 * Mirror the entity cache's profile snapshot to durable storage (write-behind,
 * debounced) so the seed above has data next launch. The entity cache is the
 * single owner; this store is purely its persistent tail. Returns a teardown
 * that removes the listeners and writes or drops a pending snapshot.
 *
 * The saved mirror may not have been read yet when the layer is first built
 * (it is not one of the stores the app waits for). Two rules follow:
 *
 * - The cache is seeded when the read finishes, not only at build, so a layer
 *   built first still paints saved profiles.
 * - Nothing is written until the read has finished, and a write starts from
 *   what the mirror holds and lays the cache over it. A snapshot taken from a
 *   cache that never saw the saved entries cannot replace them with less.
 *
 * The mirror is whichever account is active, so a snapshot is only written
 * while that is still `owner`: a layer built again during an account switch
 * can have its timer fire after the next account's mirror has loaded.
 */
function startProfilePersistence(
  layer: facade.NostrDataLayer,
  owner: string | undefined
): LayerMemo['teardownPersistence'] {
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** A change the cache saw while the mirror could not be written yet. */
  let dirty = false;
  /** The saved mirror could not be read at all: there is nothing on disk to protect. */
  let mirrorUnreadable = false;
  /** Seeding writes what the mirror already holds: not a change to save. */
  let seeding = false;
  let torn = false;
  const mirrorKnown = () => mirrorUnreadable || useNostrMetadataCache.persist.hasHydrated();
  const flush = () => {
    timer = undefined;
    if (activePubkey() !== owner) return;
    if (!mirrorKnown()) {
      dirty = true;
      return;
    }
    dirty = false;
    const records: Record<string, NostrProfileMetadata> = {};
    const latest = Math.floor(Date.now() / 1000) + facade.MAX_FUTURE_SKEW_SEC;
    for (const [pubkey, saved] of Object.entries(useNostrMetadataCache.getState().byPubkey)) {
      // A future-dated entry was not restored (see the seed): it leaves the disk too.
      if (saved.createdAt !== undefined && saved.createdAt > latest) continue;
      if (!isLegacyMockProfile(pubkey, saved)) records[pubkey] = saved;
    }
    for (const record of layer.cache.profiles.values()) {
      const mapped = cachedProfileToMetadata(record);
      if (mapped && record.pubkey && !isLegacyMockProfile(record.pubkey, mapped))
        records[record.pubkey] = mapped;
    }
    useNostrMetadataCache.getState().persistOwnerSnapshot(records);
  };
  const schedule = () => {
    if (timer || seeding) return; // a flush is already scheduled
    timer = setTimeout(flush, WRITE_BEHIND_DEBOUNCE_MS);
  };
  const onMirrorRead = () => {
    if (torn || activePubkey() !== owner) return;
    mirrorUnreadable = false;
    seeding = true;
    try {
      seedPersistedProfiles(layer);
    } finally {
      seeding = false;
    }
    if (dirty) schedule();
  };
  if (useNostrMetadataCache.persist.hasHydrated()) {
    onMirrorRead();
  } else {
    onceLoaded(
      useNostrMetadataCache,
      (loaded) => {
        if (torn || loaded || activePubkey() !== owner) return;
        mirrorUnreadable = true;
        if (dirty) schedule();
      },
      { orFailed: true }
    );
  }
  const unsub = layer.cache.profiles.subscribe(schedule);
  // Every later read too: the mirror is read again when the profile changes.
  const stopHydrationListener = useNostrMetadataCache.persist.onFinishHydration(onMirrorRead);
  return (pending) => {
    torn = true;
    unsub();
    stopHydrationListener();
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
    // Records the cache already observed are not lost with the pending timer.
    if (pending === 'write') flush();
  };
}

/**
 * Seed the active profile's cached name/picture (from profileStore) into the
 * entity cache at low confidence ('cache' rank, seenAt 0) so the viewer's own
 * pfp/name render instantly — notably on the notifications screen, whose targets
 * are the viewer's own posts — with zero fetch. A real kind-0 from any tier
 * overrides it. Re-run on every (re)build so it survives an identity switch.
 */
function seedOwnProfile(layer: facade.NostrDataLayer): void {
  const profile = useProfileStore.getState().getActiveProfile();
  if (!profile?.pubkey) return;
  const { cachedDisplayName, cachedPicture } = profile;
  if (!cachedDisplayName && !cachedPicture) return;
  layer.cache.ingestProfileInfos(
    {
      [profile.pubkey]: {
        name: cachedDisplayName ?? '',
        ...(cachedPicture ? { picture: cachedPicture } : {}),
      },
    },
    'cache'
  );
}

/**
 * The profile-scoped Nostr data-layer singleton (see file header). Returns the
 * memoised facade for the active profile + tier config, rebuilding only when the
 * identity or the toggles change. Returns null when every tier is disabled.
 */
export function buildNostrDataLayer(): facade.NostrDataLayer | null {
  bridgeNostrLoggerOnce();
  const config = getNostrTierConfig();
  const pubkey = activePubkey();

  if (memo && memo.pubkey === pubkey && sameTiers(memo.tiers, config)) return memo.layer;

  // A tier toggle keeps the account, so its pending snapshot is saved. A
  // different pubkey means the mirror now belongs to someone else.
  if (memo) {
    const sameAccount = memo.pubkey === pubkey;
    memo.teardownPersistence(sameAccount ? 'write' : 'drop');
    if (!sameAccount) {
      memo.layer.cache.dispose();
      log.info('nostr.facade.profile_switch_cleared');
    }
  }

  const layer = assembleLayer(config);
  if (layer) {
    seedOwnProfile(layer);
    // Seeds from the saved mirror now if it has been read, else when it is.
    const teardownPersistence = startProfilePersistence(layer, pubkey);
    memo = { layer, tiers: snapshotTiers(config), pubkey, teardownPersistence };
  } else {
    memo = null;
  }
  registerNostrDataLayer(layer);
  return layer;
}

// Runs in the account switch while the old account still owns profile storage.
registerAccountScoped(
  'nostr.data-layer',
  () => {
    if (!memo) return;
    memo.teardownPersistence('write');
    memo.layer.cache.dispose();
    memo = null;
    registerNostrDataLayer(null);
  },
  () => memo === null
);
