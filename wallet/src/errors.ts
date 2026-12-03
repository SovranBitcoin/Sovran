import { NetworkError, HttpResponseError } from "@cashu/coco-core";

import { getPaymentCopy } from "./copy";

/** Coco's wrappers for a mint that could not be read while refreshing it. */
const MINT_UNREACHABLE_ERROR_NAMES = new Set([
  "MintFetchError",
  "KeysetSyncError",
]);
/** Enough for coco's wrapper around cashu-ts's around fetch's. */
const MAX_CAUSE_DEPTH = 4;

function isMintUnreachableCause(err: unknown): boolean {
  return (
    err instanceof NetworkError ||
    (err instanceof HttpResponseError && err.status >= 500) ||
    (err instanceof Error && MINT_UNREACHABLE_ERROR_NAMES.has(err.name))
  );
}

/**
 * Returns true when the error indicates the mint could not be reached —
 * either a raw network failure, a server error (5xx), or coco's
 * MintFetchError / KeysetSyncError from refreshing mint info or keysets —
 * directly or as the `cause` of the error that was thrown.
 */
export function isMintOfflineError(err: unknown): boolean {
  let current: unknown = err;
  let result = false;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH && current != null; depth += 1) {
    if (isMintUnreachableCause(current)) {
      result = true;
      break;
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return result;
}

/** Why Coco refused to prepare a send from stored proofs. */
export type OfflineSendRefusal = "no_exact_match" | "unsupported_option";

const OFFLINE_SEND_REFUSALS: readonly string[] = [
  "no_exact_match",
  "unsupported_option",
] satisfies OfflineSendRefusal[];

/**
 * The reason on Coco's `OfflineSendError` (app/patches/README.coco-offline-send.md),
 * or null for any other failure. Coco throws it before reserving anything, so
 * the send can be made another way. Read by name, like the mint errors above:
 * the class is the patched bundle's.
 *
 * `local` is for an error the LOCAL send threw: Coco stops there with a
 * `ProofValidationError`, before its offline selection, when it holds less
 * than the amount (the screen's notes were out of date). No stored note
 * matches the amount either way, and nothing was reserved.
 */
export function offlineSendRefusal(
  err: unknown,
  local = false,
): OfflineSendRefusal | null {
  let current: unknown = err;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH && current != null; depth += 1) {
    if (current instanceof Error && current.name === "OfflineSendError") {
      const reason = (current as { reason?: unknown }).reason;
      return typeof reason === "string" && OFFLINE_SEND_REFUSALS.includes(reason)
        ? (reason as OfflineSendRefusal)
        : null;
    }
    if (local && current instanceof Error && current.name === "ProofValidationError") {
      return "no_exact_match";
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return null;
}

/**
 * The wallet's own refusal of a local send Coco had prepared, after cancelling
 * it. Named and reasoned like Coco's refusal, because it is the same outcome:
 * nothing is reserved, and no stored notes can be sent for the amount.
 */
export class OfflineSendRefused extends Error {
  readonly reason: OfflineSendRefusal = "no_exact_match";
  constructor() {
    super("The notes selected for this send cannot be sent as they are");
    this.name = "OfflineSendError";
  }
}

/**
 * An error whose message this package wrote for the person using the app.
 * Everything else that can be thrown here (a mint's reply, a library's
 * exception) carries someone else's wording: the app shows its own copy for
 * that instead of the text.
 */
export class AuthoredError extends Error {
  readonly authored = true;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AuthoredError";
  }
}

/**
 * A tapped payment request asks for locked ecash (NUT-10). The mint swap
 * would make ecash only the payee can spend before the tag has taken it, and
 * Coco does not take back an executed locked send, so a failed write would
 * strand it. Said before any ecash is reserved, as on `main`.
 */
export const NFC_LOCKED_REQUEST_UNSUPPORTED =
  "This request requires locked ecash, which NFC payments do not support yet.";

/**
 * A payment request's only Nostr transport names NIPs other than NIP-17 (its
 * `n` tag), the one way this wallet sends. Said before any ecash is reserved.
 */
export const NOSTR_TRANSPORT_UNSUPPORTED =
  "This request asks to be paid over a Nostr message type this wallet cannot send. Ask for one that accepts NIP-17 messages.";

/**
 * A payment request lists ways to be paid and this wallet has none of them.
 * Said before any ecash is reserved.
 */
export const PAYMENT_REQUEST_UNDELIVERABLE =
  "This request cannot be paid from this wallet: it asks to be paid in a way this wallet does not support.";

export interface FailureText {
  message: string;
  /** True when `message` was written by this package and can be shown as is. */
  authored: boolean;
}

/** The message a failure is reported with, and whether this package wrote it. */
export function failureText(cause: unknown, fallback: string): FailureText {
  if (!(cause instanceof Error)) return { message: fallback, authored: true };
  return {
    message: cause.message,
    authored: (cause as { authored?: unknown }).authored === true,
  };
}

/**
 * The wallet operation a failed payment was, once Coco had created one: the
 * same mint and ids every wallet event of that payment carries. Whoever tells
 * the person about the failure uses it to find the one payment it is about.
 */
interface FailedOperation {
  mintUrl: string;
  operationId: string;
  /** The melt quote, for a Lightning or on-chain send. */
  quoteId?: string;
}

const failedOperations = new WeakMap<object, FailedOperation>();

/** Remember which operation `error` is the failure of. Returns `error`. */
export function tagFailedOperation<E>(error: E, operation: FailedOperation): E {
  if (typeof error === "object" && error !== null) {
    failedOperations.set(error, operation);
  }
  return error;
}

/** The operation `error` is the failure of, when one had been created. */
export function failedOperationOf(error: unknown): FailedOperation | undefined {
  return typeof error === "object" && error !== null
    ? failedOperations.get(error)
    : undefined;
}

const neverSent = new WeakSet<object>();

/**
 * Mark `error` as the failure of a payment message that certainly never
 * reached its recipient: nothing was published, or every relay refused it.
 * Only such a failure lets a payment-request send take its ecash back by
 * itself; after any other, a relay may hold the message. Returns `error`.
 */
export function markNeverSent<E extends object>(error: E): E {
  neverSent.add(error);
  return error;
}

/** Whether `error` was marked by {@link markNeverSent}. */
export function wasNeverSent(error: unknown): boolean {
  return typeof error === "object" && error !== null && neverSent.has(error);
}

/** A payment of the same request is in progress, unconfirmed or already made. */
export class PaymentRequestRepeatError extends AuthoredError {
  constructor(message: string) {
    super(message);
    this.name = "PaymentRequestRepeatError";
  }
}

/**
 * A payment request's ecash may already be with the recipient, but delivery
 * was not confirmed. The preview must not offer another payment.
 */
export class PaymentRequestUndeliveredError extends Error {
  readonly operationId: string;
  readonly authored: boolean;
  constructor(operationId: string, deliveryError: unknown) {
    const { message, authored } = failureText(
      deliveryError,
      "Payment request failed",
    );
    super(message, { cause: deliveryError });
    this.name = "PaymentRequestUndeliveredError";
    this.operationId = operationId;
    this.authored = authored;
  }
}

/**
 * A stopped tap left ecash it could not release: a reservation that would not
 * cancel, or a token that could not be taken back. The send stays in history
 * under Pending, where its Cancel releases the ecash.
 */
export const RESERVATION_HELD =
  "This payment was stopped, but its ecash is still held. Cancel the pending send in your history to release it.";

/**
 * Sends that failed and whose reservation then would not cancel, by the error
 * they threw. Kept beside the error, not on it: the error is the mint's or a
 * library's, and still reaches whoever reports the failure unchanged.
 */
const heldReservations = new WeakMap<object, string>();

/** Records that `error` left the prepared send `operationId` holding ecash. */
export function markReservationHeld(error: unknown, operationId: string): void {
  if (typeof error === "object" && error !== null) {
    heldReservations.set(error, operationId);
  }
}

/** The prepared send a failure left holding ecash, if it left one. */
export function heldOperationIdOf(error: unknown): string | undefined {
  if (error instanceof PaymentSupersededError) return error.heldOperationId;
  if (error instanceof SendHeldError) return error.operationId;
  return typeof error === "object" && error !== null
    ? heldReservations.get(error)
    : undefined;
}

/**
 * The tap that asked for a send no longer owns the flow (a reset or a newer
 * scan took it): no token was made. Nothing is left reserved, unless
 * `heldOperationId` names the prepared send whose reservation could not be
 * cancelled: that one still holds its ecash, and the payer has to be told.
 */
export class PaymentSupersededError extends Error {
  readonly heldOperationId?: string;
  constructor(heldOperationId?: string) {
    super("Payment superseded before it was made");
    this.name = "PaymentSupersededError";
    if (heldOperationId) this.heldOperationId = heldOperationId;
  }
}

/**
 * The user deliberately backed out of a melt mid-flow (e.g. dismissed the
 * onchain NUT-30 fee sheet before any proofs were reserved). Failure routing
 * treats this as a quiet cancel — no failure toast, no error step.
 */
export class MeltUserCancelledError extends Error {
  constructor(message = "Melt cancelled by user") {
    super(message);
    this.name = "MeltUserCancelledError";
  }
}

export function isMeltUserCancelledError(err: unknown): boolean {
  return (
    err instanceof MeltUserCancelledError ||
    (err instanceof Error && err.name === "MeltUserCancelledError")
  );
}

/**
 * A melt from a fiat-unit balance needed a sat-denominated payment amount
 * (LNURL invoice request, onchain amountSats) but no exchange rate was
 * available to convert the unit's minor amount to sats.
 */
export class UnitRateUnavailableError extends Error {
  readonly unit: string;
  constructor(unit: string) {
    super(`No exchange rate available to convert ${unit} to sats`);
    this.name = "UnitRateUnavailableError";
    this.unit = unit;
  }
}

/**
 * A refused send could not be cancelled, so it stays prepared and its notes
 * reserved. History lists it with Cancel, which releases them.
 */
export class SendHeldError extends AuthoredError {
  readonly title = getPaymentCopy("send.heldAfterRefusal.title");
  constructor(
    readonly operationId: string,
    cause: unknown,
  ) {
    super(getPaymentCopy("send.heldAfterRefusal.description"), { cause });
    this.name = "SendHeldError";
  }
}

/** A melt may still pay; Coco recovery owns it until its outcome is known. */
export class MeltOutcomeUnknownError extends AuthoredError {
  readonly operationId: string;
  constructor(operationId: string, cause: unknown) {
    super(getPaymentCopy("melt.outcomeUnknown"), { cause });
    this.name = "MeltOutcomeUnknownError";
    this.operationId = operationId;
  }
}
