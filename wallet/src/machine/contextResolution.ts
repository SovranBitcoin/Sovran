import {
  accountMintCandidates,
  buildMethodAwareMintCandidates,
  createAmountEntryMethodContext,
  getCapabilityUnavailableReason,
  getMintMethodCapability,
} from "../mint-capabilities";
import { localizeReason } from "../formatting/locales";
import { isValidSatAmount } from "../guards";
import { logger } from "../logger";
import {
  getValidMintCandidates,
  pickPreferredCandidate,
  preselectMintForSend,
  selectMint,
} from "../mint-selection";
import { heldNotes } from "../heldNotes";
import type {
  MintCandidate,
  MintMethodRequirement,
  WalletContext,
} from "../types";
import {
  buildChooseAmountFallback,
  buildChooseProofsData,
  buildProofSuggestions,
  findFullAmountCandidates,
} from "./amountFallback";
import {
  methodRequirementForDestination,
  previewStep,
  toMintError,
} from "./resolveNext";
import type {
  Destination,
  FlowContext,
  FlowEvent,
  FlowStep,
  StepDataMap,
} from "./types";

interface ContextResolutionResult<S extends FlowStep = FlowStep> {
  step: S;
  context: FlowContext;
  data: StepDataMap[S];
}

function needsSpendableBalance(destination: Destination): boolean {
  return destination !== "mintQuote";
}

function buildMethodCandidates(
  walletCtx: WalletContext,
  requirement: MintMethodRequirement,
  amount: number | undefined,
  allowedMints: string[] | undefined,
  destination: Destination,
): MintCandidate[] {
  return buildMethodAwareMintCandidates(walletCtx, requirement, {
    amount,
    allowedMints,
    requireBalance: needsSpendableBalance(destination),
  });
}

function hideMethodUnsupportedCandidates(
  candidates: MintCandidate[],
): MintCandidate[] {
  return candidates.filter((candidate) => {
    const code = candidate.reason?.code;
    return (
      code !== "MINT_METHOD_DISABLED" && code !== "MINT_METHOD_UNSUPPORTED"
    );
  });
}

function hasOnlyBalanceFailures(candidates: MintCandidate[]): boolean {
  return (
    candidates.length > 0 &&
    candidates.every((candidate) => {
      const code = candidate.reason?.code;
      return code === "INSUFFICIENT_BALANCE" || code === "NO_BALANCE";
    })
  );
}

function isMintValidForFlow(
  mintUrl: string,
  walletCtx: WalletContext,
  amount: number | undefined,
  supportedMintUrls: string[] | undefined,
  destination: Destination,
  ctx: FlowContext,
): boolean {
  if (!walletCtx.trustedMintUrls.includes(mintUrl)) {
    return false;
  }
  if (supportedMintUrls?.length && !supportedMintUrls.includes(mintUrl)) {
    return false;
  }
  const requirement = methodRequirementForDestination(
    destination,
    ctx,
    ctx.unit,
  );
  if (requirement) {
    const capability = getMintMethodCapability(walletCtx, mintUrl, requirement);
    const unavailableReason = getCapabilityUnavailableReason(
      capability,
      requirement,
      amount,
    );
    if (unavailableReason != null) {
      return false;
    }
  }
  if (!needsSpendableBalance(destination)) {
    return true;
  }
  const balance = walletCtx.mintBalances[mintUrl] ?? 0;
  if (amount != null && amount > 0) {
    return balance >= amount;
  }
  return balance > 0;
}

function buildSelectMintRedirect(
  ctx: FlowContext,
  walletCtx: WalletContext,
  destination: Destination,
  candidates: MintCandidate[],
  amount: number | undefined,
): ContextResolutionResult<"selectMint"> {
  const requirement = methodRequirementForDestination(
    destination,
    ctx,
    ctx.unit,
  );
  // A flow picker lists the active account's mints, by that rule and not
  // because the other account's mints happen to read as unsupported.
  const finalCandidates = accountMintCandidates(
    walletCtx,
    destination === "mintQuote" && requirement
      ? hideMethodUnsupportedCandidates(candidates)
      : candidates,
  );

  const result: ContextResolutionResult<"selectMint"> = {
    step: "selectMint",
    context: { ...ctx, destination },
    data: {
      candidates: finalCandidates,
      supportedMintUrls: ctx.supportedMintUrls,
      amount,
      unit: ctx.unit,
      paymentRequest: ctx.paymentRequest,
      meltTarget: ctx.meltTarget,
      recipientPubkey: ctx.recipientPubkey,
      recipientProfile: ctx.recipientProfile,
      destination,
      mintQuoteMethod: ctx.mintQuoteMethod,
      meltQuoteMethod: ctx.meltQuoteMethod,
      methodRequirement: requirement ?? undefined,
    },
  };
  return result;
}

type RevalidateResult =
  | { kind: "ok"; mintUrl: string }
  | { kind: "redirect"; result: ContextResolutionResult };

function revalidateMintForAmount(
  ctx: FlowContext,
  walletCtx: WalletContext,
  destination: Destination,
  amount: number,
): RevalidateResult {
  const currentMint = ctx.mintUrl;
  const requirement = methodRequirementForDestination(
    destination,
    ctx,
    ctx.unit,
  );
  if (
    currentMint &&
    isMintValidForFlow(
      currentMint,
      walletCtx,
      amount,
      ctx.supportedMintUrls,
      destination,
      ctx,
    )
  ) {
    return { kind: "ok", mintUrl: currentMint };
  }

  if (requirement) {
    const methodCandidates = buildMethodCandidates(
      walletCtx,
      requirement,
      amount,
      ctx.supportedMintUrls,
      destination,
    );
    const availableCandidates = methodCandidates.filter(
      (candidate) => candidate.status !== "disabled",
    );
    if (availableCandidates.length > 0) {
      // Lightning melts auto-pick the preferred mint (else highest balance)
      // across all eligible mints instead of forcing the selector; the user
      // can still change it via the mint pill on the confirm screen.
      if (requirement.method === "bolt11" && !currentMint) {
        const picked = pickPreferredCandidate(
          availableCandidates,
          walletCtx.preferredMintUrl,
        );
        if (picked) {
          return { kind: "ok", mintUrl: picked.mintUrl };
        }
      }
      return {
        kind: "redirect",
        result: buildSelectMintRedirect(
          ctx,
          walletCtx,
          destination,
          methodCandidates,
          amount,
        ),
      };
    }

    if (
      requirement.method === "bolt11" &&
      hasOnlyBalanceFailures(methodCandidates)
    ) {
      // If the method is supported but the amount is too high, offer nearby
      // proof amounts instead of reporting method incompatibility.
    } else {
      const reason = methodCandidates.find(
        (candidate) => candidate.reason,
      )?.reason;
      logger.warn("contextResolution.revalidate.redirect", {
        reason: "no_method_candidate",
        reasonCode: reason?.code,
        destination,
        amount,
        candidateCount: methodCandidates.length,
        method: requirement.method,
      });
      return {
        kind: "redirect",
        result: {
          step: "error",
          context: { ...ctx, destination },
          data: {
            code: "NO_VALID_MINT",
            message:
              reason?.message ??
              `No trusted mint supports ${requirement.method}`,
          },
        },
      };
    }
  }

  const selection = selectMint(walletCtx, {
    allowedMints: ctx.supportedMintUrls,
    preferredMints: ctx.preferredMintUrls,
    minAmount: amount,
  });
  const fullAmountCandidates = ctx.preferredMintUrls?.length
    ? getValidMintCandidates(walletCtx, {
        preferredMints: ctx.preferredMintUrls,
        minAmount: amount,
      })
    : findFullAmountCandidates(walletCtx, amount, ctx.supportedMintUrls);
  switch (selection.type) {
    case "selected":
      if (currentMint && selection.mintUrl !== currentMint) {
        return {
          kind: "redirect",
          result: buildSelectMintRedirect(
            ctx,
            walletCtx,
            destination,
            fullAmountCandidates.length > 0
              ? fullAmountCandidates
              : [{ mintUrl: selection.mintUrl, balance: selection.balance }],
            amount,
          ),
        };
      }
      return { kind: "ok", mintUrl: selection.mintUrl };
    case "selectionNeeded":
      return {
        kind: "redirect",
        result: buildSelectMintRedirect(
          ctx,
          walletCtx,
          destination,
          selection.validMints,
          amount,
        ),
      };
    case "noValidMint": {
      const fallback = buildChooseAmountFallback({
        walletCtx,
        ctx: { ...ctx, destination },
        destination,
        amount,
        preferredMintUrl: walletCtx.preferredMintUrl,
      });
      if (fallback) {
        return {
          kind: "redirect",
          result: {
            step: "chooseProofs",
            context: { ...ctx, mintUrl: fallback.mintUrl, destination },
            data: buildChooseProofsData({
              mintUrl: fallback.mintUrl,
              amount,
              unit: ctx.unit,
              proofAmounts: fallback.proofAmounts,
              suggestions: fallback.suggestions,
              ctx: { ...ctx, mintUrl: fallback.mintUrl, destination },
            }),
          },
        };
      }
      const err = toMintError(selection.reason);
      logger.warn("contextResolution.revalidate.redirect", {
        reason: "no_valid_mint",
        reasonCode: selection.reason.code,
        destination,
        amount,
      });
      return {
        kind: "redirect",
        result: {
          step: "error",
          context: { ...ctx, destination },
          data: err.data,
        },
      };
    }
  }
}

export function requestMintSelector(
  event: FlowEvent & { type: "REQUEST_MINT_SELECTOR" },
  currentCtx: FlowContext,
  walletCtx: WalletContext,
): ContextResolutionResult<"selectMint"> {
  // A persist-only selection (NPC mint, or a receive-rail's "Receiving with"
  // mint) only chooses which mint backs that address/offer. It must never
  // inherit a stale receive/send `destination` (e.g. a `mintQuote` left over
  // from a Fixed Amount lightning flow the user backed out of) — otherwise
  // picking a mint would resolve that destination and reopen the amount
  // selector. Opening the picker with a clean context also shows the full
  // trusted-mint list instead of one filtered by the stale destination's
  // method requirement.
  const methodScope =
    event.scope === "bolt12" || event.scope === "onchain" ? event.scope : null;
  const persistOnly = event.scope === "npc" || methodScope !== null;
  const ctx =
    currentCtx.destination && !persistOnly
      ? currentCtx
      : ({ unit: currentCtx.unit } as FlowContext);

  const amount = ctx.amount;
  // Receive-rail scopes carry their method requirement directly (the rail IS
  // the method); destination flows derive it from the destination.
  const requirement = methodScope
    ? {
        operation: "mint" as const,
        method: methodScope,
        unit: ctx.unit,
      }
    : ctx.destination
      ? methodRequirementForDestination(ctx.destination, ctx, ctx.unit)
      : null;
  const methodCandidates =
    requirement && !methodScope
      ? buildMethodCandidates(
          walletCtx,
          requirement,
          amount,
          ctx.supportedMintUrls,
          ctx.destination!,
        )
      : null;
  const candidates = getValidMintCandidates(walletCtx, {
    minAmount: amount,
    ...(ctx.supportedMintUrls?.length
      ? { allowedMints: ctx.supportedMintUrls }
      : {}),
  });

  const allTrustedCandidates = walletCtx.trustedMintUrls.map((mintUrl) => ({
    mintUrl,
    balance: walletCtx.mintBalances[mintUrl] ?? 0,
  }));
  // NPC receive requires NUT-17 websockets (the npub.cash plugin subscribes
  // to quote settlement). The capability map carries the flag synchronously,
  // so non-NUT-17 mints are disabled ON THE FIRST FRAME — the async
  // enrichment (which re-checks against fresh mintInfo) then agrees instead
  // of re-shuffling rows. Unknown info (flag undefined) stays available;
  // enrichment is the authority there.
  const npcCandidates =
    event.scope === "npc"
      ? walletCtx.trustedMintUrls.map((mintUrl): MintCandidate => {
          const nut17 = walletCtx.mintMethodCapabilities?.[mintUrl]?.nut17;
          return {
            mintUrl,
            balance: walletCtx.mintBalances[mintUrl] ?? 0,
            ...(nut17 === false
              ? {
                  status: "disabled" as const,
                  reason: localizeReason("NO_WEBSOCKET"),
                }
              : {}),
          };
        })
      : null;
  const needsBalanceFilter =
    ctx.destination === "paymentRequest" ||
    ctx.destination === "meltQuote" ||
    ctx.destination === "sendEcash";
  const skipBalanceFilter =
    !needsBalanceFilter || persistOnly || event.scope === "selected";
  // Receive-rail picks list every trusted mint with unsupported ones DISABLED
  // (with the capability reason) rather than hidden — the user should see
  // which mints could serve the rail, mirroring the NPC NUT-17 treatment.
  const scopedCandidates =
    methodScope && requirement
      ? buildMethodAwareMintCandidates(walletCtx, requirement, {})
      : (npcCandidates ??
        (methodCandidates
          ? hideMethodUnsupportedCandidates(methodCandidates)
          : skipBalanceFilter
            ? allTrustedCandidates
            : candidates));
  // Every flow picker is pinned to the active account. Only the wallet's own
  // picker (`selected`) lists both sides, because picking there moves the
  // wallet to that mint's account.
  const finalCandidates =
    event.scope === "selected"
      ? scopedCandidates
      : accountMintCandidates(walletCtx, scopedCandidates);

  return {
    step: "selectMint",
    context: ctx,
    data: {
      candidates: finalCandidates,
      supportedMintUrls: ctx.supportedMintUrls,
      amount,
      unit: ctx.unit,
      paymentRequest: ctx.paymentRequest,
      meltTarget: ctx.meltTarget,
      destination: ctx.destination,
      scope: event.scope,
      mintQuoteMethod: ctx.mintQuoteMethod,
      meltQuoteMethod: ctx.meltQuoteMethod,
      methodRequirement: requirement ?? undefined,
    },
  };
}

export function resolveFromContext(
  ctx: FlowContext,
  walletCtx: WalletContext,
  enableEcashSendMemo = false,
): ContextResolutionResult {
  const destination = ctx.destination ?? "sendEcash";
  const unit = ctx.unit;
  // NaN, Infinity, fractional and non-positive amounts resolve like a missing
  // amount: back to amount entry, never on to a quote or send step.
  const amount = isValidSatAmount(ctx.amount) ? ctx.amount : undefined;
  const mintUrl = ctx.mintUrl;

  if (destination === "mintQuote") {
    if (amount == null) {
      return {
        step: "enterAmount",
        context: { ...ctx, destination },
        data: {
          unit,
          preselectedMintUrl: mintUrl ?? walletCtx.preferredMintUrl,
          constraints: {
            destination,
            methodContext: createAmountEntryMethodContext(walletCtx),
          },
        },
      };
    }
    if (
      mintUrl &&
      isMintValidForFlow(
        mintUrl,
        walletCtx,
        amount,
        ctx.supportedMintUrls,
        destination,
        ctx,
      )
    ) {
      return {
        step: "createMintQuote",
        context: { ...ctx, destination },
        data: { mintUrl, amount, unit, method: ctx.mintQuoteMethod },
      };
    }

    const requirement = methodRequirementForDestination(destination, ctx, unit);
    const methodCandidates = requirement
      ? buildMethodCandidates(
          walletCtx,
          requirement,
          amount,
          ctx.supportedMintUrls,
          destination,
        )
      : null;
    const availableCandidates =
      methodCandidates?.filter(
        (candidate) => candidate.status !== "disabled",
      ) ?? [];
    if (methodCandidates && availableCandidates.length > 0) {
      return buildSelectMintRedirect(
        ctx,
        walletCtx,
        destination,
        methodCandidates,
        amount,
      );
    }

    if (!methodCandidates && !mintUrl) {
      const mint = walletCtx.preferredMintUrl;
      if (mint && walletCtx.trustedMintUrls.includes(mint)) {
        return {
          step: "createMintQuote",
          context: { ...ctx, mintUrl: mint, destination },
          data: { mintUrl: mint, amount, unit, method: ctx.mintQuoteMethod },
        };
      }
    }
    const reason = methodCandidates?.find(
      (candidate) => candidate.reason,
    )?.reason;
    return {
      step: "error",
      context: { ...ctx, destination },
      data: {
        code: "NO_VALID_MINT",
        message:
          reason?.message ?? "No trusted mint supports this receive method",
      },
    };
  }

  if (destination === "receivePaymentRequest") {
    // Receive "as Ecash": a single-use NUT-18 request. No per-mint pick — the
    // operation embeds the trusted allow-list itself — so once we have an
    // amount we go straight to the auto-execution step. Mirrors the mintQuote
    // "enter amount first" guard.
    if (amount == null) {
      return {
        step: "enterAmount",
        context: { ...ctx, destination },
        data: {
          unit,
          preselectedMintUrl: mintUrl ?? walletCtx.preferredMintUrl,
          constraints: {
            destination,
            methodContext: createAmountEntryMethodContext(walletCtx),
          },
        },
      };
    }
    return {
      step: "createPaymentRequestReceive",
      context: { ...ctx, destination },
      data: { amount, unit },
    };
  }

  if (destination === "meltQuote") {
    if (!ctx.meltTarget) {
      return {
        step: "error",
        context: ctx,
        data: {
          code: "MISSING_MELT_TARGET",
          message: "Missing melt target for melt quote flow",
        },
      };
    }
    if (amount == null) {
      return {
        step: "enterAmount",
        context: { ...ctx, destination },
        data: {
          unit,
          preselectedMintUrl: preselectMintForSend(mintUrl, walletCtx),
          constraints: {
            destination,
            meltTarget: ctx.meltTarget,
            meltTargetIsNpcFallback: ctx.meltTargetIsNpcFallback,
            methodContext: createAmountEntryMethodContext(walletCtx),
            recipientPubkey: ctx.recipientPubkey,
            recipientProfile: ctx.recipientProfile,
          },
        },
      };
    }
    const revalidated = revalidateMintForAmount(
      ctx,
      walletCtx,
      destination,
      amount,
    );
    if (revalidated.kind === "redirect") {
      return revalidated.result;
    }
    const at = { mintUrl: revalidated.mintUrl, amount, unit };
    return {
      ...previewStep(destination, ctx, at),
      context: { ...ctx, mintUrl: revalidated.mintUrl, destination },
    };
  }

  if (amount == null) {
    return {
      step: "enterAmount",
      context: { ...ctx, destination },
      data: {
        unit,
        preselectedMintUrl: preselectMintForSend(mintUrl, walletCtx),
        constraints: {
          destination,
          paymentRequest: ctx.paymentRequest,
          meltTarget: ctx.meltTarget,
          meltTargetIsNpcFallback: ctx.meltTargetIsNpcFallback,
          methodContext: createAmountEntryMethodContext(walletCtx),
          recipientPubkey: ctx.recipientPubkey,
          recipientProfile: ctx.recipientProfile,
          entrySource: ctx.entrySource,
          p2pkLockPubkey: ctx.p2pkLockPubkey,
        },
      },
    };
  }

  const revalidated = revalidateMintForAmount(
    ctx,
    walletCtx,
    destination,
    amount,
  );
  if (revalidated.kind === "redirect") {
    return revalidated.result;
  }
  const effectiveMintUrl = revalidated.mintUrl;

  if (destination === "sendEcash" && !ctx.p2pkLockPubkey) {
    // Locked sends skip local-proof routing entirely — local proofs cannot
    // carry a P2PK lock, so the flow proceeds to confirmSend where the
    // offline case fails fast instead of degrading to a bearer token.
    const proofAmounts = heldNotes(walletCtx, effectiveMintUrl, ctx.unit);
    if (proofAmounts.length > 0 && ctx.offline) {
      const built = buildProofSuggestions(proofAmounts, amount);
      if (!built.exactMatch && built.hasSuggestion) {
        return {
          step: "chooseProofs",
          context: { ...ctx, mintUrl: effectiveMintUrl, destination },
          data: buildChooseProofsData({
            mintUrl: effectiveMintUrl,
            amount,
            unit,
            proofAmounts,
            suggestions: built.suggestions,
            ctx: { ...ctx, mintUrl: effectiveMintUrl, destination },
          }),
        };
      }
    }
  }

  if (destination === "paymentRequest" && ctx.paymentRequest) {
    const at = { mintUrl: effectiveMintUrl, amount, unit };
    return {
      ...previewStep(destination, ctx, at),
      context: { ...ctx, mintUrl: effectiveMintUrl, destination },
    };
  }
  if (
    destination === "sendEcash" &&
    enableEcashSendMemo &&
    !ctx.sendMemoHandled
  ) {
    return {
      step: "enterSendMemo",
      context: { ...ctx, mintUrl: effectiveMintUrl, destination },
      data: {
        mintUrl: effectiveMintUrl,
        amount,
        unit,
        ...(ctx.memo ? { memo: ctx.memo } : {}),
      },
    };
  }
  return {
    step: "confirmSend",
    context: { ...ctx, mintUrl: effectiveMintUrl, destination },
    data: {
      mintUrl: effectiveMintUrl,
      amount,
      ...(ctx.memo ? { memo: ctx.memo } : {}),
    },
  };
}
