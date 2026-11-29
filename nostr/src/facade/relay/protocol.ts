import { getEventHash, verifyEvent } from 'nostr-tools/pure';
import type { WebSocketLike } from '../websocket';
import { createRelaySocketPool, type RelaySocketPool } from './socket-pool';
import { ok, err, type Result } from 'neverthrow';
import { DEFAULT_TIMEOUT_MS, type RequestControls } from '../../timeout';
import type { NaggError } from '../../errors';
import { nostrLog } from '../../log';
import { signedFieldsOf } from '../verify';

// ---------------------------------------------------------------------------
// Raw-relay pool protocol (tier 3, the floor)
//
// The honest-decentralisation tier: standard Nostr relays, many operators. We
// speak the plain relay wire protocol (no cache verbs) across a pool, collect a
// COHERENT set, and resolve only once enough relays have signalled EOSE — the
// "coherent set is ready" primitive without a backend. A short settle window
// after the EOSE quorum lets stragglers land so the set doesn't visibly grow
// right after it renders.
//
//   outbound: ["REQ", subId, filter1, filter2, ...]
//   inbound:  ["EVENT", subId, event] (repeated) / ["EOSE", subId]
//
// Everything is UNTRUSTED. A frame is used only when a filter of its own
// subscription asked for it (kinds, ids, authors, `#x` tags, `since`, `until`)
// and its id is the hash of its own fields; a DM envelope (kinds 4 and 1059)
// has its signature checked as well. All of that happens BEFORE the frame can
// touch anything: an id is recorded as seen only for an event that passed, so
// a frame that borrows an id cannot hide the real event that follows it.
// The transport sits behind `RelayConnection` so the demux/tier logic is fully
// testable against fake sockets.
//
// Sockets: one per relay, shared by every request and listener of this
// connection and told apart by subscription id (`socket-pool.ts` has when one
// opens and closes). A request ends its subscription with CLOSE; it does not
// close the socket.
// ---------------------------------------------------------------------------

export type NostrFilter = {
  ids?: string[];
  authors?: string[];
  kinds?: number[];
  since?: number;
  until?: number;
  limit?: number;
  /** NIP-50 full-text search. Only relays that advertise NIP-50 honour it;
   *  others ignore the field, so a search filter degrades to (no) results. */
  search?: string;
} & { [tag: `#${string}`]: string[] | undefined };

export type RawRelayEvent = {
  id?: string;
  pubkey?: string;
  kind: number;
  content?: string;
  tags?: unknown;
  created_at?: number;
};

/**
 * Kinds whose handling depends on who signed them: the DM envelopes, NIP-17
 * gift wraps and legacy NIP-04. Their signature is checked here, as the frame
 * arrives. Every other kind has its id recomputed here and its signature
 * checked in batches before it is used (`verify.ts`).
 */
const SIGNATURE_CHECKED_KINDS: ReadonlySet<number> = new Set([4, 1059]);
const LIVE_RECONNECT_INITIAL_MS = 1_000;
const LIVE_RECONNECT_MAX_MS = 30_000;
/** Verdicts remembered per connection: an id and a signature, about 200 bytes each. */
const MAX_REMEMBERED_VERDICTS = 5_000;

type SignedEvent = Parameters<typeof verifyEvent>[0];
type SignatureCheck = (event: SignedEvent) => boolean;

/**
 * Signature check that pays for the Schnorr verification once per event per
 * connection: the relay floor returns the whole inbox on every read. A
 * remembered verdict is reused only for the same bytes: the same signature,
 * and fields that still hash to the id. A frame borrowing a verified id for
 * other content is verified in full, and fails.
 */
function createSignatureVerifier(verify: SignatureCheck): (event: SignedEvent) => boolean {
  const verdicts = new Map<string, string>();
  return (event) => {
    if (verdicts.get(event.id) === event.sig && hashesToId(event)) return true;
    let valid = false;
    try {
      valid = verify(signedFieldsOf(event));
    } catch {
      valid = false;
    }
    if (!valid) return false;
    verdicts.set(event.id, event.sig);
    if (verdicts.size > MAX_REMEMBERED_VERDICTS) {
      const oldest = verdicts.keys().next().value;
      if (oldest !== undefined) verdicts.delete(oldest);
    }
    return true;
  };
}

function hashesToId(event: Parameters<typeof getEventHash>[0] & { id: string }): boolean {
  try {
    return getEventHash(event) === event.id;
  } catch {
    // Not serialisable as an event.
    return false;
  }
}

/**
 * Whether an event is one a filter asked for, by every field a relay matches
 * exactly (NIP-01): ids, authors, kinds, `#x` tags, and the `since`/`until`
 * bounds on `created_at` when the filter has them. NIP-50 `search` and `limit`
 * are the relay's to judge. A relay answers the filter; it does not get to
 * hand over a kind, an author, a recipient or a date nobody asked for.
 */
function matchesFilter(event: { [key: string]: unknown }, filter: NostrFilter): boolean {
  if (filter.kinds && !filter.kinds.includes(event.kind as number)) return false;
  if (filter.ids && !filter.ids.includes(event.id as string)) return false;
  if (filter.authors && !filter.authors.includes(event.pubkey as string)) return false;
  if (filter.since !== undefined || filter.until !== undefined) {
    const at = event.created_at;
    if (typeof at !== 'number') return false;
    if (filter.since !== undefined && at < filter.since) return false;
    if (filter.until !== undefined && at > filter.until) return false;
  }
  for (const key in filter) {
    if (!key.startsWith('#')) continue;
    const wanted = filter[key as `#${string}`];
    if (!wanted) continue;
    const name = key.slice(1);
    const tags: unknown[] = Array.isArray(event.tags) ? event.tags : [];
    const tagged = tags.some(
      (tag) => Array.isArray(tag) && tag[0] === name && typeof tag[1] === 'string' && wanted.includes(tag[1]),
    );
    if (!tagged) return false;
  }
  return true;
}

/**
 * An EVENT payload the subscription asked for, whose id is the hash of its own
 * fields; other fields are coerced in `toFeedEvent`. A DM kind has its
 * signature checked as well. Null for anything else.
 *
 * Callers run this FIRST and look at their own bookkeeping (seen ids, the
 * collected set) only with what it returns: a frame that fails occupies
 * nothing and moves nothing.
 */
function readRelayEvent(
  payload: unknown,
  filters: readonly NostrFilter[],
  verifySignature: (event: SignedEvent) => boolean,
): (RawRelayEvent & { id: string }) | null {
  if (!payload || typeof payload !== 'object') return null;
  const { id, kind }: { id?: unknown; kind?: unknown } = payload;
  if (typeof id !== 'string' || typeof kind !== 'number') return null;
  if (!filters.some((filter) => matchesFilter(payload as { [key: string]: unknown }, filter))) return null;
  const event = payload as SignedEvent;
  const authentic = SIGNATURE_CHECKED_KINDS.has(kind) ? verifySignature(event) : hashesToId(event);
  return authentic ? { ...payload, id, kind } : null;
}

/**
 * What one collected event is told apart by. A DM envelope was verified in
 * full on arrival, so its id is enough. Any other kind has only had its id
 * recomputed, and its signature is checked later (`verify.ts`): two frames
 * with one id and different signatures are both kept, so a copy with a bad
 * signature cannot take the place of the valid one that follows it.
 */
function collectKey(event: RawRelayEvent & { id: string }): string {
  if (SIGNATURE_CHECKED_KINDS.has(event.kind)) return event.id;
  const sig: unknown = (event as { sig?: unknown }).sig;
  return typeof sig === 'string' ? `${event.id}:${sig}` : event.id;
}

export interface RelayConnection {
  /**
   * One coherent read. A DM envelope appears once per id. Any other kind is
   * NOT yet signature-checked and can appear once per (id, signature): pass
   * the result through `EventVerifier.authentic` before choosing among them.
   */
  request(
    filters: NostrFilter[],
    controls?: RequestControls,
  ): Promise<Result<RawRelayEvent[], NaggError>>;
  /**
   * Open a LONG-LIVED subscription: `onEvent` fires per (deduped) event as it
   * arrives; the subscription stays open past EOSE. Returns an unsubscribe. This
   * is the one explicit relay seam — the live listener behind a surface session's
   * "Load new". Optional: a connection that can't stream omits it.
   */
  subscribe?(filters: NostrFilter[], onEvent: (event: RawRelayEvent) => void): () => void;
}

export type RelayPoolConfig = {
  relays: string[];
  WebSocketImpl?: new (url: string) => WebSocketLike;
  /**
   * How many relays must signal EOSE before we consider the coherent set ready.
   * Defaults to a simple majority (so one slow/offline relay can't stall the page).
   */
  eoseQuorum?: number;
  /** Grace window (ms) after the EOSE quorum for stragglers to land. Default 50ms. */
  settleMs?: number;
  /** How long a relay's socket stays open with no subscription on it. Default 5s. */
  idleCloseMs?: number;
  /** Subscriptions one socket carries before another is opened to the same relay. Default 8. */
  maxSubscriptionsPerSocket?: number;
  /** Signature check for DM envelopes (tests count calls). Defaults to nostr-tools' `verifyEvent`. */
  verify?: SignatureCheck;
};

export function createRelayPoolConnection(config: RelayPoolConfig): RelayConnection {
  const Ctor =
    config.WebSocketImpl ?? (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
  const settleMs = config.settleMs ?? 50;
  const verifySignature = createSignatureVerifier(config.verify ?? verifyEvent);
  let counter = 0;
  const pool: RelaySocketPool | null = Ctor
    ? createRelaySocketPool({
        WebSocketImpl: Ctor,
        idleCloseMs: config.idleCloseMs ?? 5_000,
        maxSubscriptionsPerSocket: config.maxSubscriptionsPerSocket ?? 8,
      })
    : null;

  return {
    request(filters, controls) {
      if (controls?.signal?.aborted) {
        return Promise.resolve(
          err<RawRelayEvent[], NaggError>({
            type: 'network',
            message: 'Relay request aborted',
            cause: controls.signal.reason,
          }),
        );
      }
      const relays = config.relays.filter((r) => r.length > 0);
      if (!pool || relays.length === 0) {
        return Promise.resolve(
          err<RawRelayEvent[], NaggError>({
            type: 'network',
            message: !pool ? 'no WebSocket implementation available' : 'no relays configured',
            cause: undefined,
          }),
        );
      }

      const quorum = Math.max(1, Math.min(config.eoseQuorum ?? Math.ceil(relays.length / 2), relays.length));
      nostrLog.debug('nostr.relay.subscribe', { relays: relays.length, quorum, filters: filters.length });

      return new Promise<Result<RawRelayEvent[], NaggError>>((resolve) => {
        const subId = `sov-${++counter}`;
        /** Validated events, by `collectKey`. */
        const collected = new Map<string, RawRelayEvent>();
        /** Per relay: how to end the subscription, and whether the relay said anything. */
        const subscriptions: { url: string; end: () => void; heard: boolean }[] = [];
        const startedAt = Date.now();
        let eoseCount = 0;
        let closedCount = 0;
        let anyResponded = false;
        let settleTimer: ReturnType<typeof setTimeout> | null = null;
        let settled = false;

        const timeoutMs = controls?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const hardTimer = setTimeout(() => finish('timeout'), timeoutMs);
        const onAbort = () => finish('done');

        function finish(reason: 'done' | 'timeout' = 'done') {
          if (settled) return;
          settled = true;
          clearTimeout(hardTimer);
          controls?.signal?.removeEventListener('abort', onAbort);
          if (settleTimer) clearTimeout(settleTimer);
          for (const subscription of subscriptions) {
            // A relay that was asked and said nothing for the whole timeout is
            // on a socket that may be dead without knowing it: do not reuse it.
            if (reason === 'timeout' && !subscription.heard) pool?.discard(subscription.url, subId);
            subscription.end();
          }
          const events = [...collected.values()];
          if (events.length === 0 && !anyResponded) {
            nostrLog.warn('nostr.relay.failed', { relays: relays.length, durationMs: Date.now() - startedAt });
            resolve(err({ type: 'network', message: 'all relays failed', cause: undefined }));
            return;
          }
          nostrLog.debug('nostr.relay.resolved', {
            events: events.length,
            eoseCount,
            quorum,
            durationMs: Date.now() - startedAt,
          });
          resolve(ok(events));
        }

        function maybeSettle() {
          if (settled || settleTimer) return;
          if (eoseCount >= quorum) {
            settleTimer = setTimeout(() => finish('done'), settleMs);
          }
        }

        controls?.signal?.addEventListener('abort', onAbort, { once: true });

        for (const url of relays) {
          // Each relay's terminal state counts ONCE, or one dead relay would
          // count twice and prematurely drive closedCount past the threshold.
          let terminal = false;
          let receivedEose = false;
          const markClosed = () => {
            if (terminal) return;
            terminal = true;
            closedCount += 1;
            if (closedCount >= relays.length) finish();
          };
          const state = { url, end: () => {}, heard: false };
          const end = pool.subscribe(url, subId, filters, {
            onFrame(message) {
              if (settled) return;
              anyResponded = true;
              state.heard = true;
              if (message[0] === 'EVENT') {
                const raw = readRelayEvent(message[2], filters, verifySignature);
                if (!raw) return;
                const key = collectKey(raw);
                if (!collected.has(key)) collected.set(key, raw);
              } else if (message[0] === 'EOSE' && !receivedEose) {
                receivedEose = true;
                eoseCount += 1;
                maybeSettle();
              }
            },
            onClosed: markClosed,
          });
          if (!end) {
            markClosed();
            continue;
          }
          state.end = end;
          subscriptions.push(state);
        }
      });
    },

    subscribe(filters, onEvent) {
      const relays = config.relays.filter((r) => r.length > 0);
      if (!pool || relays.length === 0) return () => {};

      const seen = new Set<string>();
      const activeEnds = new Map<string, () => void>();
      const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
      const reconnectDelays = new Map<string, number>();
      let closed = false;
      nostrLog.debug('nostr.relay.listen', { relays: relays.length, filters: filters.length });

      const attach = (url: string) => {
        if (closed) return;
        const subId = `sov-live-${++counter}`;
        const end = pool.subscribe(url, subId, filters, {
          onFrame(message) {
            if (closed) return;
            // Healthy traffic resets the reconnect backoff for this relay.
            reconnectDelays.delete(url);
            // Stay open past EOSE — a live listener only cares about EVENTs.
            if (message[0] !== 'EVENT') return;
            // Validated first: only an event that passed is looked up in, or
            // added to, the ids already delivered.
            const candidate = readRelayEvent(message[2], filters, verifySignature);
            if (!candidate || seen.has(candidate.id)) return;
            seen.add(candidate.id);
            onEvent(candidate);
          },
          onClosed: () => {
            activeEnds.delete(url);
            if (closed || reconnectTimers.has(url)) return;
            const delay = reconnectDelays.get(url) ?? LIVE_RECONNECT_INITIAL_MS;
            reconnectDelays.set(url, Math.min(delay * 2, LIVE_RECONNECT_MAX_MS));
            const timer = setTimeout(() => {
              reconnectTimers.delete(url);
              attach(url);
            }, delay);
            reconnectTimers.set(url, timer);
          },
        });
        if (end) {
          activeEnds.set(url, end);
        } else if (!closed && !reconnectTimers.has(url)) {
          const delay = reconnectDelays.get(url) ?? LIVE_RECONNECT_INITIAL_MS;
          reconnectDelays.set(url, Math.min(delay * 2, LIVE_RECONNECT_MAX_MS));
          const timer = setTimeout(() => {
            reconnectTimers.delete(url);
            attach(url);
          }, delay);
          reconnectTimers.set(url, timer);
        }
      };

      for (const url of relays) attach(url);

      return () => {
        if (closed) return;
        closed = true;
        for (const timer of reconnectTimers.values()) clearTimeout(timer);
        reconnectTimers.clear();
        for (const end of activeEnds.values()) end();
        activeEnds.clear();
      };
    },
  };
}
