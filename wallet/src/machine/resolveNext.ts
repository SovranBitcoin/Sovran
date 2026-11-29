import type { LocalizedReason } from "../formatting/locales";
import { isLockedSend } from "../p2pk";
import {
  accountMintCandidates,
  accountMintUrls,
  buildMethodAwareMintCandidates,
  createAmountEntryMethodContext,
  getCapabilityUnavailableReason,
  getMintMethodCapability,
  hasMintSupportingMethod,
} from "../mint-capabilities";
import {
  pickPreferredCandidate,
  preselectMintForSend,
  getValidMintCandidates,
  selectMint,
} from "../mint-selection";
import type {
  MintCandidate,
  MintMethodRequirement,
  ResolvedIntent,
  WalletContext,
} from "../types";
import {
  buildChooseAmountFallback,
  buildChooseProofsData,
  buildProofSuggestions,
  findFullAmountCandidates,
} from "./amountFallback";
import { heldNotes } from "../heldNotes";
import { startSendEcashFlow } from "./flows/send";
import { mintMeltPreviewId } from "./meltPayTarget";
import type {
  Destination,
  ErrorCode,
  FlowContext,
  FlowStep,
  StepDataMap,
} from "./types";

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

export interface StepResult<S extends FlowStep = FlowStep> {
  step: S;
  data: StepDataMap[S];
  /** Updated context fields to merge (e.g. auto-selected mintUrl). */
  contextPatch?: Partial<FlowContext>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function errorResult(code: ErrorCode, message: string): StepResult<"error"> {
  return { step: "error", data: { code, message } };
}

export function toMintError(reason: LocalizedReason): StepResult<"error"> {
  switch (reason.code) {
    case "INSUFFICIENT_BALANCE":
    case "INSUFFICIENT_BALANCE_ALLOWED":
      return errorResult("INSUFFICIENT_BALANCE", reason.message);
    case "NO_BALANCE":
    case "NO_MINT_SUFFICIENT_BALANCE":
      return errorResult("NO_BALANCE", reason.message);
    default:
      return errorResult("NO_VALID_MINT", reason.message);
  }
}

function getDestination(intent: ResolvedIntent, ctx: FlowContext): Destination {
  if (ctx.destination) return ctx.destination;
  switch (intent.type) {
    case "sendPaymentRequest":
      return "paymentRequest";
    case "meltLightningInvoice":
    case "meltBolt12Offer":
    case "meltLightningAddress":
    case "meltLnurlp":
    case "meltOnchainAddress":
      return "meltQuote";
    default:
      return "sendEcash";
  }
}

function needsAmount(ctx: FlowContext): boolean {
  return ctx.amount == null || ctx.amount <= 0;
}

/**
 * For mintQuote (receive), any trusted mint works -- no balance needed.
 * For send/melt, we need a mint with sufficient balance.
 */
function needsSpendableBalance(destination: Destination): boolean {
  return destination !== "mintQuote";
}

export function methodRequirementForDestination(
  destination: Destination,
  ctx: FlowContext,
  unit: string,
): MintMethodRequirement | null {
  if (destination === "mintQuote") {
    return { operation: "mint", method: ctx.mintQuoteMethod ?? "bolt11", unit };
  }
  if (destination === "meltQuote") {
    return { operation: "melt", method: ctx.meltQuoteMethod ?? "bolt11", unit };
  }
  return null;
}

function firstMethodError(
  candidates: MintCandidate[],
  fallbackMessage: string,
): StepResult<"error"> {
  const reason = candidates.find((candidate) => candidate.reason)?.reason;
  return errorResult("NO_VALID_MINT", reason?.message ?? fallbackMessage);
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
  if (!walletCtx.trustedMintUrls.includes(mintUrl)) return false;
  if (supportedMintUrls?.length && !supportedMintUrls.includes(mintUrl))
    return false;
  const requirement = methodRequirementForDestination(
    destination,
    ctx,
    ctx.unit,
  );
  if (requirement) {
    const capability = getMintMethodCapability(walletCtx, mintUrl, requirement);
    if (getCapabilityUnavailableReason(capability, requirement, amount) != null)
      return false;
  }
  if (!needsSpendableBalance(destination)) return true;
  const balance = walletCtx.mintBalances[mintUrl] ?? 0;
  if (amount != null && amount > 0) return balance >= amount;
  return balance > 0;
}

// ---------------------------------------------------------------------------
// Proof composition check
// ---------------------------------------------------------------------------

function checkProofComposition(
  walletCtx: WalletContext,
  mintUrl: string,
  amount: number,
  unit: string,
  ctx: FlowContext,
): StepResult<"chooseProofs"> | null {
  // Only show proof selector for ecash sends. Lightning melts and payment
  // requests must always attempt the exact amount — the mint handles the
  // swap server-side, so showing a proof picker is incorrect.
  if (ctx.destination !== "sendEcash") {
    return null;
  }

  // Locked sends never use local proofs — a P2PK lock requires a mint swap.
  if (isLockedSend(ctx)) {
    return null;
  }

  const proofAmounts = heldNotes(walletCtx, mintUrl, unit);
  if (proofAmounts.length === 0) {
    return null;
  }

  // Online: always skip the proof selector — the mint handles swaps
  // server-side via executeSend. If executeSend fails, the catch block
  // in createMachine falls back to chooseProofs.
  if (!ctx.offline) {
    return null;
  }

  const built = buildProofSuggestions(proofAmounts, amount);
  if (built.exactMatch || !built.hasSuggestion) {
    return null;
  }

  return {
    step: "chooseProofs",
    data: buildChooseProofsData({
      mintUrl,
      amount,
      unit,
      proofAmounts,
      suggestions: built.suggestions,
      ctx,
    }),
  };
}

// ---------------------------------------------------------------------------
// Terminal step builders
// ---------------------------------------------------------------------------

/**
 * The preview a melt or a payment request opens on, awaiting Pay. Its target
 * comes from the context, which every caller has checked holds it.
 */
export function previewStep(
  destination: "meltQuote" | "paymentRequest",
  ctx: FlowContext,
  at: { mintUrl: string; amount: number; unit: string },
):
  StepResult<"navigateToMeltPreview"> | StepResult<"navigateToPaymentRequest"> {
  const { mintUrl, amount, unit } = at;
  const recipient = {
    recipientPubkey: ctx.recipientPubkey,
    recipientProfile: ctx.recipientProfile,
  };
  const phase = { kind: "preview" } as const;
  if (destination === "meltQuote") {
    const meltTarget = ctx.meltTarget!;
    return {
      step: "navigateToMeltPreview",
      data: {
        localPreviewId: mintMeltPreviewId(),
        mintUrl,
        meltTarget,
        unit,
        amount,
        ...recipient,
        phase,
      },
    };
  }
  const paymentRequest = ctx.paymentRequest!;
  return {
    step: "navigateToPaymentRequest",
    data: { mintUrl, paymentRequest, amount, unit, ...recipient, phase },
  };
}

function terminalStep(
  destination: Destination,
  ctx: FlowContext,
  enableEcashSendMemo: boolean,
): StepResult {
  const { mintUrl, amount, unit } = ctx;

  switch (destination) {
    case "mintQuote":
      return {
        step: "createMintQuote",
        data: {
          mintUrl: mintUrl!,
          amount: amount!,
          unit,
          method: ctx.mintQuoteMethod,
        },
      };
    case "receivePaymentRequest":
      return {
        step: "createPaymentRequestReceive",
        data: { amount: amount!, unit },
      };
    case "meltQuote":
    case "paymentRequest":
      return previewStep(destination, ctx, {
        mintUrl: mintUrl!,
        amount: amount!,
        unit,
      });
    case "sendEcash":
      if (enableEcashSendMemo && !ctx.sendMemoHandled) {
        return {
          step: "enterSendMemo",
          data: {
            mintUrl: mintUrl!,
            amount: amount!,
            unit,
            ...(ctx.memo ? { memo: ctx.memo } : {}),
          },
        };
      }
      return {
        step: "confirmSend",
        data: {
          mintUrl: mintUrl!,
          amount: amount!,
          ...(ctx.memo ? { memo: ctx.memo } : {}),
        },
      };
  }
}

// ---------------------------------------------------------------------------
// resolveNext — the single routing function
// ---------------------------------------------------------------------------

/**
 * Given a resolved intent and accumulated context, determines the next step.
 *
 * Priority order:
 * 1. Terminal intents (receiveToken, openMint, openProfile, ignore)
 * 2. Multi-option (chooseOption)
 * 3. Gather missing info: amount → mint → proofs
 * 4. Terminal step based on destination
 */
export function resolveNext(
  intent: ResolvedIntent,
  ctx: FlowContext,
  walletCtx: WalletContext,
  enableEcashSendMemo = false,
): StepResult {
  // --- Terminal intents ---
  if (intent.type === "receiveToken") {
    return { step: "receiveToken", data: { token: intent.option.value } };
  }
  if (intent.type === "openMint") {
    return { step: "openMint", data: { url: intent.url } };
  }
  if (intent.type === "openProfile") {
    // A raw compressed key (02/03…) is a Cashu *wallet* key, not an advertised
    // Nostr identity: cashu.me, Macadamia and Minibits expose it precisely so
    // someone can lock ecash to them. Its npub is derivable but meaningless —
    // there is no profile, no NIP-17 inbox, and no reason to ask "send how?".
    // So it seeds a REQUIRED locked send and goes straight to amount entry.
    // The exact compressed key, parity included, is the lock target; the
    // derived x-only hex must never stand in for it.
    if (intent.p2pkPubkey) {
      const flow = startSendEcashFlow(walletCtx, ctx.unit, {
        offline: ctx.offline,
        p2pkLock: { pubkey: intent.p2pkPubkey },
        entrySource: "scan",
      });
      return {
        step: flow.step,
        data: flow.data,
        // `apply` MERGES this over the live context, so every field a
        // previous destination left behind is cleared by name. Chief among
        // them `intent`: leaving the openProfile intent in place would send
        // the next AMOUNT_ENTERED back through this branch instead of
        // completing the send.
        contextPatch: {
          ...flow.context,
          intent: undefined,
          recipientPubkey: undefined,
          recipientProfile: undefined,
          meltTarget: undefined,
          meltTargetIsNpcFallback: undefined,
          meltQuoteMethod: undefined,
          paymentRequest: undefined,
        },
      };
    }
    return { step: "openProfile", data: { npub: intent.npub } };
  }
  if (intent.type === "ignore") {
    return errorResult("UNSUPPORTED_INPUT", intent.reason.message);
  }
  if (intent.type === "meltOnchainAddress") {
    const requirement: MintMethodRequirement = {
      operation: "melt",
      method: "onchain",
      unit: ctx.unit,
    };
    if (!hasMintSupportingMethod(walletCtx, requirement)) {
      return errorResult(
        "NO_VALID_MINT",
        "No trusted mint supports onchain sending",
      );
    }
  }
  if (intent.type === "meltBolt12Offer") {
    const requirement: MintMethodRequirement = {
      operation: "melt",
      method: "bolt12",
      unit: ctx.unit,
    };
    if (!hasMintSupportingMethod(walletCtx, requirement)) {
      return errorResult(
        "NO_VALID_MINT",
        "No trusted mint supports BOLT 12 sending",
      );
    }
  }

  // --- Multi-option ---
  if (intent.type === "chooseOption") {
    const hasViable = intent.options.some((o) => o.status !== "disabled");
    if (!hasViable) {
      return errorResult(
        "ALL_OPTIONS_DISABLED",
        "All payment options are disabled",
      );
    }
    return {
      step: "chooseOption",
      data: { parsed: ctx.parsed!, options: intent.options, unit: ctx.unit },
    };
  }

  // --- Gather phase ---
  const destination = getDestination(intent, ctx);
  const supportedMintUrls = ctx.supportedMintUrls;
  const unit = ctx.unit;
  const preferredMint = ctx.preferredMintUrls?.length
    ? getValidMintCandidates(walletCtx, {
        preferredMints: ctx.preferredMintUrls,
        minAmount: ctx.amount,
      }).find((candidate) => ctx.preferredMintUrls?.includes(candidate.mintUrl))
    : undefined;

  // 1. Need amount?
  if (needsAmount(ctx)) {
    // Send destinations preselect balance-aware (funded fallback when the
    // preferred mint is empty); receive destinations keep the raw preference.
    const isSendDestination =
      destination === "meltQuote" ||
      destination === "sendEcash" ||
      destination === "paymentRequest";
    const preselectedMintUrl = isSendDestination
      ? preselectMintForSend(
          ctx.mintUrl,
          preferredMint
            ? { ...walletCtx, preferredMintUrl: preferredMint.mintUrl }
            : walletCtx,
        )
      : (ctx.mintUrl ?? walletCtx.preferredMintUrl);

    return {
      step: "enterAmount",
      data: {
        unit,
        preselectedMintUrl,
        constraints: {
          destination,
          supportedMintUrls,
          paymentRequest: ctx.paymentRequest,
          meltTarget: ctx.meltTarget,
          meltTargetIsNpcFallback: ctx.meltTargetIsNpcFallback,
          methodContext: createAmountEntryMethodContext(walletCtx),
          // Carry recipient identity onto the amount-entry constraints so the
          // scan-LA flow (EXECUTE → resolveNext → enterAmount) reaches the
          // amount screen with the same fields the chat-launched flow gets
          // via handleStartSendEcash. Without this, the navigation handler's
          // entry serialization loses pubkey/profile and AmountFlowScreen
          // never shows the recipient header on first paint.
          recipientPubkey: ctx.recipientPubkey,
          recipientProfile: ctx.recipientProfile,
          p2pkLockPubkey: ctx.p2pkLockPubkey,
          ...(ctx.p2pkLock ? { p2pkLock: ctx.p2pkLock } : {}),
          ...(ctx.paymentRequestLockPubkey
            ? { paymentRequestLockPubkey: ctx.paymentRequestLockPubkey }
            : {}),
        },
      },
      contextPatch: { destination },
    };
  }

  // 2. Need mint?
  const amount = ctx.amount!;

  if (
    ctx.mintUrl &&
    isMintValidForFlow(
      ctx.mintUrl,
      walletCtx,
      amount,
      supportedMintUrls,
      destination,
      ctx,
    )
  ) {
    // Current mint is valid -- skip to proofs/terminal
  } else if (destination === "mintQuote") {
    const requirement = methodRequirementForDestination(destination, ctx, unit);
    const methodCandidates = requirement
      ? buildMethodCandidates(
          walletCtx,
          requirement,
          amount,
          supportedMintUrls,
          destination,
        )
      : null;
    const availableMethodCandidates =
      methodCandidates?.filter(
        (candidate) => candidate.status !== "disabled",
      ) ?? null;

    // For receive, prefer mint or let user pick
    const mint = ctx.mintUrl ?? walletCtx.preferredMintUrl;
    if (
      mint &&
      isMintValidForFlow(
        mint,
        walletCtx,
        amount,
        supportedMintUrls,
        destination,
        ctx,
      )
    ) {
      return resolveWithMint(
        mint,
        destination,
        amount,
        unit,
        ctx,
        walletCtx,
        enableEcashSendMemo,
      );
    }
    const accountMints = accountMintUrls(walletCtx);
    if (!requirement && accountMints.length === 1) {
      return resolveWithMint(
        accountMints[0],
        destination,
        amount,
        unit,
        ctx,
        walletCtx,
        enableEcashSendMemo,
      );
    }
    if (
      requirement &&
      (!availableMethodCandidates || availableMethodCandidates.length === 0)
    ) {
      return firstMethodError(
        methodCandidates ?? [],
        `No trusted mint supports ${requirement.method} receive`,
      );
    }
    const candidates = accountMintUrls(walletCtx).map((mintUrl) => ({
      mintUrl,
      balance: walletCtx.mintBalances[mintUrl] ?? 0,
    }));
    return {
      step: "selectMint",
      data: {
        candidates: accountMintCandidates(
          walletCtx,
          methodCandidates ?? candidates,
        ),
        supportedMintUrls,
        amount,
        unit,
        destination,
        mintQuoteMethod: ctx.mintQuoteMethod,
        methodRequirement: requirement ?? undefined,
      },
      contextPatch: { destination },
    };
  } else {
    // Send/melt: need mint with balance
    const requirement = methodRequirementForDestination(destination, ctx, unit);
    const methodCandidates = requirement
      ? buildMethodCandidates(
          walletCtx,
          requirement,
          amount,
          supportedMintUrls,
          destination,
        )
      : null;
    const availableMethodCandidates =
      methodCandidates?.filter(
        (candidate) => candidate.status !== "disabled",
      ) ?? null;
    if (
      requirement &&
      availableMethodCandidates &&
      availableMethodCandidates.length === 0 &&
      (requirement.method !== "bolt11" ||
        !hasOnlyBalanceFailures(methodCandidates ?? []))
    ) {
      return firstMethodError(
        methodCandidates ?? [],
        `No trusted mint supports ${requirement.method} ${requirement.operation}`,
      );
    }
    const fullAmountCandidates = requirement
      ? (availableMethodCandidates ?? [])
      : needsSpendableBalance(destination)
        ? ctx.preferredMintUrls?.length
          ? getValidMintCandidates(walletCtx, {
              preferredMints: ctx.preferredMintUrls,
              minAmount: amount,
            })
          : findFullAmountCandidates(walletCtx, amount, supportedMintUrls)
        : [];
    // When a mint hasn't been chosen yet, auto-pick rather than forcing the
    // selector. For Lightning melts, honor the preferred mint (else highest
    // balance) across ALL eligible mints — the user can still change it via
    // the mint pill on the confirm screen. Ecash sends keep the stricter
    // single-candidate shortcut, since the chosen mint determines which mint's
    // tokens are handed out.
    let autoPick: MintCandidate | undefined;
    if (
      needsSpendableBalance(destination) &&
      !ctx.mintUrl &&
      fullAmountCandidates.length > 0
    ) {
      if (requirement?.method === "bolt11") {
        autoPick = pickPreferredCandidate(
          fullAmountCandidates,
          walletCtx.preferredMintUrl,
        );
      } else if (fullAmountCandidates.length === 1) {
        autoPick = fullAmountCandidates[0];
      }
    }
    const selection = !needsSpendableBalance(destination)
      ? selectMint(walletCtx, {
          allowedMints: supportedMintUrls,
          preferredMints: ctx.preferredMintUrls,
        })
      : autoPick
        ? {
            type: "selected" as const,
            mintUrl: autoPick.mintUrl,
            balance: autoPick.balance,
          }
        : fullAmountCandidates.length > 0
          ? {
              type: "selectionNeeded" as const,
              validMints: fullAmountCandidates,
            }
          : selectMint(walletCtx, {
              allowedMints: supportedMintUrls,
              preferredMints: ctx.preferredMintUrls,
              minAmount: amount,
            });

    switch (selection.type) {
      case "selected":
        return resolveWithMint(
          selection.mintUrl,
          destination,
          amount,
          unit,
          ctx,
          walletCtx,
          enableEcashSendMemo,
        );
      case "selectionNeeded":
        return {
          step: "selectMint",
          data: {
            candidates: selection.validMints,
            supportedMintUrls,
            amount,
            unit,
            paymentRequest: ctx.paymentRequest,
            meltTarget: ctx.meltTarget,
            recipientPubkey: ctx.recipientPubkey,
            recipientProfile: ctx.recipientProfile,
            destination,
            mintQuoteMethod: ctx.mintQuoteMethod,
            meltQuoteMethod: ctx.meltQuoteMethod,
            methodRequirement: requirement ?? undefined,
          },
          contextPatch: { destination },
        };
      case "noValidMint":
        if (needsSpendableBalance(destination)) {
          const fallback = buildChooseAmountFallback({
            walletCtx,
            ctx: { ...ctx, destination },
            destination,
            amount,
            preferredMintUrl: walletCtx.preferredMintUrl,
          });
          if (fallback) {
            return {
              step: "chooseProofs",
              data: buildChooseProofsData({
                mintUrl: fallback.mintUrl,
                amount,
                unit,
                proofAmounts: fallback.proofAmounts,
                suggestions: fallback.suggestions,
                ctx: { ...ctx, destination, mintUrl: fallback.mintUrl },
              }),
              contextPatch: { destination, mintUrl: fallback.mintUrl },
            };
          }
        }
        return toMintError(selection.reason);
    }
  }

  // 3. Mint is valid. Check proof composition (ecash sends only).
  const mintUrl = ctx.mintUrl!;
  const ctxWithDest =
    ctx.destination === destination ? ctx : { ...ctx, destination };
  if (needsSpendableBalance(destination)) {
    const proofResult = checkProofComposition(
      walletCtx,
      mintUrl,
      amount,
      unit,
      ctxWithDest,
    );
    if (proofResult) {
      return { ...proofResult, contextPatch: { destination } };
    }
  }

  // 4. Terminal step
  return {
    ...terminalStep(destination, ctx, enableEcashSendMemo),
    contextPatch: { destination },
  };
}

/** Internal helper: set mintUrl in context patch and continue to proofs/terminal. */
function resolveWithMint(
  mintUrl: string,
  destination: Destination,
  amount: number,
  unit: string,
  ctx: FlowContext,
  walletCtx: WalletContext,
  enableEcashSendMemo: boolean,
): StepResult {
  const merged = { ...ctx, mintUrl, destination };

  if (needsSpendableBalance(destination)) {
    const proofResult = checkProofComposition(
      walletCtx,
      mintUrl,
      amount,
      unit,
      merged,
    );
    if (proofResult) {
      return { ...proofResult, contextPatch: { mintUrl, destination } };
    }
  }

  return {
    ...terminalStep(destination, merged, enableEcashSendMemo),
    contextPatch: { mintUrl, destination },
  };
}
