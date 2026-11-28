// ---------------------------------------------------------------------------
// NUT-18 payment request (`creq…`) decoding
//
// The single canonical place colada decodes a payment request. `defaultDetectors`
// delegates here, and wallet apps import these instead of `@cashu/cashu-ts`
// directly. A request can carry accepted mints, a fixed amount, transports, and
// a `nut10` P2PK lock — all surfaced on `PaymentRequestInfo`.
// ---------------------------------------------------------------------------

import { decodePaymentRequest } from "@cashu/cashu-ts";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

import { amountToNumberOrUndefined } from "./amount";
import { P2PK_PUBKEY_RE, p2pkXOnly } from "./p2pk";
import { logger } from "./logger";
import { canonicalizePaymentRequest } from "./payment-request-canonical";
import { splitSupportedMethods } from "./payment-request-methods";
import type {
  MeltMethodOffer,
  PaymentRequestInfo,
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

/**
 * Decode a payment request into its structured info (mints, amount, unit,
 * transports, P2PK lock). Pure and throw-safe — returns null for any non-creq
 * or undecodable input.
 */
export function decodePaymentRequestInfo(
  value: string,
): PaymentRequestInfo | null {
  const trimmed = canonicalizePaymentRequest(value);
  if (!CREQ_PREFIX.test(trimmed)) return null;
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
  // NUT-18 `sm` is read here, not by the SDK (see payment-request-methods).
  const split = splitSupportedMethods(trimmed);
  const decoded = tryDecode(() =>
    decodePaymentRequest(split?.request ?? trimmed),
  );
  if (!decoded) {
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
    ...(split ? { supportedMethods: split.methods } : {}),
    ...(split
      ? supportedMethodsProblem(split.methods, decoded.unit)
      : {}),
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
 * What makes two scans the same payment request, for "is there already a
 * send for this one?": the request's own `id` when it has one, however the
 * request is spelled or encoded, else a hash of the request in its canonical
 * spelling. Null for anything that is not a readable request.
 *
 * Requests without an `id` that differ only in encoding (the same fields as
 * `creqA` and as `creqB`) are not recognised as one.
 */
export function paymentRequestIdentity(
  value: string,
  info: Pick<PaymentRequestInfo, "requestId"> | null = decodePaymentRequestInfo(
    value,
  ),
): string | null {
  if (!info) return null;
  if (info.requestId) return `id:${info.requestId}`;
  const canonical = canonicalizePaymentRequest(value);
  // bech32m is one case; base64 is not.
  const spelled = CREQB_PREFIX.test(canonical)
    ? canonical.toLowerCase()
    : canonical;
  return `sha256:${bytesToHex(sha256(utf8ToBytes(spelled)))}`;
}

/**
 * The Nostr transport this wallet can answer, which is a NIP-17 gift-wrapped
 * DM and nothing else. NUT-18 (`nuts/18.md:132`): the transport's `n` tag
 * names the NIPs the receiver supports.
 *
 * - `declared`: an `n` tag lists `17` (minibits, cashu.me, cashu-wallet, Numo
 *   and Sovran write `["n","17"]`).
 * - not declared: the transport has no `n` tag at all. macadamia writes its
 *   transport without tags (`Wallet/RequestView.swift:362`) and reads NIP-17
 *   gift wraps (`Settings/nostr/NostrService.swift:383`), so these stay
 *   payable, as on `main`.
 *
 * A transport whose `n` tags name other NIPs only (`["n","4"]`) is not one
 * this wallet can use: a NIP-17 message there is ecash the payee never reads.
 */
export function nip17Transport(
  info: Pick<PaymentRequestInfo, "transports">,
): { transport: PaymentRequestTransport; declared: boolean } | null {
  const nostr = (info.transports ?? []).filter(({ type }) => type === "nostr");
  const nips = (transport: PaymentRequestTransport) =>
    (transport.tags ?? []).filter((tag) => tag[0] === "n");
  const declared = nostr.find((transport) =>
    nips(transport).some((tag) => tag.slice(1).includes("17")),
  );
  if (declared) return { transport: declared, declared: true };
  const untagged = nostr.find((transport) => nips(transport).length === 0);
  return untagged ? { transport: untagged, declared: false } : null;
}

/**
 * NUT-18 `sm` this wallet must not pay under, because the constraint cannot
 * be enforced as written: an empty list (no method satisfies it), no unit
 * (`u` MUST be set with `sm`; fees and mint limits are in that unit), or a
 * method named twice (which `mf` applies cannot be told).
 */
function supportedMethodsProblem(
  methods: readonly { method: string }[],
  unit: string | undefined,
): Pick<PaymentRequestInfo, "supportedMethodsInvalid"> {
  const names = methods.map(({ method }) => method);
  const reason =
    methods.length === 0
      ? "This request accepts no payout method, so no mint can pay it."
      : !unit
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
  return (
    splitSupportedMethods(canonicalizePaymentRequest(value))?.request ?? value
  );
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
  // Belt and braces for an info built without the decoder's checks.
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
