// ---------------------------------------------------------------------------
// Screen Actions — availability logic (pure, UI-agnostic)
// ---------------------------------------------------------------------------

import type { ActionAvailability, ScreenActionName, ScreenType } from "./types";
import {
  accountMintUrls,
  evaluateMintMethodAmountAvailability,
  isMethodImplemented,
  methodContextHasSupportingMint,
  type MintMethodAmountAvailability,
} from "../mint-capabilities";
import { describeSendLock } from "../annotations";
import { logger } from "../logger";
import { LOCK_CLOCK_SKEW_MS } from "../p2pk";
import { meltMethodForTarget } from "../melt-target";
import { decodePaymentRequestEntryPhase } from "./paymentRequestPhase";
import { canHandOverSendToken } from "../history/filters";
import type {
  AmountEntryMethodContext,
  MintMethodCapabilityMap,
  MintMethodRequirement,
} from "../types";

type AvailabilityMap<S extends ScreenType> = Record<
  ScreenActionName[S],
  ActionAvailability
>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Per-mint capability leaves are read with optional chaining, so the map is
// checked one level deep.
const isCapabilityMap = (value: unknown): value is MintMethodCapabilityMap =>
  isRecord(value) && Object.values(value).every(isRecord);

const isBalanceMap = (value: unknown): value is Record<string, number> =>
  isRecord(value) &&
  Object.values(value).every((balance) => typeof balance === "number");

/** The entry's method context, or undefined when it is absent or malformed. */
function readMethodContext(
  entry: Record<string, unknown>,
): AmountEntryMethodContext | undefined {
  const ctx = entry.methodContext;
  if (!isRecord(ctx)) return undefined;
  const {
    trustedMintUrls,
    mintBalances,
    preferredMintUrl,
    mintMethodCapabilities,
  } = ctx;
  if (
    !Array.isArray(trustedMintUrls) ||
    !trustedMintUrls.every((url): url is string => typeof url === "string") ||
    !isBalanceMap(mintBalances)
  ) {
    return undefined;
  }
  return {
    trustedMintUrls,
    mintBalances,
    ...(typeof preferredMintUrl === "string" ? { preferredMintUrl } : {}),
    ...(isCapabilityMap(mintMethodCapabilities)
      ? { mintMethodCapabilities }
      : {}),
  };
}

function getSelectedMintUrl(
  entry: Record<string, unknown>,
): string | undefined {
  if (
    typeof entry.selectedMintUrl === "string" &&
    entry.selectedMintUrl.length > 0
  ) {
    logger.debug("screenActions.availability.selectedMintUrl", {
      source: "selectedMintUrl",
      hasMintUrl: true,
    });
    return entry.selectedMintUrl;
  }
  if (typeof entry.mintUrl === "string" && entry.mintUrl.length > 0) {
    logger.debug("screenActions.availability.selectedMintUrl", {
      source: "mintUrl",
      hasMintUrl: true,
    });
    return entry.mintUrl;
  }
  logger.debug("screenActions.availability.selectedMintUrl", {
    source: "none",
    hasMintUrl: false,
  });
  return undefined;
}

function getAmountAvailability(
  methodContext: AmountEntryMethodContext | undefined,
  requirement: MintMethodRequirement,
  amount: number,
  selectedMintUrl: string | undefined,
  options: { requireBalance?: boolean } = {},
): MintMethodAmountAvailability | null {
  if (!methodContext) {
    logger.debug("screenActions.availability.methodAmount", {
      reason: "missing-method-context",
      operation: requirement.operation,
      method: requirement.method,
      unit: requirement.unit,
      amount,
      selectedMintUrl: selectedMintUrl ?? null,
      requireBalance: options.requireBalance ?? null,
      availableCandidateCount: null,
    });
    return null;
  }
  const availability = evaluateMintMethodAmountAvailability(
    methodContext,
    requirement,
    {
      amount,
      ...(selectedMintUrl ? { selectedMintUrl } : {}),
      ...(options.requireBalance != null
        ? { requireBalance: options.requireBalance }
        : {}),
    },
  );
  logger.debug("screenActions.availability.methodAmount", {
    reason: "evaluated",
    operation: requirement.operation,
    method: requirement.method,
    unit: requirement.unit,
    amount,
    selectedMintUrl: selectedMintUrl ?? null,
    requireBalance: options.requireBalance ?? null,
    availableCandidateCount: availability.availableCandidates.length,
    hasSelectedCandidate: !!availability.selectedCandidate,
    selectedUnavailableReason:
      availability.selectedUnavailableReason?.message ?? null,
    firstUnavailableReason:
      availability.firstUnavailableReason?.message ?? null,
  });
  return availability;
}

function hasCompatibleCandidate(
  availability: MintMethodAmountAvailability | null,
  fallbackWhenContextMissing: boolean,
): boolean {
  const result = availability
    ? availability.availableCandidates.length > 0
    : fallbackWhenContextMissing;
  logger.debug("screenActions.availability.compatibleCandidate", {
    hasAvailability: !!availability,
    fallbackWhenContextMissing,
    availableCandidateCount: availability?.availableCandidates.length ?? null,
    result,
  });
  return result;
}

function methodAmountReason(
  availability: MintMethodAmountAvailability | null,
  fallback: string,
): string {
  // When the amount alone rules the rail out (every supporting mint's
  // advertised NUT-04/05 bounds exclude it), the reason cites the least
  // strict bound — e.g. "Minimum 1,000 sat" — instead of the generic
  // no-supporting-mint fallback.
  const boundsMessage = availability?.amountBoundsReason?.message;
  logger.debug("screenActions.availability.methodAmountReason", {
    hasAvailability: !!availability,
    amountBoundsReasonCode: availability?.amountBoundsReason?.code ?? null,
    fallback,
  });
  return boundsMessage ?? fallback;
}

/**
 * Each trusted mint's verdict for one rail, for the per-method availability
 * log. Keyed by mint with one short string each, the mints that enable the
 * method first and the ones that merely lack it last: the app logger keeps
 * only the first few items of an array and the first keys of an object.
 */
function describeMints(availability: MintMethodAmountAvailability | null) {
  if (!availability) return null;
  const rank = (
    candidate: MintMethodAmountAvailability["candidates"][number],
  ) =>
    candidate.status !== "disabled"
      ? 0
      : candidate.reason?.code === "MINT_METHOD_UNSUPPORTED"
        ? 2
        : 1;
  return Object.fromEntries(
    [...availability.candidates]
      .sort((a, b) => rank(a) - rank(b))
      .map((candidate) => [
        candidate.mintUrl,
        candidate.status !== "disabled"
          ? `ENABLES IT (balance ${candidate.balance})`
          : `${candidate.reason?.code ?? "DISABLED"}: ${candidate.reason?.message ?? ""} (balance ${candidate.balance})`,
      ]),
  );
}

function summarizeAvailabilityMap(
  availability: Record<string, ActionAvailability>,
) {
  return Object.fromEntries(
    Object.entries(availability).map(([name, item]) => [
      name,
      {
        available: item.available,
        reason: item.reason ?? null,
        variantCount: item.variants?.length ?? 0,
        availableVariantCount:
          item.variants?.filter((variant) => variant.available).length ?? 0,
      },
    ]),
  );
}

// ---------------------------------------------------------------------------
// Per-screen rules
// ---------------------------------------------------------------------------

/**
 * Whether this send can be taken back, and what to say when it cannot.
 *
 * A locked send that has already executed cannot be rolled back — coco throws
 * rather than trying — so offering the button would be offering a failure. A
 * still-`prepared` send is different: nothing was swapped, the cancel is local,
 * and it works whatever the lock says.
 */
function sendTokenCancelAvailability(
  entry: Record<string, unknown>,
  ctx: {
    canAct: boolean;
    hasOperationId: boolean;
    state: string | undefined;
    now: number;
  },
): ActionAvailability {
  if (!ctx.canAct) return { available: false };
  if (!ctx.hasOperationId) {
    return { available: false, reason: "Missing operation ID — cannot cancel" };
  }
  if (ctx.state === "prepared") return { available: true };

  const lock = describeSendLock(entry, { now: ctx.now });
  if (!lock || lock.kind === "unlocked") return { available: true };

  // No refund tag and no locktime: only the recipient can ever spend it.
  if (
    lock.reclaim.kind === "never" ||
    (lock.refund === null && lock.unlockAt === null)
  ) {
    return {
      available: false,
      reason: "Locked to the recipient — this cannot be taken back",
      reasonCode: "lock-permanent",
    };
  }
  if (lock.unlockAt !== null && ctx.now < lock.unlockAt + LOCK_CLOCK_SKEW_MS) {
    return {
      available: false,
      reason: "You can take this back once the lock opens",
      reasonCode: "lock-active",
      // The token's own date, not ours: the skew margin above is this
      // wallet's caution about mint clocks, and showing it as the lock's
      // terms would be reporting our caution as the recipient's deadline.
      availableAt: lock.unlockAt,
    };
  }
  return { available: true };
}

function sendTokenAvailability(
  entry: Record<string, unknown>,
  now: number = Date.now(),
): AvailabilityMap<"sendToken"> {
  const state = entry.state as string | undefined;
  const token = entry.token;
  const operationId = entry.operationId;

  // Claimed, taken back or being taken back: nothing left to share or cancel.
  const isPaid = !canHandOverSendToken({ state });
  const hasToken = token != null;
  const canAct = !isPaid && hasToken;
  logger.debug("screenActions.availability.sendToken.context", {
    state: state ?? null,
    hasToken,
    hasOperationId: operationId != null,
    isPaid,
    canAct,
  });

  return {
    copy: {
      available: canAct,
      variants: [
        {
          id: "text",
          label: "as Text",
          description: "Copy the token as plain text",
          icon: "lets-icons:copy",
          available: canAct,
        },
        {
          id: "emoji",
          label: "as Emoji",
          description: "Copy the token as emoji",
          icon: "fluent:emoji-24-filled",
          available: canAct,
        },
      ],
    },
    share: { available: canAct },
    nfc: { available: canAct },
    checkStatus: {
      available: canAct && state === "pending",
    },
    cancel: sendTokenCancelAvailability(entry, {
      canAct,
      hasOperationId: operationId != null,
      state,
      now,
    }),
    back: { available: true },
  };
}

function receiveTokenAvailability(
  entry: Record<string, unknown>,
): AvailabilityMap<"receiveToken"> {
  const metadata = entry.metadata;
  const rawToken =
    typeof metadata === "object" && metadata !== null
      ? (metadata as Record<string, unknown>).rawToken
      : undefined;
  // Entries built by buildReceiveHistoryEntry carry the token in
  // metadata.rawToken rather than entry.token, so accept either.
  const hasToken =
    entry.token != null ||
    (typeof rawToken === "string" && rawToken.length > 0);
  const id = entry.id as string | undefined;
  const isScanPlaceholder = id?.startsWith("receive-") ?? false;
  const isRedeemed = !isScanPlaceholder;
  const isPending = entry.state === "executing";
  logger.debug("screenActions.availability.receiveToken.context", {
    state: String(entry.state ?? ""),
    hasToken,
    hasId: !!id,
    isScanPlaceholder,
    isRedeemed,
    isPending,
  });

  return {
    redeem: { available: !isRedeemed && !isPending && hasToken },
    back: { available: true },
  };
}

function mintQuoteAvailability(
  entry: Record<string, unknown>,
): AvailabilityMap<"mintQuote"> {
  const state = entry.state as string | undefined;
  const isPaid = state === "ISSUED" || state === "PAID";
  logger.debug("screenActions.availability.mintQuote.context", {
    state: state ?? null,
    isPaid,
  });

  return {
    copy: { available: !isPaid },
    share: { available: !isPaid },
    back: { available: true },
  };
}

function meltQuoteAvailability(
  entry: Record<string, unknown>,
): AvailabilityMap<"meltQuote"> {
  const state = entry.state as string | undefined;
  const quoteId = entry.quoteId as string | undefined;
  const isPaid = state === "PAID";
  const isPending = state === "PENDING";
  const isPreview = !quoteId;
  logger.debug("screenActions.availability.meltQuote.context", {
    state: state ?? null,
    hasQuoteId: !!quoteId,
    isPaid,
    isPending,
    isPreview,
  });

  return {
    pay: { available: !isPaid && !isPending && state === "UNPAID" },
    cancel: { available: !isPreview && (state === "UNPAID" || isPending) },
    back: { available: true },
  };
}

/**
 * A melt is paid from its own preview only. Pay is offered when that is what
 * the payment machine is on, and not for any other payment on screen.
 */
export function payForCurrentPayment(
  pay: ActionAvailability,
  isCurrent: boolean,
): ActionAvailability {
  if (!pay.available || isCurrent) return pay;
  return {
    available: false,
    reason: "This payment is no longer open to pay",
    reasonCode: "not-current-payment",
  };
}

/** `reasonCode` of a Pay that fetches a new quote instead of paying this one. */
export const REQUOTE_REASON_CODE = "quote-requote";

/**
 * Pay on a melt quote, given what the screen's timeline concluded. The
 * timeline is the one judge of a quote's expiry (its clock and its rule), so
 * a screen that says "Quote expired" never offers a live Pay under it. A
 * preview the payment flow is still holding can be re-quoted: Pay then fetches
 * a fresh quote and shows it before anything is paid. Anything else that has
 * expired cannot be paid at all. A quote whose expiry could not be read may
 * have expired, and is offered no more than one that has.
 */
export function meltQuotePayAvailability(
  pay: ActionAvailability,
  timeline: { outcome: { kind: string } } | null | undefined,
  options: { canRequote: boolean; expiryUnknown?: boolean },
): ActionAvailability {
  const expired = timeline?.outcome.kind === "expired";
  if (!pay.available || (!expired && !options.expiryUnknown)) return pay;
  const reason = expired ? "This quote expired" : "This quote may have expired";
  return options.canRequote
    ? {
        available: true,
        reason: `${reason}. Get a new one to see the fee before paying.`,
        reasonCode: REQUOTE_REASON_CODE,
      }
    : {
        available: false,
        reason,
        reasonCode: expired ? "quote-expired" : "quote-expiry-unknown",
      };
}

function paymentRequestAvailability(
  entry: Record<string, unknown>,
): AvailabilityMap<"paymentRequest"> {
  const phase = decodePaymentRequestEntryPhase(entry);
  logger.debug("screenActions.availability.paymentRequest.context", {
    phase: phase.kind,
  });
  const actions = (confirm: boolean, cancel: boolean) => ({
    confirm: { available: confirm },
    cancel: { available: cancel },
    back: { available: true },
  });
  switch (phase.kind) {
    case "preview":
      return actions(true, true);
    case "delivered":
    case "undelivered":
      return actions(false, false);
    case "rolledBack":
    case "unrecognised":
      return actions(false, true);
    default: {
      const unreachable: never = phase;
      return unreachable;
    }
  }
}

function amountEntryAvailability(
  entry: Record<string, unknown>,
): AvailabilityMap<"amountEntry"> {
  const effectiveRaw = entry.effectiveAmount as
    { value?: unknown; unit?: unknown } | undefined;
  const effectiveAmount =
    typeof effectiveRaw?.value === "number" &&
    Number.isFinite(effectiveRaw.value)
      ? effectiveRaw.value
      : 0;
  const destination = entry.destination as string | undefined;
  const isSendEcash = destination === "sendEcash";
  const isMeltQuote = destination === "meltQuote";
  const isMintQuote = destination === "mintQuote";
  const isPaymentRequest = destination === "paymentRequest";
  const isSendSideAmountEntry = isSendEcash || isMeltQuote;
  const meltTarget =
    typeof entry.meltTarget === "string" ? entry.meltTarget : "";
  const hasMeltTarget = meltTarget.length > 0;
  // A lock the flow was SEEDED with — a scanned wallet receive key, a Nut
  // Drop's protocol lock — is a requirement, not a preference. It is already
  // validated, so this screen offers no alternative rail and no duration
  // picker; the optional "would you like to lock this?" path seeds nothing
  // and keeps the full menu.
  const seededLockPubkey =
    typeof entry.p2pkLockPubkey === "string" && entry.p2pkLockPubkey.length > 0
      ? entry.p2pkLockPubkey
      : isRecord(entry.p2pkLock) && typeof entry.p2pkLock.pubkey === "string"
        ? entry.p2pkLock.pubkey
        : "";
  const hasSeededLock = isSendEcash && seededLockPubkey.length > 0;
  // A NUT-10 P2PK condition on a scanned request: the payment IS locked, so
  // the menu must not call it plain ecash.
  const paymentRequestIsLocked =
    isPaymentRequest &&
    typeof entry.paymentRequestLockPubkey === "string" &&
    entry.paymentRequestLockPubkey.length > 0;
  // Lightning, onchain and locked ecash all need the mint (a melt, a mint
  // quote, or a swap to lock). Plain ecash does not: it has an offline path
  // from held proofs, with round-up / round-down when they don't match.
  const deviceOffline = entry.offline === true;
  const needsMintReason = deviceOffline
    ? "Needs the mint, and you're offline"
    : entry.mintUnreachable === true
      ? "Needs the mint, which isn't responding"
      : undefined;
  const hasFiatToggle =
    typeof entry.fiatCurrency === "string" &&
    entry.fiatCurrency.length > 0 &&
    typeof entry.btcPrice === "number" &&
    entry.btcPrice > 0;
  logger.debug("screenActions.availability.amountEntry.context", {
    effectiveAmount,
    destination: destination ?? null,
    hasMeltTarget,
    hasFiatToggle,
    isSendEcash,
    isMeltQuote,
    isMintQuote,
    isPaymentRequest,
  });

  // The Next menu surfaces applicable rails and disables the ones that do not
  // apply to the current flow. Onchain is only listed when at least one trusted
  // mint advertises the relevant method for this direction. This
  // mirrors the Copy menu's "always-visible, per-variant availability" shape
  // so the UX is consistent across the app: users see every possible payment
  // method, learn which ones exist, and get a reason string for anything
  // currently unavailable.
  //
  // Gate on effectiveSatAmount rather than the raw numericValue so fiat-mode
  // entries that round to zero sats (e.g. "$0.000001") don't enable the
  // button and produce a silent no-op when the handler — which only sees
  // effectiveSatAmount — early-returns.
  const nextCanFire = effectiveAmount >= 1 && Number.isFinite(effectiveAmount);
  const unit = typeof entry.unit === "string" ? entry.unit : "sat";
  const methodContext = readMethodContext(entry);
  const selectedMintUrl = getSelectedMintUrl(entry);

  // Whether the entered amount outstrips the spendable balance. A single
  // ecash/lightning payment draws from one mint, and the wallet can send from
  // whichever mint holds the most, so the true ceiling is the richest single
  // mint balance — not the currently selected mint (a poorer pinned mint must
  // not flag an amount the wallet could still cover elsewhere). Only the spend
  // flows can overspend; receive (mintQuote) has no balance ceiling. Computed
  // here, beside the per-rail balance checks, so the UI never re-derives it.
  const balanceValues = Object.values(methodContext?.mintBalances ?? {});
  const spendableAmount =
    balanceValues.length > 0 ? Math.max(...balanceValues) : 0;
  const isSpendDestination = isSendEcash || isMeltQuote || isPaymentRequest;
  const exceedsBalance =
    isSpendDestination &&
    effectiveAmount > 0 &&
    effectiveAmount > spendableAmount;
  const receiveLightningRequirement: MintMethodRequirement = {
    operation: "mint",
    method: "bolt11",
    unit,
  };
  const receiveOnchainRequirement: MintMethodRequirement = {
    operation: "mint",
    method: "onchain",
    unit,
  };
  const sendLightningRequirement: MintMethodRequirement = {
    operation: "melt",
    method: "bolt11",
    unit,
  };
  const sendOnchainRequirement: MintMethodRequirement = {
    operation: "melt",
    method: "onchain",
    unit,
  };
  const receiveLightningAvailability = getAmountAvailability(
    methodContext,
    receiveLightningRequirement,
    effectiveAmount,
    selectedMintUrl,
  );
  const receiveOnchainSupported = methodContextHasSupportingMint(
    methodContext,
    receiveOnchainRequirement,
  );
  const receiveOnchainAvailability = getAmountAvailability(
    methodContext,
    receiveOnchainRequirement,
    effectiveAmount,
    selectedMintUrl,
  );
  const sendLightningAvailability = getAmountAvailability(
    methodContext,
    sendLightningRequirement,
    effectiveAmount,
    selectedMintUrl,
    { requireBalance: true },
  );
  const receiveLightningCompatible = hasCompatibleCandidate(
    receiveLightningAvailability,
    true,
  );
  const receiveOnchainCompatible = hasCompatibleCandidate(
    receiveOnchainAvailability,
    false,
  );
  const sendLightningCompatible = hasCompatibleCandidate(
    sendLightningAvailability,
    true,
  );
  const sendOnchainSupported = methodContextHasSupportingMint(
    methodContext,
    sendOnchainRequirement,
  );
  const sendOnchainAvailability = getAmountAvailability(
    methodContext,
    sendOnchainRequirement,
    effectiveAmount,
    selectedMintUrl,
    { requireBalance: true },
  );
  const sendOnchainCompatible = hasCompatibleCandidate(
    sendOnchainAvailability,
    true,
  );

  // A scanned/pasted melt target has a FIXED method — an onchain address is
  // paid onchain, never "over Lightning". Drives which Next variants apply so
  // the menu never offers Lightning for a bc1 (or vice-versa).
  const meltTargetMethod =
    isMeltQuote && hasMeltTarget ? meltMethodForTarget(meltTarget) : null;
  const meltTargetIsOnchain = meltTargetMethod === "onchain";

  // ── ecash ──────────────────────────────────────────────────────────
  let ecashAvailable = false;
  let ecashDescription: string | undefined;
  let ecashReason: string | undefined;
  let ecashLabel = "as Ecash";
  const hasAccountMint =
    methodContext != null && accountMintUrls(methodContext).length > 0;
  if (isMintQuote) {
    // Receive "as Ecash" = a single-use NUT-18 payment request. Mints never
    // advertise NUT-18 (wallet-to-wallet), so any of the ACCOUNT's mints
    // qualifies — never one across the testnut split, whose ecash would land
    // in the other account under the same real unit.
    ecashAvailable = nextCanFire && hasAccountMint;
    ecashDescription = "Request as a Cashu payment request";
    if (!hasAccountMint) ecashReason = "No trusted mints";
  } else if (isMeltQuote) {
    ecashReason = meltTargetIsOnchain
      ? "Onchain destination"
      : "Lightning destination";
  } else if (isPaymentRequest) {
    // A payment request is delivered over the network to its requester.
    ecashAvailable = nextCanFire && !deviceOffline;
    if (deviceOffline)
      ecashReason = "Needs a connection to reach the requester";
    ecashDescription = paymentRequestIsLocked
      ? "Send a Cashu payment request, locked to its key"
      : "Send a Cashu payment request";
    ecashLabel = paymentRequestIsLocked
      ? "as Locked Ecash (payment request)"
      : "as Ecash (payment request)";
  } else if (isSendEcash) {
    ecashAvailable = nextCanFire;
    ecashDescription = "Send as a Cashu token";
  } else {
    ecashReason = "Unavailable";
  }

  // ── lightning ──────────────────────────────────────────────────────
  // When a concrete meltTarget is present, surface it in the description so
  // the user sees exactly what's about to be paid — `user@domain` for lud16 /
  // NIP-05 targets, truncated middle for bolt11 / LNURL strings.
  const truncateMiddle = (value: string, head: number, tail: number): string =>
    value.length <= head + tail + 1
      ? value
      : `${value.slice(0, head)}…${value.slice(-tail)}`;
  const formatLightningTarget = (target: string): string => {
    const trimmed = target.trim();
    const at = trimmed.lastIndexOf("@");
    if (at > 0) {
      // `npub1…@npub.cash` is 70-odd characters of bech32 that reads as noise
      // and leaves no room for the caveat that has to travel with it. The
      // domain is the part that carries meaning here, so keep it whole.
      const [local, domain] = [trimmed.slice(0, at), trimmed.slice(at + 1)];
      return local.length > 20
        ? `${truncateMiddle(local, 10, 6)}@${domain}`
        : trimmed;
    }
    if (trimmed.length <= 18) return trimmed;
    return truncateMiddle(trimmed, 9, 9);
  };

  // An npub.cash melt target is the "recipient has no Lightning address"
  // fallback — every Nostr pubkey is payable at <npub>@npubx.cash, but the
  // menu must say where the money actually goes instead of a generic
  // "as Lightning" (npub.cash is the marketing name; npubx.cash the host).
  // Only a target the app synthesized for a recipient with no published
  // Lightning address gets the caution. An `@npub.cash` / `@npubx.cash`
  // address the recipient published themselves is a normal Lightning target.
  const meltTargetIsNpc = entry.meltTargetIsNpcFallback === true;
  const lightningLabel = meltTargetIsNpc
    ? "as Lightning (npub.cash)"
    : "as Lightning";
  // npub.cash is a custodial service we picked on their behalf because they
  // advertised no Lightning address. It is reachable for every pubkey, which
  // is exactly why it can look like a confirmed destination when it is not —
  // so the caveat travels with the option, not in a help page.
  const NPC_CAUTION =
    "They haven't published a Lightning address. npub.cash accepts payments for any Nostr key, but only they can claim it, so check they use it.";

  let lightningAvailable = false;
  let lightningDescription: string | undefined;
  let lightningReason: string | undefined;
  if (isMintQuote) {
    lightningAvailable = nextCanFire && receiveLightningCompatible;
    lightningDescription = "Create a Lightning invoice";
    if (!receiveLightningCompatible) {
      lightningReason = methodAmountReason(
        receiveLightningAvailability,
        "No trusted mint supports Lightning receive",
      );
    }
  } else if (isMeltQuote) {
    if (meltTargetIsOnchain) {
      // A bitcoin address is paid onchain, not over Lightning — leave the
      // Lightning variant simply disabled (no reason text; the onchain variant
      // carries the action).
    } else {
      lightningAvailable = nextCanFire && sendLightningCompatible;
      lightningDescription = meltTargetIsNpc
        ? `Pay ${formatLightningTarget(meltTarget)}. ${NPC_CAUTION}`
        : hasMeltTarget
          ? `Pay ${formatLightningTarget(meltTarget)} over Lightning`
          : "Pay over Lightning";
      if (!sendLightningCompatible) {
        lightningReason = methodAmountReason(
          sendLightningAvailability,
          "No trusted mint can pay over Lightning",
        );
      }
    }
  } else if (isPaymentRequest) {
    lightningReason = "Not supported for payment requests";
  } else if (isSendEcash) {
    if (hasMeltTarget) {
      lightningAvailable = nextCanFire && sendLightningCompatible;
      lightningDescription = meltTargetIsNpc
        ? `Pay ${formatLightningTarget(meltTarget)}. ${NPC_CAUTION}`
        : `Pay ${formatLightningTarget(meltTarget)} over Lightning`;
      if (!sendLightningCompatible) {
        lightningReason = methodAmountReason(
          sendLightningAvailability,
          "No trusted mint can pay over Lightning",
        );
      }
    } else {
      lightningReason = "No Lightning target";
    }
  } else {
    lightningReason = "Unavailable";
  }

  // ── onchain ────────────────────────────────────────────────────────
  // Surface onchain receive when a mint advertises onchain minting; surface
  // onchain SEND (NUT-30 melt) whenever the melt target IS a bitcoin address,
  // with availability gated on a trusted mint that can serve it.
  const receiveOnchainImplemented = isMethodImplemented(
    receiveOnchainRequirement,
  );
  const showOnchainReceive =
    isMintQuote && receiveOnchainImplemented && receiveOnchainSupported;
  const showOnchainSend = isMeltQuote && meltTargetIsOnchain;
  const onchainAvailable = showOnchainReceive
    ? nextCanFire && receiveOnchainCompatible
    : showOnchainSend
      ? nextCanFire && sendOnchainSupported && sendOnchainCompatible
      : false;
  const onchainDescription = showOnchainReceive
    ? "Create an onchain receive address"
    : showOnchainSend
      ? "Pay to an onchain address"
      : undefined;
  const onchainReason = showOnchainReceive
    ? receiveOnchainCompatible
      ? undefined
      : methodAmountReason(
          receiveOnchainAvailability,
          "No trusted mint can create an onchain receive address",
        )
    : showOnchainSend
      ? // The "not supported" message shows ONLY when no trusted mint can melt
        // onchain — never as a blanket "coming soon".
        !sendOnchainSupported
        ? "No trusted mint supports onchain sending"
        : !sendOnchainCompatible
          ? methodAmountReason(
              sendOnchainAvailability,
              "No trusted mint can send onchain",
            )
          : undefined
      : undefined;

  const lightningNeedsMint = !!needsMintReason && lightningAvailable;
  const onchainNeedsMint = !!needsMintReason && onchainAvailable;
  const lockedAvailable = ecashAvailable && !needsMintReason;
  const lockedReason = needsMintReason ?? ecashReason;

  // Base order — available entries bubble to the top via a stable sort below
  // so the user sees executable options first and disabled/"coming soon" rows
  // sink to the bottom.
  // A required lock collapses the menu to the one thing that can happen.
  // Showing "as Ecash" beside it would offer a bearer token the flow cannot
  // produce, and Lightning would silently drop the lock entirely.
  const baseVariants = hasSeededLock
    ? [
        {
          id: "locked-ecash",
          label: "as Locked Ecash",
          icon: "mdi:lock-outline",
          available: lockedAvailable,
          description: "Lock a Cashu token to its recipient",
          ...(lockedReason ? { reason: lockedReason } : {}),
        },
      ]
    : [
        {
          id: "ecash",
          label: ecashLabel,
          icon: "ph:coins",
          available: ecashAvailable,
          ...(ecashDescription ? { description: ecashDescription } : {}),
          ...(ecashReason ? { reason: ecashReason } : {}),
        },
        {
          id: "lightning",
          label: lightningLabel,
          icon: "mingcute:lightning-fill",
          available: lightningAvailable && !lightningNeedsMint,
          ...(lightningDescription
            ? { description: lightningDescription }
            : {}),
          ...(lightningNeedsMint
            ? { reason: needsMintReason }
            : lightningReason
              ? { reason: lightningReason }
              : {}),
          // Dimming already says a disabled row can't be used; the caution
          // tint is only for an option the user can actually pick.
          ...(meltTargetIsNpc && lightningAvailable && !lightningNeedsMint
            ? { isCaution: true }
            : {}),
        },
        ...(isSendEcash
          ? [
              {
                id: "locked-ecash",
                label: "as Locked Ecash",
                icon: "mdi:lock-outline",
                available: lockedAvailable,
                description: "Lock a Cashu token to its recipient",
                ...(lockedReason ? { reason: lockedReason } : {}),
              },
            ]
          : []),
        ...(showOnchainReceive || showOnchainSend
          ? [
              {
                id: "onchain",
                label: "as Onchain",
                icon: "hugeicons:blockchain-01",
                available: onchainAvailable && !onchainNeedsMint,
                ...(onchainDescription
                  ? { description: onchainDescription }
                  : {}),
                ...(onchainNeedsMint
                  ? { reason: needsMintReason }
                  : onchainReason
                    ? { reason: onchainReason }
                    : {}),
              },
            ]
          : []),
      ];
  const nextVariants = baseVariants
    .map((v, i) => ({ v, i }))
    .sort((a, b) => {
      if (a.v.available !== b.v.available) return a.v.available ? -1 : 1;
      return a.i - b.i;
    })
    .map(({ v }) => v);
  const hasAvailableNextVariant = nextVariants.some(
    (variant) => variant.available,
  );
  const nextUnavailableReason =
    nextVariants.find(
      (variant) =>
        !variant.available && variant.id !== "ecash" && variant.reason,
    )?.reason ??
    nextVariants.find((variant) => !variant.available && variant.reason)
      ?.reason;
  // A below-minimum amount is a transient typing state, not an error — the user
  // is on their way up to the minimum. Flag it so the UI renders a neutral hint
  // ("Minimum X") instead of a red problem, matching how onchain receive only
  // surfaces the floor at submit time. Keyed off the bounds reason CODE (not the
  // localized string) across the rails that back the shown send variants.
  const nextReasonBelowMin =
    !hasAvailableNextVariant &&
    [sendLightningAvailability, sendOnchainAvailability].some(
      (availability) =>
        availability?.amountBoundsReason?.code === "AMOUNT_BELOW_MINT_MIN",
    );
  // One line per Next-menu method carrying every input to its verdict, so an
  // enabled or disabled row can be explained from the log alone. `rule` is the
  // expression that decided `available` in this flow; `conditions` are its
  // operands; `mints` is each trusted mint's verdict for the rail behind it.
  // The method id is part of the event name because the app logger drops a
  // repeat of the same event name inside its dedup window.
  const flow = isMintQuote
    ? "mintQuote"
    : isMeltQuote
      ? "meltQuote"
      : isPaymentRequest
        ? "paymentRequest"
        : isSendEcash
          ? "sendEcash"
          : "unknown";
  const sharedConditions = {
    effectiveAmount,
    unit,
    nextCanFire,
    methodContextPresent: methodContext != null,
    trustedMintCount: methodContext?.trustedMintUrls.length ?? null,
    selectedMintUrl: selectedMintUrl ?? null,
    hasMeltTarget,
    meltTargetMethod,
  };
  logger.info("screenActions.availability.amountEntry.method.ecash", {
    id: "ecash",
    flow,
    shown: true,
    available: ecashAvailable,
    reason: ecashReason ?? null,
    rule: isMintQuote
      ? "nextCanFire && hasAccountMint"
      : isPaymentRequest || isSendEcash
        ? "nextCanFire"
        : isMeltQuote
          ? "never: a melt target is paid over its own rail, not as ecash"
          : "never: unknown destination",
    conditions: { ...sharedConditions, hasAccountMint },
    mints: null,
  });
  const lightningUsesReceiveRail = isMintQuote;
  const lightningUsesSendRail =
    (isMeltQuote && !meltTargetIsOnchain) || (isSendEcash && hasMeltTarget);
  logger.info("screenActions.availability.amountEntry.method.lightning", {
    id: "lightning",
    flow,
    shown: true,
    available: lightningAvailable,
    reason: lightningReason ?? null,
    rule: lightningUsesReceiveRail
      ? "nextCanFire && receiveLightningCompatible"
      : lightningUsesSendRail
        ? "nextCanFire && sendLightningCompatible"
        : isMeltQuote
          ? "never: the melt target is a bitcoin address"
          : isPaymentRequest
            ? "never: payment requests are ecash only"
            : isSendEcash
              ? "never: no Lightning target on this send"
              : "never: unknown destination",
    conditions: {
      ...sharedConditions,
      // With no method context the Lightning rails assume a compatible mint.
      receiveLightningCompatible,
      sendLightningCompatible,
      sendRequiresBalance: true,
      amountBoundsReasonCode:
        (lightningUsesReceiveRail
          ? receiveLightningAvailability
          : sendLightningAvailability
        )?.amountBoundsReason?.code ?? null,
    },
    mints: lightningUsesReceiveRail
      ? describeMints(receiveLightningAvailability)
      : lightningUsesSendRail
        ? describeMints(sendLightningAvailability)
        : null,
  });
  logger.info("screenActions.availability.amountEntry.method.onchain", {
    id: "onchain",
    flow,
    shown: showOnchainReceive || showOnchainSend,
    available: onchainAvailable,
    reason: onchainReason ?? null,
    rule: showOnchainReceive
      ? "nextCanFire && receiveOnchainCompatible"
      : showOnchainSend
        ? "nextCanFire && sendOnchainSupported && sendOnchainCompatible"
        : isMintQuote
          ? "hidden: shown on receive only when receiveOnchainImplemented && receiveOnchainSupported"
          : "hidden: shown on send only when the melt target is a bitcoin address",
    conditions: {
      ...sharedConditions,
      receiveOnchainImplemented,
      receiveOnchainSupported,
      // With no method context onchain receive assumes NO compatible mint.
      receiveOnchainCompatible,
      meltTargetIsOnchain,
      sendOnchainSupported,
      sendOnchainCompatible,
      sendRequiresBalance: true,
      amountBoundsReasonCode:
        (showOnchainSend ? sendOnchainAvailability : receiveOnchainAvailability)
          ?.amountBoundsReason?.code ?? null,
    },
    mints: showOnchainSend
      ? describeMints(sendOnchainAvailability)
      : isMintQuote
        ? describeMints(receiveOnchainAvailability)
        : null,
  });
  logger.info("screenActions.availability.amountEntry.result", {
    destination: destination ?? null,
    effectiveAmount,
    nextCanFire,
    hasAvailableNextVariant,
    spendableAmount,
    exceedsBalance,
    nextUnavailableReason: nextUnavailableReason ?? null,
    variantSummary: nextVariants.map((variant) => ({
      id: variant.id,
      available: variant.available,
      reason: variant.reason ?? null,
    })),
    showOnchainReceive,
    showOnchainSend,
  });

  return {
    setInput: { available: true },
    toggle: { available: hasFiatToggle },
    next: {
      available: nextCanFire && hasAvailableNextVariant,
      ...(nextCanFire && !hasAvailableNextVariant && nextUnavailableReason
        ? { reason: nextUnavailableReason }
        : {}),
      ...(nextCanFire && nextReasonBelowMin
        ? { reasonCode: "AMOUNT_BELOW_MINT_MIN" }
        : {}),
      exceedsBalance,
      variants: nextVariants,
    },
    // Paste / Scan QR re-route the flow to a new destination; once a scanned
    // or pasted target is already fixed on the entry they no longer apply.
    paste: { available: isSendSideAmountEntry && !hasMeltTarget },
    scanQr: { available: isSendSideAmountEntry && !hasMeltTarget },
    cancel: { available: true },
    back: { available: true },
  };
}

function mintInfoAvailability(
  entry: Record<string, unknown>,
): AvailabilityMap<"mintInfo"> {
  const isTrusted = entry.isTrusted === true;
  const hasMintUrl =
    typeof entry.mintUrl === "string" && entry.mintUrl.length > 0;
  logger.debug("screenActions.availability.mintInfo.context", {
    isTrusted,
    hasMintUrl,
  });
  return {
    trust: { available: !isTrusted },
    copy: { available: hasMintUrl },
    share: { available: hasMintUrl },
    back: { available: true },
  };
}

function mintSelectorAvailability(
  entry: Record<string, unknown>,
): AvailabilityMap<"mintSelector"> {
  const items = entry.items;
  const hasItems = Array.isArray(items) && items.length > 0;
  const isManagement = !entry.destination;
  logger.debug("screenActions.availability.mintSelector.context", {
    hasItems,
    itemCount: Array.isArray(items) ? items.length : 0,
    isManagement,
    destination:
      typeof entry.destination === "string" ? entry.destination : null,
  });

  return {
    select: { available: hasItems },
    getInfo: { available: isManagement },
    addMint: { available: isManagement },
    cancel: { available: true },
    back: { available: true },
  };
}

function receiveHubAvailability(
  entry: Record<string, unknown>,
): AvailabilityMap<"receiveHub"> {
  const isReceiveHub =
    entry.type === "receive" &&
    typeof entry.id === "string" &&
    entry.id === "receive-hub";
  const unit = typeof entry.unit === "string" ? entry.unit : undefined;
  const methodContext = readMethodContext(entry);
  const canReceiveLightning = methodContextHasSupportingMint(methodContext, {
    operation: "mint",
    method: "bolt11",
    unit: unit ?? "sat",
  });
  // Nut Drop is sat-pinned at the protocol level (the advertised standing
  // request names `sat`), so the row explains itself on a fiat account rather
  // than opening a surface that could never be paid.
  const isBitcoinAccount = (unit ?? "sat") === "sat";
  logger.debug("screenActions.availability.receiveHub.context", {
    isReceiveHub,
    unit: unit ?? null,
    canReceiveLightning,
    isBitcoinAccount,
  });

  return {
    qrDisplay: { available: isReceiveHub },
    scanQr: { available: isReceiveHub },
    fixedAmount: {
      available: isReceiveHub && canReceiveLightning,
      ...(!canReceiveLightning
        ? { reason: "No trusted mint supports Lightning receive" }
        : {}),
    },
    paste: { available: isReceiveHub },
    nutDrop: {
      available: isReceiveHub && isBitcoinAccount,
      ...(!isBitcoinAccount
        ? { reason: "Nut Drops are sats — switch to your Bitcoin account" }
        : {}),
    },
    back: { available: true },
  };
}

function receiveAvailability(
  entry: Record<string, unknown>,
): AvailabilityMap<"receive"> {
  const hasNpc =
    typeof entry.npcAddress === "string" && entry.npcAddress.length > 0;
  const hasP2pk = typeof entry.p2pkKey === "string" && entry.p2pkKey.length > 0;
  const isReceiveHub =
    entry.type === "receive" &&
    typeof entry.id === "string" &&
    entry.id === "receive-hub";
  const unit = typeof entry.unit === "string" ? entry.unit : undefined;
  const hubLoaded = isReceiveHub;
  const methodContext = readMethodContext(entry);
  // The receive-rail pickers open whenever ANY trusted mint could serve the
  // rail — mirroring the rail tab's own visibility gate.
  const canReceiveBolt12 = methodContextHasSupportingMint(methodContext, {
    operation: "mint",
    method: "bolt12",
    unit: unit ?? "sat",
  });
  const canReceiveOnchain = methodContextHasSupportingMint(methodContext, {
    operation: "mint",
    method: "onchain",
    unit: unit ?? "sat",
  });
  logger.debug("screenActions.availability.receive.context", {
    hasNpc,
    hasP2pk,
    isReceiveHub,
    unit: unit ?? null,
    canReceiveBolt12,
    canReceiveOnchain,
  });

  return {
    copy: { available: hasNpc || hasP2pk },
    share: { available: hasNpc || hasP2pk },
    changeNpcMint: { available: hubLoaded && hasNpc && unit === "sat" },
    changeBolt12Mint: { available: hubLoaded && canReceiveBolt12 },
    changeOnchainMint: { available: hubLoaded && canReceiveOnchain },
    back: { available: true },
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const AVAILABILITY_FNS: {
  [S in ScreenType]: (
    entry: Record<string, unknown>,
    now?: number,
  ) => AvailabilityMap<S>;
} = {
  sendToken: sendTokenAvailability,
  receiveToken: receiveTokenAvailability,
  mintQuote: mintQuoteAvailability,
  meltQuote: meltQuoteAvailability,
  paymentRequest: paymentRequestAvailability,
  receiveHub: receiveHubAvailability,
  receive: receiveAvailability,
  mintInfo: mintInfoAvailability,
  amountEntry: amountEntryAvailability,
  mintSelector: mintSelectorAvailability,
};

/**
 * Pure function — derives which actions are available from the history entry.
 * No side-effects, no React, no wallet dependencies.
 */
export function getAvailableActions<S extends ScreenType>(
  screenType: S,
  entry: Record<string, unknown>,
  // Injectable so a lock's "reclaimable from" boundary is testable without
  // fake timers; every other screen ignores it.
  now: number = Date.now(),
): Record<ScreenActionName[S], ActionAvailability> {
  const fn = AVAILABILITY_FNS[screenType] as (
    e: Record<string, unknown>,
    n?: number,
  ) => Record<ScreenActionName[S], ActionAvailability>;
  const availability = fn(entry, now);
  logger.info("screenActions.availability.result", {
    screenType,
    entryType: typeof entry.type === "string" ? entry.type : null,
    entryState: typeof entry.state === "string" ? entry.state : null,
    actionSummary: summarizeAvailabilityMap(availability),
  });
  return availability;
}
