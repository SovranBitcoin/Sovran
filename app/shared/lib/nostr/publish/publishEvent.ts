import { registerAccountScoped } from '@/shared/lib/account/accountRegistry';
/**
 * @fileoverview `publishEvent` — the single seam every Nostr write routes
 * through.
 *
 * Publishes to each target relay individually (so failures are per-relay, not
 * all-or-nothing), retries only the relays that failed with exponential
 * backoff, dedupes concurrent publishes of the same signed event, and reports a
 * structured {@link PublishResult}. A relay that answers `OK false` refused
 * the event and is not asked again, unless NIP-01's prefix says "not now".
 *
 * `client.publishToRelay(url, event, timeoutMs)` resolves on the relay's
 * `["OK", id, true]` frame and rejects on rejection, error or timeout, which
 * gives genuine per-relay outcomes and resolve-on-first-accept.
 *
 * Three resolve modes, one engine: `all-settled` resolves once the fan-out is
 * done; `first-ok` on the first accept, with no retry after it; `optimistic`
 * resolves on the first accept and finishes the fan-out (plus recipient/outbox
 * relays) in the background — see {@link runOptimistic}.
 */
import { RelayRefusedError, tryNormalizeRelayUrl, type NostrClient } from 'nostr/client';
import type { VerifiedEvent } from 'nostr-tools/pure';
import { ResultAsync, err, ok, type Result } from 'neverthrow';

import { nostrLog } from '@/shared/lib/logger';
import {
  DEFAULT_RETRY_POLICY,
  PUBLISH_TIMEOUT_MS,
  backoffDelayMs,
} from '@/shared/lib/nostr/publish/constants';
import type {
  PublishError,
  PublishOptions,
  PublishRelayResult,
  PublishResult,
  RetryPolicy,
} from '@/shared/lib/nostr/publish/types';

/**
 * In-flight publishes keyed by signed event id — joins duplicate calls. The
 * entry is held until the fan-out FINISHES, not just until the caller has its
 * answer (`optimistic` and `first-ok` both answer on the first accept), so a
 * duplicate in that window joins instead of starting a second fan-out, which
 * would cancel the sends the relays have not answered yet.
 */
const inFlight = new Map<string, Promise<Result<PublishResult, PublishError>>>();

/** Bumped by the account switch: a run started before it stops at its next step. */
let generation = 0;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const noop = (): void => {};

type AcceptResult = Extract<PublishRelayResult, { ok: true }>;

/** Assembles the structured result from a set of per-relay outcomes. */
function buildPublishResult(eventId: string, relayResults: PublishRelayResult[]): PublishResult {
  const accepted = relayResults.filter((r): r is AcceptResult => r.ok);
  const failed = relayResults.filter((r): r is Extract<PublishRelayResult, { ok: false }> => !r.ok);
  return { eventId, relayResults, accepted, failed, anyAccepted: accepted.length > 0 };
}

/**
 * Resolves the target relay urls. With an explicit url set, normalizes and
 * dedupes it; otherwise uses the client's current relays.
 */
function targetRelays(client: NostrClient, relays?: readonly string[]): string[] {
  if (relays && relays.length > 0) {
    const normalized = new Set<string>();
    for (const url of relays) {
      const relay = tryNormalizeRelayUrl(url);
      if (relay) normalized.add(relay);
      else nostrLog.warn('nostr.publish.relay_url_invalid', { urlLength: url.length });
    }
    return [...normalized];
  }
  return client.relayUrls();
}

/** Publishes to one relay once, mapping accept/timeout/error to a result. */
async function publishOne(
  client: NostrClient,
  url: string,
  event: VerifiedEvent,
  timeoutMs: number
): Promise<PublishRelayResult> {
  const start = Date.now();
  try {
    await client.publishToRelay(url, event, timeoutMs);
    return { url, ok: true, durationMs: Date.now() - start };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const reason =
      error instanceof RelayRefusedError
        ? 'rejected'
        : /timeout|timed out/i.test(message)
          ? 'timeout'
          : 'error';
    return { url, ok: false, reason, message, durationMs: Date.now() - start };
  }
}

/** NIP-01 refusal prefixes that mean "not now" rather than "no". */
const PASSING_REFUSAL = /^(rate-limited|error):/;

/** A relay that read the event and refused it will refuse it again: only other failures are retried. */
function worthRetrying(result: PublishRelayResult): boolean {
  if (result.ok) return false;
  return result.reason !== 'rejected' || PASSING_REFUSAL.test(result.message ?? '');
}

/**
 * Publishes to every relay concurrently, once. `onAccept` fires the instant any
 * relay accepts (before the round settles) — the hook the optimistic mode uses
 * to resolve on the genuine first accept rather than the slowest relay.
 */
async function publishRound(
  client: NostrClient,
  relays: string[],
  event: VerifiedEvent,
  timeoutMs: number,
  onAccept?: (result: AcceptResult) => void
): Promise<{ results: PublishRelayResult[]; failed: string[] }> {
  const settled = await Promise.all(
    relays.map(async (relay) => {
      const result = await publishOne(client, relay, event, timeoutMs);
      if (result.ok) onAccept?.(result);
      return { result, relay };
    })
  );
  return {
    results: settled.map((s) => s.result),
    failed: settled.filter((s) => worthRetrying(s.result)).map((s) => s.relay),
  };
}

interface FanOutHooks {
  resolveOn: 'first-ok' | 'all-settled';
  onAccept?: (result: AcceptResult) => void;
  onRelayResult?: (result: PublishRelayResult) => void;
  /**
   * Called after each round settles with the 0-based attempt index and whether
   * any relay has accepted so far. Return `true` to stop the fan-out early
   * (the optimistic mode uses this to bail after a fully-failed first round).
   */
  onRoundSettled?: (attempt: number, anyAccepted: boolean) => boolean;
  /** True once the account that started this publish has been switched away. */
  stale: () => boolean;
}

/** Streams one outcome to the caller; their callback can neither throw into the engine nor reach a newer account. */
function reportRelayResult(hooks: FanOutHooks, result: PublishRelayResult): void {
  if (!hooks.onRelayResult || hooks.stale()) return;
  try {
    hooks.onRelayResult(result);
  } catch (error) {
    nostrLog.warn('nostr.publish.on_relay_result_threw', {
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Runs the full retry budget over `relays`, retrying only the relays that
 * failed, accumulating terminal outcomes into `finalByUrl`. The single engine
 * behind all resolve modes.
 */
async function fanOut(
  client: NostrClient,
  relays: string[],
  event: VerifiedEvent,
  timeoutMs: number,
  policy: RetryPolicy,
  finalByUrl: Map<string, PublishRelayResult>,
  hooks: FanOutHooks
): Promise<void> {
  let pending = relays;
  for (let attempt = 0; attempt <= policy.attempts; attempt += 1) {
    if (pending.length === 0 || hooks.stale()) break;

    const { results, failed } = await publishRound(
      client,
      pending,
      event,
      timeoutMs,
      hooks.onAccept
    );
    const isLast = attempt === policy.attempts;
    for (const result of results) {
      finalByUrl.set(result.url, result);
      // Accepts stream immediately; failures only once they're terminal.
      if (result.ok || isLast || !worthRetrying(result)) reportRelayResult(hooks, result);
    }

    const anyAccepted = [...finalByUrl.values()].some((r) => r.ok);
    if (hooks.onRoundSettled?.(attempt, anyAccepted)) return;
    if (hooks.resolveOn === 'first-ok' && anyAccepted) return;

    pending = isLast ? [] : failed;
    if (pending.length > 0) await delay(backoffDelayMs(attempt, policy));
  }
}

interface PublishRun {
  /** Resolves when delivery is assured (or has definitively failed). */
  assured: Promise<Result<PublishResult, PublishError>>;
  /** Resolves when ALL work — including background fan-out — has finished. */
  done: Promise<void>;
}

/**
 * Optimistic publish: resolve `assured` the instant the first relay accepts so
 * the UI can dismiss, then finish the fan-out and the recipient/outbox relays
 * in the background. If the first round over the base relays accepts nowhere,
 * resolve `all-failed` immediately and abandon the rest (the caller keeps the
 * composer open with the draft intact).
 */
function runOptimistic(
  client: NostrClient,
  event: VerifiedEvent,
  eventId: string,
  timeoutMs: number,
  policy: RetryPolicy,
  opts: PublishOptions,
  stale: () => boolean
): PublishRun {
  let settle!: (result: Result<PublishResult, PublishError>) => void;
  const assured = new Promise<Result<PublishResult, PublishError>>((resolve) => {
    settle = resolve;
  });
  // Held on an object so TS doesn't narrow it away across the `await` below
  // (it's only ever mutated inside the fan-out callbacks).
  const status = { resolved: false, ok: false };
  const resolveAssured = (result: Result<PublishResult, PublishError>): void => {
    if (status.resolved) return;
    status.resolved = true;
    status.ok = result.isOk();
    settle(result);
  };

  const finalByUrl = new Map<string, PublishRelayResult>();
  const onAccept = (result: AcceptResult): void =>
    resolveAssured(ok(buildPublishResult(eventId, [result])));

  const done = (async (): Promise<void> => {
    try {
      const base = targetRelays(client, opts.relays);
      if (base.length === 0) {
        nostrLog.warn('nostr.publish.no_relays', { kind: event.kind });
        resolveAssured(err({ type: 'no-relays' }));
        return;
      }

      await fanOut(client, base, event, timeoutMs, policy, finalByUrl, {
        resolveOn: 'all-settled',
        onAccept,
        onRelayResult: opts.onRelayResult,
        stale,
        onRoundSettled: (attempt, anyAccepted) => {
          if (attempt === 0 && !anyAccepted) {
            // Nothing accepted on the first attempt: surface the failure now so
            // the user keeps their draft, and don't leave a zombie background
            // publish running for a post they'll likely retry.
            nostrLog.error('nostr.publish.all_failed', {
              kind: event.kind,
              relayCount: finalByUrl.size,
            });
            resolveAssured(err({ type: 'all-failed', relayResults: [...finalByUrl.values()] }));
            return true;
          }
          return false;
        },
      });

      if (!status.ok) return;

      // Recipient (outbox) relays: best-effort reach, off the user's critical
      // path. Failures here never surface — the note is already on the network.
      if (opts.backgroundRelays) {
        const extraUrls = await opts.backgroundRelays.catch((error: unknown) => {
          nostrLog.warn('nostr.publish.background_relays_unresolved', {
            kind: event.kind,
            message: error instanceof Error ? error.message : String(error),
          });
          return [] as readonly string[];
        });
        const extra = targetRelays(client, extraUrls).filter((url) => !finalByUrl.has(url));
        if (extra.length > 0) {
          await fanOut(client, extra, event, timeoutMs, policy, finalByUrl, {
            resolveOn: 'all-settled',
            onRelayResult: opts.onRelayResult,
            stale,
          });
        }
      }

      const accepted = [...finalByUrl.values()].filter((r) => r.ok).length;
      nostrLog.info('nostr.publish.optimistic_settled', {
        kind: event.kind,
        accepted,
        relayCount: finalByUrl.size,
      });
    } catch (error) {
      // Never let the UI hang: if anything threw before delivery was assured,
      // settle `assured` now (idempotent, so a post-assurance throw is just
      // logged). Guarantees the returned promise always resolves.
      nostrLog.error('nostr.publish.optimistic_threw', {
        kind: event.kind,
        message: error instanceof Error ? error.message : String(error),
      });
      resolveAssured(err({ type: 'all-failed', relayResults: [...finalByUrl.values()] }));
    }
  })();

  return { assured, done };
}

/**
 * Runs `first-ok` / `all-settled`: a single fan-out. `all-settled` resolves once
 * it is done; `first-ok` on the first accept, so a silent relay in the same
 * round does not hold the caller for its whole timeout (`done` still waits for
 * that round).
 */
function runBlocking(
  client: NostrClient,
  event: VerifiedEvent,
  eventId: string,
  timeoutMs: number,
  policy: RetryPolicy,
  opts: PublishOptions,
  stale: () => boolean
): PublishRun {
  const relays = targetRelays(client, opts.relays);
  if (relays.length === 0) {
    nostrLog.warn('nostr.publish.no_relays', { kind: event.kind });
    return { assured: Promise.resolve(err({ type: 'no-relays' })), done: Promise.resolve() };
  }

  const finalByUrl = new Map<string, PublishRelayResult>();
  const resolveOn = opts.resolveOn === 'first-ok' ? 'first-ok' : 'all-settled';
  let firstAccept: (result: AcceptResult) => void = () => {};
  const accepted = new Promise<AcceptResult>((resolve) => {
    firstAccept = resolve;
  });
  const fannedOut = fanOut(client, relays, event, timeoutMs, policy, finalByUrl, {
    resolveOn,
    onAccept: resolveOn === 'first-ok' ? firstAccept : undefined,
    onRelayResult: opts.onRelayResult,
    stale,
  }).then(() => null);

  const assured = (async (): Promise<Result<PublishResult, PublishError>> => {
    const winner =
      resolveOn === 'first-ok' ? await Promise.race([fannedOut, accepted]) : await fannedOut;

    const result = buildPublishResult(eventId, winner ? [winner] : [...finalByUrl.values()]);
    if (!result.anyAccepted) {
      nostrLog.error('nostr.publish.all_failed', {
        kind: event.kind,
        relayCount: result.relayResults.length,
      });
      return err({ type: 'all-failed', relayResults: result.relayResults });
    }

    nostrLog.info('nostr.publish.ok', {
      kind: event.kind,
      accepted: result.accepted.length,
      failed: result.failed.length,
    });
    return ok(result);
  })();
  return { assured, done: fannedOut.then(noop, noop) };
}

function isSigned(event: PublishOptions['event']): event is VerifiedEvent {
  const e = event as Partial<VerifiedEvent>;
  return typeof e.sig === 'string' && typeof e.id === 'string' && typeof e.pubkey === 'string';
}

async function runPublish(opts: PublishOptions): Promise<Result<PublishResult, PublishError>> {
  const { client } = opts;
  const timeoutMs = opts.timeoutMs ?? PUBLISH_TIMEOUT_MS;
  const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...opts.retry };
  const resolveOn = opts.resolveOn ?? 'all-settled';

  // Sign if needed — the event id is only known after signing.
  let event: VerifiedEvent;
  if (isSigned(opts.event)) {
    event = opts.event;
  } else {
    if (!client.signer) return err({ type: 'no-signer' });
    try {
      event = client.signEvent(opts.event);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      nostrLog.error('nostr.publish.sign_failed', { kind: opts.event.kind });
      return err({ type: 'sign-failed', message });
    }
  }

  const eventId = event.id;

  // Single-flight: a second publish of the same signed event joins the first.
  const existing = inFlight.get(eventId);
  if (existing) return existing;

  const startedIn = generation;
  const stale = () => generation !== startedIn;
  // A run from before an account switch must not remove a newer run's entry.
  const forget = (entry: Promise<unknown>) => {
    if (inFlight.get(eventId) === entry) inFlight.delete(eventId);
  };

  // `assured` may resolve on the first accept; the dedup entry is held until
  // the whole fan-out finishes. `done` never rejects — just clean up after it.
  const run = resolveOn === 'optimistic' ? runOptimistic : runBlocking;
  const { assured, done } = run(client, event, eventId, timeoutMs, policy, opts, stale);
  inFlight.set(eventId, assured);
  void done.finally(() => forget(assured));
  return assured;
}

/**
 * Publishes a Nostr event through the central seam. See {@link PublishOptions}.
 *
 * @example
 * const result = await publishEvent({ client, event, resolveOn: 'first-ok' });
 * if (result.isErr()) rollbackOptimisticState();
 */
export function publishEvent(opts: PublishOptions): ResultAsync<PublishResult, PublishError> {
  return new ResultAsync(runPublish(opts));
}

registerAccountScoped(
  'nostr.publish-in-flight',
  () => {
    generation += 1;
    inFlight.clear();
  },
  () => inFlight.size === 0
);
