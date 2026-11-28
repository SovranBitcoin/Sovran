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
// Everything is UNTRUSTED. An event is accepted only when a filter of its
// subscription asked for it and its id is the hash of its own fields; DM
// envelopes have their signature checked too. Events are de-duped by id across
// relays, and an id counts as seen only once its event passed those checks.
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
/** How long a socket has to say anything at all after being asked, on return to the foreground. */
const LIVENESS_PROBE_MS = 5_000;
/** Verdicts remembered per connection: an id and a signature, about 200 bytes each. */
const MAX_REMEMBERED_VERDICTS = 5_000;

type SignatureCheck = (event: Parameters<typeof verifyEvent>[0]) => boolean;

/**
 * Signature check that pays for the Schnorr verification once per event per
 * connection. A remembered verdict is reused only for the same bytes: the same
 * signature, and fields that still hash to the id. A frame borrowing a
 * verified id for other content is verified in full, and fails.
 */
function createSignatureVerifier(verify: SignatureCheck): (payload: object, id: string) => boolean {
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
 * Whether an event is one a filter asked for, by the fields a relay matches
 * exactly: ids, authors, kinds and `#x` tags. Dates and NIP-50 `search` are
 * the relay's to judge. A relay answers the filter; it does not get to hand
 * over a kind, an author or a recipient nobody asked for.
 */
function matchesFilter(event: { [key: string]: unknown }, filter: NostrFilter): boolean {
  if (filter.kinds && !filter.kinds.includes(event.kind as number)) return false;
  if (filter.ids && !filter.ids.includes(event.id as string)) return false;
  if (filter.authors && !filter.authors.includes(event.pubkey as string)) return false;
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
 * signature checked as well.
 *
 * `isDuplicate` runs BEFORE any hashing or signature check, and an id enters a
 * seen set only after its event passed them. So a replayed id costs nothing,
 * and a frame that borrows an id (another kind under a wrap's id, or altered
 * content) fails here, occupies nothing, and cannot hide the real event that
 * follows it.
 */
function readRelayEvent(
  payload: unknown,
  filters: readonly NostrFilter[],
  isDuplicate: (id: string) => boolean,
  verifySignature: (payload: object, id: string) => boolean,
): (RawRelayEvent & { id: string }) | null {
  if (!payload || typeof payload !== 'object') return null;
  const { id, kind }: { id?: unknown; kind?: unknown } = payload;
  if (typeof id !== 'string' || typeof kind !== 'number') return null;
  if (!filters.some((filter) => matchesFilter(payload as { [key: string]: unknown }, filter))) return null;
  if (isDuplicate(id)) return null;
  const authentic = SIGNATURE_CHECKED_KINDS.has(kind)
    ? verifySignature(payload, id)
    : hashesTo(payload as Parameters<typeof getEventHash>[0], id);
  return authentic ? { ...payload, id, kind } : null;
}

export type RelaySubscribeOptions = {
  /** Listen on these relays; the connection's own when absent. */
  relays?: readonly string[];
};

/** Ends a live subscription. A connection that can take more relays later says so with `addRelays`. */
export type RelaySubscription = (() => void) & {
  /**
   * Listen on these relays as well. One not already listened on is attached
   * now, with the subscription's filters unchanged: its first REQ is a read of
   * everything it holds.
   */
  addRelays?: (urls: readonly string[]) => void;
};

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
  subscribe?(
    filters: NostrFilter[],
    onEvent: (event: RawRelayEvent) => void,
    options?: RelaySubscribeOptions,
  ): RelaySubscription;
  /**
   * Read EACH relay to the end of its own answer. Nothing is decided by
   * quorum: a relay is `complete` only when it itself reached EOSE, so the one
   * relay holding an event is not dropped because the others answered first.
   * Never rejects.
   */
  readEachRelay?(filters: NostrFilter[], options?: RelayReadOptions): Promise<RelayReads>;
  /**
   * The app went to the background: live subscriptions stop redialling
   * dropped relays. Sockets are left as they are (their fate there is the
   * OS's), and a subscription started while paused still attaches.
   */
  pause?(): void;
  /**
   * The app is back: every live subscription is listening again at once. A
   * relay that dropped is redialled now, with no backoff to wait out; one
   * that still looks attached is asked whether its socket is alive, and is
   * redialled when it says nothing. A resume with no pause before it does nothing.
   */
  resume?(): void;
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
  /** Source of the 0..1 reconnect jitter (tests pin it). Defaults to `Math.random`. */
  random?: () => number;
};

export function createRelayPoolConnection(config: RelayPoolConfig): RelayConnection {
  const Ctor =
    config.WebSocketImpl ?? (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
  const settleMs = config.settleMs ?? 50;
  const verifySignature = createSignatureVerifier(config.verify ?? verifyEvent);
  const random = config.random ?? Math.random;
  let counter = 0;
  /** The app is in the background: see `pause`. */
  let paused = false;
  /** Every open live subscription's way to be paused and resumed. */
  const liveSubscriptions = new Set<{ pause(): void; resume(): void }>();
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
                const raw = readRelayEvent(message[2], filters, (id) => byId.has(id), verifySignature);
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
                const event = known ?? readRelayEvent(message[2], pageFilters, () => false, verifySignature);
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

    subscribe(filters, onEvent, options) {
      const relays = new Set((options?.relays ?? config.relays).filter((r) => r.length > 0));
      if (!pool) return () => {};

      const seen = new Set<string>();
      const activeEnds = new Map<string, () => void>();
      /** Per attached relay: the subscription id it is attached under. */
      const activeSubIds = new Map<string, string>();
      const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
      const reconnectDelays = new Map<string, number>();
      /** Relays that dropped while paused: reattached on resume, not before. */
      const owed = new Set<string>();
      let closed = false;
      nostrLog.debug('nostr.relay.listen', { relays: relays.size, filters: filters.length });

      /** Exponential backoff with jitter, so relays that dropped together do not return together. */
      const scheduleReattach = (url: string) => {
        if (closed || reconnectTimers.has(url)) return;
        if (paused) {
          owed.add(url);
          return;
        }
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
            const candidate = readRelayEvent(message[2], filters, (id) => seen.has(id), verifySignature);
            if (!candidate) return;
            seen.add(candidate.id);
            onEvent(candidate);
          },
          onClosed: () => {
            activeEnds.delete(url);
            activeSubIds.delete(url);
            scheduleReattach(url);
          },
        });
        if (end) {
          activeEnds.set(url, end);
          activeSubIds.set(url, subId);
        } else scheduleReattach(url);
      };

      const control = {
        pause() {
          // A reattach waiting on its backoff becomes one owed on return.
          for (const [url, timer] of reconnectTimers) {
            clearTimeout(timer);
            owed.add(url);
          }
          reconnectTimers.clear();
        },
        resume() {
          if (closed) return;
          for (const url of owed) {
            reconnectDelays.delete(url);
            attach(url);
          }
          owed.clear();
          // A socket the OS killed in the background often reports nothing:
          // the subscription on it looks attached and hears no payment.
          for (const [url, subId] of activeSubIds) pool.probe(url, subId, LIVENESS_PROBE_MS);
        },
      };
      liveSubscriptions.add(control);

      for (const url of relays) attach(url);

      const stop: RelaySubscription = () => {
        if (closed) return;
        closed = true;
        liveSubscriptions.delete(control);
        owed.clear();
        for (const timer of reconnectTimers.values()) clearTimeout(timer);
        reconnectTimers.clear();
        for (const end of activeEnds.values()) end();
        activeEnds.clear();
      };
      stop.addRelays = (urls) => {
        // A relay named while paused is dialled now: its socket is needed.
        for (const url of urls) {
          if (closed || url.length === 0 || relays.has(url)) continue;
          relays.add(url);
          attach(url);
        }
      };
      return stop;
    },

    pause() {
      if (paused) return;
      paused = true;
      for (const subscription of liveSubscriptions) subscription.pause();
    },

    resume() {
      if (!paused) return;
      paused = false;
      for (const subscription of liveSubscriptions) subscription.resume();
    },
  };
}
