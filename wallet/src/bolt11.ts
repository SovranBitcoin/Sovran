// ---------------------------------------------------------------------------
// Bolt11 lightning invoice decoding
//
// The single canonical place colada decodes a bolt11 invoice. `defaultDetectors`
// delegates here for the amount, and wallet apps import this for invoice expiry
// math. Reads only the fields in `Bolt11Info`, and asks for the fields no node
// pays without; the signature is not checked.
// ---------------------------------------------------------------------------

import { bech32 } from "@scure/base";

import { logger } from "./logger";

interface Bolt11Info {
  /**
   * Amount in whole sats, or null when the invoice is amountless. Invoices
   * with sub-sat (msat) precision are rounded UP to the next whole sat — the
   * safe direction for the payer: the seeded flow amount is used for display
   * and balance gating, and rounding down would show/approve less than the
   * invoice's true cost. (Before this, a fractional-sat value failed the
   * machine's integer-only validator and the invoice silently degraded to
   * "amountless" — the user typed an amount that was displayed while the
   * invoice's own amount was charged. BTC-10.)
   */
  amountSat: number | null;
  /**
   * Amount in millisats exactly as the invoice encodes it, or null when the
   * invoice is amountless. Callers that must compare against a requested
   * amount (LNURL's LUD-06 assertion) read this rather than `amountSat` —
   * the sat value is rounded and would make a sub-sat mismatch invisible.
   */
  amountMsat: number | null;
  /** Invoice creation time (unix seconds), or null. */
  timestampSec: number | null;
  /** Relative expiry in seconds (the invoice's `expiry`), or null. */
  expirySec: number | null;
  /** Invoice description / memo, or null. */
  description: string | null;
}

const NETWORKS = ["bc", "tb", "tbs", "bcrt", "sb"];
const MSATS_PER_BTC = 100000000000n;
const MAX_MSATS = 2100000000000000000n;
const DIVISORS = new Map([
  ["", 1n],
  ["m", 1000n],
  ["u", 1000000n],
  ["n", 1000000000n],
  ["p", 1000000000000n],
]);

const TIMESTAMP_WORDS = 7;
const SIGNATURE_WORDS = 104;
const HASH_WORDS = 52;
const TAG_PAYMENT_HASH = 1;
const TAG_EXPIRY = 6;
const TAG_DESCRIPTION = 13;
const TAG_DESCRIPTION_HASH = 23;

const wordsToNumber = (words: number[]): number =>
  words.reduceRight(
    (total, word, i) => total + word * Math.pow(32, words.length - 1 - i),
    0,
  );

/** The whole bytes in `words`; a partial last byte is padding. */
const wordsToUtf8 = (words: number[]): string => {
  const bytes: number[] = [];
  let value = 0;
  let bits = 0;
  for (const word of words) {
    value = ((value << 5) | word) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >> bits) & 0xff);
    }
  }
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(
    Uint8Array.from(bytes),
  );
};

/** Millisats in the human-readable part (`2500u`). Throws when zero or out of range. */
const hrpMsats = (digits: string, multiplier: string): bigint => {
  const divisor = DIVISORS.get(multiplier);
  if (divisor === undefined) throw new Error("invalid multiplier");
  const amount = BigInt(digits);
  const msats = (amount * MSATS_PER_BTC) / divisor;
  // BOLT 11 amounts are positive: `lnbc0…` is malformed, not amountless.
  if (
    amount === 0n ||
    (multiplier === "p" && amount % 10n !== 0n) ||
    msats > MAX_MSATS
  )
    throw new Error("amount out of range");
  return msats;
};

interface DecodedInvoice {
  msats: number | null;
  timestamp: number;
  expiry?: number;
  description?: string;
}

/** Throws on anything that is not a well-formed invoice. */
const decodeInvoice = (invoice: string): DecodedInvoice => {
  if (invoice.slice(0, 2).toLowerCase() !== "ln")
    throw new Error("not an invoice");
  const { prefix, words: allWords } = bech32.decode(
    invoice as `${string}1${string}`,
    false,
  );
  // Every invoice carries a timestamp and a signature; a bare prefix with a
  // valid checksum is not one.
  if (allWords.length < TIMESTAMP_WORDS + SIGNATURE_WORDS)
    throw new Error("too short");
  const words = allWords.slice(0, -SIGNATURE_WORDS);

  let hrp = prefix.match(/^ln(\S+?)(\d*)([a-zA-Z]?)$/);
  // No amount: the last letter of the network was read as the multiplier.
  if (hrp && !hrp[2]) hrp = prefix.match(/^ln(\S+)$/);
  if (!hrp || !NETWORKS.includes(hrp[1])) throw new Error("unknown network");

  const decoded: DecodedInvoice = {
    msats: hrp[2] ? Number(hrpMsats(hrp[2], hrp[3])) : null,
    timestamp: wordsToNumber(words.slice(0, TIMESTAMP_WORDS)),
  };
  let paymentHash = false;
  let described = false;
  // Tagged fields: one tag word, two length words, then the value. First wins.
  for (let at = TIMESTAMP_WORDS; at < words.length; ) {
    const end = at + 3 + wordsToNumber(words.slice(at + 1, at + 3));
    if (end > words.length) throw new Error("field past the end");
    const value = words.slice(at + 3, end);
    const hash = value.length === HASH_WORDS;
    if (words[at] === TAG_EXPIRY) decoded.expiry ??= wordsToNumber(value);
    if (words[at] === TAG_DESCRIPTION)
      decoded.description ??= wordsToUtf8(value);
    if (words[at] === TAG_PAYMENT_HASH && hash) paymentHash = true;
    if (words[at] === TAG_DESCRIPTION || (words[at] === TAG_DESCRIPTION_HASH && hash))
      described = true;
    at = end;
  }
  // BOLT 11: a reader fails an invoice with no payment hash, or with neither
  // a description nor the hash of one.
  if (!paymentHash || !described) throw new Error("required field missing");
  return decoded;
};

const tryDecode = <T>(fn: () => T): T | null => {
  try {
    return fn();
  } catch {
    return null;
  }
};

/**
 * Decode a bolt11 invoice's fields (amount, timestamp, expiry, description).
 * Pure and throw-safe — returns null for any non-invoice /
 * undecodable input.
 */
export function decodeBolt11Invoice(invoice: string): Bolt11Info | null {
  const decoded = tryDecode(() => decodeInvoice(invoice));
  if (!decoded) {
    logger.debug("bolt11.decode.failed", { inputLength: invoice.length });
    return null;
  }
  // Sub-sat precision rounds UP to the next whole sat (see Bolt11Info.amountSat).
  const amountMsat = decoded.msats;

  const info: Bolt11Info = {
    amountSat: amountMsat === null ? null : Math.ceil(amountMsat / 1000),
    amountMsat,
    timestampSec: decoded.timestamp,
    expirySec: decoded.expiry ?? null,
    description: decoded.description ?? null,
  };
  logger.debug("bolt11.decode.ok", {
    hasAmount: info.amountSat != null,
    hasExpiry: info.expirySec != null,
  });
  return info;
}
