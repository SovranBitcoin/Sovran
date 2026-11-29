// ---------------------------------------------------------------------------
// BIP-321 helpers
// ---------------------------------------------------------------------------

import { logger } from "./logger";

const SATS_PER_BTC = 100_000_000;

interface BuildBip321OnchainUriOptions {
  amountSats?: number | null;
  label?: string | null;
  message?: string | null;
}

function formatSatsAsBtcAmount(amountSats: number): string | null {
  if (!Number.isSafeInteger(amountSats) || amountSats <= 0) {
    logger.warn("bip321.amount.invalid", {
      amountSats,
      safeInteger: Number.isSafeInteger(amountSats),
      positive: amountSats > 0,
    });
    return null;
  }

  const whole = Math.floor(amountSats / SATS_PER_BTC);
  const fractional = amountSats % SATS_PER_BTC;
  if (fractional === 0) {
    return String(whole);
  }

  return `${whole}.${String(fractional).padStart(8, "0").replace(/0+$/, "")}`;
}

export function buildBip321OnchainUri(
  address: string,
  options: BuildBip321OnchainUriOptions = {},
): string {
  const trimmedAddress = address.trim();
  const params = new URLSearchParams();
  const amountBtc =
    typeof options.amountSats === "number"
      ? formatSatsAsBtcAmount(options.amountSats)
      : null;

  if (amountBtc) params.set("amount", amountBtc);

  const label = options.label?.trim();
  if (label) params.set("label", label);

  const message = options.message?.trim();
  if (message) params.set("message", message);

  const query = params.toString().replace(/\+/g, "%20");
  return query
    ? `bitcoin:${trimmedAddress}?${query}`
    : `bitcoin:${trimmedAddress}`;
}

interface BuildUnifiedBip321UriInput {
  /** Onchain address — the URI body (BIP-321 allows an empty body). */
  address?: string | null;
  /** BOLT11 invoice — the `lightning` key. NOTE: only invoices have a
   *  consensus key; lightning ADDRESSES (user@domain) have none — those are
   *  BIP-353 (DNS) territory, resolved TO a BIP-321 URI, never embedded. */
  lightning?: string | null;
  /** BOLT12 offer — the `lno` key. */
  lno?: string | null;
  /** NUT-26 cashu payment request — the `creq` key (bech32m creqB per the
   *  NUT-26 "BIP-321 Integration" section). */
  creq?: string | null;
}

/**
 * One QR for every rail: compose the standing onchain address, BOLT12 offer
 * and cashu payment request into a single BIP-321 URI. Wallets use the best
 * method they support and fall back across keys. Returns null when no
 * component is available.
 */
export function buildUnifiedBip321Uri(
  input: BuildUnifiedBip321UriInput,
): string | null {
  const address = input.address?.trim() ?? "";
  const params = new URLSearchParams();
  if (input.lightning?.trim()) params.set("lightning", input.lightning.trim());
  if (input.lno?.trim()) params.set("lno", input.lno.trim());
  if (input.creq?.trim()) params.set("creq", input.creq.trim());
  const query = params.toString();
  if (!address && !query) {
    return null;
  }
  return query ? `bitcoin:${address}?${query}` : `bitcoin:${address}`;
}
