// ---------------------------------------------------------------------------
// Default Operations — backed by coco-cashu-core Manager
//
// Complete operations that use the Manager API + built-in LNURL resolution.
// Wallet apps get these out of the box and only need to provide what's
// app-specific: handlers (navigation), notifications (UI), and platform
// primitives.
//
// App-side operations (NOT included here, injected via enrichment callbacks):
//   executeReceive,
//   executeMintQuote      — built by the host from `receiveOperations.ts`
//   linkTransaction       — needs app-specific scan history store
//   Mint catalog data     — bulk fetch (audit / KYM / operator profile),
//                           injected via fetchMintCatalog
//   Mint review detail    — local per-mint trust metrics injected via
//                           enrichMintReviewInfo; Nostr profile/review event
//                           enrichment can default to the nagg REST app-view via
//                           createColada({ nostrAppViewBaseUrl })
// ---------------------------------------------------------------------------

import {
  getTokenMetadata,
  decodePaymentRequest,
  type MeltQuoteOnchainFeeOption as OnchainMeltFeeOption,
} from "@cashu/cashu-ts";
import type {
  BoltMeltQuote,
  Manager,
  Mint,
  SendHistoryEntry,
} from "@cashu/coco-core";
import { getEncodedToken, operationHistoryId } from "@cashu/coco-core";
import { emitPaymentRequestCreated } from "../paymentRequestEvents";
import { normalizeP2pkLock } from "../p2pk";
import type {
  MachineOperations,
  SendRollbackResult,
  StepDataMap,
} from "../machine/types";
import type {
  MintCatalogEntry,
  MintContactProfileResolver,
  MintListItem,
  MintReviewInfo,
  MintReviewsFetcher,
} from "../types";
import { defaultDetectors } from "../detectors";
import { createMintRowRules } from "../mint-list-rows";
import { errField, logger, mintUrlFields } from "../logger";
import {
  requestInvoiceFromLnurl,
  isLightningInvoiceBolt11,
  type LnurlPayExtrasProvider,
} from "../lnurl";
import { parsePaymentInput } from "../parse";
import {
  AuthoredError,
  MeltUserCancelledError,
  MeltOutcomeUnknownError,
  NFC_LOCKED_REQUEST_UNSUPPORTED,
  NOSTR_TRANSPORT_UNSUPPORTED,
  PaymentRequestAlreadySentError,
  PaymentRequestUndeliveredError,
  PaymentSupersededError,
  UnitRateUnavailableError,
} from "../errors";
import { normalizeNostrPubkey, resolveRecipientPubkey } from "../recipient";
import { amountToNumber, requireAmount, type AmountLike } from "../amount";
import { toAccountUnit } from "../units/accounts";
import {
  nip17Transport,
  paymentRequestIdentity,
  sdkPaymentRequest,
  supportedMethodsRefusal,
} from "../payment-request";
import {
  compareMintDisplayOrder,
  deriveMintMethodCapabilityMapFromTrustedMints,
  deriveSupportedUnitsFromInfo,
  meltMethodOffersFromInfo,
} from "../mint-capabilities";
import { getKeysetUnits } from "../core/keysetUnits";
import { normalizeMintUrl } from "../transport/plan";
import { assertPaymentRequestFeesSupported } from "../core/paymentRequestFees";
import { parseHistoryEntryOnce } from "./historyEntry";
import { outcomeOfFailedMeltExecute } from "../melt-outcome";

// MintInfo is the cashu-ts GetInfoResponse — coco-core re-derives but does
// not export it as a named type, so we infer it from the manager API to
// stay aligned with whatever shape mgr.mint.getMintInfo actually returns.
type MintInfo = Awaited<ReturnType<Manager["mint"]["getMintInfo"]>>;
type CoreToken = NonNullable<SendHistoryEntry["token"]>;

function hasMintInfo(value: MintInfo | undefined): value is MintInfo {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.keys(value as Record<string, unknown>).length > 0
  );
}

function extractMintNostrContactPubkey(
  mintInfo: MintInfo | undefined,
): string | undefined {
  const contacts = (mintInfo as { contact?: unknown } | undefined)?.contact;
  if (!Array.isArray(contacts)) return undefined;
  for (const contact of contacts) {
    if (typeof contact !== "object" || contact === null) continue;
    const method = (contact as { method?: unknown }).method;
    const info = (contact as { info?: unknown }).info;
    if (typeof method !== "string" || typeof info !== "string") continue;
    if (method.trim().toLowerCase() !== "nostr") continue;
    const pubkey = normalizeNostrPubkey(info);
    if (pubkey) return pubkey;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// History lookup helpers
// ---------------------------------------------------------------------------

async function findSendHistoryEntryByOperationId(
  mgr: Manager,
  operationId: string,
): Promise<string | null> {
  logger.debug("operations.history.send.lookup.start", {
    operationId,
  });
  // Coco derives modern history directly from its operation projection.
  // Read this operation by its canonical history ID instead of scanning a page.
  const found = await mgr.history.getHistoryEntryById(
    operationHistoryId("send", operationId),
  );
  const entry =
    found?.type === "send" && found.operationId === operationId ? found : null;
  logger.debug("operations.history.send.lookup.done", {
    operationId,
    found: !!entry,
    entryState: entry?.state ?? null,
  });
  return entry ? JSON.stringify(entry) : null;
}

function mapMeltOperationState(state: string): string {
  if (state === "finalized") return "PAID";
  if (state === "pending" || state === "executing") return "PENDING";
  return "UNPAID";
}

/**
 * After execute returns or throws, only Coco's finalized state proves payment.
 * On failure, release a reservation only when this call left it unsent;
 * unresolved operations stay with Coco's recovery and must not be paid again.
 */
async function executeMeltWithRescue(
  mgr: Manager,
  operation: { id: string },
  input: {
    mockFail: boolean;
    logPrefix: "executeMelt" | "executeMeltOnchain" | "executeMeltBolt12";
  },
): Promise<Awaited<ReturnType<Manager["ops"]["melt"]["execute"]>>> {
  const { logPrefix } = input;
  let result: Awaited<ReturnType<Manager["ops"]["melt"]["execute"]>>;
  try {
    // Mock-fail gate inside the try so the cancel-after-failure rescue runs —
    // exercising the same path the QA toggle exists to test.
    if (input.mockFail) {
      throw new Error("Mock melt failure (dev)");
    }
    result = await mgr.ops.melt.execute(operation.id);
  } catch (e) {
    logger.warn(`operations.${logPrefix}.executeFailed`, {
      operationId: operation.id,
      error: errField(e),
    });
    const saved = await mgr.ops.melt.get(operation.id).catch((lookupError) => {
      logger.warn(`operations.${logPrefix}.lookupAfterFailureFailed`, {
        operationId: operation.id,
        error: errField(lookupError),
      });
      return null;
    });
    const outcome = outcomeOfFailedMeltExecute(e, saved?.state ?? null);
    if (outcome === "paid" && saved?.state === "finalized") return saved;
    if (outcome === "unknown") {
      throw new MeltOutcomeUnknownError(operation.id, e);
    }
    if (saved?.state === "prepared") {
      await mgr.ops.melt.cancel(operation.id, "Execute failed").catch((cancelErr) => {
        logger.warn(`operations.${logPrefix}.cancelAfterFailureFailed`, {
          operationId: operation.id,
          error: errField(cancelErr),
        });
      });
    }
    throw e;
  }
  logger.info(`operations.${logPrefix}.complete`, {
    operationId: result.id,
    state: result.state,
  });
  return result;
}

/** Serialized melt history entry shared by the bolt11 and onchain rails. */
function buildMeltEntry(
  result: Awaited<ReturnType<Manager["ops"]["melt"]["execute"]>>,
  unit: string,
  metadata: Record<string, string>,
): { historyEntry: string } {
  const entry = {
    id: result.id,
    type: "melt" as const,
    createdAt: result.createdAt,
    mintUrl: result.mintUrl,
    unit,
    quoteId: result.quoteId,
    state: mapMeltOperationState(result.state),
    amount: amountToNumber(result.amount),
    metadata: { operationId: result.id, ...metadata },
  };
  return { historyEntry: JSON.stringify(entry) };
}

/**
 * Execute a prepared send with reservation rescue: prepare() reserved proofs,
 * so if execute() throws — network drop mid-flight, app backgrounded, mint 5xx —
 * the operation is cancelled instead of abandoning the reservation (locked
 * proofs + a phantom pending history row until the next recovery run).
 * Safety-critical: keep ONE copy (BTC-07).
 */
async function executeSendWithRescue(
  mgr: Manager,
  operation: { id: string },
  input: {
    logPrefix:
      | "executeSend"
      | "executeOfflineSend"
      | "executeNfcSend"
      | "executePaymentRequest.nostr";
    /** Passed through to ops.send.execute verbatim (undefined = no options). */
    executeOptions?: { memo?: string };
    /** Dev mock-fail gate — inside the try so the rescue path is exercised. */
    mockFail?: boolean;
  },
): Promise<Awaited<ReturnType<Manager["ops"]["send"]["execute"]>>> {
  const { logPrefix } = input;
  try {
    if (input.mockFail) {
      throw new Error("Mock send failure (dev)");
    }
    const result = input.executeOptions
      ? await mgr.ops.send.execute(operation.id, input.executeOptions)
      : await mgr.ops.send.execute(operation.id);
    logger.info(`operations.${logPrefix}.executeComplete`, {
      operationId: result.operation.id,
      state: result.operation.state,
    });
    return result;
  } catch (e) {
    logger.warn(`operations.${logPrefix}.executeFailed`, {
      operationId: operation.id,
      error: errField(e),
    });
    // Best-effort rescue: a cancel failure (or a sync throw) must never
    // mask the original execute error.
    try {
      await mgr.ops.send.cancel(operation.id);
    } catch (cancelErr) {
      logger.warn(`operations.${logPrefix}.cancelAfterFailureFailed`, {
        operationId: operation.id,
        error: errField(cancelErr),
      });
    }
    throw e;
  }
}

/** Bare onchain address from a melt target (address or bitcoin:/BIP-321 URI). */
function extractOnchainAddress(meltTarget: string): string | null {
  const parsed = parsePaymentInput(meltTarget, defaultDetectors);
  const option = parsed?.options.find((o) => o.kind === "onchainAddress");
  return option?.value ?? null;
}

/** Bare BOLT-12 offer from a melt target (`lno1…` or a bitcoin:?lno= URI). */
function extractBolt12Offer(meltTarget: string): string | null {
  const parsed = parsePaymentInput(meltTarget, defaultDetectors);
  const option = parsed?.options.find((o) => o.kind === "bolt12Offer");
  return option?.value ?? null;
}

interface ExecuteOnchainMeltInput {
  mintUrl: string;
  address: string;
  /** Amount in minor units of `unit` (what the user entered / the quote cost basis). */
  amount: number;
  /** BTC amount to send onchain, in sats (converted when `unit` is fiat). */
  amountSats: number;
  unit: string;
  selectFeeIndex?: (
    options: readonly OnchainMeltFeeOption[],
  ) => Promise<number | null>;
  mockFail: boolean;
}

/**
 * Onchain melt (coco v2, NUT-30): quote-first with the mint's fee options
 * surfaced to the user. The fee choice happens BEFORE ops.melt.prepare —
 * no proofs are reserved while the user considers, so dismissing the picker
 * cancels with nothing held (the orphaned canonical quote simply expires).
 * With no picker configured, the cheapest fee option is selected.
 */
async function executeOnchainMelt(
  mgr: Manager,
  input: ExecuteOnchainMeltInput,
): Promise<{ historyEntry: string }> {
  const { mintUrl, address, amount, amountSats, unit } = input;
  logger.info("operations.executeMeltOnchain.start", {
    ...mintUrlFields(mintUrl),
    amount,
    amountSats,
    unit,
    addressLength: address.length,
  });

  const quote = await mgr.quotes.melt.create({
    mintUrl,
    method: "onchain",
    methodData: { address, amountSats },
    unit,
  });
  const feeOptions = quote.fee_options ?? [];
  logger.info("operations.executeMeltOnchain.quote_created", {
    ...mintUrlFields(mintUrl),
    quoteId: quote.quoteId,
    feeOptionCount: feeOptions.length,
  });
  if (feeOptions.length === 0) {
    throw new AuthoredError("Mint returned no onchain fee options");
  }
  // Every branch below goes on to pay one of these, so none may carry a fee that cannot be read.
  for (const option of feeOptions) requireAmount(option.fee_reserve);

  let feeIndex: number | null;
  if (feeOptions.length === 1) {
    // A single option means there's nothing to choose (NUT-30 requires the
    // wallet to echo a fee_index, not that the user pick one) — don't show a
    // one-button sheet.
    feeIndex = feeOptions[0]!.fee_index;
    logger.info("operations.executeMeltOnchain.fee_auto_selected", {
      feeIndex,
    });
  } else if (input.selectFeeIndex) {
    logger.info("operations.executeMeltOnchain.fee_options_shown", {
      optionCount: feeOptions.length,
    });
    feeIndex = await input.selectFeeIndex(feeOptions);
  } else {
    feeIndex = feeOptions.reduce((cheapest, option) =>
      requireAmount(option.fee_reserve) < requireAmount(cheapest.fee_reserve)
        ? option
        : cheapest,
    ).fee_index;
  }
  if (feeIndex == null) {
    logger.info("operations.executeMeltOnchain.fee_cancelled", {
      quoteId: quote.quoteId,
    });
    // No proofs were reserved yet — routing treats this as a quiet cancel.
    throw new MeltUserCancelledError("Onchain fee selection cancelled");
  }
  logger.info("operations.executeMeltOnchain.fee_selected", {
    feeIndex,
    optionCount: feeOptions.length,
  });

  const operation = await mgr.ops.melt.prepare({ quote, feeIndex });
  logger.info("operations.executeMeltOnchain.execute", {
    operationId: operation.id,
    quoteId: operation.quoteId,
  });

  const result = await executeMeltWithRescue(mgr, operation, {
    mockFail: input.mockFail,
    logPrefix: "executeMeltOnchain",
  });
  return buildMeltEntry(result, unit, {
    meltTarget: address,
    method: "onchain",
    onchainAddress: address,
  });
}

// ---------------------------------------------------------------------------
// Synthetic history-entry builders — used when coco's history row hasn't
// been persisted yet (race) or when we need to thread token data through
// the entry. Shapes mirror coco-core's history entries EXCEPT amounts:
// colada's JSON history contract carries plain numbers, so coco v2 Amount
// value objects are converted here (once, at the boundary) and never
// serialized — a raw Amount would JSON.stringify to a quoted string.
// ---------------------------------------------------------------------------

interface SendOperationLike {
  id: string;
  createdAt: number;
  updatedAt?: number;
  mintUrl: string;
  amount: AmountLike;
  unit?: string;
}

interface SyntheticSendEntry {
  id: string;
  type: "send";
  createdAt: number;
  mintUrl: string;
  unit: string;
  state: "pending";
  amount: number;
  operationId: string;
  token: CoreToken;
  metadata: { operationId: string };
}

/**
 * Send entry re-parsed from colada's JSON history contract — amounts are
 * serialized (number in synthetic entries; string when a coco v2 Amount was
 * stringified upstream), so this is deliberately NOT coco's SendHistoryEntry.
 */
interface ParsedSendEntry {
  id: string;
  type: "send";
  createdAt: number;
  mintUrl: string;
  unit: string;
  state: string;
  amount: number | string;
  operationId?: string;
  token?: CoreToken;
  metadata?: Record<string, unknown>;
}

function buildSyntheticSendEntry(
  operation: SendOperationLike,
  token: CoreToken,
): SyntheticSendEntry {
  return {
    // The id the real row has, so what is linked to this entry (scan,
    // location) is found again under the row.
    id: operationHistoryId("send", operation.id),
    type: "send",
    createdAt: operation.createdAt,
    mintUrl: operation.mintUrl,
    unit: operation.unit ?? "sat",
    state: "pending",
    amount: amountToNumber(operation.amount),
    operationId: operation.id,
    token,
    metadata: { operationId: operation.id },
  };
}

function normalizeMemo(memo: string | undefined): string | undefined {
  const trimmed = memo?.trim();
  return trimmed ? trimmed : undefined;
}

function applyTokenMemo(token: CoreToken, memo: string | undefined): CoreToken {
  const normalized = normalizeMemo(memo);
  return normalized ? { ...token, memo: normalized } : token;
}

function ensureSendEntryToken(historyEntry: string, token: CoreToken): string {
  // The DB row may not have the token yet due to a race between execute
  // resolving and HistoryService persisting; inject it before returning so
  // the caller never sees a tokenless send entry.
  const parsed = parseHistoryEntryOnce(historyEntry);
  if (!parsed || parsed.type !== "send") return historyEntry;
  if (parsed.token)
    return JSON.stringify({ ...parsed, token: { ...parsed.token, ...token } });
  return JSON.stringify({ ...parsed, token });
}

const HISTORY_READ_ATTEMPTS = 3;
const HISTORY_READ_RETRY_MS = 40;

/**
 * What a send hands back once its token exists: its history row, read by the
 * canonical operation history id, or an entry built from the operation when
 * the row cannot be read. The ecash has left the balance by now, so this
 * never throws and never loses the operation id: a read that fails or finds
 * nothing is tried again a bounded number of times, then stood in for.
 */
async function sendEntryWithToken(
  mgr: Manager,
  operation: SendOperationLike,
  token: CoreToken,
  logPrefix:
    | "executeSend"
    | "executeOfflineSend"
    | "executeNfcSend"
    | "executePaymentRequest",
): Promise<{ historyEntry: string }> {
  for (let attempt = 1; attempt <= HISTORY_READ_ATTEMPTS; attempt++) {
    const historyEntry = await findSendHistoryEntryByOperationId(
      mgr,
      operation.id,
    ).catch((error: unknown) => {
      logger.warn(`operations.${logPrefix}.historyLookupFailed`, {
        operationId: operation.id,
        attempt,
        error: errField(error),
      });
      return null;
    });
    if (historyEntry) {
      logger.info(`operations.${logPrefix}.historyFound`, {
        operationId: operation.id,
        attempt,
      });
      return { historyEntry: ensureSendEntryToken(historyEntry, token) };
    }
    if (attempt < HISTORY_READ_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, HISTORY_READ_RETRY_MS));
    }
  }

  logger.warn(`operations.${logPrefix}.historyMissing`, {
    operationId: operation.id,
  });
  return {
    historyEntry: JSON.stringify(buildSyntheticSendEntry(operation, token)),
  };
}

// ---------------------------------------------------------------------------
// Payment request rollback helpers
// ---------------------------------------------------------------------------

async function attemptRollback(
  mgr: Manager,
  operationId: string,
): Promise<boolean> {
  try {
    const operation = await mgr.ops.send.get(operationId);
    if (operation && operation.state === "prepared") {
      logger.info("operations.attemptRollback.cancelPrepared", { operationId });
      await mgr.ops.send.cancel(operationId);
    } else if (
      operation &&
      ["executing", "pending"].includes(operation.state)
    ) {
      logger.info("operations.attemptRollback.reclaim", {
        state: operation.state,
        operationId,
      });
      await mgr.ops.send.reclaim(operationId);
    } else {
      logger.warn("operations.attemptRollback.unexpectedState", {
        state: operation?.state,
        operationId,
      });
      return false;
    }
    logger.info("operations.attemptRollback.success", { operationId });
    return true;
  } catch (e) {
    logger.warn("operations.attemptRollback.failed", {
      operationId,
      error: errField(e),
    });
    return false;
  }
}

type RequestInfo = NonNullable<
  ReturnType<typeof defaultDetectors.getPaymentRequestInfo>
>;

/**
 * NUT-18 `sm`: the ecash must come from a mint that melts the request unit by
 * a listed method within its NUT-05 limits for `amount`, and a mint outside
 * the request's list owes a method fee this wallet cannot add. Refused here,
 * before any ecash is reserved; a mint whose methods cannot be read is one
 * that meets none, and an `sm` that cannot be enforced is never paid.
 */
async function assertSupportedMethodsHonoured(
  mgr: Manager,
  info: RequestInfo,
  mintUrl: string,
  unit: string,
  amount: number | undefined,
): Promise<void> {
  if (info.supportedMethods === undefined) return;
  const meltMethods = info.supportedMethodsInvalid
    ? []
    : await mgr.mint
        .getMintInfo(mintUrl)
        .then((mintInfo) => meltMethodOffersFromInfo(mintInfo, unit))
        .catch((error: unknown) => {
          logger.warn("operations.paymentRequest.methods.mintInfoFailed", {
            ...mintUrlFields(mintUrl),
            error: errField(error),
          });
          return [];
        });
  const refusal = supportedMethodsRefusal(info, mintUrl, meltMethods, amount);
  if (refusal) {
    logger.warn("operations.paymentRequest.methods.refused", {
      ...mintUrlFields(mintUrl),
      requested: info.supportedMethods.map(({ method }) => method),
      meltMethods: meltMethods.map(({ method }) => method),
      malformed: !!info.supportedMethodsInvalid,
    });
    throw new AuthoredError(refusal);
  }
}

/** The request as Coco's payment-request API takes it. */
function requestForCoco(paymentRequest: string, info: RequestInfo): string {
  // Coco decodes with the SDK, which refuses supported methods; they were
  // checked by `assertSupportedMethodsHonoured` and are left out of its copy.
  const sdkReadable = sdkPaymentRequest(paymentRequest);
  if (!info.mintsPreferred) return sdkReadable;
  // Coco 2.0.0 treats every m list as strict. Remove only the advisory
  // list in its input copy; the original request remains the flow identity.
  const sdkRequest = decodePaymentRequest(sdkReadable);
  sdkRequest.mints = undefined;
  return sdkRequest.toEncodedRequest();
}

/**
 * The NUT-18 `PaymentRequestPayload` that carries `token` to the payee of
 * the request `info` describes. One token has one payload, whichever
 * transport takes it and however often it is sent.
 */
function requestPayloadFor(
  info: RequestInfo,
  mintUrl: string,
  unit: string,
  token: CoreToken,
) {
  // Echo the request's own spelling of our mint: Macadamia matches the
  // payload mint by exact string, so `https://m.x/` ≠ `https://m.x`.
  const payloadMint =
    (info.requestedMints ?? info.mints).find(
      (m) => normalizeMintUrl(m) === normalizeMintUrl(mintUrl),
    ) ?? mintUrl;
  return {
    id: info.requestId,
    mint: payloadMint,
    unit,
    // cashu-ts `Amount` serializes as a string; NUT-18 wants an integer,
    // and CDK-based wallets reject the whole payload otherwise.
    proofs: token.proofs.map((proof) => ({
      ...proof,
      amount: proof.amount.toNumber(),
    })),
  };
}

/**
 * Which send answers which payment request, kept where it outlives the app:
 * what stops a request being paid a second time after a restart while its
 * first send is still out. The host stores the request beside the operation
 * id; this package decides what "the same request" means.
 */
export interface PaymentRequestSendLedger {
  /** Every send recorded for a request and not yet known to be over. */
  list: () => Promise<{ operationId: string; paymentRequest: string }[]>;
  /** Record, before the send executes, the request it answers. */
  bind: (operationId: string, paymentRequest: string) => Promise<void>;
  /**
   * Publish a send's payload to the payee over NIP-17, keeping the payload
   * and its signed envelope first so a retry sends the very same message.
   * `isCurrent` is asked after the last wait before publishing. Absent: the
   * payload goes out through `sendNostrDM`.
   */
  deliver?: (
    operationId: string,
    dm: { nprofile: string; message: string },
    isCurrent?: () => boolean,
  ) => Promise<void>;
}

/** Send states in which ecash for the request exists, or may, and is not back. */
const UNRESOLVED_SEND_STATES = new Set(["executing", "pending", "rolling_back"]);

function buildRolledBackResult(
  operationId: string,
  mintUrl: string,
  amount: number,
  unit: string,
  paymentRequest: string,
  transportType: "nostr" | "http" | "mesh",
  errorMessage: string,
): { historyEntry: string; rolledBack: true; errorMessage: string } {
  const entry = {
    id: operationId,
    type: "send" as const,
    createdAt: Date.now(),
    mintUrl,
    amount,
    unit,
    operationId,
    state: "rolledBack",
    metadata: {
      paymentRequest,
      phase: "rolledBack",
      tokenCreated: "true",
      transportType,
      errorMessage,
    },
  };
  logger.info("operations.executePaymentRequest.rolledBack", {
    operationId,
    errorMessage,
  });
  return {
    historyEntry: JSON.stringify(entry),
    rolledBack: true,
    errorMessage,
  };
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DefaultOperationsConfig {
  /** Capture recipient intent synchronously; persist its operation binding before execution. */
  captureSendDelivery?: (input: {
    manager: Manager;
    mintUrl: string;
    lockPubkey?: string;
  }) => ((operationId: string) => Promise<void>) | undefined;

  getManager: () => Manager | null;
  /**
   * Durable record of the send made for each payment request. With it, a
   * request whose earlier send is neither claimed nor taken back is not paid
   * again after a restart. Without it that holds for this session only.
   */
  paymentRequestSends?: PaymentRequestSendLedger;
  /**
   * Onchain melt fee picker (NUT-30 fee_options). Called BEFORE prepare (no
   * proofs reserved yet); resolve null to cancel. Omitted -> cheapest option.
   */
  selectOnchainFeeIndex?: (
    options: readonly OnchainMeltFeeOption[],
  ) => Promise<number | null>;
  getProofAmounts?: () => Record<string, number[]>;
  getPreferredMintUrl?: () => string | undefined;
  /** Required for Nostr payment request transport. Wallet supplies a NIP-17 publisher bound to the user's private key. */
  sendNostrDM?: (dm: { nprofile: string; message: string }) => Promise<void>;
  /**
   * Bulk catalog fetcher for mint list items. Awaited inside `buildMintListItems`
   * before items are produced, so audit / KYM / operator-profile data flows
   * straight into each row instead of arriving later through cache subscriptions.
   *
   * The wallet implements this with whatever bulk API it has (e.g. a single
   * search-style endpoint that returns aggregates for every known mint). One
   * call per list build, not one per mint.
   *
   * Mints not present in the returned record render with no catalog data — the
   * row falls back to the mint URL / NUT-06 info already on screen.
   */
  fetchMintCatalog?: (
    mintUrls: string[],
  ) => Promise<Record<string, MintCatalogEntry>>;
  /**
   * The testnut split (see units/accounts): which mints are testnuts, and
   * whether the active account is a testnut one. `buildMintListItems` reports
   * each row's units as account units and, outside the wallet's own mint
   * picker, disables mints on the other side of the split. Absent = no mint
   * is a testnut.
   */
  isTestnutMint?: (mintUrl: string) => boolean;
  isTestnutAccount?: () => boolean;
  /**
   * Per-mint NUT-06 fetcher used by `buildMintListItems` to resolve name/icon.
   *
   * Defaults to `mgr.mint.getMintInfo`, which always hits coco's 5-min TTL and
   * exposes the list to coco's per-mint HTTP timeout — one slow/dead mint can
   * gate the Select Mint screen on every cold open. The wallet should inject a
   * cached + deadline-bounded fetcher so the list renders from last-known info
   * while the network refresh happens in the background. Returning `null` (or
   * throwing) yields the same `displayName: mintUrl` fallback as the direct
   * call would.
   */
  fetchMintInfo?: (mintUrl: string) => Promise<MintInfo | null>;
  /**
   * Optional per-mint enrichment for the trust-review screen. Synchronous,
   * read from local caches the wallet already populated (e.g. a screen that
   * needed the same audit data earlier in the session).
   */
  enrichMintReviewInfo?: (mintUrl: string) => Partial<MintReviewInfo>;
  /** Resolve a NUT-06 Nostr contact pubkey into display metadata. */
  resolveMintContactProfile?: MintContactProfileResolver;
  /** Fetch aggregated review rows for the trust-review screen. */
  fetchMintReviews?: MintReviewsFetcher;
  /**
   * Dev-only: when true, executePaymentRequest simulates a delivery failure
   * to test rollback. Ignored unless NODE_ENV !== 'production' so a hostile
   * config object in a release build cannot induce spurious delivery
   * failures.
   */
  shouldMockFailPaymentRequest?: () => boolean;
  /** Dev-only: when true, executeMelt throws after prepare so the cancel-rescue path runs. */
  shouldMockFailMelt?: () => boolean;
  /** Dev-only: when true, executeSend throws after prepare so the cancel-rescue path runs. */
  shouldMockFailSend?: () => boolean;
  /**
   * Per-request timeout for external lightning calls (LNURL pay-params,
   * LNURL invoice callback). Plumbed into `requestInvoiceFromLnurl` so a
   * stalled lightning-address provider cannot wedge the melt critical
   * path indefinitely. Defaults to the helper's own default (15s).
   */
  lightningTimeoutMs?: number;
  /**
   * Sats per one minor unit of `unit` (e.g. sats per usd-cent), used when a
   * fiat-unit melt must express its payment amount in sats: LNURL invoice
   * requests and onchain amountSats. Return null when no rate is available —
   * the melt throws UnitRateUnavailableError instead of misbooking cents as
   * sats. Never called for unit 'sat'.
   */
  getSatsPerUnitMinor?: (unit: string) => number | null;
  /**
   * Extra LNURL invoice-callback query params (LUD-12 comment / NIP-57 zap
   * request). The wallet stays nostr-agnostic: the app decides per melt
   * target whether to attach anything, and the values are opaque strings.
   */
  getLnurlPayExtras?: LnurlPayExtrasProvider;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createDefaultOperations(
  config: DefaultOperationsConfig,
): Partial<MachineOperations> {
  const { getManager } = config;

  function requireManager(): Manager {
    const mgr = getManager();
    if (!mgr) {
      logger.warn("operations.requireManager.unavailable");
      throw new Error("Wallet manager is not available");
    }
    return mgr;
  }

  // Dev-only kill-switch for the failure-path tests. We do not trust the
  // `shouldMockFail*` getters in a release build: a misconfigured wallet (or
  // a hostile config object passed in via deep link / config hydration) could
  // otherwise force every send into the failure branch in production. Metro
  // and Bun both define `process.env.NODE_ENV`; we treat anything other than
  // 'production' as dev. `process` is read off `globalThis` so this compiles
  // in both the React Native (no @types/node) and Bun build contexts.
  const mockFailEnabled = (
    kind: "paymentRequest" | "melt" | "send",
  ): boolean => {
    const proc = (globalThis as { process?: { env?: { NODE_ENV?: string } } })
      .process;
    if (proc?.env?.NODE_ENV === "production") return false;
    const getter =
      kind === "paymentRequest"
        ? config.shouldMockFailPaymentRequest
        : kind === "melt"
          ? config.shouldMockFailMelt
          : config.shouldMockFailSend;
    return getter?.() === true;
  };

  // LNURL invoice requests and onchain amountSats are sat-denominated.
  // A fiat-unit melt's `amount` is minor units (cents) and MUST be
  // converted — booking cents as sats would pay the wrong amount.
  const toSatDenominated = (unit: string, minor: number): number => {
    if (unit === "sat") return minor;
    const rate = config.getSatsPerUnitMinor?.(unit) ?? null;
    if (rate == null || rate <= 0) {
      logger.warn("operations.executeMelt.unitRateUnavailable", { unit });
      throw new UnitRateUnavailableError(unit);
    }
    const sats = Math.round(minor * rate);
    logger.info("lnurl.convert", { unit, minor, rate, sats });
    return sats;
  };

  // Pre-created melt quotes (BTC-05 quote-first): the machine creates the
  // quote before the confirm screen renders so the user sees fee + total;
  // Pay then executes against THAT quote, so the displayed fee is the
  // charged fee. Keyed by quoteId; consumed on use. An abandoned preview's
  // quote is never prepared (no proofs reserved) and expires at the mint.
  const precreatedMeltQuotes = new Map<
    string,
    {
      quote: BoltMeltQuote<"bolt11"> | BoltMeltQuote<"bolt12">;
      bolt11?: string;
    }
  >();

  // One unresolved send per payment request. `requestsBeingPaid` holds the
  // requests a send is being made for right now; `requestSendsThisSession`
  // the sends this session made for each, which the ledger also keeps across
  // restarts.
  const requestsBeingPaid = new Set<string>();
  const requestSendsThisSession = new Map<string, Set<string>>();

  /**
   * Takes the right to make a send for `paymentRequest`, or throws
   * `PaymentRequestAlreadySentError` when one already answers it and is
   * neither claimed nor taken back: a second token would be a second
   * payment. Nothing is reserved here. The caller records its operation with
   * `bind` before executing it, and calls `release` when its send is done.
   */
  async function claimRequestSend(
    mgr: Manager,
    paymentRequest: string,
  ): Promise<{
    bind: (operationId: string) => Promise<void>;
    release: () => void;
  }> {
    // Read through the detectors, like every other reading of the request.
    const identityOf = (request: string) =>
      paymentRequestIdentity(
        request,
        defaultDetectors.getPaymentRequestInfo(request),
      );
    const identity = identityOf(paymentRequest);
    if (!identity) throw new AuthoredError("Invalid payment request");
    if (requestsBeingPaid.has(identity)) {
      logger.warn("operations.paymentRequest.guard.inFlight");
      throw new PaymentRequestAlreadySentError("", null);
    }
    requestsBeingPaid.add(identity);
    const release = () => {
      requestsBeingPaid.delete(identity);
    };
    try {
      const ledger = config.paymentRequestSends;
      const earlier = new Set(requestSendsThisSession.get(identity));
      if (ledger) {
        for (const recorded of await ledger.list()) {
          if (identityOf(recorded.paymentRequest) === identity) {
            earlier.add(recorded.operationId);
          }
        }
      }
      for (const operationId of earlier) {
        const operation = await mgr.ops.send.get(operationId);
        if (!operation) continue;
        if (operation.state === "prepared") {
          // Left reserved by a send that never ran: nothing left the wallet.
          await attemptRollback(mgr, operationId);
          continue;
        }
        if (!UNRESOLVED_SEND_STATES.has(operation.state)) continue;
        logger.warn("operations.paymentRequest.guard.alreadySent", {
          operationId,
          state: operation.state,
        });
        const token = operation.state === "pending" ? operation.token : null;
        throw new PaymentRequestAlreadySentError(
          operationId,
          token
            ? (
                await sendEntryWithToken(
                  mgr,
                  operation,
                  token,
                  "executePaymentRequest",
                )
              ).historyEntry
            : null,
        );
      }
      return {
        release,
        bind: async (operationId) => {
          const sends = requestSendsThisSession.get(identity) ?? new Set();
          sends.add(operationId);
          requestSendsThisSession.set(identity, sends);
          await ledger?.bind(operationId, paymentRequest);
        },
      };
    } catch (error) {
      release();
      if (error instanceof PaymentRequestAlreadySentError) throw error;
      // The check itself failed (storage, or the operation could not be
      // read): without it a second payment cannot be ruled out.
      logger.warn("operations.paymentRequest.guard.failed", {
        error: errField(error),
      });
      throw new AuthoredError(
        "Couldn't check for an earlier payment of this request, so nothing was sent. Try again.",
        { cause: error },
      );
    }
  }

  /**
   * Records a prepared send against its request before it executes. A send
   * that cannot be recorded is cancelled: nothing has left the wallet, and an
   * unrecorded send is one a restart could pay a second time.
   */
  async function bindOrCancel(
    mgr: Manager,
    claim: { bind: (operationId: string) => Promise<void> },
    operationId: string,
  ): Promise<void> {
    try {
      await claim.bind(operationId);
    } catch (error) {
      logger.warn("operations.paymentRequest.guard.bindFailed", {
        operationId,
        error: errField(error),
      });
      await attemptRollback(mgr, operationId);
      throw new AuthoredError(
        "This payment could not be recorded safely, so nothing was sent. Try again.",
        { cause: error },
      );
    }
  }

  /**
   * The tap or Pay that asked no longer owns the flow: the prepared send is
   * cancelled, so a superseded turn leaves nothing reserved.
   */
  async function cancelIfSuperseded(
    mgr: Manager,
    isCurrent: (() => boolean) | undefined,
    operationId: string,
  ): Promise<void> {
    if (!isCurrent || isCurrent()) return;
    logger.info("operations.paymentRequest.superseded", { operationId });
    await attemptRollback(mgr, operationId);
    throw new PaymentSupersededError();
  }

  return {
    executeSend: async ({ mintUrl, amount, memo, p2pkLock, p2pkLockPubkey }) => {
      const mgr = requireManager();
      const requestedLock = p2pkLock ?? p2pkLockPubkey;
      const lock = normalizeP2pkLock(requestedLock);
      if (requestedLock !== undefined && !lock) {
        throw new AuthoredError("Invalid P2PK lock terms for this send.");
      }
      const bindDelivery = config.captureSendDelivery?.({
        manager: mgr,
        mintUrl,
        lockPubkey: lock?.pubkey,
      });
      logger.info("operations.executeSend.prepare", {
        ...mintUrlFields(mintUrl),
        amount,
        p2pkLocked: !!lock,
        hasLocktime: !!lock?.locktimeSec,
        refundKeyCount: lock?.refundKeys?.length ?? 0,
      });
      const prepared = await mgr.ops.send.prepare({
        mintUrl,
        amount,
        // `pubkey` and `options` are mutually exclusive in coco's target
        // type, so the terms replace the shorthand rather than joining it.
        // n_sigs and sigflag are deliberately left unset: cashu-ts omits
        // n_sigs at 1, and SIG_INPUTS is the NUT-11 default a plain send
        // wants.
        ...(lock
          ? {
              target: {
                type: "p2pk" as const,
                options: {
                  pubkey: lock.pubkey,
                  ...(lock.locktimeSec !== undefined
                    ? { locktime: lock.locktimeSec }
                    : {}),
                  ...(lock.refundKeys?.length
                    ? { refundKeys: lock.refundKeys }
                    : {}),
                },
              },
            }
          : {}),
      });
      if (bindDelivery) {
        try {
          await bindDelivery(prepared.id);
        } catch (error) {
          // As in the rescue: a cancel that fails must not replace the error
          // that caused it.
          try {
            await mgr.ops.send.cancel(prepared.id);
          } catch (cancelErr) {
            logger.warn("operations.executeSend.cancelAfterBindingFailed", {
              operationId: prepared.id,
              error: errField(cancelErr),
            });
          }
          throw error;
        }
      }
      logger.info("operations.executeSend.prepared", {
        operationId: prepared.id,
        ...mintUrlFields(mintUrl),
        amount,
        needsSwap: !!prepared.needsSwap,
      });
      logger.info("operations.executeSend.execute", {
        operationId: prepared.id,
      });
      // v2 persists the memo on the executed token (whitespace-only ignored);
      // applyTokenMemo keeps the local copy consistent for synthetic entries.
      // The rescue cancels the prepared op when execute fails, so the mock
      // gate moved inside it — the QA toggle exercises the rescue too.
      const { operation, token } = await executeSendWithRescue(mgr, prepared, {
        logPrefix: "executeSend",
        executeOptions: { memo: normalizeMemo(memo) },
        mockFail: mockFailEnabled("send"),
      });
      const tokenWithMemo = applyTokenMemo(token, memo);
      logger.info("operations.executeSend.complete", {
        operationId: operation.id,
        state: operation.state,
        proofCount: token.proofs.length,
        hadMemo: !!normalizeMemo(memo),
      });

      return sendEntryWithToken(mgr, operation, tokenWithMemo, "executeSend");
    },

    executeOfflineSend: async ({ mintUrl, amount, memo }) => {
      const mgr = requireManager();
      logger.info("operations.executeOfflineSend.prepare", {
        ...mintUrlFields(mintUrl),
        amount,
        hadMemo: !!normalizeMemo(memo),
      });
      // Unmodified upstream Coco prepares exact-match sends without a mint swap.
      const prepared = await mgr.ops.send.prepare({
        mintUrl,
        amount,
      });
      logger.info("operations.executeOfflineSend.prepared", {
        operationId: prepared.id,
        ...mintUrlFields(mintUrl),
        amount,
      });

      const { operation, token } = await executeSendWithRescue(mgr, prepared, {
        logPrefix: "executeOfflineSend",
        executeOptions: { memo: normalizeMemo(memo) },
      });
      const tokenWithMemo = applyTokenMemo(token, memo);
      logger.info("operations.executeOfflineSend.complete", {
        operationId: operation.id,
        state: operation.state,
        proofCount: token.proofs.length,
      });

      return sendEntryWithToken(
        mgr,
        operation,
        tokenWithMemo,
        "executeOfflineSend",
      );
    },

    buildMintListItems: async (
      data: StepDataMap["selectMint"],
    ): Promise<MintListItem[]> => {
      const mgr = requireManager();
      const t0 = performance.now();
      logger.info("operations.buildMintListItems.start", {
        unit: data.unit,
        scope: data.scope,
        destination: data.destination,
      });
      const [allTrustedMints, balancesByMintAndUnit] = await Promise.all([
        mgr.mint.getAllTrustedMints(),
        mgr.wallet.balances.byMintAndUnit(),
      ]);
      // Unit-scoped balances — the row shows "<balance> <unit>", and the
      // synchronous fallback rows sort by the walletContext's unit-scoped
      // balances. A cross-unit total here would both mislabel the row and
      // make enrichment re-shuffle an already-sorted list.
      const balances: Record<string, number> = Object.fromEntries(
        Object.entries(balancesByMintAndUnit).map(([url, byUnit]) => [
          url,
          byUnit[data.unit] ? amountToNumber(byUnit[data.unit].total) : 0,
        ]),
      );
      logger.info("operations.buildMintListItems.context.loaded", {
        trustedMintCount: allTrustedMints.length,
        balanceMintCount: Object.keys(balances).length,
        totalBalance: Object.values(balances).reduce(
          (sum, balance) => sum + balance,
          0,
        ),
      });

      // Seed from coco's local trusted-mint records first, then refresh via
      // getMintInfo. Offline or timed-out refreshes must not erase the
      // locally persisted name/icon/NUT metadata.
      // When the wallet injects `config.fetchMintInfo`, it can route through
      // its own SWR cache + per-mint deadline so a dead mint doesn't gate the
      // whole list.
      const fetchInfo =
        config.fetchMintInfo ?? ((url: string) => mgr.mint.getMintInfo(url));
      const mintInfoMap = new Map<string, MintInfo>();
      for (const mint of allTrustedMints) {
        if (hasMintInfo(mint.mintInfo)) {
          mintInfoMap.set(mint.mintUrl, mint.mintInfo);
        }
      }
      await Promise.all(
        allTrustedMints.map(async (mint) => {
          try {
            const info = await fetchInfo(mint.mintUrl);
            if (info) {
              mintInfoMap.set(mint.mintUrl, info);
              logger.info("operations.buildMintListItems.getMintInfo.ok", {
                ...mintUrlFields(mint.mintUrl),
                name: info.name,
                hasIcon: !!info.icon_url,
              });
            } else {
              logger.warn("operations.buildMintListItems.getMintInfo.null", {
                ...mintUrlFields(mint.mintUrl),
              });
            }
          } catch (e) {
            logger.warn("operations.buildMintListItems.getMintInfo.failed", {
              ...mintUrlFields(mint.mintUrl),
              error: errField(e),
            });
          }
        }),
      );
      logger.info("operations.buildMintListItems.info.resolved", {
        resolved: mintInfoMap.size,
        total: allTrustedMints.length,
        durationMs: Math.round(performance.now() - t0),
      });

      // One bulk fetch — the wallet returns audit / KYM / operator-profile
      // data for every trusted mint in a single round-trip. Awaited so items
      // ship to the screen with catalog fields already populated.
      const mintUrls = allTrustedMints.map((m) => m.mintUrl);
      let catalog: Record<string, MintCatalogEntry> = {};
      if (config.fetchMintCatalog) {
        try {
          logger.info("operations.buildMintListItems.fetchMintCatalog.start", {
            mintCount: mintUrls.length,
          });
          catalog = await config.fetchMintCatalog(mintUrls);
          logger.info("operations.buildMintListItems.fetchMintCatalog.done", {
            mintCount: mintUrls.length,
            returnedCount: Object.keys(catalog).length,
          });
        } catch (e) {
          logger.warn("operations.buildMintListItems.fetchMintCatalog.failed", {
            error: errField(e),
          });
        }
      }

      // Units each mint can ACTUALLY issue — advertised NUT-04 units gated
      // on the mint's real keysets (local DB read). Drives the per-row unit
      // badges and the currency-tab filter, and keeps the capability map
      // honest about mints that advertise units they hold no keys for.
      const keysetUnitsByMint: Record<string, string[] | undefined> =
        Object.fromEntries(
          await Promise.all(
            mintUrls.map(async (mintUrl) => {
              try {
                return [mintUrl, await getKeysetUnits(mgr, mintUrl)] as const;
              } catch (e) {
                logger.warn(
                  "operations.buildMintListItems.keysetUnits.failed",
                  { ...mintUrlFields(mintUrl), error: errField(e) },
                );
                return [mintUrl, undefined] as const;
              }
            }),
          ),
        );

      const testnutAccount = config.isTestnutAccount?.() ?? false;
      const isTestnut = (mintUrl: string) =>
        config.isTestnutMint?.(mintUrl) ?? false;
      // Every trusted mint is listed in every picker; a mint across the testnut
      // split sits under its own unit tab (TSAT, TUSD). Whether it can be
      // PICKED is the row rules' call: only the wallet's own picker allows it,
      // because picking there moves the wallet to that mint's account.
      const crossesAccounts = (mintUrl: string) =>
        isTestnut(mintUrl) !== testnutAccount;
      const rowVerdict = createMintRowRules({
        data,
        capabilityCtx: {
          trustedMintUrls: mintUrls,
          mintBalances: balances,
          mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints(
            allTrustedMints.map((mint) => ({
              mintUrl: mint.mintUrl,
              mintInfo: mintInfoMap.get(mint.mintUrl) ?? mint.mintInfo,
              keysetUnits: keysetUnitsByMint[mint.mintUrl],
              outsideAccount:
                data.scope !== "selected" && crossesAccounts(mint.mintUrl),
            })),
            data.unit,
          ),
        },
        crossesAccounts,
        supportsWebsocket: (mintUrl) =>
          (mintInfoMap.get(mintUrl)?.nuts?.["17"]?.supported?.length ?? 0) > 0,
      });

      const items = allTrustedMints.map((mint: Mint): MintListItem => {
        const mintUrl = mint.mintUrl;
        const info = mintInfoMap.get(mintUrl);
        const balance = balances[mintUrl] ?? 0;
        const { status, reason } = rowVerdict(mintUrl, balance);
        const entry = catalog[mintUrl] ?? {};
        return {
          mintUrl,
          displayName: info?.name ?? mintUrl,
          iconUrl: info?.icon_url ?? undefined,
          balance,
          unit: data.unit,
          // undefined (unknown) when the mint's info never loaded — the sat
          // fallback for missing info would wrongly hide the mint from
          // non-sat currency filters.
          supportedUnits: info
            ? deriveSupportedUnitsFromInfo(
                info,
                keysetUnitsByMint[mintUrl],
              ).map((unit) => toAccountUnit(unit, isTestnut(mintUrl)))
            : undefined,
          status,
          reason,
          isPreferred: false,
          kymScore: entry.kymScore,
          reviewCount: entry.reviewCount,
          auditScore: entry.auditScore,
          auditState: entry.auditState,
          auditTotalOps: entry.auditTotalOps,
          contactFollowers: entry.contactFollowers,
          contactReputation: entry.contactReputation,
        };
      });

      items.sort(compareMintDisplayOrder);
      const disabledReasons = items.reduce<Record<string, number>>(
        (acc, item) => {
          if (item.status !== "disabled") return acc;
          const code = item.reason?.code ?? "UNKNOWN";
          acc[code] = (acc[code] ?? 0) + 1;
          return acc;
        },
        {},
      );
      // What this picker was asked for, which trusted mints sit across the
      // testnut split, and each row it returns. Keyed by mint with one short string each:
      // the app logger keeps only the first few items of an array.
      logger.info("operations.buildMintListItems.scope", {
        scope: data.scope ?? null,
        destination: data.destination ?? null,
        unit: data.unit,
        amount: data.amount ?? null,
        method: data.methodRequirement
          ? `${data.methodRequirement.operation}:${data.methodRequirement.method}:${data.methodRequirement.unit}`
          : null,
        testnutAccount,
        trustedCount: allTrustedMints.length,
        // Listed under their own unit tab; pickable only when scope is "selected".
        otherAccount: Object.fromEntries(
          allTrustedMints
            .filter((mint) => crossesAccounts(mint.mintUrl))
            .map((mint) => [
              mint.mintUrl,
              isTestnut(mint.mintUrl)
                ? "testnut mint, real account active"
                : "real mint, testnut account active",
            ]),
        ),
      });
      logger.info("operations.buildMintListItems.rows", {
        scope: data.scope ?? null,
        rows: Object.fromEntries(
          items.map((item) => [
            item.mintUrl,
            `${item.status}${item.reason ? `(${item.reason.code})` : ""} balance=${item.balance} units=${item.supportedUnits?.join(",") ?? "unknown"}`,
          ]),
        ),
      });
      logger.info("operations.buildMintListItems.done", {
        total: items.length,
        available: items.filter((item) => item.status === "available").length,
        disabled: items.filter((item) => item.status === "disabled").length,
        disabledReasons,
        durationMs: Math.round(performance.now() - t0),
      });

      return items;
    },

    // Receive "as Ecash": single-use NUT-18 request over the registered
    // transport. Mints never advertise NUT-18 (wallet-to-wallet), so the
    // allow-list is the active account's trusted mints, capped to keep the QR
    // sane. The request names the REAL unit, which a testnut mint shares with
    // its real counterpart — listing both sides would let a payer settle a
    // real `sat` request in worthless test ecash.
    createPaymentRequestReceive: async ({ amount, unit }) => {
      const mgr = requireManager();
      const trusted = await mgr.mint.getAllTrustedMints();
      const testnutAccount = config.isTestnutAccount?.() ?? false;
      const mints = trusted
        .map((mint) => mint.mintUrl)
        .filter(
          (mintUrl) =>
            (config.isTestnutMint?.(mintUrl) ?? false) === testnutAccount,
        )
        .slice(0, 5);
      logger.info("operations.createPaymentRequestReceive.start", {
        amount,
        unit,
        mintCount: mints.length,
      });
      const operation = await mgr.paymentRequests.incoming.create({
        amount,
        unit,
        mints,
        singleUse: true,
        transport: "nostr",
      });
      logger.info("operations.createPaymentRequestReceive.done", {
        operationId: operation.id,
        encodedLength: operation.encodedRequest.length,
      });
      // coco fires no event on incoming.create, so nudge the transactions list
      // to re-list active requests (the pending row would otherwise only appear
      // after an unrelated event / restart).
      emitPaymentRequestCreated();
      return {
        operationId: operation.id,
        encodedRequest: operation.encodedRequest,
        amount,
        unit,
        mints: operation.mints,
      };
    },

    trustMint: async (mintUrl) => {
      const mgr = requireManager();
      logger.info("operations.trustMint", { ...mintUrlFields(mintUrl) });
      await mgr.mint.addMint(mintUrl, { trusted: true });
      logger.info("operations.trustMint.done", { ...mintUrlFields(mintUrl) });
    },

    paymentRequestPayabilityFrom: async ({
      mintUrl,
      unit,
      paymentRequest,
      amount,
    }) => {
      const mgr = requireManager();
      try {
        await assertPaymentRequestFeesSupported(mgr, mintUrl, unit);
        const info = paymentRequest
          ? defaultDetectors.getPaymentRequestInfo(paymentRequest)
          : null;
        if (info) {
          await assertSupportedMethodsHonoured(mgr, info, mintUrl, unit, amount);
        }
        return { payable: true };
      } catch (error) {
        return {
          payable: false,
          reason:
            error instanceof Error
              ? error.message
              : "This mint cannot pay this payment request.",
        };
      }
    },

    executeNfcSend: async ({
      mintUrl,
      amount,
      unit = "sat",
      paymentRequest,
      isCurrent,
    }) => {
      const mgr = requireManager();
      await assertPaymentRequestFeesSupported(mgr, mintUrl, unit);
      logger.info("operations.executeNfcSend.prepare", {
        ...mintUrlFields(mintUrl),
        amount,
        forConstrainedRequest: !!paymentRequest,
      });
      const requestInfo = paymentRequest
        ? defaultDetectors.getPaymentRequestInfo(paymentRequest)
        : null;
      if (paymentRequest && !requestInfo) {
        throw new AuthoredError("Invalid payment request");
      }
      // A lock is refused before anything is reserved: an executed locked
      // send cannot be taken back if the tag then fails to take it.
      if (requestInfo?.hasSpendingCondition || requestInfo?.lockP2pkPubkey) {
        logger.warn("operations.executeNfcSend.lockRefused");
        throw new AuthoredError(NFC_LOCKED_REQUEST_UNSUPPORTED);
      }
      if (requestInfo) {
        await assertSupportedMethodsHonoured(
          mgr,
          requestInfo,
          mintUrl,
          unit,
          amount,
        );
      }
      // One token per request: an earlier send that is still out answers it.
      const claim = paymentRequest
        ? await claimRequestSend(mgr, paymentRequest)
        : null;
      try {
        // Asked after the last wait before ecash is reserved.
        if (isCurrent && !isCurrent()) {
          logger.info("operations.executeNfcSend.superseded");
          throw new PaymentSupersededError();
        }
        const prepared = await mgr.ops.send.prepare({ mintUrl, amount, unit });
        logger.info("operations.executeNfcSend.prepared", {
          operationId: prepared.id,
          needsSwap: !!prepared.needsSwap,
        });
        if (claim) await bindOrCancel(mgr, claim, prepared.id);
        await cancelIfSuperseded(mgr, isCurrent, prepared.id);
        const { operation, token } = await executeSendWithRescue(
          mgr,
          prepared,
          { logPrefix: "executeNfcSend" },
        );
        logger.info("operations.executeNfcSend.tokenCreated", {
          operationId: operation.id,
          state: operation.state,
          proofCount: token.proofs.length,
        });
        // The token exists: from here nothing may throw, or the caller would
        // lose the operation id it needs to take the token back or report it.
        const { historyEntry } = await sendEntryWithToken(
          mgr,
          operation,
          token,
          "executeNfcSend",
        );
        return {
          token: getEncodedToken(token),
          historyEntry,
          operationId: operation.id,
        };
      } finally {
        claim?.release();
      }
    },

    deliverSendOverNostr: async ({ operationId, paymentRequest, isCurrent }) => {
      const mgr = requireManager();
      const info = defaultDetectors.getPaymentRequestInfo(paymentRequest);
      const transport = info ? nip17Transport(info)?.transport : undefined;
      if (!info || !transport) {
        throw new AuthoredError(NOSTR_TRANSPORT_UNSUPPORTED);
      }
      const sendNostrDM = config.sendNostrDM;
      if (!sendNostrDM) {
        throw new Error(
          "sendNostrDM operation is required for Nostr payment requests",
        );
      }
      const operation = await mgr.ops.send.get(operationId);
      if (!operation || operation.state !== "pending" || !operation.token) {
        logger.warn("operations.deliverSendOverNostr.noToken", {
          operationId,
          state: operation?.state ?? null,
        });
        throw new Error("This send has no token to deliver");
      }
      // The payload of the token that already exists: no ecash is made here.
      const dm = {
        nprofile: transport.target,
        message: JSON.stringify(
          requestPayloadFor(
            info,
            operation.mintUrl,
            operation.unit,
            operation.token,
          ),
        ),
      };
      // Asked after the last wait before anything is published.
      if (isCurrent && !isCurrent()) {
        logger.info("operations.deliverSendOverNostr.superseded", {
          operationId,
        });
        throw new PaymentSupersededError();
      }
      logger.info("operations.deliverSendOverNostr.start", { operationId });
      const deliver = config.paymentRequestSends?.deliver;
      if (deliver) await deliver(operationId, dm, isCurrent);
      else await sendNostrDM(dm);
      logger.info("operations.deliverSendOverNostr.sent", { operationId });
    },

    rollbackSend: async (operationId): Promise<SendRollbackResult> => {
      const mgr = getManager();
      if (!mgr) {
        logger.warn("operations.rollbackSend.noManager", { operationId });
        return { kind: "unknown", reason: "noManager" };
      }
      logger.info("operations.rollbackSend.start", { operationId });
      const lookup = await mgr.ops.send.get(operationId).then(
        (operation) => ({ ok: true as const, operation }),
        (e: unknown) => {
          logger.warn("operations.rollbackSend.lookupFailed", {
            operationId,
            error: errField(e),
          });
          return { ok: false as const };
        },
      );
      if (!lookup.ok) return { kind: "unknown", reason: "lookupFailed" };
      const operation = lookup.operation;
      if (!operation) {
        logger.info("operations.rollbackSend.notFound", { operationId });
        return { kind: "unknown", reason: "notFound" };
      }
      // A cancel or reclaim that fails throws, so the caller can warn that
      // the mint may still hold the proofs as pending. Telling the user a
      // send was cancelled when it was not leaves wallet and mint divergent.
      switch (operation.state) {
        case "init":
          logger.info("operations.rollbackSend.neverPrepared", { operationId });
          return { kind: "neverExecuted" };
        case "prepared":
          logger.info("operations.rollbackSend.cancelPrepared", { operationId });
          await mgr.ops.send.cancel(operationId);
          logger.info("operations.rollbackSend.done", {
            operationId,
            action: "cancel",
          });
          return { kind: "neverExecuted" };
        case "executing":
        case "pending": {
          logger.info("operations.rollbackSend.reclaim", {
            state: operation.state,
            operationId,
          });
          // Coco's DefaultSendHandler.rollback skips the swap and still resolves
          // when fees consume the send amount, leaving the original send proofs
          // spendable at the mint. A real reclaim swap both saves new ready
          // proofs (`proofs:saved`) AND marks the send proofs `spent`
          // (`proofs:state-changed`), whereas a fee-skip emits neither and a
          // recipient redemption emits `spent` without `proofs:saved`.
          let spentSendProofs = false;
          let savedReclaimedProofs = false;
          const canObserveProofState = typeof mgr.on === "function";
          const expectedMintUrl =
            typeof operation.mintUrl === "string" && operation.mintUrl.length > 0
              ? normalizeMintUrl(operation.mintUrl)
              : null;
          const expectedSecrets =
            "needsSwap" in operation &&
            !operation.needsSwap &&
            "inputProofSecrets" in operation &&
            Array.isArray(operation.inputProofSecrets) &&
            operation.inputProofSecrets.length > 0
              ? new Set(operation.inputProofSecrets)
              : null;
          const onProofStateChanged = (event: {
            mintUrl: string;
            secrets: string[];
            state: string;
          }) => {
            if (event.state !== "spent" || event.secrets.length === 0) return;
            if (
              expectedMintUrl &&
              normalizeMintUrl(event.mintUrl) !== expectedMintUrl
            ) {
              return;
            }
            if (
              expectedSecrets &&
              !event.secrets.some((secret) => expectedSecrets.has(secret))
            ) {
              return;
            }
            spentSendProofs = true;
          };
          const onProofsSaved = (event: {
            mintUrl: string;
            proofs: readonly unknown[];
          }) => {
            if (!event.proofs || event.proofs.length === 0) return;
            if (
              expectedMintUrl &&
              normalizeMintUrl(event.mintUrl) !== expectedMintUrl
            ) {
              return;
            }
            savedReclaimedProofs = true;
          };
          const unsubState = canObserveProofState
            ? mgr.on("proofs:state-changed", onProofStateChanged)
            : undefined;
          const unsubSaved = canObserveProofState
            ? mgr.on("proofs:saved", onProofsSaved)
            : undefined;
          try {
            await mgr.ops.send.reclaim(operationId);
          } finally {
            if (typeof unsubState === "function") {
              unsubState();
            } else if (typeof mgr.off === "function") {
              mgr.off("proofs:state-changed", onProofStateChanged);
            }
            if (typeof unsubSaved === "function") {
              unsubSaved();
            } else if (typeof mgr.off === "function") {
              mgr.off("proofs:saved", onProofsSaved);
            }
          }
          if (canObserveProofState && !(spentSendProofs && savedReclaimedProofs)) {
            logger.warn("operations.rollbackSend.notInvalidated", {
              operationId,
              state: operation.state,
              spentSendProofs,
              savedReclaimedProofs,
            });
            return { kind: "unknown", reason: "notInvalidated" };
          }
          logger.info("operations.rollbackSend.done", {
            operationId,
            action: "reclaim",
          });
          return { kind: "reclaimed" };
        }
        case "rolled_back":
          logger.info("operations.rollbackSend.alreadyRolledBack", { operationId });
          return { kind: "reclaimed" };
        case "finalized":
        case "rolling_back":
          logger.info("operations.rollbackSend.notReclaimable", {
            operationId,
            state: operation.state,
          });
          return {
            kind: "unknown",
            reason: operation.state === "finalized" ? "redeemed" : "rollingBack",
          };
        default: {
          const unreachable: never = operation;
          return unreachable;
        }
      }
    },

    // ── Screen action operations ────────────────────────────────────

    checkSendStatus: async (operationId) => {
      const mgr = requireManager();
      logger.info("operations.checkSendStatus.start", { operationId });
      const operation = await mgr.ops.send.get(operationId);
      if (!operation) {
        logger.info("operations.checkSendStatus.notFound", { operationId });
        return { state: "not_found" };
      }
      if (operation.state === "pending") {
        logger.info("operations.checkSendStatus.refresh", { operationId });
        await mgr.ops.send.refresh(operationId);
        const updated = await mgr.ops.send.get(operationId);
        logger.info("operations.checkSendStatus.done", {
          operationId,
          from: operation.state,
          to: updated?.state ?? operation.state,
        });
        return { state: updated?.state ?? operation.state };
      }
      logger.info("operations.checkSendStatus.done", {
        operationId,
        state: operation.state,
      });
      return { state: operation.state };
    },

    isMintTrusted: async (mintUrl) => {
      const mgr = requireManager();
      const trusted = await mgr.mint.isTrustedMint(mintUrl);
      logger.info("operations.isMintTrusted.result", {
        ...mintUrlFields(mintUrl),
        trusted,
      });
      return trusted;
    },

    quoteMelt: async ({ mintUrl, meltTarget, amount, unit: _unit }) => {
      const mgr = requireManager();
      const unit = _unit || "sat";

      // Onchain targets keep their at-execution fee picker (NUT-30
      // fee_options) — quote-first covers bolt11/lnurl/bolt12 only.
      const onchainAddress = extractOnchainAddress(meltTarget);
      if (onchainAddress) {
        logger.warn("operations.quoteMelt.onchainUnsupported", {
          ...mintUrlFields(mintUrl),
        });
        throw new Error("Onchain melts are quoted at execution time");
      }

      const bolt12Offer = extractBolt12Offer(meltTarget);
      if (bolt12Offer) {
        const quote = await mgr.quotes.melt.create({
          mintUrl,
          method: "bolt12",
          methodData: {
            offer: bolt12Offer,
            amountSats: toSatDenominated(unit, amount),
          },
          unit,
        });
        precreatedMeltQuotes.set(quote.quoteId, { quote });
        logger.info("operations.quoteMelt.bolt12.created", {
          ...mintUrlFields(mintUrl),
          quoteId: quote.quoteId,
          unit,
        });
        return {
          quoteId: quote.quoteId,
          quoteAmount: requireAmount(quote.amount),
          feeReserve: requireAmount(quote.fee_reserve),
          expiresAt: quote.expiry,
          unit: quote.unit ?? unit,
          method: "bolt12" as const,
          mintUrl,
          meltTarget,
          flowAmount: amount,
        };
      }

      const targetKind = isLightningInvoiceBolt11(meltTarget)
        ? "bolt11"
        : "lnurl";
      const bolt11 =
        targetKind === "bolt11"
          ? meltTarget
          : await requestInvoiceFromLnurl(
              meltTarget,
              toSatDenominated(unit, amount),
              { timeoutMs: config.lightningTimeoutMs },
              config.getLnurlPayExtras,
            );
      const quote = await mgr.quotes.melt.create({
        mintUrl,
        method: "bolt11",
        methodData: { invoice: bolt11 },
        unit,
      });
      precreatedMeltQuotes.set(quote.quoteId, { quote, bolt11 });
      logger.info("operations.quoteMelt.bolt11.created", {
        ...mintUrlFields(mintUrl),
        quoteId: quote.quoteId,
        source: targetKind,
        unit,
      });
      return {
        quoteId: quote.quoteId,
        quoteAmount: requireAmount(quote.amount),
        feeReserve: requireAmount(quote.fee_reserve),
        expiresAt: quote.expiry,
        unit: quote.unit ?? unit,
        method: "bolt11" as const,
        mintUrl,
        meltTarget,
        flowAmount: amount,
      };
    },

    executeMelt: async ({ mintUrl, meltTarget, amount, unit: _unit, quoteId }) => {
      const mgr = requireManager();
      const unit = _unit || "sat";

      // Onchain targets (bare address or bitcoin:/BIP-321 URI) take the
      // onchain melt path; everything else is Lightning (bolt11 or lnurl).
      const onchainAddress = extractOnchainAddress(meltTarget);
      if (onchainAddress) {
        return executeOnchainMelt(mgr, {
          mintUrl,
          address: onchainAddress,
          amount,
          amountSats: toSatDenominated(unit, amount),
          unit,
          selectFeeIndex: config.selectOnchainFeeIndex,
          mockFail: mockFailEnabled("melt"),
        });
      }

      // BTC-05 quote-first: a quote pre-created for the preview is executed
      // as-is — the user approved its fee. Consumed on use; when absent
      // (quote creation failed at preview, or a legacy caller) a fresh quote
      // is created below as before.
      const precreated = quoteId
        ? precreatedMeltQuotes.get(quoteId)
        : undefined;
      if (quoteId) {
        precreatedMeltQuotes.delete(quoteId);
      }

      // BOLT-12 offer (`lno1…` or bitcoin:?lno=) — quote-first via coco's
      // MeltBolt12Handler. Single fee_reserve (like bolt11), so no fee picker.
      // `amountSats` is always supplied: required for an amountless offer, and a
      // fixed offer's amount is validated by the mint against it.
      const bolt12Offer = extractBolt12Offer(meltTarget);
      if (bolt12Offer) {
        logger.info("operations.executeMelt.bolt12.start", {
          ...mintUrlFields(mintUrl),
          amount,
          unit,
          offerLength: bolt12Offer.length,
          precreated: !!precreated,
        });
        const stashedBolt12 = precreated?.quote;
        const quote =
          stashedBolt12 && stashedBolt12.method === "bolt12"
            ? stashedBolt12
            : await mgr.quotes.melt.create({
                mintUrl,
                method: "bolt12",
                methodData: {
                  offer: bolt12Offer,
                  amountSats: toSatDenominated(unit, amount),
                },
                unit,
              });
        logger.info("operations.executeMelt.bolt12.quoteCreated", {
          ...mintUrlFields(mintUrl),
          quoteId: quote.quoteId,
          unit,
          precreated: !!precreated,
        });
        const operation = await mgr.ops.melt.prepare({ quote });
        const result = await executeMeltWithRescue(mgr, operation, {
          mockFail: mockFailEnabled("melt"),
          logPrefix: "executeMeltBolt12",
        });
        return buildMeltEntry(result, unit, { meltTarget, method: "bolt12" });
      }

      const targetKind = isLightningInvoiceBolt11(meltTarget)
        ? "bolt11"
        : "lnurl";
      logger.info("operations.executeMelt.start", {
        ...mintUrlFields(mintUrl),
        amount,
        unit,
        targetKind,
        targetLength: meltTarget.length,
        precreated: !!precreated,
      });

      const bolt11 =
        precreated?.bolt11 ??
        (targetKind === "bolt11"
          ? meltTarget
          : await requestInvoiceFromLnurl(
              meltTarget,
              toSatDenominated(unit, amount),
              { timeoutMs: config.lightningTimeoutMs },
              config.getLnurlPayExtras,
            ));
      logger.info("operations.executeMelt.invoiceReady", {
        ...mintUrlFields(mintUrl),
        amount,
        source: targetKind,
        invoiceLength: bolt11.length,
        precreated: !!precreated,
      });

      // v2 quote-first: canonical melt quote row, then the durable operation.
      const stashedBolt11 = precreated?.quote;
      const quote =
        stashedBolt11 && stashedBolt11.method === "bolt11"
          ? stashedBolt11
          : await mgr.quotes.melt.create({
              mintUrl,
              method: "bolt11",
              methodData: { invoice: bolt11 },
              unit,
            });
      logger.info("operations.executeMelt.quoteCreated", {
        ...mintUrlFields(mintUrl),
        quoteId: quote.quoteId,
        unit,
        precreated: !!precreated,
      });
      const operation = await mgr.ops.melt.prepare({ quote });
      logger.info("operations.executeMelt.execute", {
        operationId: operation.id,
        quoteId: operation.quoteId,
      });
      const result = await executeMeltWithRescue(mgr, operation, {
        mockFail: mockFailEnabled("melt"),
        logPrefix: "executeMelt",
      });
      return buildMeltEntry(result, unit, { meltTarget });
    },

    rollbackMelt: async (operationId) => {
      const mgr = requireManager();
      logger.info("operations.rollbackMelt.start", { operationId });
      await mgr.ops.melt.cancel(operationId, "User cancelled");
      logger.info("operations.rollbackMelt.done", { operationId });
    },

    buildMintReviewInfo: async (mintUrl, item): Promise<MintReviewInfo> => {
      const mgr = requireManager();
      const t0 = performance.now();
      logger.info("operations.buildMintReviewInfo.start", {
        ...mintUrlFields(mintUrl),
        hasItem: !!item,
      });
      // Same injected NUT-06 reader as the mint list (the wallet's 24h SWR
      // cache + per-mint deadline) so a warm cache opens the screen without a
      // mint round-trip; the raw manager call is the fallback.
      const readMintInfo = config.fetchMintInfo
        ? (url: string) => config.fetchMintInfo!(url).then((info) => info ?? undefined)
        : (url: string) => mgr.mint.getMintInfo(url);
      const [mintInfo, balancesByMint, isTrusted] = await Promise.all([
        readMintInfo(mintUrl).catch((e) => {
          logger.warn("operations.buildMintReviewInfo.getMintInfo.failed", {
            ...mintUrlFields(mintUrl),
            error: errField(e),
          });
          return undefined;
        }),
        mgr.wallet.balances.byMint({ mintUrls: [mintUrl] }),
        mgr.mint.isTrustedMint(mintUrl),
      ]);

      const preferredMintUrl = config.getPreferredMintUrl?.();
      const enrichment = config.enrichMintReviewInfo?.(mintUrl) ?? {};
      logger.info("operations.buildMintReviewInfo.base.resolved", {
        ...mintUrlFields(mintUrl),
        hasMintInfo: !!mintInfo,
        isTrusted,
        hasPreferredMint: !!preferredMintUrl,
        enrichmentKeys: Object.keys(enrichment).length,
      });

      // The Select Mint row already carries fresh catalog data from
      // `fetchMintCatalog`; prefer it over `enrichMintReviewInfo`'s cache
      // read so audit/score travel with the navigation rather than relying
      // on a separately-warmed Zustand store.
      const rowCatalog: Partial<MintReviewInfo> = {};
      if (item) {
        if (item.kymScore !== undefined) rowCatalog.kymScore = item.kymScore;
        if (item.reviewCount !== undefined)
          rowCatalog.reviewCount = item.reviewCount;
        if (item.auditScore !== undefined)
          rowCatalog.auditScore = item.auditScore;
        if (item.auditState !== undefined)
          rowCatalog.auditState = item.auditState;
        if (item.contactFollowers !== undefined)
          rowCatalog.contactFollowers = item.contactFollowers;
        if (item.contactReputation !== undefined)
          rowCatalog.contactReputation = item.contactReputation;
      }

      // The selector row carries list-level aggregates from `fetchMintCatalog`
      // (kym/review counts, follower/reputation numbers) — NOT the full
      // recommendation list or the operator's kind-0 profile object. When the
      // specific aggregate a fetch would fill is already present we skip that
      // round-trip so the screen opens from context instead of blocking
      // navigation; the reviews screen fetches its own full list separately.
      //
      // Gate each skip on the EXACT field it backfills, and require ALL of a
      // group's fields — a partial row (e.g. a kym score without a review count,
      // or followers without reputation) must still fetch to fill the hole.
      const itemHasReviewAggregate = item?.reviewCount !== undefined;
      const itemHasContactProfile =
        item?.contactFollowers !== undefined &&
        item?.contactReputation !== undefined;

      const contactPubkey = extractMintNostrContactPubkey(mintInfo);
      const [contactProfile, reviews] = await Promise.all([
        contactPubkey &&
        config.resolveMintContactProfile &&
        !itemHasContactProfile
          ? config
              .resolveMintContactProfile(contactPubkey, mintUrl)
              .catch((e) => {
                logger.warn(
                  "operations.buildMintReviewInfo.contactProfile.failed",
                  {
                    ...mintUrlFields(mintUrl),
                    pubkey: contactPubkey,
                    error: errField(e),
                  },
                );
                return undefined;
              })
          : Promise.resolve(undefined),
        config.fetchMintReviews && !itemHasReviewAggregate
          ? config.fetchMintReviews(mintUrl).catch((e) => {
              logger.warn("operations.buildMintReviewInfo.reviews.failed", {
                ...mintUrlFields(mintUrl),
                error: errField(e),
              });
              return undefined;
            })
          : Promise.resolve(undefined),
      ]);

      const asyncEnrichment: Partial<MintReviewInfo> = {};
      if (contactProfile) {
        asyncEnrichment.contactProfile = contactProfile;
        if (typeof contactProfile.followers === "number") {
          asyncEnrichment.contactFollowers = contactProfile.followers;
        }
        if (typeof contactProfile.score === "number") {
          asyncEnrichment.contactReputation = Math.round(contactProfile.score);
        }
      }
      if (reviews) {
        asyncEnrichment.reviews = reviews;
        // Prefer the server's authoritative full-set count; fall back to the
        // returned page length only when the summary omitted it.
        asyncEnrichment.reviewCount =
          reviews.reviewCount ?? reviews.recommendations.length;
        if (typeof reviews.score === "number") {
          asyncEnrichment.kymScore = reviews.score;
        }
      }

      const result: MintReviewInfo = {
        mintUrl,
        displayName: mintInfo?.name ?? item?.displayName ?? mintUrl,
        iconUrl: mintInfo?.icon_url ?? item?.iconUrl,
        description: mintInfo?.description,
        longDescription: mintInfo?.description_long,
        motd: mintInfo?.motd,
        contact: mintInfo?.contact,
        nuts: mintInfo?.nuts
          ? Object.keys(mintInfo.nuts).map(Number)
          : undefined,
        balance: amountToNumber(
          balancesByMint[mintUrl]?.total ?? item?.balance ?? 0,
        ),
        unit: item?.unit ?? "sat",
        isPreferred: item?.isPreferred ?? mintUrl === preferredMintUrl,
        isTrusted,
        ...enrichment,
        ...rowCatalog,
        ...asyncEnrichment,
      };

      // No success rate is derived here from the ops-based `auditScore`: the
      // app works one out from the audit counts it holds, and an unknown rate
      // stays unknown so the screen shows a placeholder, not a made-up number.
      logger.info("operations.buildMintReviewInfo.done", {
        ...mintUrlFields(mintUrl),
        balance: result.balance,
        isTrusted: result.isTrusted,
        hasContactProfile: !!contactProfile,
        reviewCount: result.reviewCount ?? 0,
        durationMs: Math.round(performance.now() - t0),
      });

      return result;
    },

    executePaymentRequest: async ({
      mintUrl,
      paymentRequest,
      amount,
      unit,
      isCurrent,
    }) => {
      const mgr = requireManager();
      logger.info("operations.executePaymentRequest.start", {
        ...mintUrlFields(mintUrl),
        amount,
        unit,
        paymentRequestLength: paymentRequest.length,
      });

      const info = defaultDetectors.getPaymentRequestInfo(paymentRequest);
      if (!info) {
        logger.warn("operations.executePaymentRequest.parseFailed", {
          paymentRequestLength: paymentRequest.length,
        });
        throw new AuthoredError("Invalid payment request");
      }
      logger.info("operations.executePaymentRequest.parseDone", {
        ...mintUrlFields(mintUrl),
        requestedAmount: info.amount ?? null,
        transportCount: info.transports?.length ?? 0,
      });

      // Only a Nostr transport that means NIP-17 is one this wallet can use.
      const nostrTransport = nip17Transport(info)?.transport;
      const httpTransport = info.transports?.find((t) => t.type === "post");
      if (
        !nostrTransport &&
        !httpTransport &&
        info.transports?.some((t) => t.type === "nostr")
      ) {
        logger.warn("operations.executePaymentRequest.nostr.notNip17");
        throw new AuthoredError(NOSTR_TRANSPORT_UNSUPPORTED);
      }

      // The machine enforces request-unit === active unit at scan time
      // (BTC-04); assert it again at the money seam so a future caller that
      // bypasses the machine can't stamp the payload with a unit the
      // prepared proofs aren't denominated in.
      const requestUnit = (info.unit ?? "sat").trim().toLowerCase();
      if (requestUnit !== unit.trim().toLowerCase()) {
        logger.warn("operations.executePaymentRequest.unitMismatch", {
          ...mintUrlFields(mintUrl),
          requestUnit,
          unit,
        });
        throw new AuthoredError(
          `Payment request unit (${requestUnit}) does not match the wallet unit (${unit})`,
        );
      }

      await assertPaymentRequestFeesSupported(mgr, mintUrl, unit);
      await assertSupportedMethodsHonoured(mgr, info, mintUrl, unit, amount);

      // One token per request: an earlier send that is still out answers it,
      // and nothing new is made (`PaymentRequestAlreadySentError`).
      const claim = await claimRequestSend(mgr, paymentRequest);
      // Asked after the last wait before ecash is reserved.
      const assertStillCurrent = (): void => {
        if (isCurrent && !isCurrent()) {
          logger.info("operations.executePaymentRequest.superseded");
          throw new PaymentSupersededError();
        }
      };
      try {
        let operationId: string;
        let handOver: Extract<
          Awaited<ReturnType<Manager["paymentRequests"]["execute"]>>,
          { type: "inband" }
        > | null = null;

        if (nostrTransport && !httpTransport) {
          // Sovran creates plain permanent P2PK requests. Reject conditions we
          // cannot preserve rather than silently stripping their tags.
          const nut10 = info.lockP2pkPubkey
            ? decodePaymentRequest(sdkPaymentRequest(paymentRequest)).nut10
            : undefined;
          const lock =
            nut10?.kind === "P2PK" && !nut10.tags?.length
              ? normalizeP2pkLock(nut10.data)
              : null;
          if ((info.hasSpendingCondition || info.lockP2pkPubkey) && !lock) {
            throw new AuthoredError(
              "This request requires locked ecash with unsupported spending conditions.",
            );
          }
          logger.info("operations.executePaymentRequest.transport", {
            transport: "nostr",
          });
          // Nostr transport: use ops.send directly since PaymentRequestsApi doesn't support Nostr
          const sendNostrDM = config.sendNostrDM;
          if (!sendNostrDM) {
            logger.warn("operations.executePaymentRequest.nostrDM.unconfigured");
            throw new Error(
              "sendNostrDM operation is required for Nostr payment requests",
            );
          }

          // Use ONLY the machine-validated amount (seeded from the request
          // when valid, otherwise typed by the user). Re-reading the raw
          // request amount here would let an invalid/crafted `info.amount`
          // silently override the amount the user approved (BTC-04).
          if (!amount || amount <= 0) {
            logger.warn("operations.executePaymentRequest.nostr.missingAmount");
            throw new AuthoredError("Amount is required for Nostr payment requests");
          }

          // The two refusals Coco's payment-request API makes for the HTTP
          // transport, made here because this branch does not go through it. The
          // machine checks both earlier; a caller that bypasses it must not pay
          // from a mint the request does not list, or an amount it did not ask
          // for. Checked, never substituted: the amount paid is still the one
          // the user approved.
          if (
            !info.mintsPreferred &&
            info.mints.length > 0 &&
            !info.mints.some(
              (accepted) => normalizeMintUrl(accepted) === normalizeMintUrl(mintUrl),
            )
          ) {
            logger.warn("operations.executePaymentRequest.nostr.mintNotAccepted", {
              ...mintUrlFields(mintUrl),
              acceptedCount: info.mints.length,
            });
            throw new AuthoredError("This payment request does not accept that mint");
          }
          // Only a request amount that is itself valid is binding. One that is
          // not a whole positive number was turned down by the machine, which
          // had the person type the amount instead (BTC-04).
          if (
            info.amount !== undefined &&
            Number.isSafeInteger(info.amount) &&
            info.amount > 0 &&
            info.amount !== amount
          ) {
            logger.warn("operations.executePaymentRequest.nostr.amountMismatch", {
              requestedAmount: info.amount,
              amount,
            });
            throw new AuthoredError(
              `The payment request asks for ${info.amount}, not ${amount}`,
            );
          }

          assertStillCurrent();
          const prepared = await mgr.ops.send.prepare({
            mintUrl,
            amount,
            unit,
            ...(lock
              ? { target: { type: "p2pk" as const, pubkey: lock.pubkey } }
              : {}),
          });
          logger.info("operations.executePaymentRequest.nostr.prepared", {
            operationId: prepared.id,
            ...mintUrlFields(mintUrl),
            amount,
            needsSwap: !!prepared.needsSwap,
          });
          await bindOrCancel(mgr, claim, prepared.id);
          await cancelIfSuperseded(mgr, isCurrent, prepared.id);
          // Nothing has been delivered yet, so a send that cannot be executed
          // is cancelled like every other send; delivery has its own rollback
          // below.
          const { operation, token } = await executeSendWithRescue(mgr, prepared, {
            logPrefix: "executePaymentRequest.nostr",
          });
          operationId = operation.id;
          logger.info("operations.executePaymentRequest.nostr.tokenCreated", {
            operationId,
            state: operation.state,
            proofCount: token.proofs.length,
          });

          const payload = requestPayloadFor(info, mintUrl, unit, token);
          try {
            if (mockFailEnabled("paymentRequest")) {
              throw new Error("Mock delivery failure (dev)");
            }
            await sendNostrDM({
              nprofile: nostrTransport.target,
              message: JSON.stringify(payload),
            });
            logger.info("operations.executePaymentRequest.nostr.sent", {
              operationId,
            });
          } catch (deliveryErr) {
            logger.warn("operations.executePaymentRequest.nostr.deliveryFailed", {
              operationId,
              error: errField(deliveryErr),
            });
            const rollbackResult = await attemptRollback(mgr, operationId);
            if (rollbackResult) {
              const errorMessage =
                deliveryErr instanceof Error
                  ? deliveryErr.message
                  : "Nostr delivery failed";
              return buildRolledBackResult(
                operationId,
                mintUrl,
                amount,
                unit,
                paymentRequest,
                "nostr",
                errorMessage,
              );
            }
            throw new PaymentRequestUndeliveredError(operationId, deliveryErr);
          }
        } else {
          logger.info("operations.executePaymentRequest.transport", {
            transport: "http",
          });
          // HTTP / transport-less payment request: use the paymentRequests API
          const parsed = await mgr.paymentRequests.parse(
            requestForCoco(paymentRequest, info),
          );
          logger.info("operations.executePaymentRequest.http.parsed", {
            ...mintUrlFields(mintUrl),
            amount,
            paymentRequestLength: paymentRequest.length,
          });
          assertStillCurrent();
          const transaction = await mgr.paymentRequests.prepare(parsed, {
            mintUrl,
            amount,
          });
          operationId = transaction.sendOperation.id;
          logger.info("operations.executePaymentRequest.http.prepared", {
            operationId,
            ...mintUrlFields(mintUrl),
            amount,
          });
          await bindOrCancel(mgr, claim, operationId);
          await cancelIfSuperseded(mgr, isCurrent, operationId);
          try {
            if (mockFailEnabled("paymentRequest")) {
              throw new Error("Mock delivery failure (dev)");
            }
            const executed = await mgr.paymentRequests.execute(transaction);
            logger.info("operations.executePaymentRequest.http.executed", {
              operationId,
            });
            if (!httpTransport && executed.type === "inband") {
              handOver = executed;
            }
          } catch (deliveryErr) {
            logger.warn("operations.executePaymentRequest.http.deliveryFailed", {
              operationId,
              error: errField(deliveryErr),
            });
            const rollbackResult = await attemptRollback(mgr, operationId);
            if (rollbackResult) {
              const errorMessage =
                deliveryErr instanceof Error
                  ? deliveryErr.message
                  : "HTTP delivery failed";
              return buildRolledBackResult(
                operationId,
                mintUrl,
                amount,
                unit,
                paymentRequest,
                "http",
                errorMessage,
              );
            }
            throw new PaymentRequestUndeliveredError(operationId, deliveryErr);
          }
        }

        // No transport at all: Coco created the token and sent it nowhere. It
        // is the payer's to hand over, so it goes back with the send instead of
        // being dropped behind a "delivered" payment. The ecash is out of the
        // balance by now, so a history read that fails must not hide the token.
        if (handOver) {
          const { operation, token } = handOver;
          logger.info("operations.executePaymentRequest.handOver", {
            operationId,
          });
          const entry = await sendEntryWithToken(
            mgr,
            operation,
            token,
            "executePaymentRequest",
          );
          return { ...entry, handOver: true };
        }

        // The payment is delivered by now. A history read that fails must not
        // turn it into a failure the person can retry; the fallback entry below
        // stands in for the row.
        const historyEntry = await findSendHistoryEntryByOperationId(
          mgr,
          operationId,
        ).catch((err: unknown) => {
          logger.warn("operations.executePaymentRequest.historyLookupFailed", {
            operationId,
            error: errField(err),
          });
          return null;
        });
        logger.info("operations.executePaymentRequest.historyLookup", {
          operationId,
          found: !!historyEntry,
        });
        const baseEntry: ParsedSendEntry = historyEntry
          ? // findSendHistoryEntryByOperationId only returns 'send' rows, so the
            // narrow is safe; the cast is a pragmatic alternative to re-running
            // the type guard inside parseHistoryEntryOnce's loose return.
            ((parseHistoryEntryOnce(historyEntry) as ParsedSendEntry | null) ??
            buildSyntheticPaymentRequestEntry(operationId, mintUrl, amount, unit))
          : buildSyntheticPaymentRequestEntry(operationId, mintUrl, amount, unit);
        // Enrich with transport metadata so the screen can show progress
        const enriched: ParsedSendEntry = {
          ...baseEntry,
          operationId: baseEntry.operationId ?? operationId,
          metadata: {
            ...(baseEntry.metadata ?? {}),
            paymentRequest,
            phase: "delivered",
            tokenCreated: "true",
            ...(nostrTransport
              ? { nostrSent: "true", transportType: "nostr" }
              : { transportType: "http" }),
          },
        };
        logger.info("operations.executePaymentRequest.done", {
          operationId,
          transport: nostrTransport ? "nostr" : "http",
        });
        return { historyEntry: JSON.stringify(enriched) };
      } finally {
        claim.release();
      }
    },

    // Legacy mesh tokens use an operation-bound history projection. A concurrent
    // receive from the same mint must never steal this token's annotation.
    executeAutoRedeem: async ({ tokenString, mintUrl }) => {
      const mgr = requireManager();
      if (
        normalizeMintUrl(getTokenMetadata(tokenString).mint) !==
        normalizeMintUrl(mintUrl)
      ) {
        throw new Error("Receive mint does not match queued token");
      }
      const prepared = await mgr.ops.receive.prepare({ token: tokenString });
      const received = await mgr.ops.receive.execute(prepared);
      const historyEntryId = operationHistoryId("receive", received.id);
      const history = await mgr.history
        .getHistoryEntryById(historyEntryId)
        .catch(() => null);
      return {
        historyEntryId,
        historyEntry: history ? JSON.stringify(history) : null,
      };
    },

    // Lightning Address → Nostr hex pubkey via NIP-05. Best-effort. The
    // machine fires this automatically once `ctx.meltTarget` is set; if the
    // wallet supplies its own override (e.g. Tor-routed fetch) this default
    // is replaced. See `recipient.ts` for the implementation and failure
    // semantics — every error path returns `null`.
    resolveRecipientPubkey: async (meltTarget, signal) => {
      return resolveRecipientPubkey(meltTarget, { signal });
    },
  };
}

// ---------------------------------------------------------------------------
// Payment-request fallback entry and receive history lookup
// ---------------------------------------------------------------------------

function buildSyntheticPaymentRequestEntry(
  operationId: string,
  mintUrl: string,
  amount: number,
  unit: string,
): Omit<SyntheticSendEntry, "token" | "metadata"> {
  const now = Date.now();
  return {
    id: operationId,
    type: "send",
    createdAt: now,
    mintUrl,
    unit,
    amount,
    operationId,
    state: "pending",
  };
}
