// ---------------------------------------------------------------------------
// NUT-18 payment request (`creq…`) decoding
//
// The single canonical place colada decodes a payment request. `defaultDetectors`
// delegates here, and wallet apps import these instead of `@cashu/cashu-ts`
// directly. A request can carry accepted mints, a fixed amount, transports, and
// a `nut10` P2PK lock — all surfaced on `PaymentRequestInfo`.
// ---------------------------------------------------------------------------

import { decodePaymentRequest } from "@cashu/cashu-ts";

import { amountToNumberOrUndefined } from "./amount";
import {
  NOSTR_TRANSPORT_UNSUPPORTED,
  PAYMENT_REQUEST_UNDELIVERABLE,
} from "./errors";
import { P2PK_PUBKEY_RE, p2pkXOnly } from "./p2pk";
import { logger } from "./logger";
import { parseNostrRecipient } from "./recipient";
import { canonicalizePaymentRequest } from "./payment-request-canonical";
import { splitSupportedMethods } from "./payment-request-methods";
import type {
  MeltMethodOffer,
  PaymentRequestInfo,
  PaymentRequestSupportedMethod,
  PaymentRequestTransport,
} from "./types";

const CREQ_PREFIX = /^creq[ab]/i;
const CREQB_PREFIX = /^creqb1/i;


/**
 * Coco's mint-url canonical form (default port, trailing slash and host case
 * dropped). Wallet mints are stored this way; requests from other wallets
 * often carry `https://mint.x/`, which must still match `https://mint.x`.
 */
export function canonicalMintUrl(mintUrl: string): string {
  try {
    const url = new URL(mintUrl.trim());
    const port =
      (url.protocol === "https:" && url.port === "443") ||
      (url.protocol === "http:" && url.port === "80")
        ? ""
        : url.port;
    const host = port ? `${url.hostname}:${port}` : url.hostname;
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.protocol}//${host}${path}`;
  } catch {
    return mintUrl.trim();
  }
}

const tryDecode = <T>(fn: () => T): T | null => {
  try {
    return fn();
  } catch {
    return null;
  }
};

const isText = (value: unknown): boolean => typeof value === "string";
const isFlag = (value: unknown): boolean => typeof value === "boolean";
/** A NUT-18 tag list: a list of lists of text (or numbers, read as text). */
const isTags = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.every(
    (tag) =>
      Array.isArray(tag) &&
      tag.every((item) => isText(item) || typeof item === "number"),
  );
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** `check` holds for a field that is present; one left out or null passes. */
const unlessGiven = (value: unknown, check: (value: unknown) => boolean) =>
  value == null || check(value);

/**
 * Whether every field read off a decoded request has the type NUT-18 gives
 * it. The SDK's decoder checks the framing, not the fields: a request is
 * untrusted input, and a number where a mint URL or a tag list belongs must
 * end as "not a payment request", never as a thrown error or a field quietly
 * read as absent.
 */
function isWellTyped(decoded: object): boolean {
  const d = decoded as Record<string, unknown>;
  return (
    unlessGiven(d.id, isText) &&
    unlessGiven(d.unit, isText) &&
    unlessGiven(d.description, isText) &&
    unlessGiven(d.singleUse, isFlag) &&
    unlessGiven(d.mintsPreferred, isFlag) &&
    unlessGiven(d.mints, (m) => Array.isArray(m) && m.every(isText)) &&
    unlessGiven(
      d.transport,
      (list) =>
        Array.isArray(list) &&
        list.every(
          (t) =>
            isRecord(t) &&
            isText(t.type) &&
            unlessGiven(t.target, isText) &&
            unlessGiven(t.tags, isTags),
        ),
    ) &&
    unlessGiven(
      d.nut10,
      (n) =>
        isRecord(n) &&
        isText(n.kind) &&
        isText(n.data) &&
        unlessGiven(n.tags, isTags),
    )
  );
}

/**
 * Decode a payment request into its structured info (mints, amount, unit,
 * transports, P2PK lock). Pure and throw-safe — returns null for any non-creq
 * or undecodable input.
 */
export function decodePaymentRequestInfo(
  value: string,
): PaymentRequestInfo | null {
  // NUT-18 `sm` is read here, not by the SDK (see payment-request-methods),
  // and from the request as it came: respelling it first would drop a null
  // field that a repeated one hides behind.
  const { request: trimmed, methods, declined } = splitForSdk(value);
  if (!CREQ_PREFIX.test(trimmed)) return null;
  if (declined) {
    logger.warn("paymentRequest.decode.failed", {
      inputLength: trimmed.length,
      reason: "null_sm_or_repeated_field",
    });
    return null;
  }
  // NUT-26 is bech32m: an all-upper or all-lower string is valid, but mixed
  // case must be rejected. cashu-ts 4.5.1 lowercases before its bech32m
  // decoder, so enforce the wire invariant at Sovran's untrusted-input seam.
  if (
    CREQB_PREFIX.test(trimmed) &&
    trimmed !== trimmed.toLowerCase() &&
    trimmed !== trimmed.toUpperCase()
  ) {
    logger.warn("paymentRequest.decode.failed", {
      inputLength: trimmed.length,
      reason: "mixed_case_creqb",
    });
    return null;
  }
  const decoded = tryDecode(() => decodePaymentRequest(trimmed));
  if (!decoded || !isWellTyped(decoded)) {
    logger.warn("paymentRequest.decode.failed", {
      inputLength: trimmed.length,
    });
    return null;
  }

  const transports: PaymentRequestTransport[] | undefined =
    decoded.transport?.map((t) => ({
      type: t.type,
      target: t.target ?? "",
      ...(Array.isArray(t.tags) && t.tags.length > 0
        ? { tags: t.tags.map((tag) => tag.map(String)) }
        : {}),
    }));

  const nut10 = decoded.nut10;
  const lockP2pkPubkey =
    nut10 &&
    nut10.kind?.toUpperCase() === "P2PK" &&
    typeof nut10.data === "string" &&
    P2PK_PUBKEY_RE.test(nut10.data)
      ? nut10.data
      : null;

  const requestedMints = (decoded.mints ?? []).filter(Boolean);
  const info: PaymentRequestInfo = {
    ...(typeof decoded.id === "string" && decoded.id.length > 0
      ? { requestId: decoded.id }
      : {}),
    mints: [...new Set(requestedMints.map(canonicalMintUrl))],
    requestedMints,
    ...(decoded.nut10 ? { hasSpendingCondition: true } : {}),
    mintsPreferred:
      typeof decoded.mintsPreferred === "boolean"
        ? decoded.mintsPreferred
        : undefined,
    amount: amountToNumberOrUndefined(decoded.amount),
    unit: decoded.unit ?? "sat",
    transports,
    lockP2pkPubkey,
    ...(methods ? { supportedMethods: methods } : {}),
    ...(methods ? supportedMethodsProblem(methods, decoded.unit) : {}),
  };
  logger.debug("paymentRequest.decode.ok", {
    inputLength: trimmed.length,
    mintCount: info.mints.length,
    hasAmount: info.amount != null,
    unit: info.unit,
    transportTypes: transports?.map((t) => t.type) ?? [],
    hasLock: !!lockP2pkPubkey,
  });
  return info;
}

/**
 * A Nostr transport this wallet can answer: one that takes a NIP-17
 * gift-wrapped DM, the one way this wallet sends. NUT-18 (`nuts/18.md:132`):
 * the transport's `n` tag names the NIPs the receiver supports.
 *
 * - An `n` tag that lists `17` (minibits, cashu.me, cashu-wallet, Numo and
 *   Sovran write `["n","17"]`).
 * - No `n` tag at all: macadamia writes its transport without tags
 *   (`Wallet/RequestView.swift:362`) and reads NIP-17 gift wraps
 *   (`Settings/nostr/NostrService.swift:383`), so these stay payable, as on
 *   `main`.
 *
 * A transport whose `n` tags name other NIPs only (`["n","4"]`) is not: a
 * NIP-17 message there is ecash the payee never reads.
 */
function takesNip17(transport: PaymentRequestTransport): boolean {
  if (transport.type !== "nostr") return false;
  const nips = (transport.tags ?? []).filter((tag) => tag[0] === "n");
  return nips.length === 0 || nips.some((tag) => tag.slice(1).includes("17"));
}

/** Where a request's ecash goes once it is made. */
export type PaymentRequestDelivery =
  /** Posted to the request's HTTP endpoint; `host` is what to call it. */
  | { via: "post"; host: string }
  /** Sent to this transport's target as a NIP-17 message. */
  | { via: "nostr"; transport: PaymentRequestTransport }
  /** No transport: the payer hands the token over themselves. */
  | { via: "handOver" }
  /** Transports are listed and this wallet can use none: not payable here. */
  | { via: "none"; reason: string };

/**
 * The one answer to "where will this request's ecash go", asked by the send
 * (`executePaymentRequest`) and by everything that shows or records it: the
 * payee named on the amount screen, the Details label, the history entry.
 *
 * A POST transport wins wherever it stands in the list, because that is what
 * Coco delivers to (`PaymentRequestService.getPaymentRequestTransport`).
 * Otherwise the first Nostr transport this wallet can answer, in the
 * request's own order (NUT-18 sorts `t` by preference, `nuts/18.md:45`).
 */
export function paymentRequestDelivery(
  info: Pick<PaymentRequestInfo, "transports">,
): PaymentRequestDelivery {
  const transports = info.transports ?? [];
  if (transports.length === 0) return { via: "handOver" };
  const post = transports.find((transport) => transport.type === "post");
  if (post) {
    const host = tryDecode(() => new URL(post.target).host);
    return { via: "post", host: host || post.target };
  }
  // Usable: takes NIP-17, and its target names someone a message can go to.
  const nostr = transports.find(
    (transport) => takesNip17(transport) && parseNostrRecipient(transport.target),
  );
  if (nostr) return { via: "nostr", transport: nostr };
  return {
    via: "none",
    reason: transports.some((t) => t.type === "nostr" && !takesNip17(t))
      ? NOSTR_TRANSPORT_UNSUPPORTED
      : PAYMENT_REQUEST_UNDELIVERABLE,
  };
}

/**
 * NUT-18 `sm` this wallet must not pay under, because the constraint cannot
 * be enforced as written: no unit (`u` MUST be set with `sm`; fees and mint
 * limits are in that unit), or a method named twice (which `mf` applies
 * cannot be told). An empty list is refused by `supportedMethodsRefusal`.
 */
function supportedMethodsProblem(
  methods: readonly { method: string }[],
  unit: string | undefined,
): Pick<PaymentRequestInfo, "supportedMethodsInvalid"> {
  const names = methods.map(({ method }) => method);
  const reason = !unit
    ? "This request names payout methods without a unit, so it cannot be paid safely."
    : new Set(names).size !== names.length
      ? "This request names a payout method more than once, so its fee cannot be told."
      : null;
  return reason ? { supportedMethodsInvalid: reason } : {};
}

/**
 * The request as the SDK (cashu-ts, and Coco through it) can decode it. Only
 * a request with NUT-18 supported methods differs from its input: those are
 * removed, having been read into `PaymentRequestInfo.supportedMethods`. A
 * caller that hands this on must have checked `supportedMethodsRefusal`.
 */
export function sdkPaymentRequest(value: string): string {
  const { request, methods } = splitForSdk(value);
  return methods ? request : value;
}

/**
 * A request in the spelling the SDK accepts, with its supported methods
 * split off. The methods are split from the request as it came and the rest
 * is respelled after: in the other order, the respelling's dropped nulls
 * would be gone before a repeated `mn` or `mf` could be seen.
 */
function splitForSdk(value: string): {
  request: string;
  methods?: PaymentRequestSupportedMethod[];
  /** The request must not be paid: see `splitSupportedMethods`. */
  declined?: true;
} {
  const raw = value.trim();
  const split = splitSupportedMethods(raw);
  if (split === "declined") return { request: raw, declined: true };
  return {
    request: canonicalizePaymentRequest(split?.request ?? raw),
    ...(split ? { methods: split.methods } : {}),
  };
}

/**
 * Why `mintUrl` may not pay a request under its NUT-18 supported methods, or
 * null when it may. NUT-18: the ecash MUST come from a mint that melts the
 * request unit by a listed method (`meltMethods` are the ones this mint
 * offers for that unit). The payee has to melt what it is paid, so a method
 * counts only when the mint's NUT-05 limits admit `amount`. A mint outside
 * the request's list also owes the lowest `mf` among the listed methods it
 * supports; this wallet cannot add that to a payment yet, so such a mint is
 * refused rather than underpaying.
 */
export function supportedMethodsRefusal(
  info: Pick<
    PaymentRequestInfo,
    "supportedMethods" | "supportedMethodsInvalid" | "mints"
  >,
  mintUrl: string,
  meltMethods: readonly MeltMethodOffer[],
  amount?: number,
): string | null {
  const methods = info.supportedMethods;
  if (methods === undefined) return null;
  if (info.supportedMethodsInvalid) return info.supportedMethodsInvalid;
  // An empty list names no method, so no mint meets it.
  if (methods.length === 0) {
    return "This request accepts no payout method, so no mint can pay it.";
  }
  const names = methods.map(({ method }) => method).join(" or ");
  const offered = methods.filter(({ method }) =>
    meltMethods.some((offer) => offer.method === method),
  );
  if (offered.length === 0) {
    return `This request only accepts ecash from a mint that can pay out by ${names}. Choose another mint.`;
  }
  const usable = offered.filter(({ method }) =>
    meltMethods.some(
      (offer) =>
        offer.method === method &&
        (amount === undefined ||
          ((offer.minAmount === null || amount >= offer.minAmount) &&
            (offer.maxAmount === null || amount <= offer.maxAmount))),
    ),
  );
  if (usable.length === 0) {
    return `This mint cannot pay out this amount by ${names}, which the request requires. Choose another mint.`;
  }
  if (info.mints.includes(canonicalMintUrl(mintUrl))) return null;
  if (Math.min(...usable.map(({ fee }) => fee)) > 0) {
    return "This request charges an extra fee for ecash from this mint, which this wallet cannot add yet. Pay from a mint the request lists.";
  }
  return null;
}

/**
 * A request is lockable to `nostrPubkeyHex` iff its `nut10` P2PK key shares
 * that 32-byte x coordinate, whatever its `02`/`03` parity prefix. Returns the
 * accepted mints when lockable, else null (no request, undecodable, or lock
 * mismatch).
 */
export function lockableMintsFromRequest(
  value: string | undefined,
  nostrPubkeyHex: string | undefined,
): string[] | null {
  if (!value || !nostrPubkeyHex) return null;
  const info = decodePaymentRequestInfo(value);
  if (!info) return null;
  // Compare x coordinates, not whole keys: NUT-11 treats `02<x>` and `03<x>`
  // as the same key, and only the x coordinate is carried by NIP-01.
  const expected = nostrPubkeyHex.toLowerCase();
  const actual = p2pkXOnly(info.lockP2pkPubkey);
  if (!actual || actual !== expected) {
    logger.debug("paymentRequest.lockable.mismatch", {
      mintCount: info.mints.length,
      hasLock: !!info.lockP2pkPubkey,
    });
    return null;
  }
  logger.debug("paymentRequest.lockable.ok", { mintCount: info.mints.length });
  return info.mints;
}
