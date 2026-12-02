// ---------------------------------------------------------------------------
// Timeline context resolution + entry helpers
// ---------------------------------------------------------------------------
//
// Helpers moved verbatim from the old history/timeline.ts switch — every
// logging event keeps its name, fields, and firing conditions (log-doctor
// depends on the taxonomy). `createTimelineContext` resolves the raw build
// input into the TimelineContext the flow definitions read, including the
// flow-variant dispatch that used to be the switch's branching.

import { MintQuoteState } from "@cashu/cashu-ts";
import type { HistoryEntry } from "@cashu/coco-core";
import { decodeBolt11Invoice } from "../../bolt11";
import { defaultDetectors } from "../../detectors";
import { looksLikeBitcoinAddress, parsePaymentInput } from "../../parse";
import { getPaymentCopy } from "../../copy";
import type { OnchainConfirmationProgress } from "../../chain/onchain";
import { amountToNumber, type AmountValue } from "../../amount";
import { logger } from "../../logger";
import { describeSendLock, getPaymentRequest } from "../../annotations";
import { normalizeTimelineMintState, normalizeTimelineMeltState } from "../states";
import type {
  BuildTimelineInput,
  TimelineContext,
  TimelineFlowVariant,
  TimelineStepType,
} from "./types";

export const EXPIRED_STATE = "expired";
export const FAILED_STATE = "failed";

type EntryRecord = Record<string, unknown>;

function getBip321OnchainAddress(value: string): string | null {
  if (!value.trim().toLowerCase().startsWith("bitcoin:")) return null;

  try {
    const parsed = parsePaymentInput(value, defaultDetectors);
    return parsed.options.find((option) => option.kind === "onchainAddress")
        ?.value ?? null;
  } catch {
    logger.warn("history.timeline.bip321.parseFailed", {
      inputLength: value.length,
    });
    return null;
  }
}

export function getHistoryEntryOnchainMintAddress(
  entry: HistoryEntry | null | undefined,
): string | null {
  if (!entry || entry.type !== "mint") {
    return null;
  }

  const metadata = (entry as EntryRecord).metadata;
  const meta =
    metadata && typeof metadata === "object"
      ? (metadata as EntryRecord)
      : undefined;
  const metadataAddress = meta?.onchainAddress;
  if (meta?.method === "onchain" && typeof metadataAddress === "string") {
    const address = metadataAddress.trim();
    if (address) {
      return address;
    }
  }

  const paymentRequest = (entry as EntryRecord).paymentRequest;
  if (typeof paymentRequest !== "string") {
    return null;
  }
  const address = paymentRequest.trim();
  const bip321Address = getBip321OnchainAddress(address);
  if (bip321Address) {
    return bip321Address;
  }
  return looksLikeBitcoinAddress(address) ? address : null;
}

/** The recipient bitcoin address of an onchain MELT (send) history entry, or
 *  null. Fresh/synthetic entries carry it in `metadata` (method 'onchain' +
 *  onchainAddress/meltTarget); persisted coco melt rows carry no metadata, so
 *  callers pass `onchainConfirmationProgress` to signal onchain-ness instead. */
export function getHistoryEntryOnchainMeltAddress(
  entry: HistoryEntry | null | undefined,
): string | null {
  if (!entry || entry.type !== "melt") return null;
  const metadata = (entry as EntryRecord).metadata;
  const meta =
    metadata && typeof metadata === "object"
      ? (metadata as EntryRecord)
      : undefined;
  if (meta?.method !== "onchain") return null;
  const target = meta.onchainAddress ?? meta.meltTarget ?? meta.destination;
  const address = typeof target === "string" ? target.trim() : "";
  return address || null;
}

export function getOnchainConfirmationInfo(
  progress: OnchainConfirmationProgress,
): string {
  if (progress.hasUnconfirmedPayment && progress.currentConfirmations == null) {
    return getPaymentCopy("timeline.onchain.waitingFirstConfirmation");
  }

  if (progress.currentConfirmations == null) {
    return getPaymentCopy("timeline.onchain.paymentConfirmed");
  }

  return getPaymentCopy("timeline.onchain.confirmations", {
    current: progress.currentConfirmations,
    required: progress.requiredConfirmations,
  });
}

export function onchainPaidStepType(
  progress: OnchainConfirmationProgress | null | undefined,
): TimelineStepType {
  // Once the first confirmation lands the payment has effectively been
  // received, so promote the step from 'next-pending' to 'current'. That lets
  // the connector line from "Waiting for payment" fill into "Payment received"
  // even though issuance is still pending the remaining confirmations.
  return progress?.currentConfirmations != null && progress.currentConfirmations >= 1
      ? "current"
      : "next-pending";
}

/** When each invoice stops being payable, by invoice. The list asks about every
 *  unpaid mint on every filter pass; the answer for one invoice never changes. */
const invoiceExpiresAt = new Map<string, number>();
const INVOICE_EXPIRY_CACHE_MAX = 500;

export function mintHistoryEntryExpired(
  historyEntry: Extract<HistoryEntry, { type: "mint" }>,
  currentTimeMs?: number,
): boolean {
  if (!historyEntry.paymentRequest) {
    return false;
  }

  let expiresAt = invoiceExpiresAt.get(historyEntry.paymentRequest);
  if (expiresAt === undefined) {
    const decoded = decodeBolt11Invoice(historyEntry.paymentRequest);
    if (!decoded) {
      logger.warn("history.timeline.mintExpired.decodeFailed", {
        paymentRequestLength: historyEntry.paymentRequest.length,
      });
      return false;
    }
    const expirySec = decoded.expirySec ?? 3600;
    const timestampSec = decoded.timestampSec ?? 0;
    expiresAt = (timestampSec + expirySec) * 1000;
    if (invoiceExpiresAt.size >= INVOICE_EXPIRY_CACHE_MAX) {
      invoiceExpiresAt.clear();
    }
    invoiceExpiresAt.set(historyEntry.paymentRequest, expiresAt);
  }

  return (currentTimeMs ?? Date.now()) > expiresAt;
}

type MintTimelineState = MintQuoteState | typeof FAILED_STATE | string;

export function getMintTimelineState(
  historyEntry: HistoryEntry,
): MintTimelineState {
  if (historyEntry.type !== "mint") return String(historyEntry.state);
  const remoteState =
    "remoteState" in historyEntry ? historyEntry.remoteState : undefined;
  // A failed mint crosses the list boundary as UNPAID with its real verdict
  // beside it (history/normalize.ts); the verdict is what the timeline draws.
  const operationState = (historyEntry as { operationState?: unknown })
    .operationState;
  const rawState =
    operationState === "failed" ? "failed" : String(historyEntry.state);
  // Aliasing + remoteState precedence live in history/states.ts (one owner).
  return normalizeTimelineMintState(rawState, remoteState);
}

/** Resolve the raw build input into the context the flow definitions read.
 *  Helper evaluation order (mint state → onchain address) matches the old
 *  switch so the debug-log sequence is unchanged. */
export function createTimelineContext(input: BuildTimelineInput): TimelineContext {
  const entry = input.historyEntry;
  // Read once, here: the flow, the outcome rows and the boundary all have to
  // agree about when this unlocks, and a second read at a different `now`
  // would let them disagree mid-render.
  const lock =
    entry.type === "send"
      ? describeSendLock(entry as Parameters<typeof describeSendLock>[0], {
          now: input.currentTime,
          ...(input.ourPubkeys ? { ourPubkeys: input.ourPubkeys } : {}),
        })
      : null;
  const state = String((entry as EntryRecord).state ?? "");

  // A request we paid, reopened later, has none of the live screen's flags.
  // The record written when it was handed over survives, and it is only
  // written once the transport took the token: so it proves both steps.
  const paidRequest =
    entry.type === "send" &&
    getPaymentRequest(entry as Parameters<typeof getPaymentRequest>[0])?.role ===
      "payer"
      ? getPaymentRequest(entry as Parameters<typeof getPaymentRequest>[0])
      : null;
  const tokenCreated = input.tokenCreated ?? (paidRequest ? true : undefined);
  const nostrSent = input.nostrSent ?? (paidRequest ? true : undefined);
  const entryMeta = (entry as { metadata?: Record<string, unknown> }).metadata;
  const requestTransport =
    paidRequest?.transport ??
    (typeof entryMeta?.transportType === "string"
      ? entryMeta.transportType
      : null);
  const updatedAt = (entry as { updatedAt?: unknown }).updatedAt;

  let variant: TimelineFlowVariant = "unknown";
  let mintState: string | null = null;
  let meltState: string | null = null;
  let prPendingFlag = false;

  switch (entry.type) {
    case "mint": {
      mintState = getMintTimelineState(entry);
      variant = getHistoryEntryOnchainMintAddress(entry)
        ? "onchain-mint"
        : "lightning-mint";
      break;
    }
    case "melt": {
      meltState = normalizeTimelineMeltState(state);
      // Onchain-ness is signalled by the entry metadata (fresh sends) or by the
      // caller passing a progress object (persisted rows on the send screen).
      variant =
        getHistoryEntryOnchainMeltAddress(entry) ||
        input.onchainConfirmationProgress
          ? "onchain-melt"
          : "lightning-melt";
      break;
    }
    case "send": {
      // A payment-request send keeps its own flow even when locked: its lock
      // shows in the conditions card, while its timeline is about delivery.
      variant =
        tokenCreated !== undefined || nostrSent
          ? "payment-request-send"
          : lock && lock.kind !== "unlocked"
            ? "locked-send"
            : "send";
      break;
    }
    case "receive": {
      // Incoming payment-request receive ("Fixed Amount → as Ecash"): detected
      // off the synthetic pending row's flag (paymentRequestPending) or a
      // claimed child receive's source.
      const meta = (entry as { metadata?: Record<string, string> }).metadata;
      prPendingFlag = meta?.paymentRequestPending === "1";
      variant =
        prPendingFlag || meta?.source === "payment-request"
          ? "payment-request-receive"
          : "receive";
      break;
    }
    default:
      variant = "unknown";
  }

  return {
    entry,
    state,
    createdAt: entry.createdAt,
    amount: amountToNumber((entry as EntryRecord).amount as AmountValue),
    meltQuote: input.meltQuote,
    currentTime: input.currentTime,
    tokenCreated,
    nostrSent,
    // Number(): timestamps reach here as plain numbers and as the app's
    // number-subclass wrapper alike.
    since:
      updatedAt != null && Number.isFinite(Number(updatedAt))
        ? Number(updatedAt)
        : null,
    requestTransport,
    preview: entryMeta?.phase === "preview",
    progress: input.onchainConfirmationProgress,
    onchainSettledInternally: input.onchainSettledInternally,
    variant,
    cancelling: !!input.cancelling,
    doneRowKeys:
      input.doneRowKeysFlow === undefined || input.doneRowKeysFlow === variant
        ? (input.doneRowKeys ?? [])
        : [],
    mintState,
    meltState,
    prPendingFlag,
    lock,
  };
}
