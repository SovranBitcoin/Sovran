/**
 * @fileoverview `useOwnEventsSync` — one long-lived, app-level relay
 * subscription for our own profile and follow list (kind 0/3), hydrating the
 * canonical own-state stores so they're authoritative everywhere. It does NOT
 * use nagg — own state is relay-direct (see ADR 0002).
 *
 *   kind 0 → profileStore metadata
 *   kind 3 → nostrSocialStore.setContactsFromRelay (follows)
 */
import {
  ingestOwnProfileMetadata,
  ownProfileDatedAhead,
  parseOwnProfileSnapshot,
} from '@/shared/lib/nostr/profile/publishOwnProfileMetadata';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Filter } from 'nostr-tools/filter';
import type { VerifiedEvent } from 'nostr-tools/pure';
import type { NostrClient, RelaySubscriptionHandle } from 'nostr/client';
import { useFollowSync } from './useFollowSync';
import { useMuteListSync } from './useMuteListSync';

import { nostrLog } from '@/shared/lib/logger';
import { useNostrClient } from '@/runtime/nostrClient';
import { useNostrKeysContext } from '@/shared/providers/NostrKeysProvider';
import { selectActivePubkey, useProfileStore } from '@/shared/stores/global/profileStore';
import { useNostrSocialStore } from '@/shared/stores/profile/nostrSocialStore';
import { useOwnProfileMetadataStore } from '@/shared/stores/profile/ownProfileMetadataStore';

import { Contacts, Metadata } from 'nostr-tools/kinds';
import { supersedes } from 'nostr';

/**
 * Keeps `filters` open on every pool relay, live for cross-client updates: a
 * relay that drops is asked again when it reconnects, and a relay added later
 * is asked when it first connects. Each event id is delivered once.
 */
function subscribeEveryRelay(
  client: NostrClient,
  filters: Filter[],
  onEvent: (event: VerifiedEvent) => void
): () => void {
  const open = new Map<string, RelaySubscriptionHandle>();
  const seen = new Set<string>();
  const ask = (url: string) => {
    if (open.has(url)) return;
    const handle = client.subscribeRelay(url, filters, {
      onEvent: (event) => {
        if (seen.has(event.id)) return;
        seen.add(event.id);
        onEvent(event);
      },
      onEose: () => undefined,
      onError: () => {
        open.delete(url);
      },
    });
    if (!client.disposed) open.set(url, handle);
  };
  client.relayUrls().forEach(ask);
  const offConnect = client.on('relay:connect', ask);
  return () => {
    offConnect();
    for (const handle of open.values()) handle.stop();
    open.clear();
  };
}

interface OwnSyncEvent {
  id: string;
  kind: number;
  pubkey: string;
  content: string;
  tags: string[][];
  created_at: number;
}

/** The newest event of `kind` in the batch. */
function newestOfKind(events: readonly OwnSyncEvent[], kind: number): OwnSyncEvent | undefined {
  let newest: OwnSyncEvent | undefined;
  for (const event of events)
    if (event.kind === kind && (!newest || supersedes(event, newest))) newest = event;
  return newest;
}

function toOwnSyncEvent(raw: {
  id: string;
  kind: number;
  pubkey: string;
  content?: unknown;
  tags?: unknown;
  created_at?: number;
}): OwnSyncEvent {
  return {
    id: raw.id,
    kind: raw.kind,
    pubkey: raw.pubkey,
    content: typeof raw.content === 'string' ? raw.content : '',
    tags: Array.isArray(raw.tags) ? (raw.tags as string[][]) : [],
    created_at: raw.created_at ?? 0,
  };
}

/**
 * One account's sync: what it has dispatched and the newest profile it
 * applied. Made when that account's keys appear and replaced when they change
 * (`sessionFor`), so nothing one account saw carries over to the next.
 */
type OwnSyncSession = {
  /** The account's pubkey: only events it signed are dispatched, and only while it is active. */
  owner: string;
  /** Event ids already dispatched for `owner`. */
  seen: Set<string>;
  /** The newest profile applied, by `supersedes`; one it does not supersede in a later batch is ignored. */
  profileNewest: { created_at: number; id: string } | null;
};

/** The saved own profile's time and id, the newest this account has applied before. */
function savedProfileNewest(): OwnSyncSession['profileNewest'] {
  const saved = useOwnProfileMetadataStore.getState().latest;
  // A saved profile dated ahead is not one a real profile has to beat.
  if (!saved || ownProfileDatedAhead(saved.createdAt)) return null;
  return { created_at: saved.createdAt, id: saved.eventId };
}

/** Whether `profile` is newer than every profile `session` has applied. One without a time (read as 0) never is. */
function admitsProfile(session: OwnSyncSession, profile: OwnSyncEvent): boolean {
  if (profile.created_at <= 0) return false;
  return !session.profileNewest || supersedes(profile, session.profileNewest);
}

function sessionFor(
  current: OwnSyncSession | null,
  owner: string | undefined
): OwnSyncSession | null {
  if (!owner) return null;
  if (current?.owner === owner) return current;
  return { owner, seen: new Set<string>(), profileNewest: null };
}

export function useOwnEventsSync(): void {
  useMuteListSync();
  useFollowSync();
  const { keys } = useNostrKeysContext();
  const pubkey = keys?.pubkey;
  // Read for its changes only: the check below reads the store as it is now.
  const activePubkey = useProfileStore(selectActivePubkey);

  // Stable per-pubkey filters. Only the profile and follow list are consumed
  // (no build ships a feed), and both are replaceable, so each is asked for
  // alone, newest only, with no time window: a relay applies `since` to every
  // kind, so one last changed before a window would never arrive.
  const filters = useMemo(() => {
    if (!pubkey) return null;
    return [
      { authors: [pubkey], kinds: [Metadata], limit: 1 },
      { authors: [pubkey], kinds: [Contacts], limit: 1 },
    ];
  }, [pubkey]);

  const { client } = useNostrClient();
  // Keyed by the filters they answer, so a new account starts with no events.
  const [received, setReceived] = useState<{ filters: Filter[]; events: VerifiedEvent[] }>();
  const events = received && received.filters === filters ? received.events : undefined;
  useEffect(() => {
    if (!client || !filters) return;
    return subscribeEveryRelay(client, filters, (event) =>
      setReceived((prev) => ({
        filters,
        events: prev?.filters === filters ? [...prev.events, event] : [event],
      }))
    );
  }, [client, filters]);

  const sessionRef = useRef<OwnSyncSession | null>(null);

  useEffect(() => {
    const session = sessionFor(sessionRef.current, pubkey);
    sessionRef.current = session;
    if (!session || !events?.length) return;
    // The profile-scoped stores hold the active account's state. While the keys
    // and the active account disagree (mid-switch) write nothing, and mark
    // nothing seen, so the batch is dispatched once they agree.
    const active = useProfileStore.getState().getActiveProfile();
    if (!active || active.pubkey !== session.owner) return;
    const fresh: OwnSyncEvent[] = [];
    for (const raw of events) {
      const id = raw.id;
      if (!id || session.seen.has(id)) continue;
      const event = toOwnSyncEvent(raw);
      // An event still held from the previous account's subscription.
      if (event.pubkey !== session.owner) continue;
      // A profile dated ahead is left out BEFORE the newest of the batch is
      // chosen, so it cannot hide a usable one. Not marked seen: it is
      // looked at again, and applied, once its date has come round.
      if (event.kind === Metadata && ownProfileDatedAhead(event.created_at)) continue;
      session.seen.add(id);
      // One whose content does not parse can never be applied. Left out here
      // too, as the editor's load does, so it can neither be chosen over a
      // usable profile nor move the newest-applied mark past one.
      if (event.kind === Metadata && !parseOwnProfileSnapshot(event)) continue;
      fresh.push(event);
    }
    if (fresh.length === 0) return;

    const contacts = newestOfKind(fresh, Contacts);
    if (contacts) {
      const social = useNostrSocialStore.getState();
      social.setContactsFromRelay({
        tags: contacts.tags,
        content: contacts.content,
        createdAtSec: contacts.created_at,
        eventId: contacts.id,
      });
      social.clearSettledFollowOptimistic();
    }
    const profile = newestOfKind(fresh, Metadata);
    // A new session starts from the saved profile, so it never replaces it
    // with one it would not have chosen had both arrived together.
    if (!session.profileNewest) session.profileNewest = savedProfileNewest();
    if (profile && admitsProfile(session, profile)) {
      const snapshot = parseOwnProfileSnapshot(profile);
      if (snapshot) {
        ingestOwnProfileMetadata(snapshot, session.owner, active.accountIndex);
        session.profileNewest = { created_at: profile.created_at, id: profile.id };
      }
    }

    nostrLog.debug('nostr.ownsync.ingested', { fresh: fresh.length });
  }, [events, pubkey, activePubkey]);
}
