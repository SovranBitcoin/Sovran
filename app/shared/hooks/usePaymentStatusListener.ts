/**
 * Subscribes to coco events and reports each payment's progress to its toast.
 * Receive (mint): mint-quote:updated (PAID) or mint-op:pending (quote PAID) → mint-op:finalized.
 * Receive (ecash): toast started on redeem, bound to its receive operation → that
 *   operation's receive-op:finalized / history:updated finish it.
 * Send: send:finalized finishes the send / payment-request toast of that send.
 * Melt: toast started on confirm → melt-op:finalized / melt-op:rolled-back of that melt end it.
 * Every event Coco has is classified in `WALLET_EVENTS`.
 *
 * Every toast is keyed by its payment's exact identity (`toastKey`: the mint
 * and the id the wallet issued): an event only ever reaches the toast of the
 * payment it is about, and two payments in flight together have a toast each.
 * A payment that ends in failure while the app runs is always told, with a
 * toast of its own when it had none (`UNTOLD_FAILURES` lists the exceptions).
 * What a toast shows, and for how long, is the payment toast machine's
 * (`paymentToastMachine`).
 */

import { useEffect } from 'react';

import { getMintQuoteRemoteState } from '@cashu/coco-core';
import { useManagerContext } from '@cashu/coco-react';

import {
  annotationKey,
  reusableQuoteKey,
  rotateReusableMintQuote,
  rotateStandingPaymentRequest,
  standingPaymentRequestKey,
} from 'wallet';
import { rollbackIntentOf } from 'wallet/rollbackIntent';
import { describeError } from '@/shared/lib/errors';
import {
  paymentToasts,
  toastKey,
  type PaymentToastContent,
} from '@/shared/stores/runtime/paymentStatusStore';
import { isSwapStatusActive, useSwapStatusStore } from '@/shared/stores/runtime/swapStatusStore';
import { useMintStore } from '@/shared/stores/profile/mintStore';
import {
  useSwapTransactionsStore,
  type SwapLeg,
} from '@/shared/stores/profile/swapTransactionsStore';
import { setTransactionAnnotation } from '@/shared/stores/profile/transactionAnnotationStore';
import { amountToNumber } from 'wallet/amount';
import { paymentLog, mintUrlLogFields } from '@/shared/lib/logger';

const NPC_RECEIVE_POPUP_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * The toast keys of a swap leg's two payments, as the rebalance run recorded
 * them (`rebalanceStepSink.swapPrepared`): ecash is issued at the leg's
 * destination mint and paid from its source mint. The same identity a toast
 * is keyed by, so a quote of the same id at another mint is not this leg's.
 */
function swapLegToastKeys(leg: SwapLeg): string[] {
  return [
    ...(leg.mintQuoteId ? [toastKey.mint(leg.toMintUrl, leg.mintQuoteId)] : []),
    ...(leg.mintQuoteId && leg.mintOperationId
      ? [toastKey.deposit(leg.toMintUrl, leg.mintQuoteId, leg.mintOperationId)]
      : []),
    ...(leg.meltQuoteId ? [toastKey.melt(leg.fromMintUrl, leg.meltQuoteId)] : []),
  ];
}

/**
 * Whether the payment with this toast key is one of the running swap's own
 * legs. Those are told by the swap's one toast. Any other payment that happens
 * while a swap runs is not the swap's, and is shown like any payment.
 */
function isActiveSwapLeg(key: string): boolean {
  if (!isSwapStatusActive()) return false;
  const groupId = useSwapStatusStore.getState().active?.meta.groupId;
  const group = groupId ? useSwapTransactionsStore.getState().groups[groupId] : undefined;
  return !!group && group.legs.some((leg) => swapLegToastKeys(leg).includes(key));
}

/**
 * A swap leg's payments were just recorded. A leg that was paid before that
 * (its quote existed already) may have started a toast of its own: it is the
 * swap's now, and the swap's one toast tells it.
 */
export function foldIntoSwapToast(leg: SwapLeg): void {
  for (const key of swapLegToastKeys(leg)) {
    if (!paymentToasts.get(key)) continue;
    paymentLog.info('hook.payment_status.folded_into_swap', { kind: key.split(':')[0] });
    paymentToasts.dismiss(key);
  }
}

/**
 * Persist the durable settlement facts of an onchain melt (NUT-30 send) into
 * the transaction annotation store under `quote:<quoteId>`: the outpoint
 * (txid:vout) and the fee the user agreed to. The mint may stop serving the
 * quote row later (pruning, offline) and coco's MeltHistoryEntry never carries
 * the outpoint — without this the history detail loses its explorer link and
 * fee line forever. Best-effort: must never block or fail the toast path.
 */
async function persistOnchainMeltAnnotation(
  manager: {
    quotes: { melt: { get: (args: { mintUrl: string; quoteId: string }) => Promise<unknown> } };
  },
  mintUrl: string,
  operation: Record<string, unknown>
): Promise<void> {
  try {
    if (operation.method !== 'onchain') return;
    const quoteId =
      typeof operation.quoteId === 'string' && operation.quoteId ? operation.quoteId : null;
    if (!quoteId) return;

    const finalizedData =
      operation.finalizedData && typeof operation.finalizedData === 'object'
        ? (operation.finalizedData as Record<string, unknown>)
        : null;
    const outpoint =
      typeof finalizedData?.outpoint === 'string' && finalizedData.outpoint
        ? finalizedData.outpoint
        : undefined;
    const methodData =
      operation.methodData && typeof operation.methodData === 'object'
        ? (operation.methodData as Record<string, unknown>)
        : null;
    const feeIndex = typeof methodData?.feeIndex === 'number' ? methodData.feeIndex : undefined;
    const address =
      typeof methodData?.address === 'string' && methodData.address
        ? methodData.address
        : undefined;
    const amountSats =
      methodData?.amountSats != null
        ? amountToNumber(methodData.amountSats as Parameters<typeof amountToNumber>[0])
        : undefined;
    const effectiveFeeSats =
      operation.effectiveFee != null
        ? amountToNumber(operation.effectiveFee as Parameters<typeof amountToNumber>[0])
        : undefined;

    // The selected option's fee_reserve lives on the quote row (a LOCAL read —
    // no network); resolve it so the fee line can show "max" before coco
    // reports an effective fee.
    let feeReserveSats: number | undefined;
    if (feeIndex != null) {
      try {
        const quote = (await manager.quotes.melt.get({ mintUrl, quoteId })) as {
          fee_options?: { fee_index?: number; fee_reserve?: unknown }[];
        } | null;
        const option = quote?.fee_options?.find((o) => o?.fee_index === feeIndex);
        if (option?.fee_reserve != null) {
          feeReserveSats = amountToNumber(
            option.fee_reserve as Parameters<typeof amountToNumber>[0]
          );
        }
      } catch {
        // Local quote row unavailable — the reserve just stays unknown.
      }
    }

    // A melt that finalized WITHOUT an outpoint settled off-chain (internal
    // settlement: the mint paid without a transaction). Persisting the verdict
    // here makes it instant on every later mount — no re-polling. A mint that
    // publishes the outpoint late self-heals: the outpoint always outranks
    // this flag (`settledInternally = settledOffchain && !outpoint`).
    const settledOffchain = outpoint == null;

    setTransactionAnnotation(annotationKey({ type: 'melt', quoteId }), {
      onchainMelt: {
        ...(outpoint ? { outpoint, outpointSource: 'mint' as const } : {}),
        ...(feeIndex != null ? { feeIndex } : {}),
        ...(feeReserveSats != null && Number.isFinite(feeReserveSats) ? { feeReserveSats } : {}),
        ...(effectiveFeeSats != null && Number.isFinite(effectiveFeeSats)
          ? { effectiveFeeSats }
          : {}),
        ...(settledOffchain ? { settledOffchain: true } : {}),
        ...(address ? { address } : {}),
        ...(amountSats != null && Number.isFinite(amountSats) ? { amountSats } : {}),
      },
    });
    paymentLog.info('hook.payment_status.onchain_melt_annotated', {
      hasOutpoint: !!outpoint,
      feeIndex: feeIndex ?? null,
      hasFeeReserve: feeReserveSats != null,
      hasEffectiveFee: effectiveFeeSats != null,
      settledOffchain,
      hasAddress: !!address,
      hasAmountSats: amountSats != null,
    });
  } catch (error) {
    paymentLog.warn('hook.payment_status.onchain_melt_annotate_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

type PaymentContent = Extract<PaymentToastContent, { kind: 'payment' }>;

/**
 * The content of a payment's toast once it has a result: what it already
 * showed (so a payment request stays one), without wording that only
 * described the wait, or `fresh` when the payment had no toast.
 */
function resultContent(key: string, fresh: PaymentContent): PaymentContent {
  const current = paymentToasts.get(key)?.content;
  if (current?.kind !== 'payment') return fresh;
  return {
    kind: 'payment',
    variant: current.variant,
    mintUrl: current.mintUrl,
    amount: current.amount,
    unit: current.unit,
    ...((fresh.target ?? current.target) ? { target: fresh.target ?? current.target } : {}),
  };
}

/**
 * Decide whether a `mint-op:pending` event with `lastObservedRemoteState === 'PAID'`
 * should surface a "Payment received" toast. Only NPC sync produces these events
 * (live in-app mints emit pending with state 'UNPAID' and transition via
 * quote-state-changed), so we treat anything older than the threshold — or with
 * no observed-state timestamp at all — as a retroactive replay (recovery,
 * cold-start sync) and stay silent.
 *
 * `lastObservedRemoteStateAt` is set to `Date.now()` by MintBolt11Handler.prepare
 * when the NPC plugin imports the quote, so the freshness window is "import time
 * was within 5 minutes" — newly synced NPC payments fire, stale replays don't.
 */
function shouldShowNpcReceivePopup(
  observedAtMs: number | undefined,
  nowMs: number = Date.now()
): boolean {
  if (typeof observedAtMs !== 'number' || !Number.isFinite(observedAtMs) || observedAtMs <= 0) {
    return false;
  }
  return nowMs - observedAtMs <= NPC_RECEIVE_POPUP_MAX_AGE_MS;
}

/**
 * Start the receive toast of a paid quote. A quote already being shown (or
 * already shown as received) is not started twice.
 * The caller supplies its existing source-specific processing log event.
 */
function activateReceiveProcessing({
  processingLogEvent,
  quoteId,
  mintUrl,
  amount,
  unit,
}: {
  processingLogEvent:
    'hook.payment_status.receive_processing' | 'hook.payment_status.npc_receive_processing';
  quoteId: string;
  mintUrl: string;
  amount: number;
  unit: string;
}): void {
  paymentLog.info(processingLogEvent, {
    quoteId,
    ...mintUrlLogFields(mintUrl),
    amount,
    unit,
    isDuplicate: !!paymentToasts.get(toastKey.mint(mintUrl, quoteId)),
  });
  paymentToasts.start(toastKey.mint(mintUrl, quoteId), {
    kind: 'payment',
    variant: 'receive',
    mintUrl,
    amount,
    unit,
    target: { type: 'mint', quoteId },
  });
}

type CocoManager = NonNullable<ReturnType<typeof useManagerContext>['manager']>;

/**
 * Every event in Coco's event map (coco packages/core/events/types.ts:26-124,
 * at the pinned version), and what it means for a payment's toast:
 *
 * - `terminal`: an operation is over. `by` names who tells the person.
 *   `payment-toast` is this listener: it must subscribe, and the event must end
 *   the toast of that operation.
 * - `progress`: a payment is under way; this listener may start or update its
 *   toast from it, never end it.
 * - `ignore`: not the progress of a payment, with the reason.
 *
 * A test reads Coco's own event map and fails on any event that is not listed
 * here, so an event a later Coco adds cannot go unclassified, whatever it is
 * named.
 *
 * Coco has no payment-request events: a claim is a receive operation
 * (`source.type === 'payment-request'`) and a payment is a send operation.
 */
export const WALLET_EVENTS = {
  'send:finalized': { kind: 'terminal', by: 'payment-toast' },
  'send:rolled-back': { kind: 'terminal', by: 'payment-toast' },
  'receive-op:finalized': { kind: 'terminal', by: 'payment-toast' },
  'receive-op:rolled-back': { kind: 'terminal', by: 'payment-toast' },
  'melt-op:finalized': { kind: 'terminal', by: 'payment-toast' },
  'melt-op:rolled-back': { kind: 'terminal', by: 'payment-toast' },
  'mint-op:finalized': { kind: 'terminal', by: 'payment-toast' },
  'mint-op:failed': { kind: 'terminal', by: 'payment-toast' },
  'batch-mint-op:finalized': { kind: 'terminal', by: 'payment-toast' },
  // Terminal for the batch, not for a member Coco then claims on its own:
  // see `tellFailedBatch`.
  'batch-mint-op:failed': { kind: 'terminal', by: 'payment-toast' },
  // A swap's own end: `useSwapLegReconciler` and the rebalance run settle the
  // swap status, which `useSwapStatusListener` turns into the swap's toast.
  'mint-swap:updated': { kind: 'terminal', by: 'swap-toast' },

  'mint-quote:updated': { kind: 'progress', why: 'a paid BOLT11 invoice starts its receive toast' },
  'mint-op:pending': { kind: 'progress', why: 'an imported paid invoice starts its receive toast' },
  'history:updated': { kind: 'progress', why: 'a receive toast learns the entry to open' },

  'send:prepared': { kind: 'ignore', why: 'proofs reserved: the flow that sends tells its start' },
  'send:pending': { kind: 'ignore', why: 'a token exists: the flow shows it, nothing has ended' },
  'receive-op:prepared': { kind: 'ignore', why: 'the redeem flow binds its toast itself' },
  'melt-op:prepared': { kind: 'ignore', why: 'the paying flow tells its own start' },
  'melt-op:pending': { kind: 'ignore', why: 'still being paid: the toast is already spinning' },
  'melt-quote:updated': { kind: 'ignore', why: 'a quote row, not an operation: melt-op:* decide' },
  'mint-op:requeue': { kind: 'ignore', why: 'Coco retries the same operation: nothing ended' },
  'mint-op:executing': { kind: 'ignore', why: 'still minting: mint-op:finalized/failed decide' },
  'batch-mint-op:executing': { kind: 'ignore', why: 'still minting: batch-mint-op:* decide' },
  'mint:added': { kind: 'ignore', why: 'mint list, not a payment' },
  'mint:updated': { kind: 'ignore', why: 'mint list, not a payment' },
  'mint:metadata-refreshed': { kind: 'ignore', why: 'mint list, not a payment' },
  'mint:trusted': { kind: 'ignore', why: 'mint list, not a payment' },
  'mint:untrusted': { kind: 'ignore', why: 'mint list, not a payment' },
  'counter:updated': { kind: 'ignore', why: 'key derivation counter, not a payment' },
  'proofs:saved': { kind: 'ignore', why: 'proof bookkeeping: the operation events tell payments' },
  'proofs:state-changed': { kind: 'ignore', why: 'proof bookkeeping, as above' },
  'proofs:deleted': { kind: 'ignore', why: 'proof bookkeeping, as above' },
  'proofs:wiped': { kind: 'ignore', why: 'proof bookkeeping, as above' },
  'proofs:reserved': { kind: 'ignore', why: 'proof bookkeeping, as above' },
  'proofs:released': { kind: 'ignore', why: 'proof bookkeeping, as above' },
  'auth-session:updated': { kind: 'ignore', why: 'the mint\u2019s auth session, not a payment' },
  'auth-session:deleted': { kind: 'ignore', why: 'the mint\u2019s auth session, not a payment' },
  'auth-session:expired': { kind: 'ignore', why: 'the mint\u2019s auth session, not a payment' },
} as const satisfies Record<
  string,
  | { kind: 'terminal'; by: 'payment-toast' | 'swap-toast' }
  | { kind: 'progress' | 'ignore'; why: string }
>;

/**
 * A failure that happens while the app is running is told, with a failed toast
 * of its own when the payment had none. These are the only failures (and
 * things that look like one) that are not, each with its reason:
 */
export const UNTOLD_FAILURES = {
  'quote-expired':
    'An unpaid quote that runs out was never a payment. Coco ends no operation for it: it has no expiry event, and fails a mint operation only for a quote it cannot account for (coco packages/core/operations/mint/MintOperationService.ts:955-962).',
  'user-cancel':
    'The person pressed Cancel on the transaction in front, and this session recorded that for this operation before asking Coco (wallet `recordRollbackIntent`). A send rolled back with no error and no such record is a failure: the app cancels a prepared send itself when executing or delivering it fails.',
  'internal-reclaim':
    'A reclaim or sweep the app ran on its own (an unredeemed AI payment, an old claim restarted, a swap leg given up): the person did not start it, and its ecash is back in the wallet.',
  'swap-leg': 'A leg of the running swap: the swap\u2019s one toast tells the swap.',
  recovery:
    'A failure of an operation Coco created before this app session began, for a payment this session never showed. Only Coco\u2019s recovery ends such an operation: history shows it, and it is not toasted one by one. An operation created in this session is always told, whatever recovery is doing.',
} as const;

type Untold = keyof typeof UNTOLD_FAILURES;

/** When this app session began: every payment it starts is created after this. */
const SESSION_STARTED_AT = Date.now();

/**
 * Whether Coco created this operation before this session began (`createdAt`,
 * in ms, on every operation: coco packages/core/operations/send/SendOperation.ts:65
 * and its siblings). One that does not say is taken to be this session's.
 */
const fromEarlierSession = (operation: { createdAt?: number }): boolean =>
  typeof operation.createdAt === 'number' && operation.createdAt < SESSION_STARTED_AT;

/**
 * A payment ended in failure: its toast says so. The toast of that same
 * payment when it has one, on screen or closed while waiting (it comes back);
 * otherwise a failed toast of its own, which opens its transaction. A toast
 * that already ended keeps how it ended: its own flow told it first, and the
 * flow's reason stays; this event only gives it the transaction to open, if
 * it had none. `holdForGroup` hands the failure to a toast of the same flow
 * that does not know its payment's id yet.
 */
function tellFailure(
  key: string,
  fresh: PaymentContent,
  error: string | undefined,
  fallback: string,
  holdForGroup?: 'send' | 'melt'
): void {
  const own = paymentToasts.get(key);
  if (own && (own.phase === 'failed' || own.phase === 'done')) {
    paymentLog.info('hook.payment_status.failure_deduped', { phase: own.phase });
    if (own.content.kind === 'payment' && !own.content.target && fresh.target) {
      paymentToasts.report(key, own.phase, { ...own.content, target: fresh.target });
    }
    return;
  }
  paymentLog.error('hook.payment_status.payment_failed', {
    kind: key.split(':')[0],
    hadToast: !!own,
    error,
  });
  paymentToasts.report(
    key,
    'failed',
    {
      ...resultContent(key, fresh),
      subtitle: error ? describeError({ message: error }, 'cashu').text : fallback,
    },
    holdForGroup ? { holdForGroup } : {}
  );
}

/** A failure that is not told (`UNTOLD_FAILURES`): a toast still open for it just leaves. */
function leaveUntold(key: string, why: Untold): void {
  paymentLog.info('hook.payment_status.failure_untold', { kind: key.split(':')[0], why });
  const own = paymentToasts.get(key);
  if (own && own.phase !== 'done' && own.phase !== 'failed') paymentToasts.dismiss(key);
}

/** The key of a mint's toast: a bolt11 invoice is paid once, so its quote is
 *  the payment; a reusable quote (bolt12 offer, onchain address) is paid many
 *  times, each payment an operation of its own. */
const mintToastKey = (mintUrl: string, method: string, quoteId: string, operationId: string) =>
  method === 'bolt11'
    ? toastKey.mint(mintUrl, quoteId)
    : toastKey.deposit(mintUrl, quoteId, operationId);

/**
 * Ecash was issued for a paid quote: finish the receive toast of that payment.
 * A bolt11 invoice already has one from when it was paid (one that was never
 * shown gets none now); a deposit to a reusable quote is told here for the
 * first time, with its own amount.
 */
function tellMinted(mint: {
  mintUrl: string;
  quoteId: string;
  operationId: string;
  method: string;
  unit: string;
  amount: number;
}): void {
  const { mintUrl, quoteId, operationId, method, unit, amount } = mint;
  const key = mintToastKey(mintUrl, method, quoteId, operationId);
  const hadToast = !!paymentToasts.get(key);
  // Standing-quote deposits (bolt12 offer / onchain address) auto-mint with no
  // prior toast — surface a confirmed receive so the deposit isn't silent.
  if (!hadToast) {
    if (method === 'bolt11') return;
    if (isActiveSwapLeg(key)) return;
    paymentLog.info('hook.payment_status.reusable_deposit_confirmed', {
      quoteId,
      method,
      ...mintUrlLogFields(mintUrl),
      amount,
      unit,
    });
  }
  paymentToasts.report(
    key,
    'done',
    resultContent(key, {
      kind: 'payment',
      variant: 'receive',
      mintUrl,
      amount,
      unit,
      target: { type: 'mint', quoteId, operationId },
    })
  );
}

/**
 * A batch of paid quotes failed for good. That is not yet the end of its
 * members. Coco's automatic claimer then claims each quote again on its own
 * (coco packages/core/operations/batchMint/BatchMintQuoteClaims.ts:152 after
 * :138-151), and that standalone operation's `mint-op:finalized` or
 * `mint-op:failed` is the member's result. It makes that claim only for a
 * quote it still finds claimable, paid with ecash left to issue
 * (packages/core/operations/mint/MintOperationService.ts:619-634), and emits
 * nothing for one that is not.
 *
 * So each member's own quote row decides: while it is still claimable its
 * toast stays in progress and the standalone result ends it; with nothing left
 * to claim no retry follows, and the toast says the payment failed. A member
 * with no toast gets none here: its standalone `mint-op:failed` is what tells
 * a failure, and a member that is not retried has nothing unissued to lose.
 */
async function tellFailedBatch(ctx: {
  manager: CocoManager;
  mintUrl: string;
  operationId: string;
  method: string;
  reason: string;
  quoteIds: string[];
  isDisposed: () => boolean;
}): Promise<void> {
  const { manager, mintUrl, operationId, method, reason, quoteIds, isDisposed } = ctx;
  for (const quoteId of quoteIds) {
    const key = mintToastKey(mintUrl, method, quoteId, operationId);
    let retried: boolean;
    try {
      const quote = await manager.quotes.mint.get({ mintUrl, quoteId });
      retried = !!quote && amountToNumber(quote.amountPaid) > amountToNumber(quote.amountIssued);
    } catch (error) {
      // Not known: never say failed for a payment that may yet be minted.
      paymentLog.warn('hook.payment_status.batch_member_lookup_failed', {
        quoteId,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (isDisposed()) return;
    paymentLog.info('hook.payment_status.batch_member_failed', { quoteId, retried });
    if (retried) continue;
    const own = paymentToasts.get(key);
    if (own?.content.kind === 'payment') tellFailure(key, own.content, reason, reason);
  }
}

/**
 * The NPC branch of `mint-op:pending`, verbatim: fetch the canonical quote
 * row, gate on PAID + swap suppression + freshness, then surface the
 * receive-processing toast.
 */
async function surfaceNpcPaidQuote(ctx: {
  manager: CocoManager;
  mintUrl: string;
  quoteId: string;
  amount: number;
  unit: string;
  isDisposed: () => boolean;
}): Promise<void> {
  const { manager, mintUrl, quoteId, amount, unit, isDisposed } = ctx;
  if (isDisposed()) return;
  // v2 moved remote-state observation off the operation onto the
  // canonical quote row — fetch it for the PAID check + NPC freshness.
  let state: string | undefined;
  let lastObservedRemoteStateAt: number | undefined;
  try {
    const quote = await manager.quotes.mint.get({ mintUrl, quoteId });
    if (isDisposed()) return;
    // coco's Mint Quote Accounting refactor removed the observation
    // fields from mint quotes: state is now derived from
    // amountPaid/amountIssued, and the local (millisecond) `updatedAt` is
    // the observation timestamp. `remoteUpdatedAt` is NOT a substitute —
    // it is mint-reported protocol *seconds*.
    state = quote ? getMintQuoteRemoteState(quote) : undefined;
    lastObservedRemoteStateAt = quote?.updatedAt;
  } catch (error) {
    paymentLog.debug('hook.payment_status.mint_quote_lookup_failed', {
      quoteId,
      ...mintUrlLogFields(mintUrl),
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  paymentLog.debug('hook.payment_status.mint_quote_added', {
    quoteId,
    state,
    ...mintUrlLogFields(mintUrl),
  });
  if (state !== 'PAID') return;

  if (isActiveSwapLeg(toastKey.mint(mintUrl, quoteId))) {
    paymentLog.info('hook.payment_status.suppressed_for_swap', {
      quoteId,
      ...mintUrlLogFields(mintUrl),
      phase: 'mint_quote_added',
    });
    return;
  }

  if (!shouldShowNpcReceivePopup(lastObservedRemoteStateAt)) {
    paymentLog.info('hook.payment_status.npc_quote_suppressed', {
      quoteId,
      ...mintUrlLogFields(mintUrl),
      observedAt: lastObservedRemoteStateAt ?? null,
      ageMs:
        typeof lastObservedRemoteStateAt === 'number'
          ? Date.now() - lastObservedRemoteStateAt
          : null,
      reason: lastObservedRemoteStateAt == null ? 'no_observed_at' : 'too_old',
    });
    return;
  }

  activateReceiveProcessing({
    processingLogEvent: 'hook.payment_status.npc_receive_processing',
    quoteId,
    mintUrl,
    amount,
    unit,
  });
}

/**
 * Rotate the standing NUT-18 payment request after a claim landed on it,
 * verbatim from the `receive-op:finalized` handler. Best-effort.
 */
async function rotateStandingCreqAfterClaim(ctx: {
  manager: CocoManager;
  requestOpId: string;
  unit: string;
}): Promise<void> {
  const { manager, requestOpId, unit } = ctx;
  try {
    const trusted = await manager.mint.getAllTrustedMints();
    await rotateStandingPaymentRequest(
      manager,
      { unit, mints: trusted.map((m) => m.mintUrl).slice(0, 5) },
      {
        get: (key) => useMintStore.getState().standingQuotes[key],
        set: (key, id) => useMintStore.getState().setStandingQuote(key, id),
      }
    );
  } catch (err) {
    paymentLog.warn('hook.payment_status.creq_standing_rotation_failed', {
      requestOpId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function usePaymentStatusListener(): void {
  const { manager } = useManagerContext();

  useEffect(() => {
    if (!manager) {
      paymentLog.debug('hook.payment_status.no_manager');
      return;
    }
    paymentLog.info('hook.payment_status.subscribing');
    let disposed = false;

    const offStateChanged = manager.on(
      'mint-quote:updated',
      ({ mintUrl, method, quoteId, quote }) => {
        // Reusable (bolt12/onchain) quotes track paid/issued balances in
        // quoteData and surface through mint-op events once the processor
        // claims them; the PAID toast here is for one-shot bolt11 invoices.
        if (quote.method !== 'bolt11') return;
        const remoteState = quote.state;

        paymentLog.debug('hook.payment_status.mint_quote_updated', {
          quoteId,
          state: remoteState ?? null,
          method,
          ...mintUrlLogFields(mintUrl),
        });
        if (remoteState !== 'PAID') return;

        // A leg of the running swap is told by the swap's one toast; an
        // invoice someone else paid meanwhile is not a leg.
        if (isActiveSwapLeg(toastKey.mint(mintUrl, quoteId))) {
          paymentLog.info('hook.payment_status.suppressed_for_swap', {
            quoteId,
            ...mintUrlLogFields(mintUrl),
            phase: 'mint_quote_updated',
          });
          return;
        }

        const amount = amountToNumber(quote.amount);
        const unit = quote.unit;

        activateReceiveProcessing({
          processingLogEvent: 'hook.payment_status.receive_processing',
          quoteId,
          mintUrl,
          amount,
          unit,
        });
      }
    );

    const offAdded = manager.on('mint-op:pending', ({ mintUrl, operationId, operation }) => {
      // The MintOperation union includes `init` (no quoteId/observed state); only
      // pending-or-later carries the quote snapshot we need.
      if (operation.state === 'init') {
        paymentLog.debug('hook.payment_status.mint_pending_init_skipped', {
          operationId,
          ...mintUrlLogFields(mintUrl),
        });
        return;
      }

      // NPC-imported paid quotes are bolt11; reusable (bolt12/onchain)
      // deposits settle via mint-op:finalized instead. Gating here also
      // saves a canonical-quote DB read per pending event.
      if (operation.method !== 'bolt11') {
        paymentLog.debug('hook.payment_status.mint_pending_non_bolt11_skipped', {
          operationId,
          method: operation.method,
        });
        return;
      }

      const { quoteId, unit } = operation;
      const amount = amountToNumber(operation.amount);
      void surfaceNpcPaidQuote({
        manager,
        mintUrl,
        quoteId,
        amount,
        unit,
        isDisposed: () => disposed,
      });
    });

    const offRedeemed = manager.on('mint-op:finalized', ({ mintUrl, operationId, operation }) => {
      // rc.2 narrows the finalized payload to FinalizedMintOperation, which
      // always carries quoteId — no init-state defense needed anymore.
      const quoteId = operation.quoteId;
      paymentLog.info('hook.payment_status.mint_quote_redeemed', { operationId, quoteId });
      // Each deposit to a reusable quote is a mint operation of its own (coco
      // packages/core/operations/mint/MintOperationService.ts publishes
      // `mint-op:finalized` with that operation's id and amount), so it is
      // keyed, told and opened by its operation.
      tellMinted({
        mintUrl,
        quoteId,
        operationId,
        method: operation.method,
        unit: operation.unit,
        amount: amountToNumber(operation.amount),
      });

      // Onchain address-reuse policy (mirrors P2PK rotation-on-receive): a
      // deposit that lands on the STANDING onchain address retires it — the
      // next payer gets a fresh address. Fixed-amount quotes are one-offs
      // and never match the recorded standing id, so they don't rotate
      // anything. The old quote stays pending in coco, so late payments to
      // the retired address still auto-mint.
      if (operation.method === 'onchain') {
        const rotationInput = {
          mintUrl,
          method: 'onchain' as const,
          unit: operation.unit,
        };
        const standingKey = reusableQuoteKey(rotationInput);
        const mintState = useMintStore.getState();
        if (mintState.standingQuotes[standingKey] === quoteId) {
          paymentLog.info('hook.payment_status.onchain_standing_rotation', {
            quoteId,
            ...mintUrlLogFields(mintUrl),
          });
          void rotateReusableMintQuote(
            manager,
            rotationInput,
            {
              get: (key) => useMintStore.getState().standingQuotes[key],
              set: (key, id) => useMintStore.getState().setStandingQuote(key, id),
            },
            'deposit_received'
          ).catch((err) => {
            paymentLog.warn('hook.payment_status.onchain_standing_rotation_failed', {
              quoteId,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      }
    });

    // A mint operation failed for good (coco
    // packages/core/operations/mint/MintOperationService.ts:886 and :1002):
    // the receive toast that said the payment was being received says it
    // failed, even after it closed while waiting; a deposit that had no toast
    // gets a failed one.
    const offMintFailed = manager.on('mint-op:failed', ({ mintUrl, operationId, operation }) => {
      const { quoteId, method } = operation;
      paymentLog.warn('hook.payment_status.mint_failed', { operationId, quoteId });
      const key = mintToastKey(mintUrl, method, quoteId, operationId);
      if (isActiveSwapLeg(key)) return leaveUntold(key, 'swap-leg');
      if (!paymentToasts.get(key) && fromEarlierSession(operation)) {
        return leaveUntold(key, 'recovery');
      }
      tellFailure(
        key,
        {
          kind: 'payment',
          variant: 'receive',
          mintUrl,
          amount: amountToNumber(operation.amount),
          unit: operation.unit,
          target: { type: 'mint', quoteId, operationId },
        },
        operation.terminalFailure?.reason ?? operation.error,
        'The mint did not issue this payment'
      );
    });

    // Several paid quotes of one mint can be minted in one request. A batch
    // emits no `mint-op:*` event for its members (coco
    // packages/core/events/types.ts:102-105), so each member is told here:
    // packages/core/operations/batchMint/BatchMintOperationService.ts:402
    // (finalized) and :425 (failed).
    const offBatchMinted = manager.on(
      'batch-mint-op:finalized',
      ({ mintUrl, operationId, operation }) => {
        paymentLog.info('hook.payment_status.batch_minted', {
          operationId,
          members: operation.members.length,
        });
        for (const member of operation.members) {
          tellMinted({
            mintUrl,
            quoteId: member.quoteId,
            operationId,
            method: operation.method,
            unit: operation.unit,
            amount: amountToNumber(member.amount),
          });
        }
      }
    );
    const offBatchFailed = manager.on(
      'batch-mint-op:failed',
      ({ mintUrl, operationId, operation }) => {
        paymentLog.warn('hook.payment_status.batch_mint_failed', {
          operationId,
          members: operation.members.length,
        });
        void tellFailedBatch({
          manager,
          mintUrl,
          operationId,
          method: operation.method,
          reason: operation.terminalFailure.reason,
          quoteIds: operation.members.map((member) => member.quoteId),
          isDisposed: () => disposed,
        });
      }
    );

    // An ecash receive finished. Its toast is the one of this receive
    // operation (`toastKey.receive(operation.id)`), which the redeem that
    // started it bound when the operation was prepared (coco
    // packages/core/operations/receive/ReceiveOperationService.ts:492 emits the
    // operation id). Another receipt of the same amount is never this one.
    const offReceiveFinalized = manager.on('receive-op:finalized', ({ mintUrl, operation }) => {
      const amount = amountToNumber(operation.amount);
      const key = toastKey.receive(mintUrl, operation.id);
      const own = paymentToasts.get(key);
      paymentLog.info('hook.payment_status.receive_created', {
        ...mintUrlLogFields(mintUrl),
        amount,
        operationId: operation.id,
        hasToast: !!own,
      });
      if (own?.content.kind === 'payment') {
        // Finish the toast even if history:updated has not fired yet — the
        // entry id for View may arrive a tick later.
        paymentToasts.report(
          key,
          'done',
          resultContent(key, {
            ...own.content,
            target: { type: 'receive', operationId: operation.id },
          })
        );
      }

      // NUT-18 payment-request claims arrive silently over Nostr (the transport
      // plugin ingests DM payloads with no user gesture) — surface the settled
      // receive in a toast of its own, mirroring the standing bolt12/onchain
      // deposit toast above.
      const source = operation.source;
      if (source?.type !== 'payment-request') return;
      paymentLog.info('hook.payment_status.payment_request_claimed', {
        operationId: operation.id,
        ...mintUrlLogFields(mintUrl),
        amount,
        unit: operation.unit,
      });

      // Persist the payment-request linkage onto the receive so the history
      // detail presents it as a payment-request claim, not plain redeemed
      // ecash. coco's `source` only lives on the operation row — the merged
      // history entry keys off `op:<operationId>` via candidateKeys.
      setTransactionAnnotation(`op:${operation.id}`, {
        paymentRequest: {
          role: 'payee',
          ...(source.requestId ? { requestId: source.requestId } : {}),
          ...(source.transport === 'nostr' ||
          source.transport === 'inband' ||
          source.transport === 'post'
            ? { transport: source.transport }
            : {}),
        },
      });
      if (!own) {
        paymentToasts.report(key, 'done', {
          kind: 'payment',
          variant: 'receive',
          mintUrl,
          amount,
          unit: operation.unit,
          target: { type: 'receive', operationId: operation.id },
        });
      }

      // If this payment landed on the STANDING reusable request (the "QR Display"
      // Cashu rail), rotate to a fresh one — same chokepoint + identity-store
      // handoff as the onchain deposit rotation above, so the displayed QR is
      // never a request that was already paid, and rotation happens even with the
      // screen closed. Single-use "Fixed Amount" requests aren't recorded in
      // standingQuotes, so they never match and correctly skip rotation.
      const requestOpId = source.requestOperationId;
      if (requestOpId) {
        const standingKey = standingPaymentRequestKey(operation.unit);
        if (useMintStore.getState().standingQuotes[standingKey] === requestOpId) {
          paymentLog.info('hook.payment_status.creq_standing_rotation', {
            requestOpId,
            unit: operation.unit,
          });
          void rotateStandingCreqAfterClaim({ manager, requestOpId, unit: operation.unit });
        }
      }
    });

    // The saved history entry of a receive: the toast of that receive's
    // operation learns the entry to open. `history:updated` fires once the
    // entry is persisted; narrowed to `state: 'finalized'` so a prepared-state
    // update doesn't confirm the toast prematurely.
    const offHistoryUpdated = manager.on('history:updated', ({ mintUrl, entry }) => {
      if (entry.type !== 'receive' || entry.state !== 'finalized') return;
      const operationId = 'operationId' in entry ? entry.operationId : undefined;
      const key = operationId ? toastKey.receive(mintUrl, operationId) : null;
      const own = key ? paymentToasts.get(key) : undefined;
      if (!key || !operationId || !entry.id || own?.content.kind !== 'payment') {
        paymentLog.debug('hook.payment_status.receive_entry_link_skipped', {
          ...mintUrlLogFields(mintUrl),
          entryId: entry.id ?? null,
          reason: !operationId
            ? 'entry_without_operation'
            : entry.id
              ? 'no_toast_of_this_receive'
              : 'entry_missing_id',
        });
        return;
      }
      paymentLog.info('hook.payment_status.receive_entry_linked', {
        ...mintUrlLogFields(mintUrl),
        operationId,
        entryId: entry.id,
      });
      paymentToasts.report(
        key,
        'done',
        resultContent(key, {
          ...own.content,
          target: { type: 'receive', entryId: entry.id, operationId },
        })
      );
    });

    // A receive ended without the ecash: the mint turned the token down (coco
    // packages/core/operations/receive/ReceiveOperationService.ts:220), or
    // recovery proved a pending redeem can never complete (:336). The redeem's
    // own call may have returned "pending" long before, so its toast is told
    // here; a receive that had no toast gets a failed one.
    const offReceiveRolledBack = manager.on('receive-op:rolled-back', ({ mintUrl, operation }) => {
      paymentLog.warn('hook.payment_status.receive_rolled_back', {
        operationId: operation.id,
        error: operation.error,
      });
      const key = toastKey.receive(mintUrl, operation.id);
      if (rollbackIntentOf(operation.id) === 'internal') {
        return leaveUntold(key, 'internal-reclaim');
      }
      if (!paymentToasts.get(key) && fromEarlierSession(operation)) {
        return leaveUntold(key, 'recovery');
      }
      tellFailure(
        key,
        {
          kind: 'payment',
          variant: 'receive-ecash',
          mintUrl,
          amount: amountToNumber(operation.amount),
          unit: operation.unit,
          target: { type: 'receive', operationId: operation.id },
        },
        operation.error,
        'The token was not redeemed'
      );
    });

    // A send ended without being spent (coco
    // packages/core/operations/send/SendOperationService.ts): its swap failed
    // (:1553, the operation carries the error), or it was cancelled (:1566) or
    // reclaimed (:720). Coco emits the same event, with no error, whoever
    // asked: the person, or the app giving up a send it could not execute or
    // deliver (wallet/src/operations/defaultOperations.ts `executeSendWithRescue`).
    // Only a rollback this session recorded as asked for is not a failure.
    const offSendRolledBack = manager.on(
      'send:rolled-back',
      ({ mintUrl, operationId, operation }) => {
        const key = toastKey.send(mintUrl, operationId);
        const intent = rollbackIntentOf(operationId);
        paymentLog.info('hook.payment_status.send_rolled_back', {
          operationId,
          error: operation.error,
          intent: intent ?? null,
        });
        if (intent) return leaveUntold(key, intent === 'user' ? 'user-cancel' : 'internal-reclaim');
        if (!paymentToasts.get(key) && fromEarlierSession(operation)) {
          return leaveUntold(key, 'recovery');
        }
        tellFailure(
          key,
          {
            kind: 'payment',
            variant: 'send',
            mintUrl,
            amount: amountToNumber(operation.amount),
            unit: operation.unit,
            target: { type: 'send', operationId },
          },
          operation.error,
          'Payment was rolled back',
          'send'
        );
      }
    );

    const offSendFinalized = manager.on('send:finalized', ({ mintUrl, operationId, operation }) => {
      const amount = amountToNumber(operation.amount);
      const unit = operation.unit;
      paymentLog.info('hook.payment_status.send_finalized', {
        operationId,
        ...mintUrlLogFields(mintUrl),
        amount,
      });
      // A payment request still being sent has no id yet, and this may be its
      // own send: the result is held for that toast until its flow binds it.
      const key = toastKey.send(mintUrl, operationId);
      paymentToasts.report(
        key,
        'done',
        resultContent(key, {
          kind: 'payment',
          variant: 'send',
          mintUrl,
          amount,
          unit,
          target: { type: 'send', operationId },
        }),
        { holdForGroup: 'send' }
      );
    });

    // A melt ended unpaid and its ecash is back (coco
    // packages/core/operations/melt/MeltOperationService.ts:345). The toast is
    // the one of that melt's quote at that mint, and no other: a second melt
    // of the same amount is another payment. The flow that started it reports
    // the same failure under the same key (`onPaymentFailed`), so whichever
    // comes first puts up the toast and the other updates it.
    const offMeltRolledBack = manager.on('melt-op:rolled-back', ({ mintUrl, operation }) => {
      paymentLog.warn('hook.payment_status.melt_rolled_back', { error: operation.error });
      if (!('quoteId' in operation) || !('amount' in operation)) {
        paymentLog.warn('hook.payment_status.melt_rolled_back_before_quote', {
          operationId: operation.id,
        });
        return;
      }
      const { quoteId } = operation;
      const key = toastKey.melt(mintUrl, quoteId);
      const intent = rollbackIntentOf(operation.id);
      if (intent) return leaveUntold(key, intent === 'user' ? 'user-cancel' : 'internal-reclaim');
      if (isActiveSwapLeg(key)) return leaveUntold(key, 'swap-leg');
      if (!paymentToasts.get(key) && fromEarlierSession(operation)) {
        return leaveUntold(key, 'recovery');
      }
      tellFailure(
        key,
        {
          kind: 'payment',
          variant: 'melt',
          mintUrl,
          amount: amountToNumber(operation.amount),
          unit: operation.unit,
          target: { type: 'melt', quoteId },
        },
        operation.error,
        'Payment was rolled back',
        'melt'
      );
    });

    const offMeltFinalized = manager.on(
      'melt-op:finalized',
      ({ mintUrl, operationId, operation }) => {
        if (!('quoteId' in operation) || !('amount' in operation)) return;
        paymentLog.info('hook.payment_status.melt_finalized', {
          operationId,
          ...mintUrlLogFields(mintUrl),
          quoteId: operation.quoteId,
          amount: amountToNumber(operation.amount),
        });
        // Durable side-data (outpoint + fee) for onchain sends — fire and
        // forget; the toast flow below must not wait on it.
        void persistOnchainMeltAnnotation(
          manager,
          mintUrl,
          operation as unknown as Record<string, unknown>
        );
        const key = toastKey.melt(mintUrl, operation.quoteId);
        if (isActiveSwapLeg(key)) {
          paymentLog.info('hook.payment_status.suppressed_for_swap', {
            operationId,
            ...mintUrlLogFields(mintUrl),
            quoteId: operation.quoteId,
            phase: 'melt_finalized',
          });
          return;
        }
        // A melt started without its quote has a toast that does not know it
        // yet, and this may be its own: the result is held for that toast
        // until its flow binds it.
        paymentToasts.report(
          key,
          'done',
          resultContent(key, {
            kind: 'payment',
            variant: 'melt',
            mintUrl,
            amount: amountToNumber(operation.amount),
            unit: operation.unit,
            target: { type: 'melt', quoteId: operation.quoteId },
          }),
          { holdForGroup: 'melt' }
        );
      }
    );

    return () => {
      disposed = true;
      paymentLog.debug('hook.payment_status.unsubscribing');
      offStateChanged();
      offAdded();
      offRedeemed();
      offMintFailed();
      offBatchMinted();
      offBatchFailed();
      offReceiveRolledBack();
      offSendRolledBack();
      offReceiveFinalized();
      offHistoryUpdated();
      offSendFinalized();
      offMeltRolledBack();
      offMeltFinalized();
    };
  }, [manager]);
}
