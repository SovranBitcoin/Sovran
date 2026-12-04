import type { HistoryEntry, SendHistoryEntry } from "@cashu/coco-core";

import { getOnchainMelt, sendLockTakeBack } from "../annotations/selectors";
import { isTerminalFailureState } from "./states";
import {
  getHistoryEntryOnchainMeltAddress,
  getHistoryEntryOnchainMintAddress,
  mintHistoryEntryExpired,
} from "./timeline";

export type TransactionPaymentType = "all" | "lightning" | "ecash" | "onchain";
export type TransactionDirection = "all" | "incoming" | "outgoing";

/** Which list section a history entry belongs to. */
type TransactionBucket = "pending" | "confirmed" | "expired";

// These predicates run per-entry per-filter-evaluation on the history list —
// tens of thousands of calls per session. Keep them log-free; log at the call
// site (once per list evaluation) if filter behavior needs tracing.

const CANCELLABLE_SEND_STATES = new Set(["pending", "prepared"]);

/**
 * A send whose funds have left the spendable balance but have not been claimed.
 *
 * This is about MONEY, not about buttons: a locked send is still reserved even
 * though nobody can cancel it, so the balance breakdown must keep counting it.
 * `isCancellablePendingEcash` is the narrower question of whether an action can
 * be offered.
 */
export function isReservedPendingEcash(
  entry: HistoryEntry,
): entry is SendHistoryEntry {
  const state = String((entry as SendHistoryEntry).state ?? "");
  return entry.type === "send" && CANCELLABLE_SEND_STATES.has(state);
}

/**
 * A reserved send whose take-back can be offered: the row's swipe and "cancel
 * all". Not a send that left locked to its recipient, which Coco refuses to
 * take back (`sendLockTakeBack`, the send's own screen's rule). One still
 * `prepared` never left: its cancel is local, whatever the lock says.
 */
export function isCancellablePendingEcash(
  entry: HistoryEntry,
  now: number = Date.now(),
): entry is SendHistoryEntry {
  return (
    isReservedPendingEcash(entry) &&
    (String(entry.state) === "prepared" ||
      sendLockTakeBack(entry, now) === "open")
  );
}

/**
 * The sends among `sends` whose take-back can run now: all of them online,
 * and offline only a `prepared` one. Cancelling a prepared send releases a
 * reservation Coco holds locally, with no mint call, and offline is exactly
 * when sends strand there (BTC-07); one that executed is reclaimed by a swap
 * at the mint. The one rule for the history list and the send's own screen.
 */
export function cancellableSendsNow<T extends { state?: unknown }>(
  sends: readonly T[],
  offline: boolean,
): T[] {
  return sends.filter((send) => !offline || send.state === "prepared");
}

export function isMintQuotePaymentObserved(
  entry: { state?: unknown; remoteState?: unknown } | null | undefined,
): boolean {
  const state = String(entry?.state ?? "");
  return (
    state === "executing" ||
    state === "finalized" ||
    state === "PAID" ||
    state === "ISSUED" ||
    entry?.remoteState === "ISSUED" ||
    entry?.remoteState === "PAID"
  );
}

export function isMeltQuotePaid(
  entry: { state?: unknown } | null | undefined,
): boolean {
  const state = String(entry?.state ?? "");
  return state === "finalized" || state === "PAID";
}

export function isMeltQuoteReadyToPay(
  entry: { state?: unknown } | null | undefined,
): boolean {
  const state = String(entry?.state ?? "");
  return state === "prepared" || state === "UNPAID";
}

export function isReceiveTokenRedeemed(
  entry: { state?: unknown } | null | undefined,
): boolean {
  return entry?.state === "finalized";
}

export function isReceiveTokenPending(
  entry: { state?: unknown } | null | undefined,
): boolean {
  return entry?.state === "executing";
}

export function isSendTokenComplete(
  entry: { state?: unknown } | null | undefined,
): boolean {
  return entry?.state === "finalized";
}

export function isSendTokenCancelled(
  entry: { state?: unknown } | null | undefined,
): boolean {
  const state = String(entry?.state ?? "");
  return state === "rolledBack" || state === "rolled_back";
}

/**
 * Whether a send's token may still be presented as something to hand over:
 * not once it was claimed, taken back (in either vocabulary), or is being
 * taken back, from the Cancel tap on (`cancelling`, the flag the timeline
 * reads: coco publishes `rolling_back` only later). Every surface that offers the token reads this one answer: the
 * footer's actions, the QR card and the Details row.
 */
export function canHandOverSendToken(
  entry: { state?: unknown } | null | undefined,
  { cancelling = false }: { cancelling?: boolean } = {},
): boolean {
  const state = String(entry?.state ?? "");
  return (
    !cancelling && !isSendTokenComplete(entry) && !isTerminalFailureState(state)
  );
}

export function isSettledSpendHistoryEntry(
  historyEntry: HistoryEntry,
): boolean {
  return historyEntry.type === "send"
    ? isSendTokenComplete(historyEntry)
    : historyEntry.type === "melt"
      ? isMeltQuotePaid(historyEntry)
      : false;
}

export function isSettledReceiveHistoryEntry(
  historyEntry: HistoryEntry,
): boolean {
  return historyEntry.type === "receive"
    ? // A receive counts as received money only once the token actually
      // redeemed (finalized). `executing` entries are received-but-
      // unredeemed (not yet in spendable balance) and `rolled_back` entries
      // are failed/already-spent token attempts — counting either inflates
      // "Received this month" with money that never arrived (BTC-11).
      isReceiveTokenRedeemed(historyEntry)
    : historyEntry.type === "mint"
      ? // A mint quote (Lightning / bolt12 / onchain deposit) counts as received
        // once the mint has observed the payment. This spans BOTH the transient
        // legacy `PAID` (v2 `executing`, minting) and the terminal `ISSUED` (v2
        // `finalized`, ecash credited) — matching `isMintQuotePaymentObserved`.
        // Matching only `PAID` dropped every fully-credited deposit (which ends
        // at `ISSUED`) from "Received this month".
        isMintQuotePaymentObserved(historyEntry)
      : false;
}

export function isOnchainHistoryEntry(historyEntry: HistoryEntry): boolean {
  if (historyEntry.type === "mint") {
    return !!getHistoryEntryOnchainMintAddress(historyEntry);
  }
  if (historyEntry.type === "melt") {
    // Fresh/synthetic melt entries carry `method: 'onchain'` in metadata;
    // persisted coco melt rows carry NO metadata, so the merged onchainMelt
    // annotation (outpoint/fee/address, written by the onchain send flow) is
    // the durable signal. Pre-annotation historical rows stay undetectable.
    return (
      !!getHistoryEntryOnchainMeltAddress(historyEntry) ||
      getOnchainMelt(historyEntry) !== null
    );
  }
  return false;
}

export function matchesTransactionPaymentType(
  historyEntry: HistoryEntry,
  paymentType: TransactionPaymentType,
): boolean {
  if (paymentType === "all") return true;
  if (paymentType === "onchain") return isOnchainHistoryEntry(historyEntry);
  if (paymentType === "lightning") {
    if (historyEntry.type === "melt") return !isOnchainHistoryEntry(historyEntry);
    return historyEntry.type === "mint" && !isOnchainHistoryEntry(historyEntry);
  }
  return historyEntry.type === "send" || historyEntry.type === "receive";
}

function matchesTransactionDirection(
  historyEntry: HistoryEntry,
  direction: TransactionDirection,
): boolean {
  return direction === "all"
    ? true
    : direction === "incoming"
      ? historyEntry.type === "mint" || historyEntry.type === "receive"
      : historyEntry.type === "send" || historyEntry.type === "melt";
}

export function matchesTransactionFilters(
  historyEntry: HistoryEntry,
  {
    paymentType,
    direction,
  }: {
    paymentType: TransactionPaymentType;
    direction: TransactionDirection;
  },
): boolean {
  return (
    matchesTransactionPaymentType(historyEntry, paymentType) &&
    matchesTransactionDirection(historyEntry, direction)
  );
}

export function isPendingTransaction(
  historyEntry: HistoryEntry,
  options: { isCollapsingGhost?: boolean } = {},
): boolean {
  if (options.isCollapsingGhost) return true;

  if (historyEntry.type === "mint") {
    if (isMintFailed(historyEntry)) return false;
    const state = String(historyEntry.state).toLowerCase();
    if (isOnchainHistoryEntry(historyEntry)) {
      return state === "pending" || state === "executing" || state === "unpaid";
    }
    return state === "unpaid";
  }
  if (historyEntry.type === "melt") {
    // In-flight melts belong in Pending too: an onchain send can sit PENDING
    // for an hour awaiting confirmations. Covers both the legacy vocabulary
    // (UNPAID/PENDING) and raw v2 op states (prepared/pending/executing) like
    // the mint branch above; terminal failures are excluded.
    const state = String(historyEntry.state).toLowerCase();
    return (
      state === "unpaid" ||
      state === "prepared" ||
      state === "pending" ||
      state === "executing"
    );
  }
  // A receive in `executing` state is a received-but-not-yet-redeemed token
  // (e.g. a P2PK token accepted while the mint was unreachable). It is not
  // yet in spendable balance, so it belongs in the pending section.
  return (
    isReservedPendingEcash(historyEntry) ||
    (historyEntry.type === "receive" && isReceiveTokenPending(historyEntry))
  );
}

/**
 * A mint coco gave up on. The list contract reads it as UNPAID (it has no word
 * for failure), with the operation's own verdict beside it — see
 * `normalizeHistoryEntryState`. Nothing is going to arrive for it, so it is
 * not pending.
 */
function isMintFailed(historyEntry: HistoryEntry): boolean {
  if (historyEntry.type !== "mint") return false;
  return (
    String(historyEntry.state) === "failed" ||
    (historyEntry as { operationState?: unknown }).operationState === "failed"
  );
}

/**
 * True when an entry is an unpaid Lightning/onchain mint quote whose invoice
 * has expired. Used to bucket it under Expired instead of Pending.
 */
export function isMintExpired(historyEntry: HistoryEntry): boolean {
  if (historyEntry.type !== "mint") return false;
  if (String(historyEntry.state).toUpperCase() !== "UNPAID") return false;
  return mintHistoryEntryExpired(
    historyEntry as Extract<HistoryEntry, { type: "mint" }>,
  );
}

/**
 * Single source of truth for which section a history entry renders in.
 * Expired wins over pending; everything else is confirmed.
 */
export function bucketTransaction(
  historyEntry: HistoryEntry,
  options: { isCollapsingGhost?: boolean } = {},
): TransactionBucket {
  // A failed mint sits with the expired ones: both are requests that ended
  // with nothing received.
  if (isMintExpired(historyEntry) || isMintFailed(historyEntry)) return "expired";
  if (isPendingTransaction(historyEntry, options)) return "pending";
  return "confirmed";
}
