/**
 * Subscribes to coco events and reports each payment's progress to its toast.
 * Receive (mint): mint-quote:updated (PAID) or mint-op:pending (quote PAID) → mint-op:finalized.
 * Receive (ecash): toast started on redeem, bound to its receive operation → that
 *   operation's receive-op:finalized / history:updated finish it.
 * Send: send:finalized finishes the send / payment-request toast of that send.
 * Every terminal event of every operation type is listed in `TERMINAL_WALLET_EVENTS`.
 * Melt: toast started on confirm → melt-op:finalized / melt-op:rolled-back of that melt end it.
 *
 * Every toast is keyed by its payment (`toastKey`): an event only ever reaches
 * the toast of the payment it is about, and two payments in flight together
 * have a toast each. What a toast shows, and for how long, is the payment
 * toast machine's (`paymentToastMachine`).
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
import { describeError } from '@/shared/lib/errors';
import {
  paymentToasts,
  toastKey,
  type PaymentToastContent,
} from '@/shared/stores/runtime/paymentStatusStore';
import { isSwapStatusActive, useSwapStatusStore } from '@/shared/stores/runtime/swapStatusStore';
import { useMintStore } from '@/shared/stores/profile/mintStore';
import { useSwapTransactionsStore } from '@/shared/stores/profile/swapTransactionsStore';
import { setTransactionAnnotation } from '@/shared/stores/profile/transactionAnnotationStore';
import { amountToNumber } from 'wallet/amount';
import { paymentLog, mintUrlLogFields } from '@/shared/lib/logger';

const NPC_RECEIVE_POPUP_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * Whether a wallet event is about one of the running swap's own legs: its
 * quote or operation is one the rebalance run recorded for that swap
 * (`rebalanceStepSink.swapPrepared` tags each leg's mint and melt before the
 * leg is paid). Those are told by the swap's one toast. Any other payment that
 * happens while a swap runs is not the swap's, and is shown like any payment.
 */
function isActiveSwapLeg(ids: { quoteId?: string | null; operationId?: string | null }): boolean {
  if (!isSwapStatusActive()) return false;
  const groupId = useSwapStatusStore.getState().active?.meta.groupId;
  const group = groupId ? useSwapTransactionsStore.getState().groups[groupId] : undefined;
  if (!group) return false;
  const { quoteId, operationId } = ids;
  return group.legs.some(
    (leg) =>
      (!!quoteId && (leg.mintQuoteId === quoteId || leg.meltQuoteId === quoteId)) ||
      (!!operationId &&
        (leg.mintOperationId === operationId ||
          leg.meltOperationId === operationId ||
          leg.mintSwapOperationId === operationId))
  );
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
    isDuplicate: !!paymentToasts.get(toastKey.mint(quoteId)),
  });
  paymentToasts.start(
    toastKey.mint(quoteId),
    {
      kind: 'payment',
      variant: 'receive',
      mintUrl,
      amount,
      unit,
      target: { type: 'mint', quoteId },
    },
    { ids: [quoteId] }
  );
}

type CocoManager = NonNullable<ReturnType<typeof useManagerContext>['manager']>;

/**
 * Every event Coco emits when an operation is over (coco
 * packages/core/events/types.ts:55-120, at the pinned version), and who tells
 * the person. `payment-toast` is this listener: it must subscribe, and the
 * event must end the toast of that operation. A test reads Coco's own event
 * map and fails when a terminal event is missing here.
 *
 * Coco has no payment-request events: a claim is a receive operation
 * (`source.type === 'payment-request'`) and a payment is a send operation.
 * It has no `expired` operation event either: an unpaid quote that expires
 * never had a toast.
 */
export const TERMINAL_WALLET_EVENTS = {
  'send:finalized': 'payment-toast',
  'send:rolled-back': 'payment-toast',
  'receive-op:finalized': 'payment-toast',
  'receive-op:rolled-back': 'payment-toast',
  'melt-op:finalized': 'payment-toast',
  'melt-op:rolled-back': 'payment-toast',
  'mint-op:finalized': 'payment-toast',
  'mint-op:failed': 'payment-toast',
  'batch-mint-op:finalized': 'payment-toast',
  'batch-mint-op:failed': 'payment-toast',
  // A swap's own end: `useSwapLegReconciler` and the rebalance run settle the
  // swap status, which `useSwapStatusListener` turns into the swap's toast.
  'mint-swap:updated': 'swap-toast',
  // Not a payment: the mint's auth session.
  'auth-session:expired': 'not-a-payment',
} as const satisfies Record<string, 'payment-toast' | 'swap-toast' | 'not-a-payment'>;

/**
 * A payment ended in failure: the toast of that same payment says so, whether
 * it is on screen or has already closed while waiting (it comes back). A
 * payment that never had a toast gets none here, and one whose toast already
 * ended keeps how it ended. Returns whether the payment had a toast.
 */
function failOwnToast(key: string, error: string | undefined, fallback: string): boolean {
  const own = paymentToasts.get(key);
  if (!own || own.content.kind !== 'payment') {
    paymentLog.info('hook.payment_status.failure_without_toast', { kind: key.split(':')[0] });
    return false;
  }
  if (own.phase === 'failed' || own.phase === 'done') {
    paymentLog.info('hook.payment_status.failure_deduped', { phase: own.phase });
    return true;
  }
  paymentLog.error('hook.payment_status.payment_failed', { kind: key.split(':')[0], error });
  paymentToasts.report(key, 'failed', {
    ...resultContent(key, own.content),
    subtitle: error ? describeError({ message: error }, 'cashu').text : fallback,
  });
  return true;
}

/** The key of a mint's toast: a bolt11 invoice is paid once, so its quote is
 *  the payment; a reusable quote (bolt12 offer, onchain address) is paid many
 *  times, each payment an operation of its own. */
const mintToastKey = (method: string, quoteId: string, operationId: string) =>
  method === 'bolt11' ? toastKey.mint(quoteId) : toastKey.deposit(quoteId, operationId);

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
  const key = mintToastKey(method, quoteId, operationId);
  const hadToast = !!paymentToasts.get(key);
  // Standing-quote deposits (bolt12 offer / onchain address) auto-mint with no
  // prior toast — surface a confirmed receive so the deposit isn't silent.
  if (!hadToast) {
    if (method === 'bolt11') return;
    if (isActiveSwapLeg({ quoteId, operationId })) return;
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
    }),
    { ids: [quoteId, operationId] }
  );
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

  if (isActiveSwapLeg({ quoteId })) {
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
        if (isActiveSwapLeg({ quoteId })) {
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

    // The mint operation of a paid quote failed for good (coco
    // packages/core/operations/mint/MintOperationService.ts:886 and :1002):
    // the receive toast that said the payment was being received says it
    // failed, even after it closed while waiting.
    const offMintFailed = manager.on('mint-op:failed', ({ operationId, operation }) => {
      paymentLog.warn('hook.payment_status.mint_failed', {
        operationId,
        quoteId: operation.quoteId,
      });
      failOwnToast(
        mintToastKey(operation.method, operation.quoteId, operationId),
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
    const offBatchFailed = manager.on('batch-mint-op:failed', ({ operationId, operation }) => {
      paymentLog.warn('hook.payment_status.batch_mint_failed', {
        operationId,
        members: operation.members.length,
      });
      for (const member of operation.members) {
        failOwnToast(
          mintToastKey(operation.method, member.quoteId, operationId),
          operation.terminalFailure.reason,
          'The mint did not issue this payment'
        );
      }
    });

    // An ecash receive finished. Its toast is the one of this receive
    // operation (`toastKey.receive(operation.id)`), which the redeem that
    // started it bound when the operation was prepared (coco
    // packages/core/operations/receive/ReceiveOperationService.ts:492 emits the
    // operation id). Another receipt of the same amount is never this one.
    const offReceiveFinalized = manager.on('receive-op:finalized', ({ mintUrl, operation }) => {
      const amount = amountToNumber(operation.amount);
      const key = toastKey.receive(operation.id);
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
          }),
          { ids: [operation.id] }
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
        paymentToasts.report(
          key,
          'done',
          {
            kind: 'payment',
            variant: 'receive',
            mintUrl,
            amount,
            unit: operation.unit,
            target: { type: 'receive', operationId: operation.id },
          },
          { ids: [operation.id] }
        );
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
      const key = operationId ? toastKey.receive(operationId) : null;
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
        }),
        { ids: [entry.id] }
      );
    });

    // A receive ended without the ecash: the mint turned the token down (coco
    // packages/core/operations/receive/ReceiveOperationService.ts:220), or
    // recovery proved a pending redeem can never complete (:336). The redeem's
    // own call may have returned "pending" long before, so its toast is told
    // here. A receive that never had a toast (an unsolicited payment-request
    // payload, an internal reclaim) is not told.
    const offReceiveRolledBack = manager.on('receive-op:rolled-back', ({ operation }) => {
      paymentLog.warn('hook.payment_status.receive_rolled_back', {
        operationId: operation.id,
        error: operation.error,
      });
      failOwnToast(toastKey.receive(operation.id), operation.error, 'The token was not redeemed');
    });

    // A send ended without being spent (coco
    // packages/core/operations/send/SendOperationService.ts): its swap failed
    // (:1553, the operation carries the error), or the person cancelled (:1566)
    // or reclaimed (:720) it. A toast still open for that send ends with it: a
    // failure says so, a payment taken back just leaves.
    const offSendRolledBack = manager.on('send:rolled-back', ({ operationId, operation }) => {
      const key = toastKey.send(operationId);
      paymentLog.info('hook.payment_status.send_rolled_back', {
        operationId,
        error: operation.error,
      });
      if (operation.error) {
        failOwnToast(key, operation.error, 'Payment was rolled back');
        return;
      }
      const own = paymentToasts.get(key);
      if (own && own.phase !== 'done' && own.phase !== 'failed') paymentToasts.dismiss(key);
    });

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
      const key = toastKey.send(operationId);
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
        { ids: [operationId], holdForGroup: 'send' }
      );
    });

    const offMeltRolledBack = manager.on('melt-op:rolled-back', ({ mintUrl, operation }) => {
      paymentLog.warn('hook.payment_status.melt_rolled_back', { error: operation.error });
      if (!('amount' in operation)) {
        paymentLog.warn('hook.payment_status.melt_rolled_back_missing_amount', {
          operationId: operation.id,
        });
        return;
      }
      const amount = amountToNumber(operation.amount);
      const unit = operation.unit;
      const quoteId =
        'quoteId' in operation && typeof operation.quoteId === 'string' ? operation.quoteId : null;
      const reason = operation.error
        ? describeError({ message: operation.error }, 'cashu').text
        : 'Payment was rolled back';
      const failed: PaymentContent = {
        kind: 'payment',
        variant: 'melt',
        mintUrl,
        amount,
        unit,
        ...(quoteId ? { target: { type: 'melt' as const, quoteId } } : {}),
      };
      const own = quoteId ? paymentToasts.get(toastKey.melt(quoteId)) : undefined;
      if (quoteId && own) {
        // Still open → it failed. Already ended → its flow said so first.
        if (own.phase === 'failed' || own.phase === 'done') {
          paymentLog.info('hook.payment_status.melt_rolled_back_deduped', { phase: own.phase });
          return;
        }
        paymentLog.error('hook.payment_status.melt_failed', { error: operation.error });
        paymentToasts.report(toastKey.melt(quoteId), 'failed', {
          ...resultContent(toastKey.melt(quoteId), failed),
          subtitle: reason,
        });
        return;
      }
      // A melt like this one already has a toast its own flow ends: the failed
      // toast `onPaymentFailed` just showed for this rollback, or a toast still
      // waiting to learn its quote. Do not stack a second toast beside it.
      const flowsOwn = paymentToasts.tracked().some(({ key, phase, content }) => {
        if (content.kind !== 'payment' || content.variant !== 'melt') return false;
        if (content.mintUrl !== mintUrl || content.amount !== amount || content.unit !== unit) {
          return false;
        }
        return phase === 'failed' || key.startsWith(toastKey.pending(''));
      });
      if (flowsOwn) {
        paymentLog.info('hook.payment_status.melt_rolled_back_deduped', { phase: 'flow_owned' });
        return;
      }
      // No toast of its own (onchain melts have none while they settle; the
      // rollback may also land after the toast closed). A rollback returns
      // funds silently otherwise — tell it. A leg of the running swap is a
      // melt too: the swap's own toast tells that one.
      if (isActiveSwapLeg({ quoteId, operationId: operation.id })) {
        paymentLog.info('hook.payment_status.suppressed_for_swap', {
          phase: 'melt_rolled_back',
        });
        return;
      }
      paymentLog.error('hook.payment_status.melt_new_failed_toast', {
        quoteId,
        ...mintUrlLogFields(mintUrl),
        amount,
        error: operation.error,
        reason: 'no_matching_toast',
      });
      paymentToasts.report(
        toastKey.melt(quoteId ?? `rolled-back-${Date.now()}`),
        'failed',
        { ...failed, subtitle: reason },
        quoteId ? { ids: [quoteId, operation.id] } : {}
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
        if (isActiveSwapLeg({ quoteId: operation.quoteId, operationId })) {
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
        const key = toastKey.melt(operation.quoteId);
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
          { ids: [operation.quoteId, operationId], holdForGroup: 'melt' }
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
