// ---------------------------------------------------------------------------
// LNURL Resolution — lightning address & lnurlp → bolt11 invoice
//
// Pure fetch-based resolution. No external LNURL libraries needed.
// detectors.ts reads the address and lnurlp patterns from here, so what a
// scan offers and what the pay path accepts are one rule.
//
// Consumers call requestInvoiceFromLnurl(target, amountSats) to convert
// a lightning address or lnurlp URL into a bolt11 invoice for melt.
//
// External-server hardening (LUD-06):
//   • Every fetch is bounded by a timeout + caller AbortSignal so a
//     stalled server cannot wedge the melt flow indefinitely.
//   • The callback URL is composed via `URL.searchParams.set('amount', …)`
//     so a callback that already carries query params (`?token=…`) is
//     handled correctly — naive concat would produce a double-`?` URL.
//   • The callback URL's protocol is locked to `https:` (or `http:` for
//     `.onion`) so a hostile pay-params payload cannot downgrade the
//     transport mid-flow.
//   • The returned bolt11 is decoded and its msat amount is asserted to
//     match the caller's request. A malicious LN-address provider that
//     returns a bolt11 encoding 100k sats when the user asked for 100
//     would otherwise reach `mgr.ops.melt.prepare` and drain the user.
// ---------------------------------------------------------------------------

import { bech32 } from "@scure/base";

import { AuthoredError } from "./errors";
import {
  LnurlInvoiceCallback,
  LnurlPayParams as LnurlPayParamsSchema,
  parseWith,
  loggableIssues,
  type LnurlPayParams,
} from "@sovranbitcoin/schemas";

import { decodeBolt11Invoice } from "./bolt11";
import { errField, logger } from "./logger";
import { isAbortError, safeFetch, type RequestControls } from "./safeFetch";

const LN_ADDRESS_REGEX =
  /^((?:[^<>()[\]\\.,;:\s@"#?/]+(?:\.[^<>()[\]\\.,;:\s@"#?/]+)*)|(?:".+"))@((?:\[[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\])|(?:(?:[a-zA-Z\-0-9]+\.)+[a-zA-Z]{2,}))$/;

const LNURLP_REGEX =
  /^lnurlp:\/\/([\w-]+\.)+[\w-]+(:\d{1,5})?(\/[\w-./?%&=]*)?$/;

interface LightningAddress {
  username: string;
  domain: string;
}

const parsePayParams = parseWith(LnurlPayParamsSchema, "lnurl/pay-params");
const parseInvoiceCallback = parseWith(
  LnurlInvoiceCallback,
  "lnurl/invoice-callback",
);

/**
 * Distinct LNURL failure codes so the caller (machine + UI) can route
 * each case — generic "fetch failed" hides amount-mismatch attacks.
 */
type LnurlErrorCode =
  | "LNURL_INVALID_TARGET"
  | "LNURL_PARAMS_FETCH_FAILED"
  | "LNURL_INVALID_PARAMS"
  | "LNURL_AMOUNT_OUT_OF_RANGE"
  | "LNURL_INSECURE_CALLBACK"
  | "LNURL_INVOICE_FETCH_FAILED"
  | "LNURL_INVALID_INVOICE_RESPONSE"
  | "LNURL_INVOICE_AMOUNT_MISMATCH"
  | "LNURL_TOR_REQUIRED"
  | "LNURL_TIMEOUT";

function isOnionHost(host: string): boolean {
  return host.toLowerCase().endsWith(".onion");
}

function summarizeTarget(target: string): Record<string, unknown> {
  const address = parseLightningAddress(target);
  if (address) {
    return {
      targetType: "lightningAddress",
      inputLength: target.length,
      usernameLength: address.username.length,
      domain: address.domain,
    };
  }
  const url = parseLnurlp(target);
  if (url) {
    try {
      const parsed = new URL(url);
      return {
        targetType: "lnurlp",
        inputLength: target.length,
        host: parsed.host,
        pathnameLength: parsed.pathname.length,
      };
    } catch {
      return {
        targetType: "lnurlp",
        inputLength: target.length,
        host: null,
        pathnameLength: 0,
      };
    }
  }
  return { targetType: "unknown", inputLength: target.length };
}

function summarizeCallbackUrl(url: URL): Record<string, unknown> {
  return {
    protocol: url.protocol.replace(/:$/, ""),
    host: url.host,
    pathnameLength: url.pathname.length,
    queryKeyCount: Array.from(url.searchParams.keys()).length,
    queryKeys: Array.from(new Set(Array.from(url.searchParams.keys()))),
  };
}

/**
 * App-supplied extra query params for the LNURL invoice callback (LUD-12
 * comment / NIP-57 zap request). Opaque to the wallet: values are set
 * verbatim via `URL.searchParams` (which handles encoding). Called AFTER
 * the msat amount is validated against min/maxSendable, so an attached
 * zap request can embed the exact amount the callback will carry.
 */
export interface LnurlPayExtrasContext {
  meltTarget: string;
  amountMsats: number;
  allowsNostr: boolean;
  nostrPubkey?: string;
  commentAllowed?: number;
}

export type LnurlPayExtrasProvider = (
  ctx: LnurlPayExtrasContext,
) => Promise<{ nostr?: string; comment?: string } | null>;

export class LnurlError extends AuthoredError {
  readonly code: LnurlErrorCode;
  constructor(code: LnurlErrorCode, message: string) {
    super(message);
    this.name = "LnurlError";
    this.code = code;
  }
}

export function parseLightningAddress(
  address: string,
): LightningAddress | null {
  if (!address) return null;
  const result = LN_ADDRESS_REGEX.exec(address);
  return result ? { username: result[1], domain: result[2] } : null;
}

/** Decode an `lnurl1…` string to its URL, or null when it is not valid. */
export function decodeLnurlBech32(input: string): string | null {
  const value = input.trim();
  if (!/^lnurl1/i.test(value)) return null;
  try {
    const { prefix, words } = bech32.decode(
      value.toLowerCase() as `${string}1${string}`,
      2048,
    );
    if (prefix !== "lnurl") return null;
    const url = new TextDecoder().decode(bech32.fromWords(words));
    const parsed = new URL(url);
    if (
      parsed.protocol === "https:" ||
      (isOnionHost(parsed.hostname) && parsed.protocol === "http:")
    ) {
      return url;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The URL an `lnurlp://host/path` target names, in any letter case, or null
 * when it names none (the pattern alone lets through a port above 65535).
 */
function lnurlpUriToUrl(url: string): string | null {
  if (!LNURLP_REGEX.test(url.toLowerCase())) return null;
  const withoutProtocol = url.replace(/^lnurlp:\/\//i, "");
  const slashIndex = withoutProtocol.indexOf("/");
  const hostEnd = slashIndex === -1 ? withoutProtocol.length : slashIndex;
  const authority = withoutProtocol.slice(0, hostEnd).toLowerCase();
  // Only an onion host goes over http: `.onion` in the path or query of a
  // clearnet host must not take its pay params off https.
  const protocol = isOnionHost(authority.replace(/:\d+$/, ""))
    ? "http://"
    : "https://";
  const resolved = `${protocol}${authority}${withoutProtocol.slice(hostEnd)}`;
  try {
    new URL(resolved);
    return resolved;
  } catch {
    return null;
  }
}

/** An `lnurlp://host/path` target the pay path can resolve. */
export function isLnurlpUri(value: string): boolean {
  return lnurlpUriToUrl(value) !== null;
}

function parseLnurlp(url: string): string | null {
  if (!url) return null;
  if (/^lnurl1/i.test(url.trim())) return decodeLnurlBech32(url);
  return lnurlpUriToUrl(url);
}

export function decodeUrlOrAddress(meltTarget: string): string | null {
  const address = parseLightningAddress(meltTarget);
  if (address) {
    const { username, domain } = address;
    const protocol = isOnionHost(domain) ? "http" : "https";
    return `${protocol}://${domain}/.well-known/lnurlp/${encodeURIComponent(username)}`;
  }
  return parseLnurlp(meltTarget);
}

/**
 * Reject an LNURL callback whose protocol disagrees with its host. A
 * callback returned from a lightning address that suddenly switches to
 * `http://` on a clearnet host is a transport downgrade — the caller's
 * pay-params fetch was https, so the callback must be too.
 */
function assertSecureCallback(callback: string): URL {
  let url: URL;
  try {
    url = new URL(callback);
  } catch {
    logger.warn("lnurl.callback.invalidUrl", {
      callbackLength: callback.length,
    });
    throw new LnurlError(
      "LNURL_INVALID_PARAMS",
      "LNURL callback is not a valid URL",
    );
  }
  const isOnion = isOnionHost(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isOnion)) {
    logger.warn("lnurl.callback.insecure", {
      ...summarizeCallbackUrl(url),
      isOnion,
    });
    throw new LnurlError(
      "LNURL_INSECURE_CALLBACK",
      "LNURL callback protocol must be https (or http for .onion)",
    );
  }
  return url;
}

async function getLnurlPayParams(
  meltTarget: string,
  controls: RequestControls = {},
): Promise<LnurlPayParams | null> {
  const url = decodeUrlOrAddress(meltTarget);
  if (!url) {
    return null;
  }

  // RN/iOS/Android can't resolve .onion at the OS level, so the fetch fails
  // with a generic "Network request failed" error that the wallet surfaces
  // as a parse-style error. Reject up-front with a distinct code so the UI
  // can show "Tor is not supported" instead of a misleading generic failure.
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    logger.warn("lnurl.payParams.invalidUrl", {
      ...summarizeTarget(meltTarget),
    });
    return null;
  }
  if (isOnionHost(parsedUrl.hostname)) {
    logger.warn("lnurl.payParams.torRequired", {
      host: parsedUrl.host,
      pathnameLength: parsedUrl.pathname.length,
    });
    throw new LnurlError(
      "LNURL_TOR_REQUIRED",
      "LNURL target requires Tor (.onion host)",
    );
  }

  let response: Response;
  try {
    response = await safeFetch(url, controls);
  } catch (e) {
    if (isAbortError(e)) {
      logger.warn("lnurl.payParams.timeout", {
        host: parsedUrl.host,
        pathnameLength: parsedUrl.pathname.length,
      });
      throw new LnurlError("LNURL_TIMEOUT", "LNURL pay-params timed out");
    }
    logger.warn("lnurl.payParams.fetchFailed", {
      host: parsedUrl.host,
      pathnameLength: parsedUrl.pathname.length,
      error: errField(e),
    });
    return null;
  }

  if (!response.ok) {
    logger.warn("lnurl.payParams.httpError", {
      host: parsedUrl.host,
      pathnameLength: parsedUrl.pathname.length,
      status: response.status,
      statusText: response.statusText,
    });
    return null;
  }
  const raw = await response.json();
  const parsed = parsePayParams(raw);
  if (parsed.isErr()) {
    logger.warn("lnurl.payParams.invalidShape", {
      host: parsedUrl.host,
      pathnameLength: parsedUrl.pathname.length,
      issues: loggableIssues(parsed.error),
    });
    return null;
  }
  return parsed.value;
}

export async function requestInvoiceFromLnurl(
  meltTarget: string,
  amountSats: number,
  controls: RequestControls = {},
  getExtras?: LnurlPayExtrasProvider,
): Promise<string> {
  const params = await getLnurlPayParams(meltTarget, controls);
  if (!params || !params.callback) {
    logger.warn("lnurl.invoice.invalidTarget", {
      ...summarizeTarget(meltTarget),
      hasParams: !!params,
      hasCallback: !!params?.callback,
    });
    throw new LnurlError(
      "LNURL_INVALID_TARGET",
      "Invalid LNURL or lightning address",
    );
  }

  const amountMsats = amountSats * 1000;

  if (amountMsats < params.minSendable || amountMsats > params.maxSendable) {
    logger.warn("lnurl.invoice.amountOutOfRange", {
      amountSats,
      amountMsats,
      minSendable: params.minSendable,
      maxSendable: params.maxSendable,
    });
    throw new LnurlError(
      "LNURL_AMOUNT_OUT_OF_RANGE",
      `Amount must be between ${params.minSendable / 1000} and ${params.maxSendable / 1000} sats`,
    );
  }

  const callbackUrl = assertSecureCallback(params.callback);
  callbackUrl.searchParams.set("amount", String(amountMsats));
  if (getExtras) {
    try {
      const extras = await getExtras({
        meltTarget,
        amountMsats,
        allowsNostr: params.allowsNostr === true,
        nostrPubkey: params.nostrPubkey,
        commentAllowed: params.commentAllowed,
      });
      if (extras?.nostr) {
        callbackUrl.searchParams.set("nostr", extras.nostr);
      }
      if (extras?.comment && params.commentAllowed) {
        callbackUrl.searchParams.set(
          "comment",
          extras.comment.slice(0, params.commentAllowed),
        );
      }
    } catch (e) {
      // Extras are best-effort decoration — a failed zap-request build must
      // not block the payment. Continue as a plain LNURL pay.
      logger.warn("lnurl.invoice.extrasFailed", { error: errField(e) });
    }
  }

  let response: Response;
  try {
    response = await safeFetch(callbackUrl.toString(), controls);
  } catch (e) {
    if (isAbortError(e)) {
      logger.warn("lnurl.invoice.timeout", {
        ...summarizeCallbackUrl(callbackUrl),
      });
      throw new LnurlError(
        "LNURL_TIMEOUT",
        `LNURL invoice fetch timed out for ${callbackUrl.host}`,
      );
    }
    logger.warn("lnurl.invoice.fetchFailed", {
      ...summarizeCallbackUrl(callbackUrl),
      errorName: e instanceof Error ? e.name : typeof e,
    });
    throw new LnurlError(
      "LNURL_INVOICE_FETCH_FAILED",
      "LNURL invoice fetch failed",
    );
  }

  if (!response.ok) {
    logger.warn("lnurl.invoice.httpError", {
      ...summarizeCallbackUrl(callbackUrl),
      status: response.status,
      statusText: response.statusText,
    });
    throw new LnurlError(
      "LNURL_INVOICE_FETCH_FAILED",
      `LNURL invoice fetch HTTP ${response.status} ${response.statusText}`,
    );
  }

  const raw = await response.json();
  const parsed = parseInvoiceCallback(raw);
  if (parsed.isErr()) {
    logger.warn("lnurl.invoiceCallback.invalidShape", {
      ...summarizeCallbackUrl(callbackUrl),
      issues: loggableIssues(parsed.error),
    });
    throw new LnurlError(
      "LNURL_INVALID_INVOICE_RESPONSE",
      "No invoice returned from LNURL endpoint",
    );
  }

  const invoice = parsed.value.pr;
  // An invoice with no amount, and one that does not decode, both read as
  // `null`: LUD-06 wants the requested amount, so a null is a mismatch.
  // Its expiry is not checked against this phone's clock, here or for a pasted
  // invoice: the mint pays, and refuses an expired one by its own clock before
  // any ecash moves. A phone whose clock is wrong would refuse good invoices.
  const decodedMsats = decodeBolt11Invoice(invoice)?.amountMsat ?? null;
  if (decodedMsats !== amountMsats) {
    logger.warn("lnurl.invoice.amountMismatch", {
      ...summarizeCallbackUrl(callbackUrl),
      requestedMsats: amountMsats,
      decodedMsats,
      invoiceLength: invoice.length,
    });
    throw new LnurlError(
      "LNURL_INVOICE_AMOUNT_MISMATCH",
      `LNURL server returned an invoice for ${decodedMsats ?? 0} msats; requested ${amountMsats} msats`,
    );
  }

  return invoice;
}

export function isLightningInvoiceBolt11(invoice: string): boolean {
  const lower = invoice.toLowerCase().trim();
  return (
    lower.startsWith("lnbc") ||
    lower.startsWith("lntbs") ||
    lower.startsWith("lntb") ||
    lower.startsWith("lnbcrt")
  );
}
