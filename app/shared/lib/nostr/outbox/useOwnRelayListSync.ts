/**
 * @fileoverview Syncs the active profile's NIP-65 relay list with the network.
 *
 * Runs once the account's Nostr client is ready: reads the profile's own `kind:10002` from each
 * saved write relay and each default relay, ingests the newest into the
 * relay-list store, and seeds the pool with those relays. If every one of them
 * answers that no list exists yet, it first-run-publishes the default
 * bootstrap set as the user's `kind:10002` so followers/outbox-aware clients
 * can discover them (`publishDefaultRelayList`), unless the person has an edit of
 * their own waiting to be published, or the account was imported: an imported
 * key was used in another app first, so its list may live on a relay never
 * asked here, and defaults dated now would replace it wherever the two meet.
 * Such an account runs on the defaults and publishes only from Network settings.
 *
 * Only an answer from every asked relay marks the account's list as discovered
 * for this session, which is what lets the follow worker read and publish
 * (`getKnownOwnWriteRelays`). The device cache is never asked. A relay that
 * does not answer is read again straight away until it has been silent for
 * `SILENT_READS_BEFORE_LEFT_OUT` reads in a row; the next read goes without it
 * (`readNewestOwnEvent`), so one dead default relay cannot hold a new account
 * back. A read that failed, or that still did not finish, marks nothing and is
 * tried again on returning to the foreground, when the network comes back,
 * when a relay connects and when the store finishes loading; so is a first-run
 * publish that no relay took. A retry asks every relay an earlier attempt asked as well as
 * the saved ones now: a partial answer is taken into the store, and may have
 * replaced the saved relay that holds the newer list.
 *
 * Ingest-before-publish: defaults are only published when every asked relay
 * says there is NO existing list — an existing list is never clobbered. Deferred via setTimeout
 * (not `runAfterInteractions`, which can stall behind the splash morph) so it
 * never competes with init.
 */
import { useEffect, useRef } from 'react';
import { AppState } from 'react-native';

import type { NostrClient } from 'nostr/client';

import { nostrLog } from '@/shared/lib/logger';
import { readNewestOwnEvent, worthReadingAgain } from '@/shared/lib/nostr/ownReplaceableEvent';
import { RELAY_LIST_KIND, parseRelayList } from '@/shared/lib/nostr/outbox/nip65';
import {
  publishDefaultRelayList,
  relayListRelays,
  trackRelaysAsked,
} from '@/shared/lib/nostr/outbox/publishOwnRelayList';
import { useRelayListStore } from '@/shared/lib/nostr/outbox/relayListStore';
import { seedPool } from '@/shared/lib/nostr/outbox/seedPool';
import { useProfileStore } from '@/shared/stores/global/profileStore';
import { useOfflineStatus } from '@/runtime/connectivity';

const SYNC_DEFER_MS = 1_500;

/**
 * Whether this session's discovery for the account finished, or must be tried
 * again. `asked` holds every relay this session's attempts have asked, and
 * only grows: each of them must answer the same attempt.
 */
async function syncOwnRelayList(
  client: NostrClient,
  pubkey: string,
  asked: Set<string>,
  learned: Set<string>,
  isCancelled: () => boolean
): Promise<'discovered' | 'unanswered'> {
  try {
    let read: Awaited<ReturnType<typeof readNewestOwnEvent>>;
    let attempts = 0;
    do {
      const current = relayListRelays(pubkey);
      if (!current) return 'unanswered';
      for (const url of current) asked.add(url);
      read = await readNewestOwnEvent(client, pubkey, RELAY_LIST_KIND, {
        relays: [...asked],
        leaveOutSilent: true,
      });
      attempts++;
      if (isCancelled()) return 'unanswered';

      if (read.newest) {
        // A list any relay returned is taken in, even before the others answered.
        const entries = parseRelayList({ tags: read.newest.tags });
        for (const entry of entries) if (entry.write) learned.add(entry.url);
        // Older releases saved whole local proposals without a baseline. Keep
        // them until the person reviews them against a fresh complete read.
        if (useRelayListStore.getState().source !== 'local')
          useRelayListStore.getState().setFromRelay(entries, read.newest.created_at ?? 0);
        seedPool(
          client,
          entries.map((e) => e.url)
        );
      }
      // A relay that stays silent is read without after a few reads in a row.
    } while (worthReadingAgain(read, attempts));
    const { newest } = read;
    // Only every relay's answer, but those left out as silent, makes the list
    // known, or says there is none.
    if (read.outcome !== 'complete') {
      nostrLog.warn('nostr.relays.sync_unanswered', { outcome: read.outcome });
      return 'unanswered';
    }
    // A saved proposal is not the discovered remote configuration. Own-list
    // writers wait until it is explicitly reviewed and published.
    if (useRelayListStore.getState().source === 'local') return 'unanswered';
    useRelayListStore.getState().markDiscovered(pubkey);
    if (newest) return 'discovered';

    // The relays hold no list: the defaults are the account's list.
    // First-run-publish them (never clobbers), to the relays just read. An
    // edit the person made before this answer is theirs to publish: it is
    // neither replaced by the defaults nor marked published unsent.
    const { hasPublished } = useRelayListStore.getState();
    if (hasPublished) return 'discovered';
    // Never by itself for an imported account: the person publishes in Network settings.
    const imported = useProfileStore
      .getState()
      .profiles.some((profile) => profile.pubkey === pubkey && profile.source === 'imported');
    if (imported) {
      nostrLog.info('nostr.relays.first_run_left_to_person');
      return 'discovered';
    }
    const published = await publishDefaultRelayList(
      client,
      pubkey,
      { status: 'read', newest: undefined, relays: read.relays, asked: read.asked },
      () => !isCancelled()
    );
    if (published.isOk()) {
      nostrLog.info('nostr.relays.first_run_published');
      return 'discovered';
    }
    // The list stays known; the next trigger reads again and publishes if
    // the relays still hold none.
    nostrLog.warn('nostr.relays.first_run_unpublished', { error: published.error.type });
    return 'unanswered';
  } catch (error) {
    nostrLog.warn('nostr.relays.sync_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    // Tried again on the next trigger. `discoveredFor` may be an earlier
    // client's, so it says nothing about this attempt.
    return 'unanswered';
  }
}

/**
 * @param client  The account's Nostr client, once it is ready.
 * @param pubkey  Active profile hex pubkey.
 */
export function useOwnRelayListSync(
  client: NostrClient | undefined,
  pubkey: string | undefined
): void {
  const { isOffline } = useOfflineStatus();
  const retry = useRef<() => void>(() => undefined);

  useEffect(() => {
    if (!client || !pubkey) return;
    let cancelled = false;
    let phase: 'waiting' | 'reading' | 'unanswered' | 'discovered' = 'waiting';
    const asked = new Set<string>();
    const learned = new Set<string>();
    const untrack = trackRelaysAsked(pubkey, asked, learned);
    const run = async () => {
      phase = 'reading';
      phase = await syncOwnRelayList(client, pubkey, asked, learned, () => cancelled);
    };
    const again = () => {
      if (!cancelled && phase === 'unanswered') void run();
    };

    const timer = setTimeout(() => void run(), SYNC_DEFER_MS);
    const offRelayConnect = client.on('relay:connect', () => again());
    // An attempt that found the store unloaded had nothing to read from.
    const offHydrated = useRelayListStore.persist.onFinishHydration(() => again());
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') again();
    });
    retry.current = again;

    return () => {
      cancelled = true;
      untrack();
      clearTimeout(timer);
      subscription.remove();
      offRelayConnect();
      offHydrated();
      retry.current = () => undefined;
    };
  }, [client, pubkey]);

  useEffect(() => {
    if (!isOffline) retry.current();
  }, [isOffline]);
}
