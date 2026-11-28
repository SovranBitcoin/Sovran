/**
 * Nostr transport for coco's NUT-18 payment-request RECEIVE pipeline.
 *
 * coco core ships the whole receive side (durable operations, claim attempts,
 * dedupe, crash recovery) but transports are bring-your-own: this plugin
 * registers the `'nostr'` handler that
 *
 *   1. contributes the transport block embedded in the encoded request —
 *      `{ type: 'nostr', target: <nprofile>, tags: [['n','17']] }` per
 *      NUT-18's Nostr transport (senders deliver a PaymentRequestPayload as
 *      a NIP-17 gift-wrapped DM), and
 *   2. while any request operation is ACTIVE, watches the viewer's gift-wrap
 *      inbox for NUT-18 payloads via TWO paths sharing one unwrap→ingest body
 *      (`handleEnvelope`): a LIVE relay subscription (`subscribeDmEnvelopes`) so
 *      a paid request is claimed the instant the wrap arrives, plus a 15s poll
 *      of the same relays as the offline/reconnect backstop. Both read the
 *      payment inbox (`paymentInbox.ts`), which does not depend on the tier
 *      switches in Settings → Network. The
 *      poll stops while the app is backgrounded and runs once immediately on
 *      return to the foreground. Each
 *      kind-1059 envelope is unwrapped and NUT-18-looking rumor contents fed to
 *      `paymentRequestReceiveService.ingestPayload` with the wrap event id as
 *      `transportMessageId` (coco's idempotency key, so poll+live can't
 *      double-claim) and the rumor author as `senderPubkey`.
 *
 * Registration rides the coco plugin seam (ServiceMap.paymentRequestReceive-
 * Service) — the provider registry is not on the public Manager surface.
 * coco re-activates transports for every active operation on boot recovery,
 * so polling resumes automatically after restart.
 */

import { AppState, type AppStateStatus } from 'react-native';
import { getPublicKey } from 'nostr-tools/pure';
import * as nip19 from 'nostr-tools/nip19';
import {
  JSONInt,
  PaymentRequestTransportType,
  decodePaymentRequest,
  type PaymentRequestTransport,
} from '@cashu/cashu-ts';
import type { Plugin } from '@cashu/coco-core/plugin';
import type { PaymentRequestReceiveOperation } from '@cashu/coco-core';
import { paymentRequestEncodingsHandedOut, paymentRequestEncodingsVersion } from 'wallet';

import { giftWrapCache } from '@/shared/lib/nostr/giftWrapCache';
import { getPaymentInbox, type PaymentInbox } from '@/shared/lib/nostr/paymentInbox';
import { setPaymentRequestRelays } from '@/shared/lib/nostr/paymentInboxRelays';
import { PAYMENT_RELAYS } from '@/shared/lib/nostr/sendDirectMessage';
import { cashuLog, monotonicNow } from '@/shared/lib/logger';
import { newReadId, readErrorType, readEvents, readKeyHash } from '@/shared/lib/read/readLog';
import { reportCocoIssue } from '@/shared/lib/cashu/cocoFeedback';

/** Poll cadence while at least one payment-request op is active. Pull-based
 *  (nagg stores wraps), so payments received while offline are caught on the
 *  next tick — no live socket to babysit. */
const POLL_INTERVAL_MS = 15_000;
/** Ceiling for one tier's answer. The facade tries its tiers in sequence and
 *  applies this to each, so a hung nagg hands over to the relay floor inside
 *  the same tick instead of holding the default 30s across two of them. */
const POLL_TIER_TIMEOUT_MS = 6_000;
/** Ceiling for the whole read, below the cadence whatever the tier count, so a
 *  slow tick has always settled before the next one is due. */
const POLL_DEADLINE_MS = 13_000;
const POLL_LIMIT = 50;
/**
 * How far behind the newest wrap seen a windowed poll reads: the two days
 * NIP-59 backdates a wrap by, plus a day for the payer's clock and the relay's
 * being wrong. `main` used two days exactly, with no allowance.
 *
 * The window is a saving, not a proof: a wrap's date is not when a relay got
 * it. What a windowed poll may miss is covered three ways. A relay takes the
 * window only once it has been read to its end without one (the inbox decides
 * that per relay); the whole inbox is read again on every return to the
 * foreground and every `FULL_POLL_INTERVAL_MS`; and the live subscription
 * asks each relay for the whole inbox on every (re)connect. Every poll asks
 * each relay for at least what `main`'s poll asked it (see
 * paymentRequestPollSuperset.test.ts).
 */
const GIFT_WRAP_OVERLAP_SEC = 3 * 24 * 60 * 60;
/**
 * How long windowed polls may stand in for a read of the whole inbox. A wrap
 * built offline and published days later is dated before the window; only a
 * full read finds one that arrived while no relay socket was open.
 */
const FULL_POLL_INTERVAL_MS = 6 * 60 * 60 * 1000;
const GIFT_WRAP_KIND = 1059;

type InboxLayer = PaymentInbox;
interface NostrTransportPluginConfig {
  loadDataLayer?: () => Promise<InboxLayer | null>;
  /** Profile Nostr secret key (same key the P2PK import uses); captured per
   *  manager init so one profile's key never serves another's manager. */
  getSignerKey: () => Uint8Array | null;
  /** Foreground signal; injected by tests. */
  appState?: {
    currentState: AppStateStatus;
    addEventListener(type: 'change', listener: (state: AppStateStatus) => void): { remove(): void };
  };
}

/** Structural match for coco's PaymentRequestReceiveTransportHandler (the
 *  interface lives in an internal chunk; registerTransportHandler checks it
 *  structurally). */
interface NostrTransportHandler {
  readonly type: 'nostr';
  createRequestTransport(): PaymentRequestTransport;
  activate(operation: PaymentRequestReceiveOperation): void;
  deactivate(operation: PaymentRequestReceiveOperation): void;
}

function looksLikePaymentRequestPayload(content: string): boolean {
  const trimmed = content.trim();
  return trimmed.startsWith('{') && trimmed.includes('"proofs"') && trimmed.includes('"mint"');
}

function isEncodedPaymentRequest(value: string): boolean {
  if (!value.startsWith('creq')) return false;
  try {
    decodePaymentRequest(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * The relays a payment request tells its payer to deliver to: the hints in the
 * nprofile of its Nostr transport. Empty for a request that cannot be decoded
 * or names none. The inbox listens on them for as long as the request is open,
 * whichever build created it.
 */
export function paymentRequestRelayHints(encodedRequest: string | undefined): string[] {
  if (!encodedRequest) return [];
  try {
    const hints: string[] = [];
    for (const transport of decodePaymentRequest(encodedRequest).transport ?? []) {
      if (transport.type !== PaymentRequestTransportType.NOSTR) continue;
      const decoded = nip19.decode(transport.target);
      if (decoded.type === 'nprofile') hints.push(...(decoded.data.relays ?? []));
    }
    return hints;
  } catch {
    return [];
  }
}

/** A rumor ready for Coco, or one no request this wallet holds can claim. */
type PreparedPayload = { claimable: true; content: string } | { claimable: false };

/**
 * Shape a payer's payload for Coco.
 *
 * - NUT-18 makes `unit` default to sat, but Coco rejects a payload without
 *   one: fill it in rather than drop a payer's ecash.
 * - 0.1.3 sends the whole encoded request it scanned as the payload `id`
 *   (wallet/src/operations/defaultOperations.ts:1821 at d9ad12c4b); Coco
 *   routes by the request's own id. `requestIdFor` answers only for a string
 *   byte-equal to one this wallet handed out for a request it holds, and that
 *   request's id replaces it. Any other `id` that decodes as a payment request
 *   can never be claimed here.
 *
 * Content that needs neither passes through byte for byte. Changed content
 * goes through cashu-ts's integer-safe JSON, so no amount is rounded and the
 * proofs keep their order and fields.
 */
export function preparePayload(
  content: string,
  requestIdFor: (encodedRequest: string) => string | undefined
): PreparedPayload {
  let raw: unknown;
  try {
    raw = JSONInt.parse(content);
  } catch {
    // Not JSON: coco reports it.
    return { claimable: true, content };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { claimable: true, content };
  const fields = raw as { id?: unknown; unit?: unknown };
  const patch: { id?: string; unit?: string } = {};
  if (!fields.unit) patch.unit = 'sat';
  if (typeof fields.id === 'string') {
    const requestId = requestIdFor(fields.id);
    if (requestId !== undefined) patch.id = requestId;
    else if (isEncodedPaymentRequest(fields.id)) return { claimable: false };
  }
  if (patch.id === undefined && patch.unit === undefined) return { claimable: true, content };
  return { claimable: true, content: JSONInt.stringify({ ...raw, ...patch }) ?? content };
}

/** How many unclaimable wraps are kept for another look. */
const MAX_SET_ASIDE_WRAPS = 200;

type SetAsideEnvelope = { id: string; kind: number; content: string; pubkey: string };

export function createPaymentRequestNostrTransportPlugin(
  config: NostrTransportPluginConfig
): Plugin {
  return {
    name: 'sovran-payment-request-nostr-transport',
    required: ['paymentRequestReceiveService', 'logger'] as const,
    onInit(ctx) {
      const service = ctx.services.paymentRequestReceiveService;
      // The payment inbox, not the social data layer: a relay tier switched off
      // in Settings → Network must not stop a paid request being claimed.
      const loadDataLayer = config.loadDataLayer ?? (async () => getPaymentInbox());

      const activeOps = new Map<
        string,
        Pick<PaymentRequestReceiveOperation, 'requestId' | 'encodedRequest'>
      >();
      /** Counts activations, so a wrap set aside as unclaimable is looked at
       *  again once the wallet holds a request it did not hold before. */
      let activations = 0;
      /** Changes whenever the set of requests a payload may name can grow:
       *  a request activates, or the wallet hands out a new encoding. */
      const knownRequestsVersion = () => activations + paymentRequestEncodingsVersion();
      /** The id of the active request this wallet handed out `encoded` for. */
      const requestIdFor = (encoded: string): string | undefined => {
        for (const op of activeOps.values()) {
          if (op.requestId === undefined) continue;
          if (
            encoded === op.encodedRequest ||
            paymentRequestEncodingsHandedOut(op.encodedRequest)?.has(encoded)
          ) {
            return op.requestId;
          }
        }
        return undefined;
      };
      // Terminal wraps stay deduplicated for the whole manager/profile session.
      type InboxSession = {
        viewerPubkey: string;
        newestCreatedAtSec: number | undefined;
        /** When the whole inbox was last read (ms); a full read is due again after `FULL_POLL_INTERVAL_MS`. */
        lastFullPollAt: number | undefined;
        seenWraps: Set<string>;
        inFlightWraps: Set<string>;
        /** Wraps naming a payment request this wallet does not hold, with the
         *  `knownRequestsVersion` they were checked against. The envelope is
         *  kept so it can be offered again once the wallet holds more requests:
         *  by then the inbox read window may have moved past it. */
        unclaimableWraps: Map<string, { version: number; envelope: SetAsideEnvelope }>;
      };
      const newSession = (viewerPubkey: string): InboxSession => ({
        viewerPubkey,
        newestCreatedAtSec: undefined,
        lastFullPollAt: undefined,
        seenWraps: new Set<string>(),
        inFlightWraps: new Set<string>(),
        unclaimableWraps: new Map<string, { version: number; envelope: SetAsideEnvelope }>(),
      });
      let inboxSession = newSession('');
      const sessionFor = (viewerPubkey: string) => {
        if (inboxSession.viewerPubkey !== viewerPubkey) inboxSession = newSession(viewerPubkey);
        return inboxSession;
      };
      const isSettled = (session: InboxSession, wrapId: string) =>
        session.seenWraps.has(wrapId) ||
        session.inFlightWraps.has(wrapId) ||
        session.unclaimableWraps.get(wrapId)?.version === knownRequestsVersion();
      /** The inbox listens on every relay an open request names. */
      const listenWhereRequestsPointPayers = () =>
        setPaymentRequestRelays(
          [...activeOps.values()].flatMap((op) => paymentRequestRelayHints(op.encodedRequest))
        );
      const appState = config.appState ?? AppState;
      let timer: ReturnType<typeof setInterval> | null = null;
      let polling = false;
      /** A poll was asked for while one was in flight; run it when that settles. */
      let pollQueued = false;
      let backgrounded = appState.currentState === 'background';
      let recoveryNeeded = false;
      let recovering = false;
      let disposed = false;
      let liveUnsub: (() => void) | null = null;
      let liveStarting = false;
      /** Monotonic per-tick counter, so a `reads` report can order the poll's ticks. */
      let pollGeneration = 0;

      /**
       * Unwrap + ingest a single gift-wrap envelope. Shared by the poll and the
       * live subscription so dedupe (`seenWraps`), the unwrap cache, and coco's
       * `transportMessageId` idempotency are identical on both paths — a wrap
       * that arrives on both is ingested at most once. Re-reads the signer key
       * per call (the poll does too) so a profile switch never uses a stale key.
       */
      const handleEnvelope = async (
        envelope: { id: string; kind: number; content: string; pubkey: string },
        source: 'poll' | 'live',
        expectedViewerPubkey: string
      ): Promise<boolean> => {
        if (disposed || activeOps.size === 0 || envelope.kind !== GIFT_WRAP_KIND) return false;
        const secretKey = config.getSignerKey();
        if (!secretKey) return false;
        const viewerPubkey = getPublicKey(secretKey);
        if (viewerPubkey !== expectedViewerPubkey) return false;
        const session = sessionFor(viewerPubkey);
        const { seenWraps, inFlightWraps, unclaimableWraps } = session;
        if (isSettled(session, envelope.id)) return false;
        inFlightWraps.add(envelope.id);
        try {
          const rumor = giftWrapCache.unwrap(
            viewerPubkey,
            { id: envelope.id, content: envelope.content, pubkey: envelope.pubkey },
            secretKey
          );
          if (!rumor || !looksLikePaymentRequestPayload(rumor.content)) {
            inFlightWraps.delete(envelope.id);
            seenWraps.add(envelope.id);
            return false;
          }
          if (disposed) return false;
          const prepared = preparePayload(rumor.content, requestIdFor);
          if (!prepared.claimable) {
            // Names a payment request this wallet does not hold: Coco could
            // only refuse it. Set aside until the wallet holds more requests.
            // Re-inserted so the oldest entry is the least recently checked.
            unclaimableWraps.delete(envelope.id);
            unclaimableWraps.set(envelope.id, {
              version: knownRequestsVersion(),
              envelope: {
                id: envelope.id,
                kind: envelope.kind,
                content: envelope.content,
                pubkey: envelope.pubkey,
              },
            });
            // Anyone can send these; keep the newest and let the oldest go
            // back to depending on the inbox read.
            if (unclaimableWraps.size > MAX_SET_ASIDE_WRAPS) {
              const oldest = unclaimableWraps.keys().next().value;
              if (oldest !== undefined) unclaimableWraps.delete(oldest);
            }
            cashuLog.debug('cashu.creq.transport.payload_unclaimable', {
              source,
              contentLength: rumor.content.length,
            });
            return false;
          }
          unclaimableWraps.delete(envelope.id);
          const result = await service.ingestPayload(prepared.content, {
            transport: 'nostr',
            transportMessageId: envelope.id,
            senderPubkey: rumor.senderPubkey,
          });
          if (result.attempt.state !== 'finalized' && result.attempt.state !== 'rejected') {
            recoveryNeeded = true;
            return false;
          }
          seenWraps.add(envelope.id);
          cashuLog.info('cashu.creq.transport.payload_ingested', {
            source,
            wrapIdLength: envelope.id.length,
            contentLength: rumor.content.length,
          });
          return result.attempt.state === 'finalized';
        } catch (error) {
          recoveryNeeded = true;
          // A concurrent BLE claim or transient mint failure must remain
          // retryable. Only Coco terminal attempts enter the seen set.
          cashuLog.debug('cashu.creq.transport.payload_rejected', {
            source,
            error: error instanceof Error ? error.message : String(error),
          });
          return false;
        } finally {
          inFlightWraps.delete(envelope.id);
        }
      };

      const pollInbox = async (): Promise<void> => {
        if (disposed) return;
        const secretKey = config.getSignerKey();
        if (!secretKey) return;
        const viewerPubkey = getPublicKey(secretKey);
        const session = sessionFor(viewerPubkey);
        const layer = await loadDataLayer();
        if (!layer) {
          cashuLog.debug('cashu.creq.transport.poll_no_tiers');
          return;
        }
        // This poll reads the viewer's whole gift-wrap inbox on a timer. It
        // carries the standard read lifecycle under its OWN surface so
        // log-doctor's `reads` mode can price it: without these, the poll shows
        // up only as `nostr.read.dmEnvelopes.*` from the facade, which reads as
        // "the DM list fetched" and is invisible in the per-surface report.
        // `trigger: 'poll'` + `mode: 'refresh'` is what makes a tick that
        // ingests nothing recognisable as wasted work.
        const readId = newReadId('paymentRequestInbox');
        const keyHash = readKeyHash(viewerPubkey);
        const t0 = monotonicNow();
        readEvents.request({
          readId,
          surface: 'paymentRequestInbox',
          keyHash,
          mode: 'refresh',
          trigger: 'poll',
          // `refresh: true` below bypasses whatever the facade holds, so this is
          // always a fetch — never a cache serve, however fresh the last tick was.
          action: 'fetch',
          strategy: 'sequential',
          cached: false,
          stale: false,
          coldStart: false,
          gen: pollGeneration,
        });
        pollGeneration += 1;
        try {
          // The persistent unwrap cache is the cross-restart dedupe: the
          // in-memory seenWraps set dies with every manager re-init (profile
          // switch / reload), and re-unwrapping ~50 envelopes serially costs
          // ~8-10s of JS-thread NIP-44 crypto per re-init without it.
          await giftWrapCache.cache.hydrate(viewerPubkey);
          const deadline = new AbortController();
          const deadlineTimer = setTimeout(() => deadline.abort(), POLL_DEADLINE_MS);
          const polledAt = Date.now();
          const windowed =
            session.newestCreatedAtSec !== undefined &&
            session.lastFullPollAt !== undefined &&
            polledAt - session.lastFullPollAt < FULL_POLL_INTERVAL_MS;
          const outcome = await layer
            .getDmEnvelopes({
              viewerPubkey,
              limit: POLL_LIMIT,
              ...(windowed ? { since: session.newestCreatedAtSec! - GIFT_WRAP_OVERLAP_SEC } : {}),
              refresh: true,
              timeoutMs: POLL_TIER_TIMEOUT_MS,
              signal: deadline.signal,
              // A relay slower than the rest is read to its end all the same.
              onLateEnvelopes: (late) => {
                for (const envelope of late) void handleEnvelope(envelope, 'poll', viewerPubkey);
              },
            })
            .finally(() => clearTimeout(deadlineTimer));
          const envelopes = outcome.match(
            (resolved) => {
              if (!windowed) session.lastFullPollAt = polledAt;
              return resolved.envelopes;
            },
            () => []
          );
          const nowSec = Math.floor(polledAt / 1000);
          const currentKey = config.getSignerKey();
          if (disposed || !currentKey || getPublicKey(currentKey) !== viewerPubkey) return;
          let ingested = 0;
          for (const envelope of envelopes) {
            if (disposed || activeOps.size === 0 || inboxSession !== session) break;
            // Never advance from the clock: late wraps may be two days older.
            // Never advance PAST it either: one wrap dated in the future would
            // move every later read beyond the wraps still to come.
            const createdAtSec = Math.min(envelope.createdAtSec, nowSec);
            session.newestCreatedAtSec = Math.max(
              session.newestCreatedAtSec ?? createdAtSec,
              createdAtSec
            );
            if (isSettled(session, envelope.id)) continue;
            if (await handleEnvelope(envelope, 'poll', viewerPubkey)) ingested += 1;
          }
          // Wraps set aside earlier that this read did not return: offer each
          // again if the wallet holds requests it did not hold when checked.
          for (const { envelope } of [...session.unclaimableWraps.values()]) {
            if (disposed || activeOps.size === 0 || inboxSession !== session) break;
            if (isSettled(session, envelope.id)) continue;
            if (await handleEnvelope(envelope, 'poll', viewerPubkey)) ingested += 1;
          }
          cashuLog.debug('cashu.creq.transport.poll_done', {
            envelopeCount: envelopes.length,
            ingested,
            activeOps: activeOps.size,
          });
          readEvents.done({
            readId,
            surface: 'paymentRequestInbox',
            keyHash,
            gen: pollGeneration,
            durationMs: Math.round(monotonicNow() - t0),
            source: 'network',
            // `count` is what this tick actually DELIVERED to coco, not what the
            // relay returned: a tick that re-reads 133 wraps and ingests none is
            // an `empty` read that cost a full round-trip, and that is the
            // number the `reads` report should show.
            count: ingested,
            empty: ingested === 0,
            // The transport asks for `POLL_LIMIT` but the relay tier ignores
            // `limit` by design (randomized gift-wrap `created_at`), so record
            // the gap between what was requested and what arrived.
            degraded: envelopes.length > POLL_LIMIT,
            complete: true,
          });
        } catch (error) {
          cashuLog.warn('cashu.creq.transport.poll_failed', {
            error: error instanceof Error ? error.message : String(error),
          });
          readEvents.failed({
            readId,
            surface: 'paymentRequestInbox',
            keyHash,
            gen: pollGeneration,
            durationMs: Math.round(monotonicNow() - t0),
            errorType: readErrorType(error),
            // Nothing is on screen for this read; a failed tick simply means the
            // next one is the backstop.
            retained: false,
          });
        }
      };

      const pollOnce = async () => {
        if (polling || disposed) return;
        polling = true;
        // Re-ingestion alone returns a stored receiving attempt. Ask Coco to
        // reconcile its child operation, without blocking inbox discovery on a
        // stalled mint. Its operation locks serialize this with live claims.
        if (recoveryNeeded && !recovering) {
          recovering = true;
          recoveryNeeded = false;
          void service
            .recoverPendingAttempts()
            .catch(() => {
              recoveryNeeded = true;
            })
            .finally(() => {
              recovering = false;
            });
        }
        try {
          await pollInbox();
        } catch (error) {
          cashuLog.debug('cashu.creq.transport.poll_unavailable', {
            error: error instanceof Error ? error.name : 'unknown',
          });
        } finally {
          polling = false;
          if (pollQueued) {
            pollQueued = false;
            if (timer) void pollOnce();
          }
        }
      };

      /** The immediate poll on start. One already in flight began before this
       *  was asked for (before the app came back, say), so it cannot stand in
       *  for it: queue a fresh one behind it rather than drop the request. */
      const pollNow = () => {
        if (polling) pollQueued = true;
        else void pollOnce();
      };

      const startPolling = () => {
        if (timer || disposed || backgrounded) return;
        timer = setInterval(() => void pollOnce(), POLL_INTERVAL_MS);
        pollNow();
        cashuLog.info('cashu.creq.transport.polling_started', { activeOps: activeOps.size });
      };

      const stopPolling = () => {
        if (!timer) return;
        clearInterval(timer);
        timer = null;
        cashuLog.info('cashu.creq.transport.polling_stopped');
      };

      // Live push: a persistent relay REQ for the viewer's gift wraps, so a paid
      // request is claimed the instant the wrap arrives instead of on the next
      // 15s poll tick. A dropped relay socket is re-attached with backoff and
      // asks that relay for the whole inbox again; the poll above stays as the
      // offline backstop — never remove it. Same unwrap→ingest path as the poll.
      const startLive = () => {
        if (liveUnsub || liveStarting || disposed) return;
        liveStarting = true;
        void (async () => {
          try {
            const secretKey = config.getSignerKey();
            if (!secretKey) return;
            const viewerPubkey = getPublicKey(secretKey);
            const layer = await loadDataLayer();
            // Deactivated / disposed / lost the key while the layer resolved.
            if (!layer || disposed || activeOps.size === 0) return;
            await giftWrapCache.cache.hydrate(viewerPubkey);
            if (disposed || activeOps.size === 0 || liveUnsub) return;
            liveUnsub = layer.subscribeDmEnvelopes({ viewerPubkey }, (env) => {
              const currentKey = config.getSignerKey();
              if (!currentKey || getPublicKey(currentKey) !== viewerPubkey) return;
              void handleEnvelope(env, 'live', viewerPubkey);
            });
            cashuLog.info('cashu.creq.transport.live_started', { activeOps: activeOps.size });
          } catch (error) {
            cashuLog.warn('cashu.creq.transport.live_failed', {
              error: error instanceof Error ? error.message : String(error),
            });
          } finally {
            liveStarting = false;
          }
        })();
      };

      const stopLive = () => {
        if (!liveUnsub) return;
        liveUnsub();
        liveUnsub = null;
        cashuLog.info('cashu.creq.transport.live_stopped');
      };

      const handler: NostrTransportHandler = {
        type: 'nostr',
        createRequestTransport() {
          const secretKey = config.getSignerKey();
          if (!secretKey) {
            // Upstream-relevant when it fires during create: the request was
            // asked for before the profile signer was available.
            reportCocoIssue('payment_request_transport_no_key', {});
            throw new Error('Nostr transport unavailable: no profile key');
          }
          const pubkey = getPublicKey(secretKey);
          const target = nip19.nprofileEncode({ pubkey, relays: PAYMENT_RELAYS.slice(0, 3) });
          // The signer key is the profile's Nostr identity (NostrKeysProvider
          // → setSignerKey), so this nprofile IS the profile npub. The npub
          // prefix is logged (public identity) so device logs can be checked
          // against the profile screen directly.
          cashuLog.info('cashu.creq.transport.identity', {
            npubPrefix: nip19.npubEncode(pubkey).slice(0, 12),
            relayCount: Math.min(PAYMENT_RELAYS.length, 3),
          });
          return {
            type: PaymentRequestTransportType.NOSTR,
            target,
            tags: [['n', '17']],
          };
        },
        activate(operation) {
          activeOps.set(operation.id, {
            requestId: operation.requestId,
            encodedRequest: operation.encodedRequest,
          });
          activations += 1;
          listenWhereRequestsPointPayers();
          cashuLog.info('cashu.creq.transport.activated', {
            operationId: operation.id,
            activeOps: activeOps.size,
            singleUse: operation.singleUse,
          });
          startPolling();
          startLive();
        },
        deactivate(operation) {
          activeOps.delete(operation.id);
          listenWhereRequestsPointPayers();
          cashuLog.info('cashu.creq.transport.deactivated', {
            operationId: operation.id,
            activeOps: activeOps.size,
          });
          if (activeOps.size === 0) {
            stopPolling();
            stopLive();
          }
        },
      };

      // Nothing can be claimed while the app is backgrounded that the first
      // poll back in the foreground does not find, so the timer only runs in
      // the foreground. `inactive` (iOS app switcher, a system sheet) keeps
      // polling: the app is still on screen. The live subscription is left
      // alone; the relay socket's fate in the background is the OS's.
      const appStateSubscription = appState.addEventListener('change', (state) => {
        if (state === 'background') {
          backgrounded = true;
          stopPolling();
        } else if (state === 'active' && backgrounded) {
          backgrounded = false;
          // What reached the relays while nothing was listening can carry any
          // date: the first poll back reads the whole inbox.
          inboxSession.lastFullPollAt = undefined;
          if (activeOps.size > 0) startPolling();
        }
      });

      const unregister = service.registerTransportHandler(handler);
      cashuLog.info('cashu.creq.transport.registered');

      return () => {
        disposed = true;
        // Jest's react-native mock hands back no subscription.
        appStateSubscription?.remove();
        stopPolling();
        stopLive();
        activeOps.clear();
        listenWhereRequestsPointPayers();
        unregister();
      };
    },
  };
}
