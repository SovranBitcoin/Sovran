// ---------------------------------------------------------------------------
// Default Screen Action Handlers — batteries-included implementations
//
// These handlers use operations for async work and notifications for UI
// feedback. Wallets get working screen actions out of the box — only
// truly app-specific actions (NFC writer, emoji picker) need overrides.
//
// Resolution order when a screen action fires:
//   1. Wallet-provided handler (app override)
//   2. Default handler (this file)
//   3. Built-in copy/share handler (CONTENT_EXTRACTORS in createManager)
// ---------------------------------------------------------------------------

import { getEncodedToken, getTokenMetadata } from "@cashu/cashu-ts";

import { AuthoredError, isMintOfflineError } from "../errors";
import { errField, logger, mintUrlFields } from "../logger";
import { meltMethodForTarget } from "../melt-target";
import type { P2pkLockSpec } from "../p2pk";
import type {
  AmountEntryDisplayMetadata,
  Destination,
  MachineOperations,
  MeltQuoteMethod,
  MintQuoteMethod,
  PaymentMachine,
} from "../machine/types";
import { cancellableSendsNow } from "../history/filters";
import { parseHistoryEntryOnce } from "../operations/historyEntry";
import { getPaymentCopy } from "../copy";
import { meltPayTarget } from "../machine/meltPayTarget";
import { withRollbackIntent } from "../operations/rollbackIntent";
import { getAvailableActions } from "./availability";
import { withPaymentRequestSendOutcome } from "./paymentRequestPhase";
import type { ScreenActionContext, ScreenActionHandlerMap } from "./types";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface NavigationCallbacks {
  scanQr?: (params: { unit: string; context: "receive" | "amount" }) => void;
  /** Nut Drop — the nearby-peer radar, shared by both payment hubs. */
  nutDrop?: (params: { unit: string }) => void;
  mintInfo?: (mintInfoEntry: string) => void;
  addMint?: () => void;
  goBack?: () => void;
}

export interface DefaultScreenActionHandlersConfig {
  getMachine: () => PaymentMachine | null;
  getOperations: () => Partial<MachineOperations> | undefined;
  getOffline?: () => boolean;
  notify: (event: string, ...args: unknown[]) => void;
  navigation: NavigationCallbacks;
}

/**
 * Starts a new ecash send when the last one finished (`sendComplete`). A
 * finished send is final for the machine: an amount or a mint changes
 * nothing on it, so neither can make its token again. The amount screen that
 * made it can still be mounted under the token screen, and an amount entered
 * there, or its mint list, is a new token the person asked for. The new send
 * keeps what the screen was opened with (the recipient, their mints, the
 * lock) and nothing of the finished payment (its amount, mint or token).
 * Anywhere else, and for any other kind of amount screen, it does nothing.
 */
export async function startNewEcashSendIfFinished(
  machine: PaymentMachine,
  destination: unknown,
): Promise<void> {
  if (destination !== "sendEcash" || machine.getStep() !== "sendComplete")
    return;
  const finished = machine.getContext();
  logger.info("screenAction.amountEntry.newSendAfterFinished", {
    allowedMintCount: finished.supportedMintUrls?.length ?? 0,
    locked: !!finished.p2pkLock,
  });
  await machine.startSendEcash({
    reset: true,
    ...(finished.meltTarget ? { meltTarget: finished.meltTarget } : {}),
    ...(finished.meltTarget && finished.meltTargetIsNpcFallback
      ? { meltTargetIsNpcFallback: true }
      : {}),
    ...(finished.recipientPubkey
      ? { recipientPubkey: finished.recipientPubkey }
      : {}),
    ...(finished.recipientProfile
      ? { recipientProfile: finished.recipientProfile }
      : {}),
    ...(finished.p2pkLock ? { p2pkLock: finished.p2pkLock } : {}),
    ...(finished.supportedMintUrls?.length
      ? { allowedMints: finished.supportedMintUrls }
      : {}),
    ...(finished.entrySource ? { entrySource: finished.entrySource } : {}),
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type EntryLike = Record<string, unknown>;

function getString(
  entry: EntryLike | null | undefined,
  key: string,
): string | undefined {
  const v = entry?.[key];
  return typeof v === "string" ? v : undefined;
}

function getNumber(
  entry: EntryLike | null | undefined,
  key: string,
): number | undefined {
  const v = entry?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function getNullableNumber(
  entry: EntryLike | null | undefined,
  key: string,
): number | null {
  const v = entry?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function getNullableString(
  entry: EntryLike | null | undefined,
  key: string,
): string | null {
  const v = entry?.[key];
  return typeof v === "string" ? v : null;
}

function readEffectiveAmount(
  entry: EntryLike,
): { value: number; unit: string } | null {
  const raw = entry.effectiveAmount;
  if (typeof raw !== "object" || raw === null) return null;
  const value = (raw as EntryLike).value;
  const unit = (raw as EntryLike).unit;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return { value, unit: typeof unit === "string" ? unit : "sat" };
}

function readAmountEntryDisplay(entry: EntryLike): AmountEntryDisplayMetadata {
  const inputMode = entry.inputMode === "fiat" ? "fiat" : "unit";
  const effective = readEffectiveAmount(entry);
  return {
    inputMode,
    rawInput: getString(entry, "rawInput") ?? "",
    fiatCurrency: getNullableString(entry, "fiatCurrency"),
    fiatSymbol: getNullableString(entry, "fiatSymbol"),
    btcPrice: getNumber(entry, "btcPrice") ?? 0,
    displayFiat: getNullableNumber(entry, "displayFiat"),
    displayAmount: getNumber(entry, "displayAmount") ?? effective?.value ?? 0,
    unit: effective?.unit ?? getString(entry, "unit") ?? "sat",
    autoOptimized: entry.autoOptimized === true,
  };
}

function getMetadata(
  entry: EntryLike | null | undefined,
): EntryLike | undefined {
  const m = entry?.metadata;
  return typeof m === "object" && m !== null ? (m as EntryLike) : undefined;
}

function encodeToken(entry: EntryLike): string | null {
  const token = entry.token;
  if (token) {
    try {
      return getEncodedToken(token as Parameters<typeof getEncodedToken>[0]);
    } catch (e) {
      logger.warn("screenAction.encodeToken.failed", { error: errField(e) });
    }
  }
  // Fall back to the raw scanned/pasted token string captured at receive time
  // (mirrors getReceiveTokenString in createManager) — entries built by
  // buildReceiveHistoryEntry carry the token in metadata.rawToken, not entry.token.
  return getString(getMetadata(entry), "rawToken") ?? null;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createDefaultScreenActionHandlers(
  config: DefaultScreenActionHandlersConfig,
): ScreenActionHandlerMap {
  const { getMachine, getOperations, getOffline, notify, navigation } = config;
  const goBack = async () => {
    navigation.goBack?.();
  };

  return {
    // ── sendToken ────────────────────────────────────────────────────
    sendToken: {
      back: goBack,

      checkStatus: async (ctx: ScreenActionContext) => {
        const entry = ctx.entry as EntryLike;
        const operationId = getString(entry, "operationId");
        if (!operationId) return;

        const ops = getOperations();
        if (!ops?.checkSendStatus) return;

        logger.info("screenAction.sendToken.checkStatus.start", {
          operationId,
        });
        const result = await ops.checkSendStatus(operationId);
        logger.info("screenAction.sendToken.checkStatus.result", {
          operationId,
          state: result.state,
        });
        notify("onSendStatusChecked", {
          operationId,
          state: result.state,
          redeemed: result.state === "finalized",
        });
      },

      cancel: async (ctx: ScreenActionContext) => {
        const entry = ctx.entry as EntryLike;
        const operationId = getString(entry, "operationId");
        if (!operationId) return;

        const ops = getOperations();
        if (!ops?.rollbackSend) return;

        // Offline, only a prepared send can be taken back (`cancellableSendsNow`).
        if (
          cancellableSendsNow([entry], getOffline?.() === true).length === 0
        ) {
          logger.info("screenAction.sendToken.cancel.blockedOffline", {
            operationId,
            state: getString(entry, "state") ?? null,
          });
          notify("onSendCancelFailed", {
            operationId,
            message: "Cancel transaction is not possible while offline.",
            offline: true,
          });
          return;
        }

        logger.info("screenAction.sendToken.cancel.start", { operationId });
        try {
          // The person asked for this rollback: Coco's event for it is not a failure.
          const result = await withRollbackIntent(operationId, "user", () =>
            ops.rollbackSend!(operationId),
          );
          if (result.kind === "unknown") {
            // Not found, unreadable, redeemed or already being taken back:
            // the token may still be out, so it was not cancelled.
            logger.warn("screenAction.sendToken.cancel.unknown", {
              operationId,
              reason: result.reason,
            });
            notify("onSendCancelFailed", {
              operationId,
              message: `Send not taken back: ${result.reason}`,
            });
            return;
          }
          logger.info("screenAction.sendToken.cancel.done", {
            operationId,
            result: result.kind,
          });
          notify("onSendCancelled", { operationId });
        } catch (err) {
          const mintUnreachable = isMintOfflineError(err);
          logger.warn("screenAction.sendToken.cancel.failed", {
            operationId,
            mintUnreachable,
            error: errField(err),
          });
          notify("onSendCancelFailed", {
            operationId,
            message: err instanceof Error ? err.message : String(err),
            mintUnreachable,
          });
        }
      },
    },

    // ── receiveToken ─────────────────────────────────────────────────
    receiveToken: {
      back: goBack,

      redeem: async (ctx: ScreenActionContext) => {
        const entry = ctx.entry as EntryLike;
        const mintUrl = getString(entry, "mintUrl");
        const amount = getNumber(entry, "amount");
        const unit = getString(entry, "unit") ?? "sat";
        const id = getString(entry, "id") ?? "unknown";

        // Capture the original raw scanned/pasted/NFC/deeplink input from the
        // active flow context. encodeToken(entry) and entry.metadata.rawToken
        // are both re-encoded V4 forms that may differ byte-for-byte from
        // what the user actually entered, breaking the `processed === raw`
        // lookup in the wallet's scan history store. flowCtx.rawInput is the
        // canonical string that was originally recorded by addScan().
        const flowCtx = getMachine()?.getContext?.() as
          { rawInput?: string; source?: string } | undefined;
        const scannedRawInput = flowCtx?.rawInput;

        const tokenString = encodeToken(entry);
        if (!tokenString || !mintUrl) {
          logger.warn("screenAction.receiveToken.redeem.skipped", {
            id,
            hasMintUrl: !!mintUrl,
            hasToken: !!tokenString,
          });
          return;
        }

        logger.info("screenAction.receiveToken.redeem.start", {
          id,
          ...mintUrlFields(mintUrl),
          amount,
          unit,
          source: flowCtx?.source,
          tokenLength: tokenString.length,
        });

        // Validate unit — only sat is supported
        try {
          const decoded = getTokenMetadata(tokenString);
          if (decoded.unit && decoded.unit !== "sat") {
            logger.warn("screenAction.receiveToken.redeem.unsupportedUnit", {
              id,
              ...mintUrlFields(mintUrl),
              unit: decoded.unit,
            });
            notify("onUnsupportedTokenUnit", { unit: decoded.unit });
            return;
          }
        } catch (e) {
          logger.warn("screenAction.receiveToken.unitDecodeFailed", {
            id,
            error: errField(e),
          });
        }

        // Check mint trust
        const ops = getOperations();
        if (ops?.isMintTrusted) {
          const trusted = await ops.isMintTrusted(mintUrl);
          if (!trusted) {
            logger.info("screenAction.receiveToken.redeem.untrustedMint", {
              id,
              ...mintUrlFields(mintUrl),
              expectedNext: "review_mint_then_retry_redeem",
            });
            const machine = getMachine();
            if (machine) {
              await machine.reviewMint(mintUrl, tokenString);
            }
            return;
          }
        }

        // Dispatch processing notification
        logger.info("screenAction.receiveToken.redeem.processing", {
          ...mintUrlFields(mintUrl),
          amount,
          unit,
          id,
          expectedNext: "execute_receive",
        });
        notify("onReceiveProcessing", {
          id,
          mintUrl,
          amount: amount ?? 0,
          unit,
        });

        // Execute receive
        if (!ops?.executeReceive) {
          logger.warn("screenAction.receiveToken.redeem.noExecuteReceive", {
            id,
            ...mintUrlFields(mintUrl),
          });
          return;
        }

        try {
          const result = await ops.executeReceive({
            tokenString,
            mintUrl,
            amount: amount ?? 0,
            onPrepared: (operationId) =>
              void notify("onReceivePrepared", { id, operationId }),
          });

          const setEntry = (ctx as EntryLike).setEntry as
            ((e: EntryLike) => void) | undefined;
          if (result.status === "pending") {
            logger.info("screenAction.receiveToken.redeem.pending", {
              id,
              ...mintUrlFields(mintUrl),
              amount: amount ?? 0,
              unit,
              operationId: result.operationId,
              pendingReason: result.pendingReason,
              hadP2PKProofs: result.hadP2PKProofs,
              expectedNext: "wallet_core_recovery_finalizes_receive",
            });
            const pendingEntry = parseHistoryEntryOnce(result.historyEntry);
            if (setEntry && pendingEntry) {
              setEntry(pendingEntry as EntryLike);
            }
            notify("onReceivePending", {
              id,
              mintUrl,
              amount: amount ?? 0,
              unit,
              operationId: result.operationId,
              pendingReason: result.pendingReason,
              historyEntry: result.historyEntry,
              ...(result.message ? { message: result.message } : {}),
            });
            if (result.hadP2PKProofs != null) {
              notify("onP2PKReceiveCompleted", {
                transactionId: id,
                mintUrl,
                hadP2PKProofs: result.hadP2PKProofs,
              });
            }
            return;
          }

          logger.info("screenAction.receiveToken.redeem.success", {
            id,
            ...mintUrlFields(mintUrl),
            amount: amount ?? 0,
            unit,
            hadP2PKProofs: result.hadP2PKProofs,
            expectedNext: "receive_confirmed_notification",
          });

          // Update screen entry with real history entry
          logger.info(
            "screenAction.receiveToken.redeem.entryUpdate.eligibility",
            {
              hasSetEntry: !!setEntry,
              hasHistoryEntry: !!result.historyEntry,
            },
          );
          const realEntry = parseHistoryEntryOnce(result.historyEntry);
          if (setEntry && realEntry) {
            logger.info("screenAction.receiveToken.redeem.entryUpdate.apply", {
              id: realEntry.id,
              type: realEntry.type,
              amount: realEntry.amount,
            });
            setEntry(realEntry as EntryLike);

            // Link transaction for scan history. Prefer the original raw
            // input captured from flowCtx so the wallet's scan store can
            // match by `processed === raw`. Fall back to the entry's
            // metadata.rawToken (re-encoded form) only if flowCtx.rawInput
            // is missing (e.g. NPC/non-scan flows).
            if (ops.linkTransaction && realEntry.id) {
              const linkInput =
                scannedRawInput ??
                getString(getMetadata(entry), "rawToken") ??
                tokenString;
              ops.linkTransaction({
                scannedInput: linkInput,
                transactionId: realEntry.id,
              });
            }
          } else if (!setEntry || !result.historyEntry) {
            logger.warn(
              "screenAction.receiveToken.redeem.entryUpdate.skipped",
              {
                hasSetEntry: !!setEntry,
                hasHistoryEntry: !!result.historyEntry,
              },
            );
          }

          notify("onReceiveConfirmed", {
            id,
            mintUrl,
            amount: amount ?? 0,
            unit,
            historyEntry: result.historyEntry,
          });

          if (realEntry?.id) {
            notify("onTransactionCreated", {
              transactionId: realEntry.id,
              type: "receive",
              mintUrl,
              amount: amount ?? 0,
              unit,
              rawInput: scannedRawInput,
              source: flowCtx?.source,
            });
          }

          if (result.hadP2PKProofs != null) {
            notify("onP2PKReceiveCompleted", {
              transactionId: id,
              mintUrl,
              hadP2PKProofs: result.hadP2PKProofs,
            });
          }
        } catch (err) {
          logger.warn("screenAction.receiveToken.redeem.failed", {
            id,
            ...mintUrlFields(mintUrl),
            amount: amount ?? 0,
            unit,
            error: errField(err),
            expectedNext: "receive_failed_notification",
          });
          notify("onReceiveFailed", {
            id,
            mintUrl,
            amount: amount ?? 0,
            unit,
            message: err instanceof Error ? err.message : String(err),
          });
          throw err;
        }
      },
    },

    // ── mintQuote ────────────────────────────────────────────────────
    mintQuote: {
      back: goBack,
    },

    // ── meltQuote ────────────────────────────────────────────────────
    meltQuote: {
      back: goBack,

      pay: async (ctx: ScreenActionContext) => {
        logger.info("screenAction.meltQuote.pay");
        // Only the payment on this screen, whatever the machine is on.
        await getMachine()?.confirmMelt?.(
          meltPayTarget(ctx.entry as Record<string, unknown>),
          // What the button said: "Get new quote" never pays.
          { requote: ctx.requote === true },
        );
      },

      cancel: async (ctx: ScreenActionContext) => {
        const entry = ctx.entry as EntryLike;
        const operationId =
          getString(getMetadata(entry), "operationId") ??
          getString(entry, "operationId");
        const quoteId = getString(entry, "quoteId");

        if (!operationId && !quoteId) return;

        const ops = getOperations();
        if (!ops?.rollbackMelt) return;

        const rollbackId = operationId ?? quoteId!;
        // The screen goes only with its payment.
        const leave = () => {
          if (typeof ctx.onCancelled === "function") ctx.onCancelled();
        };
        logger.info("screenAction.meltQuote.cancel.start", {
          operationId: rollbackId,
        });

        try {
          await withRollbackIntent(rollbackId, "user", () =>
            ops.rollbackMelt!(rollbackId),
          );
          logger.info("screenAction.meltQuote.cancel.done", {
            operationId: rollbackId,
          });
          notify("onMeltCancelled", { operationId: rollbackId });
          leave();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Nothing left to cancel: the operation has already ended.
          if (
            /not found|No melt operation|in state '?(finalized|rolled_back|failed)/.test(msg)
          ) {
            logger.warn("screenAction.meltQuote.cancel.expected", {
              message: msg,
            });
            leave();
            return;
          }
          // coco refused: the payment is out, and its ecash is still held.
          const refused = /^Cannot (rollback|cancel)/.test(msg);
          notify("onMeltCancelFailed", {
            operationId: rollbackId,
            message: refused ? getPaymentCopy("melt.outcomeUnknown") : msg,
            authored: refused,
            mintUnreachable: isMintOfflineError(err),
          });
        }
      },
    },

    // ── paymentRequest ───────────────────────────────────────────────
    paymentRequest: {
      back: goBack,

      confirm: async (ctx: ScreenActionContext) => {
        const machine = getMachine();
        if (!machine?.confirmPaymentRequest) return;

        // Capture the entry before the async call for reference.
        const preEntry = ctx.entry as EntryLike;
        logger.info("screenAction.paymentRequest.confirm.start", {
          operationId:
            getString(getMetadata(preEntry), "operationId") ??
            getString(preEntry, "operationId") ??
            null,
        });

        const outcome = await machine.confirmPaymentRequest();

        // Nothing was sent (it failed before any ecash existed, or this tap
        // did not run the send): the entry stays a preview so Pay can retry.
        if (outcome.kind === "failed" || outcome.kind === "ignored") {
          logger.info("screenAction.paymentRequest.confirm.notSent", {
            kind: outcome.kind,
          });
          return;
        }

        // The machine moved on to the token screen: this preview is behind
        // it and has nothing to report.
        if (outcome.kind === "handOver") {
          logger.info("screenAction.paymentRequest.confirm.handOver");
          return;
        }

        // Delivered, rolled back, or (ecash out, neither delivered nor taken
        // back) undelivered, which offers no retry: a second Pay could pay
        // twice.
        logger.info("screenAction.paymentRequest.confirm.sent", {
          kind: outcome.kind,
          ...(outcome.kind === "undelivered"
            ? { operationId: outcome.operationId }
            : {}),
        });
        const setEntry = ctx.setEntry as ((e: EntryLike) => void) | undefined;
        setEntry?.(withPaymentRequestSendOutcome(preEntry, outcome));
      },

      cancel: goBack,
    },

    // ── receiveHub ───────────────────────────────────────────────────
    // The receive modal's root method chooser. Every option starts a FRESH
    // flow (reset / clean context) so state left behind by a backed-out
    // sub-flow can never leak into the next choice.
    receiveHub: {
      back: goBack,

      qrDisplay: async () => {
        const machine = getMachine();
        await machine?.showReceiveQr({ reset: true });
      },

      scanQr: async (ctx: ScreenActionContext) => {
        const entry = ctx.entry as EntryLike;
        const unit = getString(entry, "unit") ?? "sat";
        navigation.scanQr?.({ unit, context: "receive" });
      },

      fixedAmount: async () => {
        const machine = getMachine();
        await machine?.startReceiveLightning({ reset: true });
      },

      paste: async () => {
        const machine = getMachine();
        await machine?.scan?.(undefined, { reset: true });
      },

      // The SAME radar the send hub opens: one Nut Drop surface, reached from
      // either hub. It is pure navigation — the drop itself is redeemed by the
      // app's own mesh pipeline, not by this flow.
      nutDrop: async (ctx: ScreenActionContext) => {
        const entry = ctx.entry as EntryLike;
        const unit = getString(entry, "unit") ?? "sat";
        navigation.nutDrop?.({ unit });
      },
    },

    // ── receive ──────────────────────────────────────────────────────
    receive: {
      back: goBack,

      changeNpcMint: async () => {
        const machine = getMachine();
        await machine?.requestMintSelector({ scope: "npc" });
      },

      changeBolt12Mint: async () => {
        const machine = getMachine();
        await machine?.requestMintSelector({ scope: "bolt12" });
      },

      changeOnchainMint: async () => {
        const machine = getMachine();
        await machine?.requestMintSelector({ scope: "onchain" });
      },
    },

    // ── mintInfo ─────────────────────────────────────────────────────
    mintInfo: {
      back: goBack,

      trust: async (ctx: ScreenActionContext) => {
        const entry = ctx.entry as EntryLike;
        const mintUrl = getString(entry, "mintUrl");
        if (!mintUrl) return;

        const ops = getOperations();
        if (!ops?.trustMint) return;

        logger.info("screenAction.mintInfo.trust.start", {
          ...mintUrlFields(mintUrl),
        });
        await ops.trustMint(mintUrl);
        logger.info("screenAction.mintInfo.trust.done", {
          ...mintUrlFields(mintUrl),
        });
        notify("onMintTrustedFromScreen", {
          mintUrl,
          fromAccepter: entry.fromAccepter === true,
        });
      },
    },

    // ── mintSelector ─────────────────────────────────────────────────
    mintSelector: {
      back: goBack,

      select: async (ctx: ScreenActionContext) => {
        const machine = getMachine();
        const mintUrl = (ctx as EntryLike).mintUrl as string | undefined;
        const entry = ctx.entry as EntryLike;
        const scope =
          (entry.scope as import("../machine/types").MintSelectorScope) ??
          "selected";
        if (!mintUrl || !machine) return;
        logger.info("screenAction.mintSelector.select", {
          ...mintUrlFields(mintUrl),
          scope,
        });
        await machine.changeMint(mintUrl, { scope });
      },

      getInfo: async (ctx: ScreenActionContext) => {
        const mintUrl = (ctx as EntryLike).mintUrl as string | undefined;
        if (!mintUrl) return;

        // Opens at once, painted from the row the selector hands in. Only
        // `seed*` keys, as buildMintInfoHref writes them: the page's bridge
        // fetches NUT-06 info while `displayName` is unset, and audit comes
        // from the metadata cache, so nothing here waits on the network.
        const item = (ctx as EntryLike).item as
          import("../types").MintListItem | undefined;
        const infoEntry: EntryLike = {
          mintUrl,
          seedDisplayName: item?.displayName || undefined,
          seedIconUrl: item?.iconUrl || undefined,
          seedKymScore:
            typeof item?.kymScore === "number" ? item.kymScore : undefined,
          seedReviewCount:
            typeof item?.reviewCount === "number"
              ? item.reviewCount
              : undefined,
        };
        navigation.mintInfo?.(JSON.stringify(infoEntry));
      },

      addMint: async () => {
        navigation.addMint?.();
      },

      cancel: goBack,
    },

    // ── amountEntry ──────────────────────────────────────────────────
    amountEntry: {
      back: goBack,

      cancel: goBack,

      next: async (ctx: ScreenActionContext) => {
        const machine = getMachine();
        if (!machine) return;
        const entry = ctx.entry as EntryLike;
        const effectiveAmount = readEffectiveAmount(entry);
        const mintUrl =
          typeof entry.selectedMintUrl === "string"
            ? entry.selectedMintUrl
            : "";
        if (!effectiveAmount || effectiveAmount.value <= 0) return;
        const entryDestination = entry.destination as Destination | undefined;
        if (!entryDestination) return;

        // variantId may be provided by the Next variants menu (ecash /
        // lightning). When it matches the entry's destination category we just
        // pass it through; the only case that needs a real switch is picking
        // Lightning from a sendEcash flow that carries a meltTarget (the
        // "Send Money" DM path where both ecash and lightning are available).
        const variantId =
          typeof ctx.variantId === "string" ? ctx.variantId : undefined;
        const nextAvailability = getAvailableActions("amountEntry", entry).next;
        if (!nextAvailability.available) {
          logger.warn("screenAction.amountEntry.next.unavailable", {
            reason: nextAvailability.reason ?? null,
            variantId: variantId ?? null,
          });
          return;
        }
        if (variantId) {
          const variantAvailability = nextAvailability.variants?.find(
            (variant) => variant.id === variantId,
          );
          if (!variantAvailability || !variantAvailability.available) {
            logger.warn("screenAction.amountEntry.next.variantUnavailable", {
              variantId,
              reason: variantAvailability?.reason ?? null,
            });
            return;
          }
        }
        const meltTargetFromEntry =
          typeof entry.meltTarget === "string" ? entry.meltTarget : "";
        const meltTargetIsNpcFallback =
          !!meltTargetFromEntry && entry.meltTargetIsNpcFallback === true;
        // Identity fields are accepted from two sources, in priority order:
        //   1. Per-call `execute(params)` — the amount screen passes whatever
        //      it has locally resolved at the moment of submit (NIP-05 +
        //      kind-0 from its screen-level fallback). One-shot, no entry
        //      mutation, no reactive state churn.
        //   2. The entry itself — chat-launched flows seed it at flow start.
        const ctxRecipientPubkey =
          typeof (ctx as Record<string, unknown>).recipientPubkey === "string"
            ? ((ctx as Record<string, unknown>).recipientPubkey as string)
            : undefined;
        const recipientPubkey =
          ctxRecipientPubkey ?? getString(entry, "recipientPubkey");
        const ctxRecipientProfile =
          (ctx as Record<string, unknown>).recipientProfile &&
          typeof (ctx as Record<string, unknown>).recipientProfile === "object"
            ? ((ctx as Record<string, unknown>).recipientProfile as {
                displayName: string;
                avatarUrl: string | null;
                nip05: string | null;
              })
            : undefined;
        const entryRecipientProfile =
          entry.recipientProfile && typeof entry.recipientProfile === "object"
            ? (entry.recipientProfile as {
                displayName: string;
                avatarUrl: string | null;
                nip05: string | null;
              })
            : undefined;
        const recipientProfile = ctxRecipientProfile ?? entryRecipientProfile;
        // The lock is the amount screen's to change, so it arrives the same
        // per-call way the identity fields do. `undefined` means the screen
        // said nothing and the flow's own lock stands; `null` is the user
        // turning it off.
        const hasLockParam = "p2pkLock" in (ctx as Record<string, unknown>);
        const requestedLock = hasLockParam
          ? ((ctx as Record<string, unknown>).p2pkLock as
              P2pkLockSpec | null | undefined)
          : undefined;
        // A lock the flow was SEEDED with (a scanned wallet receive key, a Nut
        // Drop) is already on the machine context and is not the screen's to
        // restate. The screen stays silent about it, so "Lock Ecash" must read
        // the seeded terms here rather than reject the send for saying nothing.
        const seededLock = getString(entry, "p2pkLockPubkey");

        let destination: Destination = entryDestination;
        let mintQuoteMethod: MintQuoteMethod | undefined;
        let meltQuoteMethod: MeltQuoteMethod | undefined;
        let meltTarget: string | undefined;

        if (variantId === "lightning") {
          // A bolt12 offer is a Lightning-family target but melts via bolt12,
          // not bolt11 — preserve its method so we don't try to pay an `lno1…`
          // as a bolt11 invoice.
          const lnMeltMethod: MeltQuoteMethod =
            meltTargetFromEntry &&
            meltMethodForTarget(meltTargetFromEntry) === "bolt12"
              ? "bolt12"
              : "bolt11";
          if (
            entryDestination === "meltQuote" ||
            entryDestination === "mintQuote"
          ) {
            // Already on a lightning-backed flow — keep destination as-is.
            destination = entryDestination;
            if (entryDestination === "mintQuote") {
              mintQuoteMethod = "bolt11";
            } else {
              meltQuoteMethod = lnMeltMethod;
            }
          } else if (meltTargetFromEntry) {
            // Send-money path: switch sendEcash → meltQuote, seed meltTarget.
            destination = "meltQuote";
            meltQuoteMethod = lnMeltMethod;
            meltTarget = meltTargetFromEntry;
          } else {
            logger.warn(
              "screenAction.amountEntry.next.lightningWithoutMeltTarget",
            );
            return;
          }
        } else if (variantId === "ecash" || variantId === "locked-ecash") {
          if (variantId === "locked-ecash" && !requestedLock && !seededLock) {
            throw new AuthoredError(
              "Locked ecash requires spending conditions",
            );
          }
          if (entryDestination === "mintQuote") {
            // Receive "as Ecash": a single-use NUT-18 request. Route it through
            // the machine (createPaymentRequestReceive → paymentRequestReceived)
            // so its display screen is reached by a machine step handler — the
            // same reliable lane as Lightning/onchain receive. (Previously this
            // created the request inline and hopped to the screen via a
            // navigation callback, which silently no-op'd.)
            logger.info("screenAction.amountEntry.next.ecashReceive", {
              amount: effectiveAmount.value,
              unit: effectiveAmount.unit,
            });
            destination = "receivePaymentRequest";
          } else {
            // sendEcash / paymentRequest keep their destination; nothing to do.
            destination = entryDestination;
          }
        } else if (variantId === "onchain") {
          if (entryDestination === "mintQuote") {
            destination = "mintQuote";
            mintQuoteMethod = "onchain";
          } else if (meltTargetFromEntry) {
            // Onchain SEND: pay a scanned/pasted bitcoin address via the NUT-30
            // onchain melt (coco MeltOnchainHandler).
            destination = "meltQuote";
            meltQuoteMethod = "onchain";
            meltTarget = meltTargetFromEntry;
          } else {
            logger.warn("screenAction.amountEntry.next.onchainWithoutTarget");
            return;
          }
        }

        logger.info("screenAction.amountEntry.next.confirm", {
          amount: effectiveAmount.value,
          unit: effectiveAmount.unit,
          ...mintUrlFields(mintUrl || null),
          destination,
          variantId: variantId ?? null,
          meltTargetLength: meltTarget?.length ?? 0,
          recipientPubkeyPresent: !!recipientPubkey,
          recipientProfilePresent: !!recipientProfile,
          lockRequested: hasLockParam ? !!requestedLock : null,
        });
        // Only an ecash send can be locked. The Lightning and onchain variants
        // above have already reassigned `destination` to a melt, and a melt
        // pays an invoice — there is nothing to lock — so the lock is dropped
        // rather than carried into a flow that cannot honour it.
        const lockForDestination =
          destination === "sendEcash" ? requestedLock : null;
        if (hasLockParam && lockForDestination !== requestedLock) {
          logger.info("screenAction.amountEntry.next.lockDroppedForVariant", {
            destination,
            variantId: variantId ?? null,
          });
        }
        try {
          await startNewEcashSendIfFinished(machine, destination);
          await machine.enterAmount(effectiveAmount, mintUrl, {
            destination,
            ...(mintQuoteMethod ? { mintQuoteMethod } : {}),
            ...(meltQuoteMethod ? { meltQuoteMethod } : {}),
            meltTarget,
            ...(meltTarget && meltTargetIsNpcFallback
              ? { meltTargetIsNpcFallback: true }
              : {}),
            recipientPubkey,
            recipientProfile,
            ...(hasLockParam ? { p2pkLock: lockForDestination } : {}),
            amountEntryDisplay: readAmountEntryDisplay(entry),
          });
          logger.info("screenAction.amountEntry.next.resolved");
        } catch (err) {
          logger.warn("screenAction.amountEntry.next.threw", {
            error: errField(err),
          });
          throw err;
        }
      },

      paste: async (ctx: ScreenActionContext) => {
        const entry = ctx.entry as EntryLike;
        if (
          entry.destination !== "sendEcash" &&
          entry.destination !== "meltQuote"
        )
          return;
        const machine = getMachine();
        await machine?.scan?.();
      },

      scanQr: async (ctx: ScreenActionContext) => {
        const entry = ctx.entry as EntryLike;
        if (
          entry.destination !== "sendEcash" &&
          entry.destination !== "meltQuote"
        )
          return;
        const unit = getString(entry, "unit") ?? "sat";
        navigation.scanQr?.({ unit, context: "amount" });
      },
    },
  };
}
