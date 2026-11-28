import { getEventHash, verifyEvent } from 'nostr-tools/pure';
import type { WebSocketLike } from '../websocket';
import { createRelaySocketPool, type RelaySocketPool } from './socket-pool';
import { ok, err, type Result } from 'neverthrow';
import { DEFAULT_TIMEOUT_MS, type RequestControls } from '../../timeout';
import type { NaggError } from '../../errors';
import { nostrLog } from '../../log';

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
// Everything is UNTRUSTED and validated at the demux. Events are de-duped by id
// across relays. The transport sits behind `RelayConnection` so the demux/tier
// logic is fully testable against fake sockets.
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

const GIFT_WRAP_KIND = 1059;
const LIVE_RECONNECT_INITIAL_MS = 1_000;
const LIVE_RECONNECT_MAX_MS = 30_000;
/** Verdicts remembered per connection: an id and a signature, about 200 bytes each. */
const MAX_REMEMBERED_VERDICTS = 5_000;

type SignatureCheck = (event: Parameters<typeof verifyEvent>[0]) => boolean;

/**
 * Gift-wrap signature check that pays for the Schnorr verification once per
 * event per connection. A remembered verdict is reused only for the same
 * bytes: the same signature, and fields that still hash to the id. A frame
 * borrowing a verified id for other content is verified in full, and fails.
 */
function createGiftWrapVerifier(verify: SignatureCheck): (payload: object, id: string) => boolean {
  const verdicts = new Map<string, string>();
  return (payload, id) => {
    const event = payload as Parameters<typeof verifyEvent>[0];
    const known = verdicts.get(id);
    if (known !== undefined && known === event.sig && hashesTo(event, id)) return true;
    if (!verify(event)) return false;
    verdicts.set(id, event.sig);
    if (verdicts.size > MAX_REMEMBERED_VERDICTS) {
      const oldest = verdicts.keys().next().value;
      if (oldest !== undefined) verdicts.delete(oldest);
    }
    return true;
  };
}

function hashesTo(event: Parameters<typeof getEventHash>[0], id: string): boolean {
  try {
    return getEventHash(event) === id;
  } catch {
    // Not serialisable as an event: let the full check refuse it.
    return false;
  }
}

/**
 * An EVENT payload with the id and kind every consumer keys on; other fields are coerced in `toFeedEvent`.
 * `isDuplicate` runs BEFORE the signature check: an id enters a seen set only
 * after its event verified, so a replayed id costs nothing, and a forged frame
 * under an unseen id still fails and cannot hide the real event after it.
 */
function readRelayEvent(
  payload: unknown,
  isDuplicate: (id: string) => boolean,
  verifyGiftWrap: (payload: object, id: string) => boolean,
): (RawRelayEvent & { id: string }) | null {
  if (!payload || typeof payload !== 'object') return null;
  const { id, kind }: { id?: unknown; kind?: unknown } = payload;
  if (typeof id !== 'string' || typeof kind !== 'number') return null;
  if (isDuplicate(id)) return null;
  if (kind === GIFT_WRAP_KIND && !verifyGiftWrap(payload, id)) return null;
  return { ...payload, id, kind };
}

/** How one relay fared in a per-relay read. */
export type RelayReadReport = {
  url: string;
  /** The relay reached EOSE on every page it was asked for. */
  complete: boolean;
};

/** A relay that finished after `readEachRelay` had resolved. */
export type RelayStraggler = RelayReadReport & {
  /** Events it sent that nothing before it had. */
  events: RawRelayEvent[];
};

export type RelayReadOptions = RequestControls & {
  /** Read only these relays; the connection's own when absent. */
  relays?: readonly string[];
  /** Filters for one relay; `filters` for a relay it returns nothing for. */
  filtersFor?: (url: string) => NostrFilter[] | undefined;
  /**
   * A relay caps what it returns for a filter without `limit` and does not say
   * so. A page holding at least this many events is taken as possibly cut, and
   * the next one is asked for (`until` = the oldest date on the page) until a
   * page is short or brings nothing new. Unset: one page.
   */
  pageFullAt?: number;
  /** Most pages read from one relay. Default 20. */
  maxPages?: number;
  /**
   * Called for each relay that finishes after the read resolved. With it the
   * read resolves once a majority of relays are done (plus the settle window)
   * and the rest keep being read; without it, only when every relay is done.
   */
  onStraggler?: (straggler: RelayStraggler) => void;
};

export type RelayReads = {
  events: RawRelayEvent[];
  /** Every relay asked. One still being read is `complete: false` here and reported again through `onStraggler`. */
  relays: RelayReadReport[];
  /** False when no relay said anything at all. */
  answered: boolean;
};

export interface RelayConnection {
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
  /**
   * Read EACH relay to the end of its own answer. Nothing is decided by
   * quorum: a relay is `complete` only when it itself reached EOSE, so the one
   * relay holding an event is not dropped because the others answered first.
   * Never rejects.
   */
  readEachRelay?(filters: NostrFilter[], options?: RelayReadOptions): Promise<RelayReads>;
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
  /** Signature check for gift wraps (tests count calls). Defaults to nostr-tools' `verifyEvent`. */
  verify?: SignatureCheck;
  /** Source of the 0..1 reconnect jitter (tests pin it). Defaults to `Math.random`. */
  random?: () => number;
};

export function createRelayPoolConnection(config: RelayPoolConfig): RelayConnection {
  const Ctor =
    config.WebSocketImpl ?? (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
  const settleMs = config.settleMs ?? 50;
  const verifyGiftWrap = createGiftWrapVerifier(config.verify ?? verifyEvent);
  const random = config.random ?? Math.random;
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
        const byId = new Map<string, RawRelayEvent>();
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
          const events = [...byId.values()];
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
                const raw = readRelayEvent(message[2], (id) => byId.has(id), verifyGiftWrap);
                if (raw) byId.set(raw.id, raw);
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

    readEachRelay(filters, options = {}) {
      const relays = [...new Set((options.relays ?? config.relays).filter((r) => r.length > 0))];
      const none: RelayReads = {
        events: [],
        relays: relays.map((url) => ({ url, complete: false })),
        answered: false,
      };
      if (!pool || relays.length === 0 || options.signal?.aborted) return Promise.resolve(none);

      const readId = ++counter;
      const maxPages = Math.max(1, options.maxPages ?? 20);
      const { pageFullAt, onStraggler } = options;
      // Stragglers are only left running when someone will be told about them.
      const quorum = onStraggler ? Math.ceil(relays.length / 2) : relays.length;
      nostrLog.debug('nostr.relay.read_each', { relays: relays.length, filters: filters.length });

      return new Promise<RelayReads>((resolve) => {
        const byId = new Map<string, RawRelayEvent & { id: string }>();
        type RelayState = {
          url: string;
          done: boolean;
          complete: boolean;
          heard: boolean;
          pages: number;
          /** Ids this relay has sent, to tell a page that brought nothing new. */
          sent: Set<string>;
          /** Events first seen from this relay after the read resolved. */
          late: RawRelayEvent[];
          subId: string;
          end: () => void;
        };
        const states: RelayState[] = relays.map((url) => ({
          url,
          done: false,
          complete: false,
          heard: false,
          pages: 0,
          sent: new Set(),
          late: [],
          subId: '',
          end: () => {},
        }));
        const startedAt = Date.now();
        let resolved = false;
        let settleTimer: ReturnType<typeof setTimeout> | null = null;

        const hardTimer = setTimeout(() => stopAll(true), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
        const onAbort = () => stopAll(false);
        options.signal?.addEventListener('abort', onAbort, { once: true });

        function resolveNow() {
          if (resolved) return;
          resolved = true;
          if (settleTimer) clearTimeout(settleTimer);
          nostrLog.debug('nostr.relay.read_each.resolved', {
            events: byId.size,
            complete: states.filter((state) => state.complete).length,
            pending: states.filter((state) => !state.done).length,
            durationMs: Date.now() - startedAt,
          });
          resolve({
            events: [...byId.values()],
            relays: states.map(({ url, complete }) => ({ url, complete })),
            answered: states.some((state) => state.heard),
          });
        }

        function relayDone(state: RelayState, complete: boolean) {
          if (state.done) return;
          state.done = true;
          state.complete = complete;
          state.end();
          if (resolved) onStraggler?.({ url: state.url, complete, events: state.late });
          if (states.every((each) => each.done)) {
            clearTimeout(hardTimer);
            options.signal?.removeEventListener('abort', onAbort);
            resolveNow();
            return;
          }
          if (resolved || settleTimer) return;
          if (states.filter((each) => each.complete).length >= quorum) {
            settleTimer = setTimeout(resolveNow, settleMs);
          }
        }

        /** The deadline passed, or the caller left: every relay still being read ends as it stands. */
        function stopAll(timedOut: boolean) {
          for (const state of states) {
            if (state.done) continue;
            // Asked and silent for the whole timeout: the socket may be dead
            // without knowing it, so it is not reused.
            if (timedOut && !state.heard) pool?.discard(state.url, state.subId);
            relayDone(state, false);
          }
        }

        function readPage(state: RelayState, pageFilters: NostrFilter[]) {
          state.pages += 1;
          const subId = `sov-each-${readId}-${states.indexOf(state)}-${state.pages}`;
          state.subId = subId;
          let count = 0;
          let fresh = 0;
          let oldest = Infinity;
          // A socket may answer before `subscribe` has returned the way to end
          // the subscription: remember that it is over, and end it then.
          let stop: (() => void) | null = null;
          let over = false;
          const endPage = () => {
            over = true;
            stop?.();
          };
          state.end = endPage;
          stop = pool!.subscribe(state.url, subId, pageFilters, {
            onFrame(message) {
              if (state.done || state.subId !== subId) return;
              state.heard = true;
              if (message[0] === 'EVENT') {
                const payload: { id?: unknown } | null =
                  message[2] && typeof message[2] === 'object' ? message[2] : null;
                // One another relay already sent: counted towards this page
                // from the verified copy, without checking it again.
                const known = typeof payload?.id === 'string' ? byId.get(payload.id) : undefined;
                const event = known ?? readRelayEvent(message[2], () => false, verifyGiftWrap);
                if (!event) return;
                count += 1;
                if (typeof event.created_at === 'number') oldest = Math.min(oldest, event.created_at);
                if (!state.sent.has(event.id)) {
                  state.sent.add(event.id);
                  fresh += 1;
                }
                if (known) return;
                byId.set(event.id, event);
                if (resolved) state.late.push(event);
                return;
              }
              if (message[0] !== 'EOSE') return;
              const full = pageFullAt !== undefined && count >= pageFullAt;
              // A full page that brought nothing new is a relay repeating
              // itself (it ignores `until`, or every event shares one second).
              if (!full || fresh === 0 || !Number.isFinite(oldest)) {
                relayDone(state, true);
                return;
              }
              if (state.pages >= maxPages) {
                nostrLog.warn('nostr.relay.read_each.page_cap', { pages: state.pages });
                relayDone(state, false);
                return;
              }
              endPage();
              readPage(
                state,
                (options.filtersFor?.(state.url) ?? filters).map((filter) => ({ ...filter, until: oldest })),
              );
            },
            onClosed: () => relayDone(state, false),
          });
          if (!stop) relayDone(state, false);
          else if (over) stop();
        }

        for (const state of states) readPage(state, options.filtersFor?.(state.url) ?? filters);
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

      /** Exponential backoff with jitter, so relays that dropped together do not return together. */
      const scheduleReattach = (url: string) => {
        if (closed || reconnectTimers.has(url)) return;
        const delay = reconnectDelays.get(url) ?? LIVE_RECONNECT_INITIAL_MS;
        reconnectDelays.set(url, Math.min(delay * 2, LIVE_RECONNECT_MAX_MS));
        const timer = setTimeout(
          () => {
            reconnectTimers.delete(url);
            attach(url);
          },
          Math.round(delay * (0.5 + random() / 2)),
        );
        reconnectTimers.set(url, timer);
      };

      // Every attach, the first and each one after a drop, sends the caller's
      // filters unchanged. A re-attach is NOT narrowed to "what is newer than
      // this relay last sent": an event's `created_at` is when its author
      // dated it, not when the relay stored it, so an event stored while the
      // socket was down can carry any date (a gift wrap is backdated, may be
      // published days late, and relays copy events to each other late). The
      // replay is cheap instead: ids already delivered are dropped before any
      // signature check.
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
            const candidate = readRelayEvent(message[2], (id) => seen.has(id), verifyGiftWrap);
            if (!candidate) return;
            seen.add(candidate.id);
            onEvent(candidate);
          },
          onClosed: () => {
            activeEnds.delete(url);
            scheduleReattach(url);
          },
        });
        if (end) activeEnds.set(url, end);
        else scheduleReattach(url);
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
