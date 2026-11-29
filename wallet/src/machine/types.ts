import type { MeltPayTarget } from "./meltPayTarget";
import type { MeltOperationLike } from "../screen-actions/createManager";
import type { P2pkLockSpec } from "../p2pk";
import type {
  AnnotatedOption,
  MintCandidate,
  MintListItem,
  ParsedPaymentInput,
  PaymentOption,
  ResolvedIntent,
  WalletContext,
  AmountEntryConstraints,
  Detectors,
  MintMethodRequirement,
} from "../types";
// ---------------------------------------------------------------------------
// Flow Steps — every state the machine can be in
// ---------------------------------------------------------------------------

export type FlowStep =
  | "idle"
  | "selectDestination"
  | "chooseOption"
  | "chooseFallbackOption"
  | "chooseSendFallback"
  | "enterAmount"
  | "selectMint"
  | "chooseProofs"
  | "enterSendMemo"
  | "receiveToken"
  | "confirmSend"
  | "sendComplete"
  | "paymentRequestHandOver"
  | "navigateToMeltPreview"
  | "navigateToPaymentRequest"
  | "createMintQuote"
  | "mintQuoteCreated"
  | "createPaymentRequestReceive"
  | "paymentRequestReceived"
  | "openMint"
  | "openProfile"
  | "receiveHub"
  | "navigateToReceive"
  | "reviewMint"
  | "dismiss"
  | "error";

export type Destination = AmountEntryConstraints["destination"];

/**
 * How an ecash-send flow was entered. `destination: 'sendEcash'` alone can't
 * distinguish the Send chooser's "Create Ecash" method from scan/paste/contact
 * launches that resolve to the same destination, and the amount screen needs
 * that distinction to render entry-appropriate chrome (a single "Create ecash"
 * action instead of Next + Paste + Scan).
 */
export type SendEntrySource = "createEcash" | "scan" | "paste" | "contact";

// Additive: coco supports bolt11/bolt12/onchain for both mint and melt. bolt12
// is a first-class SEND (melt) method here; widening is safe (union values are
// only added, never removed/renamed — no persisted-enum break).
export type PaymentQuoteMethod = "bolt11" | "bolt12" | "onchain";
export type MintQuoteMethod = PaymentQuoteMethod;
export type MeltQuoteMethod = PaymentQuoteMethod;

/**
 * Which selection a mint pick updates: the flow/preferred mint ('selected'),
 * the npub.cash mint ('npc'), or the per-method "Receiving with" mint backing
 * a standing reusable-quote rail ('bolt12' / 'onchain'). Non-'selected'
 * scopes are persist-only — they never advance a receive/send flow.
 */
export type MintSelectorScope = "npc" | "selected" | "bolt12" | "onchain";

/** The persist-only receive-rail scopes ('bolt12' / 'onchain'). */
export type ReceiveMethodScope = Extract<
  MintSelectorScope,
  "bolt12" | "onchain"
>;

export type ReceiveExecutePendingReason = "network";

export type ReceiveExecuteFinalizedResult = {
  status?: "finalized";
  historyEntry: string;
  hadP2PKProofs?: boolean;
};

export type ReceiveExecutePendingResult = {
  status: "pending";
  operationId: string;
  historyEntry: string;
  pendingReason: ReceiveExecutePendingReason;
  message?: string;
  hadP2PKProofs?: boolean;
};

export type ReceiveExecuteResult =
  ReceiveExecuteFinalizedResult | ReceiveExecutePendingResult;

// ---------------------------------------------------------------------------
// Recipient identity — populated by `operations.resolveRecipientPubkey`
// (Lightning Address → Nostr hex pubkey via NIP-05) and
// `operations.resolveRecipientProfile` (pubkey → Nostr kind-0 metadata).
// Both run as fire-and-forget side effects from `send()` so they never
// block the flow; consumer UIs read whichever fields have landed.
// ---------------------------------------------------------------------------

export interface RecipientProfile {
  displayName: string;
  avatarUrl: string | null;
  nip05: string | null;
}

/**
 * A melt quote created BEFORE the user confirms (BTC-05 quote-first). The
 * machine creates it when routing to the melt preview so the confirm screen
 * can show the mint's real `fee_reserve` and the amount+fee total; Pay then
 * executes against THIS quote (via `executeMelt`'s `quoteId`), so the
 * displayed fee is the charged fee. Preparing the operation (which reserves
 * proofs) still happens only at Pay time — an abandoned preview's quote
 * simply expires at the mint.
 */
export interface MeltQuotePreview {
  quoteId: string;
  /** Unix seconds; absent only for legacy/custom quote adapters. */
  expiresAt?: number;
  /** Mint-quoted amount in minor units of `unit` (the debit basis). */
  quoteAmount: number;
  /** Mint `fee_reserve` in minor units of `unit`. */
  feeReserve: number;
  unit: string;
  method: MeltQuoteMethod;
  /** Inputs the quote was created against — validity matching only. */
  mintUrl: string;
  meltTarget: string;
  /** Flow amount (minor units of `unit`) the quote was created for. */
  flowAmount: number;
}

export interface AmountEntryDisplayMetadata {
  inputMode: "unit" | "fiat";
  rawInput: string;
  fiatCurrency: string | null;
  fiatSymbol: string | null;
  btcPrice: number;
  displayFiat: number | null;
  /** Minor-unit equivalent of the entry (sats on sat account, cents on fiat). */
  displayAmount: number;
  /** Unit the entry was denominated in. */
  unit: string;
  autoOptimized: boolean;
}

// ---------------------------------------------------------------------------
// Step Data — typed payload delivered to each handler
// ---------------------------------------------------------------------------

/**
 * Where a melt preview is. A successful melt keeps the step (the person is
 * already on the screen) and moves it to `settled`, which no Pay or mint
 * change can leave: paying again would pay twice. An `unconfirmed` melt
 * may still pay, so the same guard holds it until a new intent starts.
 */
export type MeltPreviewPhase =
  | { kind: "preview" }
  | { kind: "settled"; historyEntry: string }
  | { kind: "unconfirmed"; operationId: string };

/**
 * Where a payment request preview is. Besides `preview` and `settled`
 * (delivered), `undelivered` means its ecash left the wallet, was not
 * confirmed delivered and could not be taken back: the recipient may hold
 * it, so this preview must not send again.
 */
export type PaymentRequestPreviewPhase =
  | Exclude<MeltPreviewPhase, { kind: "unconfirmed" }>
  | { kind: "undelivered"; operationId: string };

export interface StepDataMap {
  idle: Record<string, never>;
  /**
   * Destination-first send entry. The wallet renders the method chooser
   * (QR / Create Ecash / NFC / Nut Drop) plus a destination input + contact
   * search; the chosen method drives the rest of the flow.
   */
  selectDestination: { unit: string };
  chooseOption: {
    parsed: ParsedPaymentInput;
    options: AnnotatedOption[];
    unit: string;
  };
  chooseFallbackOption: {
    parsed: ParsedPaymentInput;
    options: AnnotatedOption[];
    unit: string;
    failedOptionValues: string[];
    lastFailedMessage?: string;
    /** True when the wallet package wrote `lastFailedMessage`; see `AuthoredError`. */
    lastFailedAuthored?: boolean;
  };
  /**
   * A send the user picked from the amount screen failed, and a different way
   * to pay the same person can still work: plain ecash when an optional lock
   * failed, or their npub.cash address when their Lightning address failed.
   * `chooseSendFallback(id)` retries with that alternative; `null` backs out.
   */
  chooseSendFallback: {
    amount: number;
    unit: string;
    /** `authored`: the wallet package wrote `message`; see `AuthoredError`. */
    failed: { label: string; message: string; authored?: boolean };
    alternatives: SendFallbackAlternative[];
  };
  enterAmount: {
    unit: string;
    preselectedMintUrl?: string;
    constraints: {
      destination: Destination;
      supportedMintUrls?: string[];
      paymentRequest?: string;
      meltTarget?: string;
      /** See `FlowContext.meltTargetIsNpcFallback`. */
      meltTargetIsNpcFallback?: boolean;
      recipientPubkey?: string;
      recipientProfile?: RecipientProfile;
      /** Presence-only UI evidence and route survival for locked ecash sends. */
      p2pkLockPubkey?: string;
      /** See `FlowContext.p2pkLock` — the terms, so the screen can show them. */
      p2pkLock?: P2pkLockSpec;
      /** See `FlowContext.paymentRequestLockPubkey`. */
      paymentRequestLockPubkey?: string;
      methodContext?: AmountEntryConstraints["methodContext"];
      /** See `SendEntrySource` — how the flow was entered. */
      entrySource?: SendEntrySource;
    };
  };
  selectMint: {
    candidates: MintCandidate[];
    supportedMintUrls?: string[];
    amount?: number;
    unit: string;
    paymentRequest?: string;
    meltTarget?: string;
    recipientPubkey?: string;
    recipientProfile?: RecipientProfile;
    destination?: Destination;
    mintListItemsStatus?: "loading" | "ready" | "failed";
    /** Pre-computed mint list items (populated when machine operations are provided). */
    mintListItems?: MintListItem[];
    /** Non-'selected' scopes are persist-only (NPC / receive-rail mints). */
    scope?: MintSelectorScope;
    mintQuoteMethod?: MintQuoteMethod;
    meltQuoteMethod?: MeltQuoteMethod;
    methodRequirement?: MintMethodRequirement;
  };
  chooseProofs: {
    mintUrl: string;
    amount: number;
    paymentRequest?: string;
    meltTarget?: string;
    recipientPubkey?: string;
    recipientProfile?: RecipientProfile;
    unit: string;
    proofAmounts: number[];
    displayMetadata?: AmountEntryDisplayMetadata;
    suggestions?: {
      roundDown: { amount: number } | null;
      roundUp: { amount: number } | null;
    };
  };
  enterSendMemo: {
    mintUrl: string;
    amount: number;
    unit: string;
    memo?: string;
  };
  receiveToken: { token: string };
  confirmSend: { mintUrl: string; amount: number; memo?: string };
  sendComplete: {
    historyEntry: string;
    /** True when the token was created from local proofs without contacting the mint first. */
    createdOffline?: boolean;
    mintWasOffline?: boolean;
    recipientPubkey?: string;
    recipientProfile?: RecipientProfile;
    /** See `FlowContext.p2pkLockPubkey` — present when the sent token is P2PK-locked. */
    p2pkLockPubkey?: string;
    /** See `FlowContext.p2pkLock` — the terms, for the record we persist. */
    p2pkLock?: P2pkLockSpec;
  };
  /**
   * A payment request that names no transport was paid into a token that
   * nothing carried to the payee: the send holding it is shown for the payer
   * to hand over. Deliberately not `sendComplete`, whose handler routes a
   * finished send to whoever it was addressed to: this token is addressed to
   * nobody, so its handler may only show it.
   */
  paymentRequestHandOver: { historyEntry: string };
  navigateToMeltPreview: {
    /**
     * This preview's own identity, new for every preview the machine creates.
     * The screen gives it back with Pay (`MeltPayTarget`).
     */
    localPreviewId: string;
    mintUrl: string;
    meltTarget: string;
    unit: string;
    amount: number;
    recipientPubkey?: string;
    recipientProfile?: RecipientProfile;
    /**
     * Pre-created melt quote (see `MeltQuotePreview`). Present when
     * `operations.quoteMelt` is configured and the quote succeeded; absent on
     * quote failure (Pay falls back to creating a fresh quote at execution).
     */
    meltQuote?: MeltQuotePreview;
    phase: MeltPreviewPhase;
  };
  navigateToPaymentRequest: {
    mintUrl: string;
    paymentRequest: string;
    amount: number;
    unit: string;
    recipientPubkey?: string;
    recipientProfile?: RecipientProfile;
    phase: PaymentRequestPreviewPhase;
  };
  createMintQuote: {
    mintUrl: string;
    amount: number;
    unit: string;
    method?: MintQuoteMethod;
  };
  mintQuoteCreated: { historyEntry: string; unit: string };
  /**
   * Auto-execution step for receive "as Ecash": the machine calls
   * `operations.createPaymentRequestReceive` and re-targets to
   * `paymentRequestReceived`. Mirrors `createMintQuote`.
   */
  createPaymentRequestReceive: { amount: number; unit: string };
  /**
   * Terminal display step for a freshly created single-use NUT-18 request.
   * `entry` is the JSON-serialized create result (operationId, encodedRequest,
   * amount, unit, mints) the receive-flow paymentRequest screen renders.
   */
  paymentRequestReceived: { entry: string; unit: string };
  openMint: {
    url: string;
    /** Pre-loaded mint info (populated when `operations.buildMintReviewInfo` is provided). */
    mintInfo?: import("../types").MintReviewInfo;
  };
  openProfile: { npub: string };
  /**
   * Receive-method chooser (the receive modal's root): QR Display / Scan QR /
   * Fixed Amount / Paste. Opened by START_RECEIVE; the options run through
   * the `receiveHub` screen actions.
   */
  receiveHub: {
    unit: string;
    methodContext?: AmountEntryConstraints["methodContext"];
  };
  /** The receive QR display (tabs of standing receive rails). Opened from the
   *  hub via SHOW_RECEIVE_QR. */
  navigateToReceive: {
    unit: string;
    methodContext?: AmountEntryConstraints["methodContext"];
  };
  reviewMint: {
    mintUrl: string;
    token: string;
    /** Pre-loaded mint info (populated when `operations.buildMintReviewInfo` is provided). */
    mintInfo?: import("../types").MintReviewInfo;
  };
  dismiss: Record<string, never>;
  error: { code: ErrorCode; message: string; data?: Record<string, unknown> };
}

export type SendFallbackId = "ecash" | "lightning-npc";

export interface SendFallbackAlternative {
  id: SendFallbackId;
  label: string;
  description: string;
  /** The alternative works but carries a caveat worth reading (yellow). */
  isCaution?: boolean;
}

// ---------------------------------------------------------------------------
// Error codes
// ---------------------------------------------------------------------------

export type ErrorCode =
  | "NO_AMOUNT"
  | "NO_VALID_MINT"
  | "INSUFFICIENT_BALANCE"
  | "NO_BALANCE"
  | "UNSUPPORTED_INPUT"
  | "UNSUPPORTED_PAYMENT_METHOD"
  | "ALL_OPTIONS_DISABLED"
  | "MISSING_MELT_TARGET"
  | "INVALID_P2PK_LOCK"
  | "SEND_FAILED"
  | "MINT_QUOTE_FAILED"
  | "MELT_FAILED"
  | "PAYMENT_REQUEST_FAILED"
  | "NFC_WRITE_FAILED"
  | "NFC_SESSION_LOST"
  | "NFC_READ_FAILED"
  | "UNIT_NOT_FUNDED";

// ---------------------------------------------------------------------------
// Flow Context — accumulated data through the flow
// ---------------------------------------------------------------------------

export interface FlowContext {
  parsed?: ParsedPaymentInput;
  intent?: ResolvedIntent;
  amount?: number;
  mintUrl?: string;
  destination?: Destination;
  /** See `SendEntrySource` — set by `startSendEcash` when the caller declares
   *  how the flow was entered; absent on legacy/indirect launches. */
  entrySource?: SendEntrySource;
  mintQuoteMethod?: MintQuoteMethod;
  meltQuoteMethod?: MeltQuoteMethod;
  unit: string;
  paymentRequest?: string;
  meltTarget?: string;
  /**
   * True when `meltTarget` is the npub.cash address the app synthesized for a
   * recipient who published no Lightning address. An address the recipient
   * published themselves (even an `@npub.cash` one) leaves this unset, so the
   * npub.cash caution is never attached to a target they chose.
   */
  meltTargetIsNpcFallback?: boolean;
  /**
   * Nostr pubkey (hex) of the recipient when this flow was launched from a
   * chat surface. Set on AMOUNT_ENTERED (or on the initial `enterAmount`
   * constraints) and propagated to terminal navigation step data so consumer
   * UIs can render recipient identity on payment-confirmation screens.
   *
   * Also populated automatically from `ctx.meltTarget` via
   * `operations.resolveRecipientPubkey` (NIP-05) when present.
   */
  recipientPubkey?: string;
  /**
   * Nostr kind-0 profile metadata for `recipientPubkey`. Populated by
   * `operations.resolveRecipientProfile` once a pubkey is known. Used by
   * consumer UIs to render "Pay <name>" + avatar on the amount-entry and
   * melt-preview headers without each screen re-running the fetch.
   */
  recipientProfile?: RecipientProfile;
  /**
   * Cashu P2PK lock target (33-byte compressed secp256k1 hex, `02`-prefixed)
   * for ecash sends. When set, the send MUST produce P2PK-locked outputs:
   * local-first and offline token creation are disabled because locking
   * requires a mint swap — a locked send must never silently degrade to a
   * bearer token.
   */
  p2pkLockPubkey?: string;
  /**
   * The full lock the send must apply, including a locktime and the keys that
   * may reclaim after it. `p2pkLockPubkey` mirrors `p2pkLock.pubkey` for the
   * many places that only ask "is this locked"; write BOTH, and only through
   * `normalizeP2pkLock`.
   */
  p2pkLock?: P2pkLockSpec;
  /**
   * True when the lock was first added on the amount screen, as the user's
   * own choice. A lock the flow arrived with (a scanned receive key, a Nut
   * Drop) is a requirement, and a failed send never falls back to plain
   * ecash for it.
   */
  lockIsOptional?: boolean;
  /**
   * The NUT-10 P2PK key a scanned payment request locks its payment to, when
   * it carries one. Presence-only evidence for the UI: the send screen must
   * say "as Locked Ecash (payment request)" rather than promising a bearer
   * token it will not produce. The lock itself is applied by the request
   * execution, not from this field.
   */
  paymentRequestLockPubkey?: string;
  amountEntryDisplay?: AmountEntryDisplayMetadata;
  /**
   * True after the user accepts a locally composable proof suggestion. The
   * selected amount is already exact locally, so confirmSend should not retry
   * an online send before creating the offline token.
   */
  localProofSend?: boolean;
  /**
   * Optional Cashu token memo. The cashu-ts Token type names this field
   * `memo`; it is encoded into the token metadata when present.
   */
  memo?: string;
  /**
   * True once the optional send memo prompt has been answered or skipped.
   * Needed because a skipped memo leaves `memo` undefined but must not prompt
   * again before token creation.
   */
  sendMemoHandled?: boolean;
  /**
   * True when an online app path reached the mint and got a mint-unreachable
   * failure. This is distinct from the whole wallet being offline.
   */
  mintUnreachableConfirmed?: boolean;
  supportedMintUrls?: string[];
  /** Advisory receiver preferences; never an allow-list. */
  preferredMintUrls?: string[];
  /**
   * The pre-created melt quote for the current melt preview (BTC-05). Held
   * on the context (not only step data) so the CONFIRM_MELT restore path —
   * which rebuilds preview step data from context after a dismissed mint
   * selector — keeps the quote. Validity is matched on
   * (mintUrl, meltTarget, flowAmount, unit) before reuse.
   */
  meltQuotePreview?: MeltQuotePreview;
  /**
   * The id of the preview quote a failed Pay was sent with. The attempt used
   * that quote up, so the next Pay on a preview still holding it asks for a
   * new quote and shows it instead of paying. Cleared when a new quote is
   * attached.
   */
  spentMeltQuoteId?: string;
  /**
   * When true, use local proof routing for ecash sends instead of relying on
   * an online swap. Exact local composition can still go straight to token
   * creation; non-exact composition asks the user to choose a nearby amount.
   *
   * Only affects `sendEcash` — melt (lightning) and payment request flows always
   * attempt the operation regardless of offline status because the mint handles
   * the swap server-side.
   */
  offline?: boolean;
  /** Original raw input string from scan/execute. Available after EXECUTE. */
  rawInput?: string;
  /** Scan source hint. Persisted for the flow's lifetime (cleared on reset). */
  source?: string;
  /** Original annotated options from BIP321 multi-option flow. Captured on first OPTION_CHOSEN. */
  originalOptions?: AnnotatedOption[];
  /** Option values that have been tried and failed. */
  failedOptionValues?: string[];
}

// ---------------------------------------------------------------------------
// Machine Snapshot — full state at a point in time
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Execution State — derived from snapshot for UI consumption
// ---------------------------------------------------------------------------

export interface ExecutionState {
  step: FlowStep;
  /** A step handler is running (the screen shows its spinner). */
  isExecuting: boolean;
  /**
   * The step's data while it waits for input, and on `error` (then
   * `StepDataMap["error"]`: its `code`, `message` and `data`).
   */
  details?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Flow Events — user actions that drive the machine
// ---------------------------------------------------------------------------

export type FlowEvent =
  | {
      type: "EXECUTE";
      input: string;
    }
  | { type: "OPTION_CHOSEN"; option: PaymentOption }
  | {
      type: "AMOUNT_ENTERED";
      /** Minor units of `unit`. */
      amount: number;
      /**
       * Unit the amount is denominated in. Must match `ctx.unit` — the amount
       * screen resolves in the active unit; a mismatch means a stale draft
       * crossed a unit switch and is logged + rejected by the reducer.
       */
      unit?: string;
      mintUrl: string;
      destination?: Destination;
      mintQuoteMethod?: MintQuoteMethod;
      meltQuoteMethod?: MeltQuoteMethod;
      offline?: boolean;
      /**
       * Lightning target (lud16 / bolt11 / LNURL-pay) to seed `ctx.meltTarget`
       * when the amount entry step is switching into a melt flow. Used by the
       * Next variants menu: the ecash entry entry carries meltTarget alongside,
       * and picking "as Lightning" fires AMOUNT_ENTERED with destination=meltQuote
       * + meltTarget so the machine can route to navigateToMeltPreview.
       */
      meltTarget?: string;
      /** See `FlowContext.meltTargetIsNpcFallback`. */
      meltTargetIsNpcFallback?: boolean;
      /** See `FlowContext.recipientPubkey` — chat-launched flows seed this. */
      recipientPubkey?: string;
      /** See `FlowContext.recipientProfile` — chat-launched flows can seed this. */
      recipientProfile?: RecipientProfile;
      /**
       * Change the lock as part of confirming the amount. Tri-state:
       * `undefined` leaves whatever the flow started with alone, `null`
       * clears it (the user turned the lock off), and a spec sets it.
       *
       * This is what makes the lock a decision on the amount screen rather
       * than something fixed when the flow began.
       */
      p2pkLock?: P2pkLockSpec | null;
      amountEntryDisplay?: AmountEntryDisplayMetadata;
    }
  | {
      type: "MINT_SELECTED";
      mintUrl: string;
      amount?: number;
      destination?: Destination;
      /** When true, the wallet should persist this mint as the user's preferred mint. */
      persist?: boolean;
      /** Non-'selected' scopes are persist-only (NPC / receive-rail mints). */
      scope?: MintSelectorScope;
    }
  | { type: "PROOFS_CHOSEN"; amount: number }
  | { type: "SEND_MEMO_SUBMITTED"; memo?: string }
  | { type: "REQUEST_MINT_SELECTOR"; scope?: MintSelectorScope }
  | {
      type: "START_SEND_ECASH";
      /**
       * Optional Lightning target to carry into amount entry. Chat surfaces
       * can start with the same ecash-send mint guard while still enabling
       * the Lightning variant from the amount screen.
       */
      meltTarget?: string;
      /** See `FlowContext.meltTargetIsNpcFallback`. */
      meltTargetIsNpcFallback?: boolean;
      /** See `FlowContext.recipientPubkey` — chat-launched flows seed this. */
      recipientPubkey?: string;
      /** See `FlowContext.recipientProfile` — chat-launched flows can seed this. */
      recipientProfile?: RecipientProfile;
      /** See `FlowContext.p2pkLockPubkey` — nearby-pay flows seed this. */
      p2pkLockPubkey?: string;
      /** See `FlowContext.p2pkLock` — supersedes `p2pkLockPubkey` when set. */
      p2pkLock?: P2pkLockSpec;
      /** Constrain the source mint to a set the recipient accepts (NUT-18 creq). */
      allowedMints?: string[];
      /** See `SendEntrySource` — how this flow was entered. */
      entrySource?: SendEntrySource;
    }
  | {
      /**
       * Open the destination-first Send method chooser (`selectDestination`
       * step). No amount/mint is chosen yet — the method the user picks drives
       * the rest of the flow via the existing entries.
       */
      type: "START_SEND";
    }
  | { type: "START_RECEIVE_LIGHTNING" }
  | { type: "START_RECEIVE" }
  | { type: "SHOW_RECEIVE_QR" }
  | { type: "REVIEW_MINT"; mintUrl: string; token: string }
  | {
      type: "CONFIRM_MELT";
      /** The payment the tap was made on; any other is refused. */
      target: MeltPayTarget;
      /** The tap asked for a new quote to approve: nothing is paid by it. */
      requote?: boolean;
    }
  | { type: "CONFIRM_PAYMENT_REQUEST" };

// ---------------------------------------------------------------------------
// Step Handler Map — wallet provides one handler per step
// ---------------------------------------------------------------------------

type MaybeAsync = void | Promise<void>;

export type StepHandlerMap = {
  [K in FlowStep as K extends "idle" ? never : K]?: (
    data: StepDataMap[K],
  ) => MaybeAsync;
};

// ---------------------------------------------------------------------------
// Notification Handler Map — wallet provides handlers for informational popups
// ---------------------------------------------------------------------------

/**
 * Notification handlers for informational UI feedback (errors, warnings,
 * success messages). Unlike step handlers which drive navigation/flow,
 * notifications are fire-and-forget — the machine dispatches them but
 * does not wait for or depend on the result.
 *
 * The wallet decides how to present each notification (native alert,
 * custom toast, etc.). If no handler is registered for a key, the
 * notification is silently ignored.
 */
export type NotificationHandlerMap = {
  [K in ErrorCode]?: (data: StepDataMap["error"]) => MaybeAsync;
} & {
  /** Called when a scan source returns empty (clipboard empty, no QR in image). */
  onScanEmpty?: (source: string) => MaybeAsync;
  /** Called when a scan source throws or returns { error }. */
  onScanError?: (source: string, err: Error) => MaybeAsync;
  /**
   * Called when AMOUNT_ENTERED fires with a positive amount but no mint URL.
   * Wallet should prompt to select a mint; machine stays on enterAmount.
   */
  onMissingMintForAmount?: () => MaybeAsync;
  /**
   * Called when Pay was tapped on a payment the machine is not on: a screen
   * left behind by another payment. Nothing was paid.
   */
  onPaymentNotCurrent?: () => MaybeAsync;
  /**
   * Called when a built-in copy action succeeds. The wallet decides how to
   * present the feedback (toast, haptic, etc.).
   *
   * `target` identifies what was copied: `'token'`, `'paymentRequest'`,
   * `'lightningInvoice'`, `'address'`, `'p2pk'`, `'mintUrl'`.
   */
  onCopied?: (target: string, text: string) => MaybeAsync;
  /**
   * Called when a built-in share action completes. The wallet decides how
   * to present feedback (toast, haptic, etc.).
   *
   * `target` identifies what was shared: `'token'`, `'paymentRequest'`,
   * `'lightningInvoice'`, `'address'`, `'p2pk'`, `'mintUrl'`.
   */
  onShared?: (target: string, text: string) => MaybeAsync;
  /**
   * Called after a scan/execute input is parsed and an intent is resolved.
   * Fires once per EXECUTE event — the wallet uses this to record scan
   * provenance in its history store.
   *
   * `rawInput` is the full original string the machine received.
   * `parsedType` is the structural type detected by the parser (e.g.
   * `'bip321'`, `'payment'`, `'mintUrl'`).
   * `intentType` is the resolved action (e.g. `'receiveToken'`,
   * `'meltLightningInvoice'`).
   * `source` is the scan source hint (e.g. `'qr'`, `'clipboard'`,
   * `'deeplink'`) when available.
   */
  onScanResolved?: (data: {
    rawInput: string;
    parsedType: string;
    intentType: string;
    source?: string;
    /** Container format — `'bip321'` when the input was a bitcoin: URI. */
    container?: string;
    /** Payment option kinds available in the input (e.g. `['lightningInvoice', 'paymentRequest']`). */
    optionKinds?: string[];
  }) => MaybeAsync;
  /**
   * Called when a multi-step operation starts (melt, payment request).
   * The wallet shows a processing indicator (toast/sheet).
   */
  onPaymentProcessing?: (data: {
    /**
     * The preview this payment is confirmed from (`previewIdOf`). The other
     * payment notifications of the same confirm carry the same id, and no
     * other preview's do: it is how the wallet tells this payment's
     * notifications from those of another of the same mint, amount and unit.
     */
    previewId: string;
    variant: "melt" | "paymentRequest" | "send";
    mintUrl: string;
    amount: number;
    unit: string;
    /**
     * Melt quote method when known (`"bolt11"` stays undefined for legacy
     * callers). Lets the wallet suppress the in-progress indicator for
     * slow-settling methods (onchain) and show only the terminal one.
     */
    method?: MeltQuoteMethod;
    /**
     * The melt quote this payment executes, when it was created before the
     * user confirmed (BTC-05). Every later event of the melt carries it, so
     * the wallet can tell this payment's events from another's.
     */
    quoteId?: string;
  }) => MaybeAsync;
  /**
   * Called when a multi-step operation completes successfully.
   * The wallet updates the processing indicator to show success.
   */
  onPaymentConfirmed?: (data: {
    previewId: string;
    variant: "melt" | "paymentRequest" | "send";
    mintUrl: string;
    amount: number;
    unit: string;
    historyEntry: string;
  }) => MaybeAsync;
  /**
   * Called when a multi-step operation ends with neither a success nor a
   * failure to show: the user deliberately backed out mid-flow (e.g.
   * dismissed the onchain fee sheet), or a payment request that names no
   * transport ended with its token for the payer to hand over (the
   * `paymentRequestHandOver` step shows it). The wallet dismisses the
   * processing indicator WITHOUT showing a failure. Carries what
   * `onPaymentProcessing` did, so the indicator closed is the one it opened.
   */
  onPaymentCancelled?: (data: {
    previewId: string;
    variant: "melt" | "paymentRequest" | "send";
    mintUrl: string;
    amount: number;
    unit: string;
  }) => MaybeAsync;
  /**
   * Called when a payment request that names no transport ended with its
   * token for the payer to hand over. Not a cancellation and not a delivery:
   * the ecash was made and is out of the balance. It comes just before the
   * `onPaymentCancelled` that closes the indicator for the same payment, so a
   * host that handles this one can tell that close apart from a cancel.
   */
  onPaymentHandedOver?: (data: {
    previewId: string;
    variant: "paymentRequest";
    mintUrl: string;
    amount: number;
    unit: string;
  }) => MaybeAsync;
  /**
   * Called when a multi-step operation fails and no fallback options exist.
   * When BIP321 fallback IS available, the machine transitions to
   * `chooseFallbackOption` instead of firing this notification.
   */
  onPaymentFailed?: (data: {
    previewId: string;
    variant: "melt" | "paymentRequest" | "send";
    mintUrl: string;
    amount: number;
    unit: string;
    /**
     * The exception's own text. Show it as is only when `authored` is true:
     * otherwise it is a mint's or a library's wording.
     */
    message: string;
    authored?: boolean;
    rolledBack?: boolean;
    /**
     * The payment was not seen to fail: it left the wallet and its result is
     * not known (a melt whose reply was lost, ecash that could not be taken
     * back). It may still complete, so the wallet must not present it as a
     * failure.
     */
    outcomeUnknown?: boolean;
    /**
     * The operation this payment was, when Coco had created one before it
     * failed (and, for a melt, its quote). Every wallet event of that payment
     * carries the same ids at `mintUrl`, so the wallet can report this failure
     * and that operation's rollback as the one failure they are.
     */
    operationId?: string;
    quoteId?: string;
  }) => MaybeAsync;
  /**
   * Called during NFC POS payment to report progress phases.
   * The wallet shows a "hold device steady" overlay with phase updates.
   */
  onNfcPaymentProgress?: (data: {
    phase: "reading" | "selecting" | "creating" | "writing";
  }) => MaybeAsync;
  /**
   * Called when NFC write-back fails after token creation.
   * The wallet shows an error popup. If `rolledBack` is true, proofs
   * were successfully reclaimed.
   */
  onNfcWriteFailed?: (data: {
    /** As `onPaymentFailed`: show as is only when `authored` is true. */
    message: string;
    authored?: boolean;
    rolledBack: boolean;
    /**
     * `prepare`: the token was never created, nothing reached the tag.
     * `write`: the token existed and the tag write itself failed.
     */
    stage?: "prepare" | "write";
    /**
     * The send this is about, when it is still in history to act on: one
     * left holding ecash, or one that may have been paid. The wallet can
     * open it directly, whichever unit's history it is in.
     */
    operationId?: string;
    /** The send this was, when Coco had created one: as in `onPaymentFailed`. */
    failed?: { mintUrl: string; operationId: string };
  }) => MaybeAsync;

  // ── Screen action notifications ─────────────────────────────────────
  // Fired by the built-in default screen action handlers. The wallet
  // maps these to its own popup/toast/status-indicator system.

  /**
   * Called after checking a pending send token's status.
   * `redeemed` is true when the recipient has claimed the token.
   */
  onSendStatusChecked?: (data: {
    operationId: string;
    state: string;
    redeemed: boolean;
  }) => MaybeAsync;

  /** Called when a send token cancellation (rollback) succeeds. */
  onSendCancelled?: (data: { operationId: string }) => MaybeAsync;

  /** Called when a send token cancellation fails. */
  onSendCancelFailed?: (data: {
    operationId: string;
    message: string;
    mintUnreachable?: boolean;
    offline?: boolean;
  }) => MaybeAsync;

  /**
   * Called when an ecash receive starts processing.
   * The wallet shows a processing indicator.
   */
  onReceiveProcessing?: (data: {
    id: string;
    mintUrl: string;
    amount: number;
    unit: string;
  }) => MaybeAsync;

  /**
   * Called once the receive has its wallet operation, before anything is sent
   * to the mint. Every later wallet event of this receive carries `operationId`.
   */
  onReceivePrepared?: (data: { id: string; operationId: string }) => MaybeAsync;

  /**
   * Called when an ecash receive was accepted locally but is waiting for
   * recoverable mint/network completion. The wallet keeps the receive UI in a
   * pending state and lets wallet-core recovery finalize it later.
   */
  onReceivePending?: (data: {
    id: string;
    mintUrl: string;
    amount: number;
    unit: string;
    operationId: string;
    pendingReason: ReceiveExecutePendingReason;
    historyEntry: string;
    message?: string;
  }) => MaybeAsync;

  /**
   * Called when an ecash receive completes successfully.
   * The wallet updates the processing indicator and may capture metadata
   * (location, scan history linking, etc.).
   */
  onReceiveConfirmed?: (data: {
    id: string;
    mintUrl: string;
    amount: number;
    unit: string;
    historyEntry: string;
  }) => MaybeAsync;

  /**
   * Called when an ecash receive fails.
   * The wallet shows an error indicator or popup.
   */
  onReceiveFailed?: (data: {
    id: string;
    mintUrl: string;
    amount: number;
    unit: string;
    message: string;
  }) => MaybeAsync;

  /** Called when a melt operation is cancelled (rolled back) successfully. */
  onMeltCancelled?: (data: { operationId: string }) => MaybeAsync;

  /** Called when a melt cancellation fails. */
  onMeltCancelFailed?: (data: {
    operationId: string;
    message: string;
    /** The wallet package's own wording: shown as it is. */
    authored?: boolean;
    mintUnreachable?: boolean;
  }) => MaybeAsync;

  /** Called when a received token has an unsupported unit (not 'sat'). */
  onUnsupportedTokenUnit?: (data: { unit: string }) => MaybeAsync;

  /**
   * Called when a mint is trusted from the mintInfo screen action.
   * The wallet navigates back (or dismisses the modal).
   * `fromAccepter` is true when the trust was triggered from the
   * accept-mint modal rather than the info screen.
   */
  onMintTrustedFromScreen?: (data: {
    mintUrl: string;
    fromAccepter: boolean;
  }) => MaybeAsync;

  // ── State change notifications ────────────────────────────────────
  // Broader lifecycle notifications for state updates (zustand stores,
  // analytics, location capture, etc.) — not just UI feedback.

  /**
   * Called when the user's preferred mint changes. Replaces the
   * `savePreferredMint` callback prop — wallets persist via this
   * notification instead.
   */
  onPreferredMintChanged?: (data: { mintUrl: string }) => MaybeAsync;

  /**
   * Called when the NPC (Nostr Private Custody) mint changes. Replaces
   * the `saveNpcMint` callback prop.
   */
  onNpcMintChanged?: (data: { mintUrl: string }) => MaybeAsync;

  /**
   * Called when the "Receiving with" mint backing a standing reusable-quote
   * rail (Bolt12 offer / Onchain address tab) changes. Persist-only, like
   * `onNpcMintChanged` — the wallet stores one mint per method.
   */
  onReceiveMethodMintChanged?: (data: {
    method: ReceiveMethodScope;
    mintUrl: string;
  }) => MaybeAsync;

  /**
   * Called after any transaction is created (send, receive, melt,
   * mint-quote). Wallets use this for scan history linking, location
   * capture, analytics, etc.
   */
  onTransactionCreated?: (data: {
    transactionId: string;
    type: "send" | "receive" | "melt" | "mint";
    mintUrl: string;
    amount: number;
    unit: string;
    rawInput?: string;
    source?: string;
  }) => MaybeAsync;

  /**
   * Called after a P2PK-locked ecash receive completes. Wallets use
   * this to decide whether to regenerate the P2PK key pair.
   */
  onP2PKReceiveCompleted?: (data: {
    transactionId: string;
    mintUrl: string;
    hadP2PKProofs: boolean;
  }) => MaybeAsync;

  /**
   * Called when a melt operation creates a quote and begins execution.
   * Wallets use this for lifecycle tracking.
   */
  onMeltQuoteCreated?: (data: {
    mintUrl: string;
    operationId: string;
    amount: number;
    unit: string;
    meltTarget: string;
  }) => MaybeAsync;
};

// ---------------------------------------------------------------------------
// Machine operations — async side effects the machine runs internally
// ---------------------------------------------------------------------------

/**
 * What taking back a send did. `reclaimed`: its ecash is back in the wallet,
 * taken back now or before. `neverExecuted`: no token left the wallet (a
 * prepared send was cancelled, or one was never prepared). `unknown`: it
 * could not tell (no wallet, the send could not be looked up or was not
 * found, or it was redeemed or is already being taken back), so the token
 * may still be out.
 */
export type SendRollbackResult =
  | { kind: "reclaimed" }
  | { kind: "neverExecuted" }
  | {
      kind: "unknown";
      reason:
        | "noManager"
        | "lookupFailed"
        | "notFound"
        | "redeemed"
        | "rollingBack"
        | "notInvalidated";
    };

/**
 * Async callbacks the machine executes for action steps (confirmSend,
 * createMintQuote, selectMint). When provided, the machine handles
 * success/failure routing and only dispatches external handlers for the
 * resulting navigation/UI step.
 */
export interface MachineOperations {
  /** Update the active unit and make its cached context readable before resolving. */
  switchUnit?: (unit: string) => void | Promise<void>;
  /**
   * Every operation that moves value takes the unit its amount is in: the
   * flow's unit, which the amount was shown and validated in. Coco reads an
   * amount with no unit as `sat`.
   */
  executeSend: (request: {
    mintUrl: string;
    amount: number;
    unit: string;
    memo?: string;
    /** See `FlowContext.p2pkLockPubkey` — lock outputs to this pubkey via a mint swap. */
    p2pkLockPubkey?: string;
    /** See `FlowContext.p2pkLock` — the full NUT-11 terms to apply. */
    p2pkLock?: P2pkLockSpec;
  }) => Promise<{ historyEntry: string }>;
  /**
   * Execute a send using only local proofs (no mint contact).
   * Used as an automatic fallback when the mint is offline but exact-match
   * proofs exist. Returns the same shape as executeSend.
   */
  executeOfflineSend?: (request: {
    mintUrl: string;
    amount: number;
    unit: string;
    memo?: string;
  }) => Promise<{ historyEntry: string }>;
  /**
   * The notes of `unit` a send can use at this mint right now, read from the
   * wallet's store. Asked after a local send is refused: the screen's notes
   * were out of date.
   */
  readHeldNotes?: (request: {
    mintUrl: string;
    unit: string;
  }) => Promise<number[]>;
  executeMintQuote: (request: {
    mintUrl: string;
    amount: number;
    unit: string;
    method?: MintQuoteMethod;
  }) => Promise<{ historyEntry: string }>;
  /**
   * Create a single-use incoming NUT-18 payment request (receive "as
   * Ecash"): the durable coco op claims the payload automatically via the
   * wallet's registered transport (nostr). Returns the encoded request for
   * display. Mint allow-list policy (trusted mints) lives in the operation.
   */
  createPaymentRequestReceive?: (input: {
    amount: number;
    unit: string;
  }) => Promise<{
    operationId: string;
    encodedRequest: string;
    amount: number;
    unit: string;
    mints: string[];
  }>;
  buildMintListItems: (
    data: StepDataMap["selectMint"],
  ) => Promise<MintListItem[]>;
  /** Trust a mint. Run by the `mintInfo` screen's `trust` action. */
  trustMint?: (mintUrl: string) => Promise<void>;
  /**
   * Load detailed mint info for the trust review screen.
   * Called when the machine enters the `reviewMint` step.
   * The result is attached to `stepData.mintInfo` before the handler fires.
   *
   * `item` is the Select Mint row when this navigation came from the mint
   * selector. Catalog fields on the row (auditScore, kymScore, etc.) take
   * precedence over the local-cache `enrichMintReviewInfo` lookup so audit
   * data shipped with the row survives the trip to the info screen.
   */
  buildMintReviewInfo?: (
    mintUrl: string,
    item?: MintListItem,
  ) => Promise<import("../types").MintReviewInfo>;
  /**
   * Execute a lightning melt. Called when the user confirms a melt from the
   * preview screen via `confirmMelt()`. The machine routes to the result
   * handler on success or BIP321 fallback / error on failure. An unresolved
   * execution throws MeltOutcomeUnknownError so the machine blocks another pay.
   *
   * When `quoteId` references a quote previously created via
   * `quoteMelt` (BTC-05 quote-first), the implementation MUST execute
   * against that quote — it is the one whose fee the user approved.
   */
  executeMelt?: (request: {
    mintUrl: string;
    meltTarget: string;
    amount: number;
    unit: string;
    quoteId?: string;
    /** Told of the operation as soon as it exists, before it is executed. */
    onPrepared?: (operation: MeltOperationLike) => void;
  }) => Promise<{ historyEntry: string }>;
  /**
   * Create a melt quote for display BEFORE the user confirms (BTC-05).
   * Called by the machine when routing to the melt preview (bolt11/lnurl/
   * bolt12 targets; onchain keeps its at-execution fee picker). The returned
   * summary feeds the confirm screen's amount/fee/total rows and is passed
   * back to `executeMelt` as `quoteId`. No proofs are reserved by
   * this call — that happens in `ops.melt.prepare` at Pay time.
   */
  quoteMelt?: (request: {
    mintUrl: string;
    meltTarget: string;
    amount: number;
    unit: string;
  }) => Promise<MeltQuotePreview>;
  /**
   * Execute a payment request send. Called when the user confirms from the
   * payment request screen via `confirmPaymentRequest()`. The machine routes
   * to the result handler on success or BIP321 fallback / error on failure.
   *
   * `handOver` is set for a request that names no transport: nothing carried
   * the ecash to the payee, so `historyEntry` is the send holding its token
   * and the machine shows it for the payer to hand over.
   */
  executePaymentRequest?: (request: {
    mintUrl: string;
    paymentRequest: string;
    amount: number;
    unit: string;
  }) => Promise<{
    historyEntry: string;
    rolledBack?: boolean;
    errorMessage?: string;
    handOver?: boolean;
  }>;
  /**
   * Link a scanned input string to a transaction ID for history provenance.
   * Fire-and-forget — called after successful melt/payment-request operations.
   */
  linkTransaction?: (link: {
    scannedInput: string;
    transactionId: string;
  }) => void;
  /**
   * Execute a send for NFC POS payment. Unlike `executeSend`, returns the
   * encoded V4 token (for NFC write-back) and the operationId (for rollback).
   *
   * `paymentRequest` is the tapped request the send answers. The send refuses
   * before reserving anything when the request locks the ecash (NUT-10) or
   * names supported methods the mint does not meet (NUT-18 `sm`). `isCurrent`
   * is asked after each wait before the token is made: false makes none and
   * leaves nothing reserved.
   */
  executeNfcSend?: (request: {
    mintUrl: string;
    amount: number;
    unit: string;
    paymentRequest?: string;
    isCurrent?: () => boolean;
  }) => Promise<{ token: string; historyEntry: string; operationId: string }>;
  /**
   * Take back a send: reclaim its ecash, or cancel it before it executed.
   * Says what it did; a caller reads only `reclaimed` and `neverExecuted` as
   * a token that is not outstanding. Throws when the cancel or the reclaim
   * itself fails.
   */
  rollbackSend?: (operationId: string) => Promise<SendRollbackResult>;
  /**
   * Whether a NUT-18 payment request can be paid from this mint at all —
   * the same gate `executeNfcSend` applies before reserving proofs, asked
   * up front so an automatic mint choice never lands on a mint the send
   * will refuse. Answered from local keyset data; no network.
   */
  paymentRequestPayabilityFrom?: (request: {
    mintUrl: string;
    unit: string;
    /** Set for a request that names supported methods (NUT-18 `sm`). */
    paymentRequest?: string;
    /** The amount to pay, checked against the mint's limits for those methods. */
    amount?: number;
  }) => Promise<{ payable: true } | { payable: false; reason: string }>;

  // ── Screen action operations ────────────────────────────────────────
  // These are used by the built-in default screen action handlers.
  // When provided, screen actions work out of the box without wallet
  // implementations. When omitted, the wallet must provide handlers.

  /**
   * Check the status of a pending send operation. Returns the current
   * state after polling the mint. Used by the sendToken.checkStatus
   * screen action.
   */
  checkSendStatus?: (operationId: string) => Promise<{ state: string }>;

  /**
   * Receive an ecash token. Calls wallet.receive(), finds the resulting
   * history entry, and returns it. Used by the receiveToken.redeem
   * screen action.
   */
  executeReceive?: (request: {
    tokenString: string;
    mintUrl: string;
    amount: number;
    /** Told the receive's operation id as soon as it exists, before it executes. */
    onPrepared?: (operationId: string) => void;
  }) => Promise<ReceiveExecuteResult>;

  /**
   * Background mesh auto-redeem: receive a token and resolve the REAL
   * persisted receive-history id, derived from its receive operation.
   * The history projection may still be flushing when receive completes.
   * Wire this into `createMeshRedeemOrchestrator`.
   */
  executeAutoRedeem?: (request: {
    tokenString: string;
    mintUrl: string;
    /** Told the receive's operation id as soon as it exists, before it executes. */
    onPrepared?: (operationId: string) => void;
  }) => Promise<{ historyEntryId: string | null; historyEntry: string | null }>;

  /**
   * Roll back a melt operation. Called when the user cancels from the
   * melt quote screen. Used by the meltQuote.cancel screen action.
   */
  rollbackMelt?: (operationId: string) => Promise<void>;

  /**
   * Check if a mint URL is in the trusted list. Used by the
   * receiveToken.redeem screen action to decide whether to route
   * through the trust review flow.
   */
  isMintTrusted?: (mintUrl: string) => Promise<boolean>;

  // ── Nostr ─────────────────────────────────────────────────────────────

  /**
   * Send a NIP-17 gift-wrapped direct message to an nprofile.
   * Used internally by `executePaymentRequest` for Nostr transport.
   * The wallet supplies its own publisher (decode nprofile, build kind-1059
   * gift wrap, publish) — the package no longer ships its own to keep
   * NIP-17 / NIP-44 implementation a consumer concern.
   */
  sendNostrDM?: (dm: { nprofile: string; message: string }) => Promise<void>;

  /**
   * The npub.cash address for a Nostr hex pubkey. When paying someone's own
   * Lightning address fails, the machine offers this as a fallback, marked as
   * a caution because the recipient never advertised it. Absent: no npub.cash
   * fallback is offered.
   */
  npcAddressForPubkey?: (pubkeyHex: string) => string | undefined;

  /**
   * Resolve a melt target (Lightning Address / lud16) to a Nostr hex pubkey
   * via NIP-05. Best-effort: returns `null` on any failure. Fired
   * automatically as a side effect when `ctx.meltTarget` is set and
   * `ctx.recipientPubkey` is still empty. The default implementation is
   * shipped by this package (`recipient.ts`); wallets only need to override
   * to swap in a custom fetch (e.g. Tor routing).
   */
  resolveRecipientPubkey?: (
    meltTarget: string,
    signal?: AbortSignal,
  ) => Promise<string | null>;

  /**
   * Resolve a Nostr hex pubkey to a profile (kind-0 metadata). Best-effort:
   * returns `null` on any failure. Fired automatically as a side effect
   * when `ctx.recipientPubkey` is set and `ctx.recipientProfile` is still
   * empty. No default — wallets supply their own NDK / cache integration
   * (long-running Nostr subscriptions / cache writes don't belong in this
   * package).
   */
  resolveRecipientProfile?: (
    pubkey: string,
    signal?: AbortSignal,
  ) => Promise<RecipientProfile | null>;
}

// ---------------------------------------------------------------------------
// Scan types (UR assembly + execute)
// ---------------------------------------------------------------------------

export interface URDecoderLike {
  receivePart(part: string): void;
  getProgress(): number;
  isComplete(): boolean;
  isSuccess(): boolean;
  resultUR(): { decodeCBOR(): Uint8Array };
}

export interface ScanOptions {
  /** Source hint when data is provided. When no data, selects which source to fetch from. */
  source?: "clipboard" | "gallery" | string;
  /** When true, resets all flow state before processing the scan input. */
  reset?: boolean;
  /**
   * Called once when the machine accepts the scanned payload as something it
   * can act on: a supported input type, or the first part of a multi-part UR.
   * Not called for unsupported input. The camera fires its "got it" tap here.
   */
  onRecognised?: () => void;
}

export interface ProcessResult {
  urInProgress: boolean;
  progress?: number;
  lockedPending?: boolean;
}

// ---------------------------------------------------------------------------
// Scan sources — platform-injected modules for clipboard/gallery
// ---------------------------------------------------------------------------

export type ScanSourceResult =
  { data: string } | { canceled: true } | { empty: true } | { error: Error };

export interface ScanSources {
  clipboard?: () => Promise<ScanSourceResult>;
  gallery?: () => Promise<ScanSourceResult>;
  nfc?: () => Promise<ScanSourceResult>;
}

// ---------------------------------------------------------------------------
// NFC I/O Adapter — platform-injected NFC transport
// ---------------------------------------------------------------------------

export interface NfcIOAdapter {
  /** Start IsoDep session and read the NDEF text payload from the tag. */
  readPaymentRequest: () => Promise<string>;
  /** Write encoded token back to the tag via NDEF (session must still be active). */
  writeToken: (token: string) => Promise<void>;
  /** Release the IsoDep session. Idempotent. */
  releaseSession: () => Promise<void>;
  /** Whether NFC hardware is available and enabled. */
  isAvailable: () => Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Machine configuration
// ---------------------------------------------------------------------------

export interface CreateMachineConfig {
  handlers: StepHandlerMap;
  detectors?: Detectors;
  getContext: () => WalletContext;
  getUnit?: () => string;
  unit?: string;
  /**
   * Async operations the machine executes for action steps.
   * When provided, confirmSend/createMintQuote/selectMint are handled
   * internally and external handlers only receive result steps.
   */
  operations?: MachineOperations;
  /**
   * Notification handlers for informational UI feedback.
   * The machine dispatches notifications for error steps (and future
   * warning/success events). The wallet decides how to present them.
   * When omitted or when no handler matches, notifications are no-ops.
   */
  notifications?: NotificationHandlerMap;
  /**
   * Factory that creates a URDecoder for animated QR assembly.
   * When provided, the machine exposes scan() for camera/paste input.
   */
  createURDecoder?: () => URDecoderLike;
  /**
   * Platform-injected sources for scan() when no data is passed.
   * clipboard: reads from system clipboard. gallery: picks image and scans QR.
   */
  scanSources?: ScanSources;
  /**
   * Current device offline / mock-offline flag. Used when AMOUNT_ENTERED omits `offline`.
   */
  getOffline?: () => boolean;
  /**
   * Sats per one minor unit of a fiat wallet unit (e.g. sats per usd-cent),
   * from the wallet's live pricelist. Used at scan time to re-denominate a
   * scanned fixed sat amount (BIP-321 `amount=`, fixed bolt11/bolt12) into the
   * active unit, so `FlowContext.amount` stays denominated in `ctx.unit` — the
   * invariant every downstream consumer (preview display, balance/capability
   * gates, `executeMelt`'s fiat→sat conversion) relies on. When unset or
   * returning null for the active unit, fiat-unit scans leave the amount
   * unseeded and the flow bounces to amount entry rather than booking sats
   * into a fiat context (which double-converts at execution).
   */
  getSatsPerUnitMinor?: (unit: string) => number | null;
  /**
   * When true, ecash sends pause after amount/mint selection and ask the
   * consumer UI for an optional Cashu token memo before token creation.
   * Defaults to false for backwards compatibility.
   */
  enableEcashSendMemo?: boolean;
  /**
   * Returns the current locale for localized reason messages.
   * Defaults to 'en'.
   */
  getLocale?: () => string;
  /**
   * NFC I/O adapter for POS payment flows. When provided, `scan(undefined, { source: 'nfc' })`
   * reads from the adapter and the machine auto-resolves interactive steps (mint selection,
   * option choice) without user prompts, then writes the token back to the tag.
   */
  nfcAdapter?: NfcIOAdapter;
  /** The operation a Pay tap made, and the preview it was made from. */
  onMeltPrepared?: (
    localPreviewId: string,
    operation: MeltOperationLike,
  ) => void;
}

// ---------------------------------------------------------------------------
// Machine interface
// ---------------------------------------------------------------------------

/**
 * How one `confirmPaymentRequest()` call ended.
 * - `delivered`: the transport took the ecash.
 * - `handOver`: the request names no transport; the ecash was created and
 *   the machine moved on to show its token for the payer to hand over.
 * - `rolledBack`: delivery failed and the ecash was taken back.
 * - `failed`: it failed before any ecash existed; Pay can be tried again.
 * - `undelivered`: ecash was created, delivery failed and taking it back
 *   failed too. It may already be out, so Pay must not be offered again.
 * - `ignored`: this call did not run the send (another one was in flight,
 *   the step was not the preview, or the flow was reset meanwhile).
 */
export type PaymentRequestConfirmOutcome =
  | { kind: "delivered" }
  | { kind: "handOver" }
  | { kind: "rolledBack" }
  | { kind: "failed" }
  | { kind: "undelivered"; operationId: string }
  | { kind: "ignored" };

export interface PaymentMachine {
  /** Send any event to advance the machine. */
  send: (event: FlowEvent) => Promise<void>;
  /** Process scan/paste/lightning input. Parses and routes to the appropriate flow. */
  execute: (input: string, opts?: { reset?: boolean }) => Promise<void>;
  /**
   * Submit amount (minor units + unit, from the amount screen's resolution)
   * and mint for the current flow. Pass `offline: true` for local proof
   * routing. The unit must match the machine's active unit.
   */
  enterAmount: (
    amount: { value: number; unit: string },
    mintUrl: string,
    opts?: {
      destination?: Destination;
      mintQuoteMethod?: MintQuoteMethod;
      meltQuoteMethod?: MeltQuoteMethod;
      offline?: boolean;
      meltTarget?: string;
      meltTargetIsNpcFallback?: boolean;
      recipientPubkey?: string;
      recipientProfile?: RecipientProfile;
      /** See the AMOUNT_ENTERED event — tri-state: leave, clear, or set. */
      p2pkLock?: P2pkLockSpec | null;
      amountEntryDisplay?: AmountEntryDisplayMetadata;
    },
  ) => Promise<void>;
  /** User selected one of multiple payment options (e.g. from chooseOption step). */
  chooseOption: (option: PaymentOption) => Promise<void>;
  /** User selected round-down or round-up amount from offline proof suggestions. */
  chooseProofs: (amount: number) => Promise<void>;
  /** Retry a failed send another way (see the `chooseSendFallback` step), or back out with null. */
  chooseSendFallback: (id: SendFallbackId | null) => Promise<void>;
  /** Submit or skip the optional ecash token memo prompt. */
  submitSendMemo: (memo?: string) => Promise<void>;
  /** Select a mint. Without `destination`, continues the current flow with the new mint. */
  changeMint: (
    mintUrl: string,
    opts?: { persist?: boolean; scope?: MintSelectorScope },
  ) => Promise<void>;
  /**
   * Open mint selector for current flow.
   * Pass `{ reset: true }` to clear stale flow context first (e.g. from home screen).
   * Pass a non-'selected' scope for a persist-only pick: 'npc' (npub.cash
   * mint) or 'bolt12'/'onchain' (per-method "Receiving with" mint).
   */
  requestMintSelector: (opts?: {
    reset?: boolean;
    scope?: MintSelectorScope;
  }) => Promise<void>;
  /**
   * Open the destination-first Send method chooser. Lands on the
   * `selectDestination` step (no amount/mint chosen yet) so the wallet can
   * present the send methods + destination input + contact search. Pass
   * `{ reset: true }` to clear stale flow context first (e.g. from the wallet
   * Send button).
   */
  startSend: (opts?: { reset?: boolean }) => Promise<void>;
  /** Start a send ecash flow. Auto-selects mint, opens amount screen. */
  startSendEcash: (opts?: {
    reset?: boolean;
    meltTarget?: string;
    /** See `FlowContext.meltTargetIsNpcFallback`. */
    meltTargetIsNpcFallback?: boolean;
    recipientPubkey?: string;
    recipientProfile?: RecipientProfile;
    /** See `FlowContext.p2pkLockPubkey` — P2PK-lock the sent token to this key. */
    p2pkLockPubkey?: string;
    /** See `FlowContext.p2pkLock` — supersedes `p2pkLockPubkey` when set. */
    p2pkLock?: P2pkLockSpec;
    /**
     * Mints the recipient accepts (e.g. from a nearby peer's creq). Binds the
     * whole flow as `FlowContext.supportedMintUrls`: the auto-pick, the mint
     * picker and any later mint change all stay inside it.
     */
    allowedMints?: string[];
    /** See `SendEntrySource` — how this flow was entered. */
    entrySource?: SendEntrySource;
  }) => Promise<void>;
  /** Start a receive lightning flow. Opens amount screen for mint quote. */
  startReceiveLightning: (opts?: { reset?: boolean }) => Promise<void>;
  /** Open the receive hub (QR Display / Scan QR / Fixed Amount / Paste). */
  startReceive: (opts?: { reset?: boolean }) => Promise<void>;
  /**
   * Open the receive QR display (the standing-rail tabs) from the hub.
   * Opens with a clean `{unit}` context so a stale destination from a
   * backed-out flow (e.g. Fixed Amount) can never leak into it.
   */
  showReceiveQr: (opts?: { reset?: boolean }) => Promise<void>;
  /**
   * Navigate to a mint info screen for trust review.
   * Used when a received token comes from an untrusted mint.
   * The `reviewMint` handler is dispatched so the wallet controls the navigation.
   */
  reviewMint: (mintUrl: string, token: string) => Promise<void>;
  /**
   * Confirm and execute a melt from the preview screen. Only if `target` is
   * the payment the machine is on; otherwise nothing is paid. `requote` shows
   * a new quote to approve, whatever the current one is worth.
   * Requires `operations.executeMelt` to be provided. On success, dispatches
   * the result handler. On failure in a BIP321 multi-option flow, transitions
   * to `chooseFallbackOption` with the failed option disabled.
   */
  confirmMelt: (
    target: MeltPayTarget,
    options?: { requote?: boolean },
  ) => Promise<void>;
  /**
   * Whether `confirmMelt(target)` acts on that payment: the machine is on its
   * preview, or on the mint list opened over it, and awaits Pay. False for any
   * other payment, and once this one is being sent or went out.
   */
  canConfirmMelt: (target: MeltPayTarget) => boolean;
  /**
   * Confirm and execute a payment request from the preview screen.
   * Requires `operations.executePaymentRequest` to be provided. On success,
   * dispatches the result handler. On failure in a BIP321 multi-option flow,
   * transitions to `chooseFallbackOption` with the failed option disabled.
   * Resolves with what this call did; see `PaymentRequestConfirmOutcome`.
   */
  confirmPaymentRequest: () => Promise<PaymentRequestConfirmOutcome>;
  /** Clear all flow state. */
  reset: () => void;
  /**
   * Process scan/paste input with optional UR assembly.
   * Present when createURDecoder or scanSources is provided.
   * - scan(data, options): process string directly.
   * - scan() / scan({ source: 'clipboard' }): use clipboard source.
   * - scan({ source: 'gallery' }): use gallery source.
   */
  scan?: (data?: string, options?: ScanOptions) => Promise<ProcessResult>;
  /** Current execution state (stable reference between notifications). */
  inspect: () => ExecutionState;
  /** Current flow context (for mint availability, flow mint, etc.). */
  getContext: () => FlowContext;
  /** Current step. */
  getStep: () => FlowStep;
  /** Subscribe to state changes. Returns unsubscribe function. */
  subscribe: (listener: () => void) => () => void;
}
