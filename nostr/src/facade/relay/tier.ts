import { answered, failed, type TierOutcome } from '../../tiers';
import {
  summarizeReviews,
  discoverFromReviews,
  MINT_REVIEW_KIND,
  CASHU_MINT_K,
  type DiscoverMintsRequest,
  type DiscoveredMint,
  type MintReviewsRequest,
  type MintReviewsSummary,
} from '../mint-reviews';
import {
  socialGraphFromEvents,
  type SocialGraph,
  type SocialGraphRequest,
} from '../social-graph';
import {
  DM_ENVELOPE_KINDS,
  type DmEnvelope,
  type DmEnvelopesBundle,
  type DmEnvelopesRequest,
} from '../dm';
import { latestKind0, type ProfilesBundle, type ProfilesRequest } from '../profiles';
import {
  profileSearchHitsFromKind0,
  type ProfileSearchBundle,
  type SearchRequest,
} from '../search';
import { toFeedEvent } from '../event';
import type { NaggFeedEvent } from '../../map/feed';
import type { NostrTierStrategy } from '../strategy';
import type { NostrFilter, RawRelayEvent, RelayConnection } from './protocol';
import { sharedEventVerifier, type EventVerifier } from '../verify';

// ---------------------------------------------------------------------------
// Raw-relay tier (tier 3, the floor)
//
// The honest-decentralisation source: mint reviews, the social graph, DM
// envelopes, profiles and NIP-50 profile search straight off relays. Feature
// ceilings are accepted here (no follower counts, unranked search).
// ---------------------------------------------------------------------------

/**
 * A relay does not say when it cut an answer at its own cap (NIP-11
 * `default_limit`). An inbox page of at least this many envelopes is taken as
 * possibly cut and the next page is asked for; a shorter one is the whole
 * answer. Set low: a false alarm costs one request that returns the boundary
 * envelopes again.
 */
const INBOX_PAGE_FULL_AT = 50;

/**
 * The relays an inbox is read from, when they are not simply the connection's
 * own and can grow while the app runs (the viewer's kind 10050 list arrives, a
 * payment request names another relay).
 */
export interface InboxRelaySet {
  current(): readonly string[];
  /** Called whenever `current()` may have grown. Returns the way to stop. */
  subscribe(listener: () => void): () => void;
}

export type RelayTierConfig = {
  connection: RelayConnection;
  /** Where DM envelopes are read from and listened for. Default: the connection's relays. */
  inboxRelays?: InboxRelaySet;
  /** Checks the events behind profiles and lists. Defaults to the shared verifier. */
  verifier?: EventVerifier;
};

export function createRelayTier(config: RelayTierConfig): NostrTierStrategy {
  /**
   * Per viewer: the relays whose inbox has been read to its end without a
   * `since`. Per RELAY, never by quorum: the others having answered says
   * nothing about what this one holds.
   */
  const verifier = config.verifier ?? sharedEventVerifier;
  const fullyRead = new Map<string, Set<string>>();
  const fullyReadBy = (viewerPubkey: string): Set<string> => {
    let read = fullyRead.get(viewerPubkey);
    if (!read) {
      read = new Set();
      fullyRead.set(viewerPubkey, read);
    }
    return read;
  };

  return {
    tier: 'relay',
    async getMintReviews(request: MintReviewsRequest): Promise<TierOutcome<MintReviewsSummary>> {
      const filter: NostrFilter = {
        kinds: [MINT_REVIEW_KIND],
        '#k': [CASHU_MINT_K],
        '#u': [request.mintUrl],
        limit: request.limit ?? 100,
      };
      const result = await config.connection.request([filter], {
        signal: request.signal,
        timeoutMs: request.timeoutMs,
      });
      return result.match<TierOutcome<MintReviewsSummary>>(
        (events) => answered(summarizeReviews(request.mintUrl, toFeedEvents(events))),
        (error) => failed(error),
      );
    },

    async discoverMints(request: DiscoverMintsRequest): Promise<TierOutcome<DiscoveredMint[]>> {
      const filter: NostrFilter = {
        kinds: [MINT_REVIEW_KIND],
        '#k': [CASHU_MINT_K],
        limit: request.limit ?? 200,
        ...(request.authors && request.authors.length > 0 ? { authors: request.authors } : {}),
      };
      const result = await config.connection.request([filter], {
        signal: request.signal,
        timeoutMs: request.timeoutMs,
      });
      return result.match<TierOutcome<DiscoveredMint[]>>(
        (events) => answered(discoverFromReviews(toFeedEvents(events))),
        (error) => failed(error),
      );
    },

    async getSocialGraph(request: SocialGraphRequest): Promise<TierOutcome<SocialGraph>> {
      // The viewer's own replaceable lists; profiles are fetched separately (the
      // app batches missing kind-0s), so the floor returns follows/relays/mutes.
      const filter: NostrFilter = {
        kinds: [3, 10_002, 10_000],
        authors: [request.pubkey],
      };
      const result = await config.connection.request([filter], {
        signal: request.signal,
        timeoutMs: request.timeoutMs,
      });
      if (result.isErr()) return failed(result.error);
      // A contact list is its author's: a list signed by anyone else, or by
      // nobody, is not this person's follows.
      const events = await verifier.authentic(result.value, { authors: [request.pubkey] });
      return answered(socialGraphFromEvents(request.pubkey, toFeedEvents(events)));
    },

    // NOTE: the relay floor deliberately does NOT implement getProfileStats.
    // Follower counts need a server-side reverse index relays don't have, and
    // even a profile's own kind-3 / joined date is unreliable to fetch off raw
    // relays — so in relay-only mode the facade returns no profile-stats
    // candidate and the app hides the counts rather than showing wrong numbers.

    async getDmEnvelopes(request: DmEnvelopesRequest): Promise<TierOutcome<DmEnvelopesBundle>> {
      // No limit: gift-wrap created_at is randomized, so "the newest N" is not
      // "the latest N to arrive".
      const filter: NostrFilter = { kinds: DM_ENVELOPE_KINDS, '#p': [request.viewerPubkey] };
      const { since } = request;
      if (!config.connection.readEachRelay) {
        // A connection that cannot read per relay: one coherent request.
        const result = await config.connection.request(
          [since !== undefined ? { ...filter, since } : filter],
          { signal: request.signal, timeoutMs: request.timeoutMs },
        );
        return result.match<TierOutcome<DmEnvelopesBundle>>(
          (events) => answered({ envelopes: toDmEnvelopes(events), cursor: null }),
          (error) => failed(error),
        );
      }

      // `since` narrows a relay only after that relay has been read to its end
      // without it. Decided before the read: a mark this read sets is for the next.
      const read = fullyReadBy(request.viewerPubkey);
      const windowed = new Set(since === undefined ? [] : read);
      /** A relay read without a bound either earned its mark or lost it. */
      const note = ({ url, complete }: { url: string; complete: boolean }) => {
        if (windowed.has(url)) return;
        if (complete) read.add(url);
        else read.delete(url);
      };
      const { onLateEnvelopes } = request;
      const inboxRelays = request.relays ?? config.inboxRelays?.current();
      const result = await config.connection.readEachRelay([filter], {
        signal: request.signal,
        timeoutMs: request.timeoutMs,
        pageFullAt: INBOX_PAGE_FULL_AT,
        // A relay that joined the set since the last read has no mark in
        // `fullyReadBy`, so it is asked for everything it holds.
        ...(inboxRelays ? { relays: inboxRelays } : {}),
        filtersFor: (url) => (windowed.has(url) ? [{ ...filter, since }] : undefined),
        ...(onLateEnvelopes
          ? {
              onStraggler: ({ url, complete, events }) => {
                note({ url, complete });
                onLateEnvelopes(toDmEnvelopes(events), { url, complete });
              },
            }
          : {}),
      });
      for (const relay of result.relays) note(relay);
      if (!result.answered) {
        return failed({ type: 'network', message: 'all relays failed', cause: undefined });
      }
      // A relay can't paginate gift wraps by arrival → no cursor: each relay
      // was already followed to the end of what it holds.
      return answered({
        envelopes: toDmEnvelopes(result.events),
        cursor: null,
        incompleteRelays: result.relays.filter((relay) => !relay.complete).map((relay) => relay.url),
      });
    },

    dmLiveSubscribe(
      request: DmEnvelopesRequest,
      onEnvelope: (envelope: DmEnvelope) => void,
    ): () => void {
      // Live counterpart of getDmEnvelopes: an open REQ for the viewer's DM
      // wraps that stays past EOSE. Every attach, the first and each one after
      // a dropped socket, asks for the whole inbox (no since, no limit): a
      // wrap stored while the socket was down can carry any date. The relay
      // `subscribe` drops ids it has delivered before checking a signature, so
      // the replay costs bandwidth and nothing else.
      if (!config.connection.subscribe) return () => {};
      const filters: NostrFilter[] = [{ kinds: DM_ENVELOPE_KINDS, '#p': [request.viewerPubkey] }];
      const relaySet = config.inboxRelays;
      const stop = config.connection.subscribe(
        filters,
        (raw) => {
          const [envelope] = toDmEnvelopes([raw]);
          if (envelope) onEnvelope(envelope);
        },
        ...(relaySet ? [{ relays: relaySet.current() }] : []),
      );
      // A relay that joins the set later is listened on from then; its first
      // REQ is unbounded, so everything it already holds for the viewer arrives.
      const stopWatching = relaySet?.subscribe(() => stop.addRelays?.(relaySet.current()));
      return () => {
        stopWatching?.();
        stop();
      };
    },

    async getProfiles(request: ProfilesRequest): Promise<TierOutcome<ProfilesBundle>> {
      if (request.pubkeys.length === 0) return answered({ profiles: {} });
      const filter: NostrFilter = { kinds: [0], authors: request.pubkeys };
      const result = await config.connection.request([filter], {
        signal: request.signal,
        timeoutMs: request.timeoutMs,
      });
      if (result.isErr()) return failed(result.error);
      // Only a kind-0 signed by one of the people asked for is their profile.
      const events = await verifier.authentic(result.value, { authors: request.pubkeys, kinds: [0] });
      return answered(latestKind0(events));
    },

    async searchProfiles(request: SearchRequest): Promise<TierOutcome<ProfileSearchBundle>> {
      // NIP-50 floor: relays that advertise it full-text-search kind-0; the rest
      // ignore `search` and return nothing. Unranked — no global pagerank here.
      const filter: NostrFilter = {
        kinds: [0],
        search: request.query,
        limit: request.limit ?? 20,
      };
      const result = await config.connection.request([filter], {
        signal: request.signal,
        timeoutMs: request.timeoutMs,
      });
      if (result.isErr()) return failed(result.error);
      // A hit is keyed by the pubkey that signed it: nobody was asked for by
      // name, so the signature is what says whose profile it is.
      const events = await verifier.authentic(result.value, { kinds: [0] });
      return answered({ hits: profileSearchHitsFromKind0(events) });
    },
  };
}

function toDmEnvelopes(events: ReadonlyArray<RawRelayEvent>): DmEnvelope[] {
  const envelopes: DmEnvelope[] = [];
  for (const raw of events) {
    if (typeof raw.id !== 'string' || typeof raw.pubkey !== 'string') continue;
    envelopes.push({
      id: raw.id,
      pubkey: raw.pubkey,
      kind: raw.kind,
      content: typeof raw.content === 'string' ? raw.content : '',
      tags: Array.isArray(raw.tags) ? (raw.tags as string[][]) : [],
      createdAtSec: typeof raw.created_at === 'number' ? raw.created_at : 0,
    });
  }
  return envelopes;
}

function toFeedEvents(events: ReadonlyArray<RawRelayEvent>): NaggFeedEvent[] {
  const out: NaggFeedEvent[] = [];
  for (const raw of events) {
    const event = toFeedEvent(raw);
    if (event) out.push(event);
  }
  return out;
}
