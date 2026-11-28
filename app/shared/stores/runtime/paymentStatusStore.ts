/**
 * The transaction toasts on screen. One toast per payment, keyed by the
 * payment (`toastKey`), updated in place; all phase and timing rules are the
 * pure machine's (`paymentToastMachine`). Callers report what they know about
 * a payment through `paymentToasts`; the toast stack draws `toasts`.
 *
 * Session-scoped and never persisted.
 */

import { normalizeMintUrl } from '@cashu/coco-core';

import { defineStore as create } from '@/shared/lib/persist/defineStore';

import { activeAccountKey, registerAccountScoped } from '@/shared/lib/account/accountRegistry';
import { paymentLog } from '@/shared/lib/logger';
import { createPaymentToastMachine, type ToastView } from '@/shared/lib/popup/paymentToastMachine';

export type PaymentToastVariant = 'receive' | 'send' | 'melt' | 'receive-ecash' | 'payment-request';

/**
 * How to find a toast's transaction in history: only ever ids the wallet
 * issued, never the starter's local key. Absent until one is known.
 */
export type PaymentToastTarget =
  | { type: 'melt'; quoteId: string }
  /** `operationId` names one deposit among several paid to the same reusable quote. */
  | { type: 'mint'; quoteId: string; operationId?: string }
  | { type: 'send'; operationId: string }
  | { type: 'receive'; entryId?: string; operationId?: string };

export type PaymentToastContent =
  | {
      kind: 'payment';
      variant: PaymentToastVariant;
      mintUrl: string;
      amount: number;
      unit: string;
      target?: PaymentToastTarget;
      /** Wording that replaces the phase's own (a failure reason, what a wait is for). */
      title?: string;
      subtitle?: string;
      /** Its result is not known (it may still complete): worded as that, not as slow. */
      unconfirmed?: boolean;
    }
  | {
      /** A payment in steps (swap, rebalance): the wording is the current step's. */
      kind: 'steps';
      title: string;
      subtitle?: string;
      /** SwapTransactions group, for opening it. */
      groupId?: string;
    }
  | {
      /**
       * Several payments that completed while there was no room to show each:
       * how many came in and how many went out. History lists every one.
       */
      kind: 'summary';
      received: number;
      sent: number;
    };

export type PaymentToastView = ToastView<PaymentToastContent>;

/**
 * A mint's URL as Coco spells it in every event (coco
 * packages/core/utils.ts:463 `normalizeMintUrl`), so a key built from what a
 * payment flow was given equals the key built from that payment's events.
 */
function mintOf(mintUrl: string): string {
  try {
    return normalizeMintUrl(mintUrl);
  } catch {
    return mintUrl;
  }
}

/**
 * The key of a payment's toast: the payment's exact identity, and the only
 * thing a wallet event, a flow's callback, a transaction screen or the swap
 * filter is matched on. It is always the mint together with the id the wallet
 * issued. A quote id alone is not one: quote ids are the mint's, and two mints
 * may issue the same. An amount never is.
 */
export const toastKey = {
  /** A Lightning or on-chain send: a melt quote is paid once. */
  melt: (mintUrl: string, quoteId: string) => `melt:${mintOf(mintUrl)}:${quoteId}`,
  /** A BOLT11 invoice: its quote is paid once, whichever operation mints it. */
  mint: (mintUrl: string, quoteId: string) => `mint:${mintOf(mintUrl)}:${quoteId}`,
  /**
   * One deposit to a reusable quote (a BOLT12 offer, an on-chain address):
   * the quote is paid many times, and each payment is its own mint operation.
   * Several quotes minted in one batch share the batch's operation id (coco
   * packages/core/models/History.ts:274), so the quote is part of the key.
   */
  deposit: (mintUrl: string, quoteId: string, operationId: string) =>
    `mint:${mintOf(mintUrl)}:${quoteId}:${operationId}`,
  send: (mintUrl: string, operationId: string) => `send:${mintOf(mintUrl)}:${operationId}`,
  /** An ecash receive, by its receive operation: the id its wallet events carry. */
  receive: (mintUrl: string, operationId: string) => `receive:${mintOf(mintUrl)}:${operationId}`,
  /** A redeem its starter began (a token's local id or hash), until `bind` gives it its operation. */
  redeem: (localId: string) => `redeem:${localId}`,
  swap: (id: string) => `swap:${id}`,
  /** Started before the wallet issued an id: a key only its starter holds, until `bind`. */
  pending: (localId: string) => `pending:${localId}`,
};

type PaymentStatusStore = {
  /** The toasts to draw, oldest first. */
  toasts: PaymentToastView[];
};

export const usePaymentStatusStore = create<PaymentStatusStore>({
  name: 'usePaymentStatusStore',
  scope: 'session',
})(() => ({ toasts: [] }));

/** The e2e harness cannot screenshot inside the 3 s result window (per-step
 * evidence capture alone costs ~1 s), so its owned Metro slows results via env.
 * Unset outside e2e dev sessions. */
const E2E_DISMISS_MS = __DEV__ ? Number(process.env.EXPO_PUBLIC_E2E_TOAST_DISMISS_MS) : NaN;

const isIncoming = (variant: PaymentToastVariant) =>
  variant === 'receive' || variant === 'receive-ecash';

export const paymentToasts = createPaymentToastMachine<PaymentToastContent>({
  // Toasts are the active account's: an event that arrives under another
  // account finds none of them.
  owner: () => activeAccountKey() ?? null,
  ...(Number.isFinite(E2E_DISMISS_MS) && E2E_DISMISS_MS > 0
    ? { timing: { resultMs: E2E_DISMISS_MS } }
    : {}),
  // A result that arrived before its toast knew which payment it was: the
  // toast keeps saying what it is (a payment request stays one) and gains the
  // result's way to open the transaction.
  merge: (own, early) =>
    own.kind === 'payment' && early.kind === 'payment'
      ? {
          kind: 'payment',
          variant: own.variant,
          mintUrl: own.mintUrl,
          amount: own.amount,
          unit: own.unit,
          ...((early.target ?? own.target) ? { target: early.target ?? own.target } : {}),
        }
      : early,
  // Successes that found no room are told as one toast, by direction.
  summarise: (into, added) => {
    const summary =
      into?.kind === 'summary' ? into : { kind: 'summary' as const, received: 0, sent: 0 };
    let { received, sent } = summary;
    for (const content of added) {
      if (content.kind === 'summary') {
        received += content.received;
        sent += content.sent;
      } else if (content.kind === 'payment' && isIncoming(content.variant)) received += 1;
      else sent += 1;
    }
    return { kind: 'summary', received, sent };
  },
  onChange: (toasts) => {
    paymentLog.info('payment.toast.changed', {
      toasts: toasts.map((toast) => `${toast.key.split(':')[0]}:${toast.phase}`),
    });
    usePaymentStatusStore.setState({ toasts });
  },
});

// Every kind of profile switch drops every toast, parked and remembered ones
// included: the in-process switch disposes its account holders, and the restart
// path calls `dismissAll` itself (`profileTransition.teardownAndRestart`).
registerAccountScoped(
  'payment.toasts',
  () => paymentToasts.dismissAll(),
  () => paymentToasts.tracked().length === 0
);

let focusedToken: string | null = null;

/**
 * A transaction's screen is in front: the toasts of that one transaction (its
 * `keys`, see `transactionToastKeys`) stay quiet until the returned function is
 * called (the screen blurred). `token` names the screen instance, so the entry
 * it shows may change (a preview becoming a payment) without the toast of a
 * payment started from it showing in between.
 */
export function focusTransaction(token: string, keys: readonly string[]): () => void {
  focusedToken = token;
  paymentToasts.setFocus({ token, keys });
  return () => {
    // Another screen has taken the front since: it is not this one's to clear.
    if (focusedToken !== token) return;
    focusedToken = null;
    paymentToasts.setFocus(null);
  };
}
