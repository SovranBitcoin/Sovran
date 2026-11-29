// ---------------------------------------------------------------------------
// `main`'s payment-message intake, frozen, for `facade-inbox-as-main.test.ts`.
//
// This branch reworks the relay protocol that the payment inbox shares with
// profile reads. The inbox itself must behave exactly as on `main`, so the
// test drives this copy and the branch's code against the same relays and
// compares every REQ, every CLOSE and every delivered envelope.
//
// Below the imports, `createMainRelayPoolConnection` is
// `nostr/src/facade/relay/protocol.ts` and the two functions after it are the
// DM methods of `nostr/src/facade/relay/tier.ts`, both as of `main` at
// 914952fd0, unchanged but for import paths and the names. `socket-pool.ts`
// has no diff against `main` and is used as it is. Do not edit this to make
// the test pass: it is the reference.
// ---------------------------------------------------------------------------

import { verifyEvent } from 'nostr-tools/pure';
import { ok, err, type Result } from 'neverthrow';
import type { WebSocketLike } from '../src/facade/websocket';
import { createRelaySocketPool, type RelaySocketPool } from '../src/facade/relay/socket-pool';
import { DEFAULT_TIMEOUT_MS, type RequestControls } from '../src/timeout';
import type { NaggError } from '../src/errors';
import { nostrLog } from '../src/log';
import { answered, failed, type TierOutcome } from '../src/tiers';
import { DM_ENVELOPE_KINDS, type DmEnvelope, type DmEnvelopesBundle, type DmEnvelopesRequest } from '../src/facade/dm';
import type { NostrFilter, RawRelayEvent } from '../src/facade/relay';

export interface MainRelayConnection {
  request(filters: NostrFilter[], controls?: RequestControls): Promise<Result<RawRelayEvent[], NaggError>>;
  subscribe?(filters: NostrFilter[], onEvent: (event: RawRelayEvent) => void): () => void;
}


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

const GIFT_WRAP_KIND = 1059;
const LIVE_RECONNECT_INITIAL_MS = 1_000;
const LIVE_RECONNECT_MAX_MS = 30_000;

/** An EVENT payload with the id and kind every consumer keys on; other fields are coerced in `toFeedEvent`.
 *  Gift-wrapped payment envelopes (`kind: 1059`) are cryptographically verified before dedup so a
 *  forged outer frame with a spoofed `id` can never poison the seen-set or unwrap cache. */
function readRelayEvent(payload: unknown): (RawRelayEvent & { id: string }) | null {
  if (!payload || typeof payload !== 'object') return null;
  const { id, kind }: { id?: unknown; kind?: unknown } = payload;
  if (typeof id !== 'string' || typeof kind !== 'number') return null;
  if (kind === GIFT_WRAP_KIND && !verifyEvent(payload as Parameters<typeof verifyEvent>[0])) {
    return null;
  }
  return { ...payload, id, kind };
}

type RelayPoolConfig = {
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
};

export function createMainRelayPoolConnection(config: RelayPoolConfig): MainRelayConnection {
  const Ctor =
    config.WebSocketImpl ?? (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
  const settleMs = config.settleMs ?? 50;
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
                const raw = readRelayEvent(message[2]);
                if (raw && !byId.has(raw.id)) byId.set(raw.id, raw);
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
            const candidate = readRelayEvent(message[2]);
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

/** `main`'s relay tier, the two DM methods only. */
export function createMainDmTier(config: { connection: MainRelayConnection }) {
  return {
    async getDmEnvelopes(request: DmEnvelopesRequest): Promise<TierOutcome<DmEnvelopesBundle>> {
      // No limit: gift-wrap created_at is randomized. Incremental callers
      // supply an explicit since with their own overlap; default reads stay unbounded.
      const filter: NostrFilter = {
        kinds: DM_ENVELOPE_KINDS,
        '#p': [request.viewerPubkey],
        ...(request.since !== undefined ? { since: request.since } : {}),
      };
      const result = await config.connection.request([filter], {
        signal: request.signal,
        timeoutMs: request.timeoutMs,
      });
      return result.match<TierOutcome<DmEnvelopesBundle>>(
        (events) => {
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
          // Relay can't paginate gift wraps by arrival → no cursor.
          return answered({ envelopes, cursor: null });
        },
        (error) => failed(error),
      );
    },

    dmLiveSubscribe(
      request: DmEnvelopesRequest,
      onEnvelope: (envelope: DmEnvelope) => void,
    ): () => void {
      // Live counterpart of getDmEnvelopes: an open REQ for the viewer's DM
      // wraps that stays past EOSE. Same NO since/limit reasoning (gift-wrap
      // created_at is randomized). The relay `subscribe` dedupes by id, so
      // repeat wraps never double-fire.
      if (!config.connection.subscribe) return () => {};
      const filters: NostrFilter[] = [
        { kinds: DM_ENVELOPE_KINDS, '#p': [request.viewerPubkey] },
      ];
      return config.connection.subscribe(filters, (raw) => {
        if (typeof raw.id !== 'string' || typeof raw.pubkey !== 'string') return;
        onEnvelope({
          id: raw.id,
          pubkey: raw.pubkey,
          kind: raw.kind,
          content: typeof raw.content === 'string' ? raw.content : '',
          tags: Array.isArray(raw.tags) ? (raw.tags as string[][]) : [],
          createdAtSec: typeof raw.created_at === 'number' ? raw.created_at : 0,
        });
      });
    },
  };
}
