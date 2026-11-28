import { NetworkError, HttpResponseError } from "@cashu/coco-core";

import { logger } from "./logger";
import { getPaymentCopy } from "./copy";

function summarizeError(err: unknown): Record<string, unknown> {
  if (err instanceof HttpResponseError) {
    return {
      errorKind: "http-response",
      status: err.status,
      name: err.name,
      messageLength: err.message.length,
    };
  }
  if (err instanceof Error) {
    return {
      errorKind: err instanceof NetworkError ? "network" : "error",
      name: err.name,
      messageLength: err.message.length,
    };
  }
  return {
    errorKind: err == null ? "nullish" : typeof err,
  };
}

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
  logger.debug("errors.mintOffline.classify", {
    ...summarizeError(err),
    result,
  });
  return result;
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
 * A payment request's ecash was created, its delivery failed, and taking it
 * back failed too. The ecash may already be out, so the payment must not be
 * offered again. Carries the delivery failure's message and authorship.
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
 * An earlier send already answers this payment request and is neither
 * claimed by the payee nor taken back: its delivery may have been uncertain
 * (a relay took it and the acknowledgement was lost, a tag write that may
 * have landed, a take-back that failed). A second token would be a second
 * payment, so none is created. `historyEntry` is that send with its token,
 * when it has one, to hand over, deliver again or take back.
 */
export class PaymentRequestAlreadySentError extends AuthoredError {
  readonly operationId: string;
  readonly historyEntry: string | null;
  constructor(operationId: string, historyEntry: string | null) {
    super(
      historyEntry
        ? "You already made ecash for this request and it has not been claimed. Nothing new was sent: hand over this token, or take it back."
        : "An earlier payment for this request is still being worked out. Nothing new was sent: check your history before paying again.",
    );
    this.name = "PaymentRequestAlreadySentError";
    this.operationId = operationId;
    this.historyEntry = historyEntry;
  }
}

/**
 * The tap or Pay that asked for a send no longer owns the flow (a reset or a
 * newer scan took it): nothing was reserved, or nothing was published.
 */
export class PaymentSupersededError extends Error {
  constructor() {
    super("Payment superseded before it was made");
    this.name = "PaymentSupersededError";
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

/** A melt may still pay; Coco recovery owns it until its outcome is known. */
export class MeltOutcomeUnknownError extends AuthoredError {
  readonly operationId: string;
  constructor(operationId: string, cause: unknown) {
    super(getPaymentCopy("melt.outcomeUnknown"), { cause });
    this.name = "MeltOutcomeUnknownError";
    this.operationId = operationId;
  }
}
