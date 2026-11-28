// ---------------------------------------------------------------------------
// Screen Actions — stateful runtime (mirrors createPaymentMachine pattern)
//
// When `amountConfig` is provided (amountEntry screens), an internal
// AmountActionManager handles `setInput`/`toggle` synchronously and merges
// the AmountResolution into getEntry(). All other actions delegate to the
// wallet-provided handlers.
//
// Also exports entry lifecycle utilities (matching, merging, decoration,
// melt-operation mapping) used as built-in defaults by useScreenActions.
// ---------------------------------------------------------------------------


import { amountToNumberOrUndefined, type AmountLike } from "../amount";
import { createAmountActionManager } from "../amount-actions/createManager";
import type {
  AmountResolution,
  CreateAmountActionManagerConfig,
} from "../amount-actions/types";
import { buildBip321OnchainUri } from "../bip321";
import { looksLikeBitcoinAddress } from "../parse";
import { extractP2PKPubkey } from "../p2pk";
import {
  decodePaymentRequestEntryPhase,
  isPaymentRequestPreviewId,
} from "./paymentRequestPhase";
import {
  entryStateRank,
  isTerminalFailureState,
  isTimelineFlow,
  normalizeContractState,
  resolveEntryState,
} from "../history/states";
import { defaultDetectors } from "../detectors";
import { encodeTokenChecked, type TokenEncodeResult } from "../ecash";
import { FormattedString } from "../formatting/FormattedString";
import { FormattedTimestamp } from "../formatting/FormattedTimestamp";
import { errField, logger } from "../logger";
import type { JsonRecord } from "../adapters";
import type { ColadaSubscriptionBus } from "../subscriptions";
import type { PaymentRequestInfo } from "../types";
import { isMeltPreviewId, meltPayTarget } from "../machine/meltPayTarget";
import type { PaymentMachine } from "../machine/types";
import { getAvailableActions, payForCurrentPayment } from "./availability";
import type {
  ActionAvailability,
  ActionState,
  ScreenActionContext,
  ScreenActionHandlerMap,
  ScreenActionManager,
  ScreenActionName,
  ScreenType,
} from "./types";

interface CreateScreenActionManagerConfig<S extends ScreenType> {
  screenType: S;
  handlers: ScreenActionHandlerMap[S];
  getContext: () => ScreenActionContext;
  /** When provided (amountEntry screens), creates an internal AmountActionManager. */
  amountConfig?: CreateAmountActionManagerConfig;
  /** Default handlers for this screen type. Used as fallback when no wallet handler is registered. */
  defaultHandlers?: ScreenActionHandlerMap[S];
}

export function createScreenActionManager<S extends ScreenType>(
  config: CreateScreenActionManagerConfig<S>,
): ScreenActionManager<S> {
  const { screenType, handlers, getContext, amountConfig, defaultHandlers } =
    config;

  let entry: Record<string, unknown> | null = null;
  const loadingActions = new Set<string>();
  const listeners = new Set<() => void>();

  let cachedState: Record<ScreenActionName[S], ActionState> | null = null;

  const amountMgr = amountConfig
    ? createAmountActionManager(amountConfig)
    : null;

  function summarizeParams(
    params?: Record<string, unknown>,
  ): Record<string, unknown> {
    return {
      hasParams: !!params,
      paramKeys: params ? Object.keys(params) : [],
      hasVariantId: typeof params?.variantId === "string",
      variantId:
        typeof params?.variantId === "string" ? params.variantId : null,
    };
  }

  function notify(): void {
    cachedState = null;
    for (const listener of listeners) {
      listener();
    }
  }

  if (amountMgr) {
    amountMgr.subscribe(() => notify());
  }

  function mergeAmountResolution(
    base: Record<string, unknown>,
    resolution: AmountResolution,
  ): Record<string, unknown> {
    return {
      ...base,
      inputMode: resolution.inputMode,
      rawInput: resolution.rawInput,
      numericValue: resolution.numericValue,
      effectiveAmount: resolution.effectiveAmount,
      canSendOffline: resolution.canSendOffline,
      displayFiat: resolution.displayFiat,
      displayAmount: resolution.displayAmount,
      autoOptimized: resolution.autoOptimized,
      unit: resolution.unit,
      keyboardUnit: resolution.keyboardUnit,
      unitSymbol: resolution.unitSymbol,
      secondaryDisplay: resolution.secondaryDisplay,
      clampedToCap: resolution.clampedToCap,
      inputCap: resolution.inputCap,
      // fiatCurrency + btcPrice flow from the AmountActionManager so the
      // amountEntry availability rule (`hasFiatToggle`) checks fields the
      // package itself controls — not entrySeed fields the wallet has to
      // remember to populate. Closes the contract gap where availability
      // could read stale or missing values.
      fiatCurrency: resolution.fiatCurrency,
      fiatSymbol: resolution.fiatSymbol,
      btcPrice: resolution.btcPrice,
      suggestions: resolution.suggestions,
    };
  }

  function getEffectiveEntry(): Record<string, unknown> | null {
    if (amountMgr && entry) {
      const network = amountConfig?.getNetwork?.();
      const methodContext = amountConfig?.getMethodContext?.();
      return {
        ...mergeAmountResolution(entry, amountMgr.inspect()),
        ...(network
          ? { offline: network.offline, mintUnreachable: network.mintUnreachable }
          : {}),
        ...(methodContext ? { methodContext } : {}),
      };
    }
    return entry;
  }

  function boundToMachine<A extends Record<ScreenActionName[S], ActionAvailability>>(
    availability: A,
    effectiveEntry: Record<string, unknown>,
  ): A {
    if (screenType !== "meltQuote") return availability;
    const { pay } = availability as Record<string, ActionAvailability>;
    const machine = getContext().paymentMachine as
      Pick<PaymentMachine, "canConfirmMelt"> | undefined;
    if (!machine?.canConfirmMelt) return availability;
    return {
      ...availability,
      pay: payForCurrentPayment(
        pay,
        machine.canConfirmMelt(meltPayTarget(effectiveEntry)),
      ),
    };
  }

  function buildState(): Record<ScreenActionName[S], ActionState> {
    const effectiveEntry = getEffectiveEntry();
    if (!effectiveEntry) {
      const empty = {} as Record<ScreenActionName[S], ActionState>;
      const defaultState: ActionState = { available: false, loading: false };
      const names = getActionNames(screenType);
      for (const name of names) {
        empty[name as ScreenActionName[S]] = defaultState;
      }
      return empty;
    }

    const availability = boundToMachine(
      getAvailableActions(screenType, effectiveEntry),
      effectiveEntry,
    );
    const result = {} as Record<ScreenActionName[S], ActionState>;

    for (const [name, avail] of Object.entries(availability) as [
      ScreenActionName[S],
      { available: boolean; reason?: string },
    ][]) {
      result[name] = {
        ...avail,
        loading: loadingActions.has(name as string),
      };
    }

    return result;
  }

  const execute = async (
    action: ScreenActionName[S],
    params?: Record<string, unknown>,
  ): Promise<void> => {
    // A reopened overflow menu can retain an older action snapshot. Guard at
    // the execution seam, before any await, rather than relying on disabled UI.
    if (loadingActions.has(action as string)) return;
    if (amountMgr) {
      if (action === "setInput") {
        logger.debug("screenActionManager.execute.amountInput", {
          screenType,
          action,
          mode: params?.mode,
          inputLength:
            typeof params?.input === "string" ? params.input.length : 0,
        });
        if (params?.mode === "unit" || params?.mode === "fiat") {
          amountMgr.setMode(params.mode);
        }
        const raw = typeof params?.input === "string" ? params.input : "";
        amountMgr.setInput(raw);
        notify();
        return;
      }
      if (action === "toggle") {
        logger.debug("screenActionManager.execute.amountToggle", {
          screenType,
          action,
        });
        amountMgr.toggle();
        notify();
        return;
      }
    }

    const handlerMap = handlers as
      | Record<
          string,
          ((ctx: ScreenActionContext) => void | Promise<void>) | undefined
        >
      | undefined;
    const handler = handlerMap?.[action as string];

    const defaultHandlerMap = defaultHandlers as
      | Record<
          string,
          ((ctx: ScreenActionContext) => void | Promise<void>) | undefined
        >
      | undefined;
    const defaultHandler = defaultHandlerMap?.[action as string];

    // Three-tier fallback: wallet override → default handler → built-in copy/share
    const effectiveHandler =
      handler ??
      defaultHandler ??
      (action === "copy" && CONTENT_EXTRACTORS[screenType]
        ? (ctx: ScreenActionContext) => builtinCopyHandler(screenType, ctx)
        : action === "share" && CONTENT_EXTRACTORS[screenType]
          ? (ctx: ScreenActionContext) => builtinShareHandler(screenType, ctx)
          : undefined);

    if (!effectiveHandler) {
      logger.warn("screenActionManager.execute.noHandler", {
        screenType,
        action,
        hasWalletHandler: !!handler,
        hasDefaultHandler: !!defaultHandler,
        ...summarizeParams(params),
      });
      return;
    }

    loadingActions.add(action as string);
    logger.info("screenActionManager.execute.start", {
      screenType,
      action,
      handlerSource: handler
        ? "wallet"
        : defaultHandler
          ? "default"
          : "builtin",
      loadingCount: loadingActions.size,
      ...summarizeParams(params),
    });
    notify();

    try {
      // Build a fresh ctx per invocation. Mutating the object returned by
      // `getContext()` would contaminate any caller that memoises the context
      // (a normal optimisation when notifications/writeClipboard/shareContent
      // are stable refs). The spread costs nothing and keeps `execute`
      // reentrant for queued/concurrent action calls.
      const base = getContext();
      const effectiveEntry = getEffectiveEntry();
      const ctx: ScreenActionContext = {
        ...base,
        ...(effectiveEntry ? { entry: effectiveEntry } : {}),
        ...(params ?? {}),
      };
      await effectiveHandler(ctx);
      logger.info("screenActionManager.execute.done", {
        screenType,
        action,
        handlerSource: handler
          ? "wallet"
          : defaultHandler
            ? "default"
            : "builtin",
      });
    } catch (error) {
      logger.warn("screenActionManager.execute.failed", {
        screenType,
        action,
        handlerSource: handler
          ? "wallet"
          : defaultHandler
            ? "default"
            : "builtin",
        error: errField(error),
      });
      throw error;
    } finally {
      loadingActions.delete(action as string);
      logger.debug("screenActionManager.execute.clearLoading", {
        screenType,
        action,
        loadingCount: loadingActions.size,
      });
      notify();
    }
  };

  const getEntry = (): Record<string, unknown> | null => getEffectiveEntry();

  const setEntry = (newEntry: Record<string, unknown>): void => {
    logger.info("screenActionManager.setEntry", {
      screenType,
      id: newEntry?.id,
      type: newEntry?.type,
      state: newEntry?.state,
    });
    entry = newEntry;
    notify();
  };

  const inspect = (): Record<ScreenActionName[S], ActionState> => {
    if (!cachedState) {
      cachedState = buildState();
    }
    return cachedState;
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  return { execute, getEntry, setEntry, inspect, subscribe, refresh: notify };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ACTION_NAMES: Record<ScreenType, string[]> = {
  sendToken: ["copy", "share", "nfc", "checkStatus", "cancel", "back"],
  receiveToken: ["redeem", "back"],
  mintQuote: ["copy", "share", "back"],
  meltQuote: ["pay", "cancel", "back"],
  paymentRequest: ["confirm", "cancel", "back"],
  receiveHub: ["qrDisplay", "scanQr", "fixedAmount", "paste", "nutDrop", "back"],
  receive: [
    "copy",
    "share",
    "changeNpcMint",
    "changeBolt12Mint",
    "changeOnchainMint",
    "back",
  ],
  mintInfo: ["trust", "copy", "share", "back"],
  amountEntry: [
    "setInput",
    "toggle",
    "next",
    "paste",
    "scanQr",
    "cancel",
    "back",
  ],
  mintSelector: ["select", "getInfo", "addMint", "cancel", "back"],
};

function getActionNames(screenType: ScreenType): string[] {
  return ACTION_NAMES[screenType];
}

// ---------------------------------------------------------------------------
// Built-in copy + share — extracts shareable text per screen type.
//
// Copy writes to clipboard via the injected `writeClipboard` callback.
// Share opens the platform share sheet via `shareContent`.
// Both dispatch notifications (`onCopied` / `onShared`) for wallet feedback.
//
// Wallet-provided handlers override these entirely.
// ---------------------------------------------------------------------------

type EntryLike = Record<string, unknown>;

type ContentExtractor = (
  entry: EntryLike,
  ctx: EntryLike,
) => { text: string; target: string } | null;

function getEntryMetadataRecord(entry: EntryLike): EntryLike | null {
  const metadata = entry.metadata as Record<string, unknown> | undefined;
  return metadata && typeof metadata === "object" ? metadata : null;
}

function getStringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function getNumberValue(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (value && typeof value === "object") {
    const maybeToNumber = (value as { toNumber?: unknown }).toNumber;
    if (typeof maybeToNumber === "function") {
      try {
        const parsed = maybeToNumber.call(value);
        return typeof parsed === "number" && Number.isFinite(parsed)
          ? parsed
          : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function getOnchainMintQuoteAddress(entry: EntryLike): string | null {
  const metadata = getEntryMetadataRecord(entry);
  const metadataAddress = getStringValue(metadata?.onchainAddress);
  if (metadata?.method === "onchain" && metadataAddress) return metadataAddress;

  const pr = entry.paymentRequest;
  return typeof pr === "string" && looksLikeBitcoinAddress(pr)
    ? pr.trim()
    : null;
}

function getOnchainMintQuotePaymentText(
  entry: EntryLike,
  address: string,
): string {
  const metadata = getEntryMetadataRecord(entry);
  // BIP-321 `amount` is denominated in BTC, so only sat-unit quotes can emit
  // one. A fiat-unit onchain quote's requestedAmount is cents — never a BTC
  // amount — so the URI deliberately omits it and the sender picks the value.
  const isSatDenominated = entry.unit === "sat" || entry.unit == null;
  const amountSats = isSatDenominated
    ? (getNumberValue(metadata?.requestedAmount) ??
      getNumberValue(entry.amount))
    : null;

  return buildBip321OnchainUri(address, {
    amountSats,
    message: getStringValue(metadata?.memo),
  });
}

const CONTENT_EXTRACTORS: Partial<Record<ScreenType, ContentExtractor>> = {
  sendToken: (entry) => {
    const token = entry.token;
    if (!token) return null;
    const encoded = encodeTokenChecked(token);
    if (encoded.ok) return { text: encoded.token, target: "token" };
    logger.warn("screenActionManager.clipboard.tokenEncodeFailed", {
      error: tokenEncodeFailure(encoded),
    });
    return null;
  },
  mintQuote: (entry) => {
    const pr = entry.paymentRequest;
    const onchainAddress = getOnchainMintQuoteAddress(entry);
    if (onchainAddress) {
      return {
        text: getOnchainMintQuotePaymentText(entry, onchainAddress),
        target: "address",
      };
    }
    return typeof pr === "string"
      ? { text: pr, target: "lightningInvoice" }
      : null;
  },
  receive: (entry, ctx) => {
    const source = (ctx.source ?? "npc") as string;
    const raw = source === "p2pk" ? entry.p2pkKey : entry.npcAddress;
    if (raw == null) return null;
    const text = typeof raw === "string" ? raw : String(raw);
    if (!text) return null;
    return { text, target: source === "p2pk" ? "p2pk" : "address" };
  },
  mintInfo: (entry) => {
    const url = entry.mintUrl;
    return typeof url === "string" ? { text: url, target: "mintUrl" } : null;
  },
};

const SHARE_URL_PREFIXES: Partial<Record<string, string>> = {
  token: "cashu://",
};

function extractContent(
  screenType: ScreenType,
  ctx: ScreenActionContext,
): { text: string; target: string } | null {
  const extractor = CONTENT_EXTRACTORS[screenType];
  if (!extractor) return null;
  return extractor(ctx.entry as EntryLike, ctx as EntryLike);
}

async function builtinCopyHandler(
  screenType: ScreenType,
  ctx: ScreenActionContext,
): Promise<void> {
  const writeClipboard = (ctx as EntryLike).writeClipboard as
    | ((text: string) => Promise<void>)
    | undefined;
  if (!writeClipboard) return;

  const result = extractContent(screenType, ctx);
  if (!result) return;

  await writeClipboard(result.text);

  const notify = (ctx as EntryLike).notify as
    | ((event: string, ...args: unknown[]) => void)
    | undefined;
  notify?.("onCopied", result.target, result.text);
}

async function builtinShareHandler(
  screenType: ScreenType,
  ctx: ScreenActionContext,
): Promise<void> {
  const shareContent = (ctx as EntryLike).shareContent as
    | ((content: { message: string; url?: string }) => Promise<void>)
    | undefined;
  if (!shareContent) return;

  const result = extractContent(screenType, ctx);
  if (!result) return;

  const prefix = SHARE_URL_PREFIXES[result.target];
  await shareContent({
    message: result.text,
    url: prefix ? `${prefix}${result.text}` : undefined,
  });

  const notify = (ctx as EntryLike).notify as
    | ((event: string, ...args: unknown[]) => void)
    | undefined;
  notify?.("onShared", result.target, result.text);
}

// ---------------------------------------------------------------------------
// Entry matching — Cashu-aware identity resolution
//
// Matches incoming history updates to the current screen entry by type-
// specific identifiers (operationId for send, quoteId for melt, token
// string for receive, etc.). Used as the built-in default for
// useScreenActions entry updates.
// ---------------------------------------------------------------------------

type EntryRecord = Record<string, unknown>;

function tokenEncodeFailure(
  result: Exclude<TokenEncodeResult, { ok: true }>,
): string {
  return result.reason === "malformed-proof"
    ? `malformed proof field ${result.field}`
    : errField(result.error);
}

function getStringField(
  entry: EntryRecord | null | undefined,
  key: string,
): string | undefined {
  const value = entry?.[key];
  return typeof value === "string" ? value : undefined;
}

function getNumberField(
  entry: EntryRecord | null | undefined,
  key: string,
): number | undefined {
  const value = entry?.[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function getMetadata(
  entry: EntryRecord | null | undefined,
): EntryRecord | undefined {
  const metadata = entry?.metadata;
  return typeof metadata === "object" && metadata !== null
    ? (metadata as EntryRecord)
    : undefined;
}

function getReceiveTokenString(
  entry: EntryRecord | null | undefined,
): string | undefined {
  const token = entry?.token;
  if (token) {
    const encoded = encodeTokenChecked(token);
    if (encoded.ok) return encoded.token;
    logger.warn("screenActionManager.getReceiveTokenString.failed", {
      error: tokenEncodeFailure(encoded),
    });
  }
  return getStringField(getMetadata(entry), "rawToken");
}

export function shouldApplyEntryUpdate(
  currentEntry: EntryRecord | null,
  updatedEntry: EntryRecord,
): boolean {
  if (!currentEntry) return false;

  const currentType = getStringField(currentEntry, "type");
  const updatedType = getStringField(updatedEntry, "type");
  if (!currentType || currentType !== updatedType) return false;

  const currentId = getStringField(currentEntry, "id");
  const updatedId = getStringField(updatedEntry, "id");
  if (currentId && updatedId && currentId === updatedId) return true;

  if (currentType === "mint") {
    const cq = getStringField(currentEntry, "quoteId");
    const uq = getStringField(updatedEntry, "quoteId");
    if (cq && uq && cq === uq) {
      logger.info("shouldApplyEntryUpdate.mint.matchByQuoteId", {
        quoteId: cq,
      });
      return true;
    }

    const co =
      getStringField(getMetadata(currentEntry), "operationId") ??
      getStringField(currentEntry, "operationId");
    const uo =
      getStringField(getMetadata(updatedEntry), "operationId") ??
      getStringField(updatedEntry, "operationId");
    if (co && uo && co === uo) {
      logger.info("shouldApplyEntryUpdate.mint.matchByOperationId", {
        operationId: co,
      });
      return true;
    }
  }

  if (currentType === "send") {
    const co =
      getStringField(currentEntry, "operationId") ??
      getStringField(getMetadata(currentEntry), "operationId");
    const uo =
      getStringField(updatedEntry, "operationId") ??
      getStringField(getMetadata(updatedEntry), "operationId");
    if (co && uo && co === uo) return true;

    // Preview entries (no operationId yet) match by mintUrl + amount
    const isPreview = isPaymentRequestPreviewId(currentId);
    if (!isPreview) return false;

    // Preview entries (no operationId yet) match by mintUrl + amount. A
    // creq-based correlation (like the melt preview's meltQuoteId) is NOT
    // possible here: coco's send rows don't carry the request string, so
    // strict matching would drop the preview's own post-confirm updates.
    const cm = getStringField(currentEntry, "mintUrl");
    const um = getStringField(updatedEntry, "mintUrl");
    const ca = getNumberField(currentEntry, "amount");
    const ua = getNumberField(updatedEntry, "amount");
    return !!cm && cm === um && typeof ca === "number" && ca === ua;
  }

  if (currentType === "melt") {
    // What a preview's own Pay tap made names that preview, and is no other's.
    const madeFrom = getStringField(updatedEntry, "localPreviewId");
    const previewId = getStringField(currentEntry, "localPreviewId") ?? currentId;
    if (madeFrom && madeFrom !== previewId) return false;

    const mintUrl = getStringField(currentEntry, "mintUrl");
    const sameMint = !!mintUrl && mintUrl === getStringField(updatedEntry, "mintUrl");
    // The quote the entry stands on: its operation's, else the one its
    // preview was made with (BTC-05). A mint gives out its own quote ids.
    const quoteId =
      getStringField(currentEntry, "quoteId") ||
      getStringField(getMetadata(currentEntry), "meltQuoteId");
    if (quoteId && sameMint && quoteId === getStringField(updatedEntry, "quoteId")) {
      return true;
    }

    const co =
      getStringField(getMetadata(currentEntry), "operationId") ??
      getStringField(currentEntry, "operationId") ??
      getStringField(currentEntry, "id");
    const uo =
      getStringField(getMetadata(updatedEntry), "operationId") ??
      getStringField(updatedEntry, "operationId") ??
      getStringField(updatedEntry, "id");
    if (co && uo && co === uo) return true;

    if (!quoteId && madeFrom) return true;

    // Without a quote a preview still matches by mintUrl + amount. With one,
    // never: that cross-matches same-mint same-amount operations (BTC-08).
    if (quoteId || !currentId || !isMeltPreviewId(currentId)) return false;
    const ca = getNumberField(currentEntry, "amount");
    const ua = getNumberField(updatedEntry, "amount");
    return sameMint && typeof ca === "number" && ca === ua;
  }

  if (currentType === "receive") {
    const ct = getReceiveTokenString(currentEntry);
    const ut = getReceiveTokenString(updatedEntry);
    if (ct && ut && ct === ut) return true;

    const isPreview = currentId?.startsWith("receive-") ?? false;
    if (!isPreview) {
      logger.info("shouldApplyEntryUpdate.receive.notPreview", {
        currentId,
        updatedId,
      });
      return false;
    }

    const cm = getStringField(currentEntry, "mintUrl");
    const um = getStringField(updatedEntry, "mintUrl");
    const ca = getNumberField(currentEntry, "amount");
    const ua = getNumberField(updatedEntry, "amount");
    const matched = !!cm && cm === um && typeof ca === "number" && ca === ua;
    logger.info("shouldApplyEntryUpdate.receivePreviewMatch", {
      matched,
      mintUrlMatch: cm === um,
      amountFrom: ca,
      amountTo: ua,
    });
    return matched;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Entry merging — deep-merges metadata on update
// ---------------------------------------------------------------------------

const isLocalPreviewId = (id: string): boolean =>
  isMeltPreviewId(id) || isPaymentRequestPreviewId(id);

export function mergeEntryUpdate(
  currentEntry: EntryRecord | null,
  updatedEntry: EntryRecord,
): EntryRecord {
  const cm = getMetadata(currentEntry);
  const um = getMetadata(updatedEntry);

  const merged = {
    ...(currentEntry ?? {}),
    ...updatedEntry,
    ...((cm || um) && { metadata: { ...(cm ?? {}), ...(um ?? {}) } }),
  };

  // coco's operation takes the entry's id over from the local preview it was
  // paid from. Keep that id as an alias, so a screen mounted on the preview
  // still knows this as the same payment. In memory only: no history row
  // carries it.
  const previewId = getStringField(currentEntry, "id");
  if (previewId && isLocalPreviewId(previewId) && getStringField(merged, "id") !== previewId) {
    (merged as Record<string, unknown>).localPreviewId = previewId;
  }

  // Rank guard: live events arrive on independent streams (quote row vs
  // operation lifecycle) with no ordering guarantee, so a late lower-rank
  // state (e.g. `executing` after `finalized`) must not regress the merged
  // entry. Only applied when BOTH states rank on the flow's progression (or
  // are terminal failures) — unknown/synthetic states keep today's
  // updated-wins behavior. Live-merge scope only; a full refetch replaces
  // entries wholesale, so genuine server-side resets still land.
  const flow = getStringField(merged, "type");
  const currentState = getStringField(currentEntry, "state");
  const updatedState = getStringField(updatedEntry, "state");
  if (
    isTimelineFlow(flow) &&
    currentState &&
    updatedState &&
    currentState !== updatedState &&
    (entryStateRank(flow, currentState) >= 0 || isTerminalFailureState(currentState)) &&
    (entryStateRank(flow, updatedState) >= 0 || isTerminalFailureState(updatedState))
  ) {
    const resolved = resolveEntryState(flow, updatedState, currentState);
    if (resolved && resolved !== updatedState) {
      const record = merged as Record<string, unknown>;
      record.state = resolved;
      // The update was turned away, so what it says about the moment it
      // describes does not describe this entry: its error would mark a
      // credited payment failed, and its time would date the ending early.
      for (const key of ["error", "updatedAt"] as const) {
        if (currentEntry && key in currentEntry) {
          record[key] = (currentEntry as Record<string, unknown>)[key];
        } else {
          delete record[key];
        }
      }
      logger.info("mergeEntryUpdate.state.resolvedBy", {
        resolvedBy: "rank",
        flow,
        currentState,
        updatedState,
        resolved,
      });
    }
  }

  // An update that moves the state and carries no error has no error: coco's
  // projection leaves the key out once it is cleared. Keeping the old one
  // through the spread above would pin a failed attempt's reason onto the
  // retry that succeeded. Only a whole entry can say that. The quote row's
  // update is a state and nothing else (it has no id): it reports ISSUED for a
  // quote whose proofs could not be restored, and must not erase that.
  if (
    currentEntry &&
    "error" in currentEntry &&
    !("error" in updatedEntry) &&
    "id" in updatedEntry &&
    typeof updatedEntry.state === "string" &&
    getStringField(merged, "state") !== currentEntry.state
  ) {
    delete (merged as Record<string, unknown>).error;
  }

  // When a real operationId arrives, stale phase:'preview' must be upgraded.
  // The real entry from the DB carries operationId but no metadata, so the
  // merge preserves the preview entry's phase. Fix it here to keep the
  // merged entry self-consistent. The decoder says whether the id names an
  // operation: a payment request preview's own id does not, and Pay must
  // stay offered on a request that never sent.
  const mergedMeta = getMetadata(merged);
  if (
    mergedMeta?.phase === "preview" &&
    decodePaymentRequestEntryPhase(merged).kind === "delivered"
  ) {
    (mergedMeta as Record<string, unknown>).phase = "delivered";
  }

  return merged;
}

function resolveTransportLabel(info: PaymentRequestInfo): string {
  const transports = info.transports;
  if (!transports?.length) return "Inband";
  if (transports.find((t) => t.type === "nostr")) return "Nostr";
  if (transports.find((t) => t.type === "post")) return "HTTP POST";
  return transports[0].type;
}

export function decorateEntry(
  raw: EntryRecord | null,
  language: string,
): EntryRecord | null {
  if (!raw) return null;

  let tokenString: FormattedString | null = null;
  const token = raw.token;
  if (token) {
    const encoded = encodeTokenChecked(token);
    if (encoded.ok) {
      tokenString = new FormattedString(encoded.token, "middle", language);
    } else {
      logger.warn("buildEntryContent.tokenEncodeFailed", {
        error: tokenEncodeFailure(encoded),
      });
    }
  }

  let p2pkPubkey: FormattedString | null = null;
  const meta = raw.metadata as Record<string, string> | undefined;
  if (meta?.p2pkPubkey) {
    p2pkPubkey = new FormattedString(meta.p2pkPubkey, "middle", language);
  } else if (token && (token as { proofs?: unknown[] }).proofs) {
    const extracted = extractP2PKPubkey(
      (token as { proofs: { secret: string }[] }).proofs,
    );
    if (extracted) {
      p2pkPubkey = new FormattedString(extracted, "middle", language);
    }
  }

  let npcAddress: FormattedString | undefined;
  const rawNpc = raw.npcAddress;
  if (typeof rawNpc === "string" && rawNpc.length > 0) {
    npcAddress = new FormattedString(rawNpc, "beforeAt", language);
  }

  let paymentRequestInfo: PaymentRequestInfo | null = null;
  let transportLabel: string | null = null;
  const rawMeta = raw.metadata as Record<string, unknown> | undefined;
  const prString = rawMeta?.paymentRequest;
  if (prString && typeof prString === "string") {
    paymentRequestInfo = defaultDetectors.getPaymentRequestInfo(prString);
    if (paymentRequestInfo) {
      transportLabel = resolveTransportLabel(paymentRequestInfo);
    }
  }

  let mintUrlFormatted: FormattedString | undefined;
  if (typeof raw.mintUrl === "string" && raw.mintUrl.length > 0) {
    mintUrlFormatted = new FormattedString(raw.mintUrl, "middle", language);
  }

  let contact: { method: string; info: FormattedString }[] | undefined;
  if (Array.isArray(raw.contact)) {
    contact = (raw.contact as { method: string; info: string }[]).map((c) => ({
      method: c.method,
      info: new FormattedString(c.info, "middle", language),
    }));
  }

  return {
    ...raw,
    createdAt: new FormattedTimestamp(
      typeof raw.createdAt === "number" ? raw.createdAt : Date.now(),
      language,
    ),
    tokenString,
    p2pkPubkey,
    ...(npcAddress != null && { npcAddress }),
    ...(mintUrlFormatted != null && { mintUrl: mintUrlFormatted }),
    ...(contact != null && { contact }),
    paymentRequestInfo,
    transportLabel,
  };
}

// ---------------------------------------------------------------------------
// Melt operation → screen entry mapping
// ---------------------------------------------------------------------------

export interface MeltOperationLike {
  id: string;
  mintUrl: string;
  createdAt: number;
  updatedAt?: number;
  state?: string;
  quoteId?: string;
  /** Plain number or a coco v2 `Amount` object — downcast at the boundary. */
  amount?: number | AmountLike;
  /** Unit of `amount` (coco melt operations carry it; default 'sat'). */
  unit?: string;
}

export function meltOperationToScreenActionEntry(
  operation: MeltOperationLike,
): EntryRecord | null {
  if (!operation.quoteId || operation.amount == null) return null;
  // coco v2 operations carry `amount` as an Amount OBJECT — downcast to the
  // numeric contract here. Returning null for an object amount was the melt
  // twin of the history-path live-update drop: the fallback publish carried
  // no mintUrl/amount, so the preview match could never fire.
  const amount = amountToNumberOrUndefined(operation.amount as AmountLike);
  if (amount === undefined) return null;

  return {
    id: operation.id,
    type: "melt",
    createdAt: operation.createdAt,
    // When the operation last changed state: the timeline measures "in
    // flight for how long" from this, not from when the quote was made.
    ...(operation.updatedAt != null ? { updatedAt: operation.updatedAt } : {}),
    mintUrl: operation.mintUrl,
    unit: operation.unit ?? "sat",
    quoteId: operation.quoteId,
    amount,
    // Contract vocabulary from the ONE state owner. The old private mapper
    // dropped rollback/failure to "UNPAID": a live melt-op:rolled-back
    // published a cancelled send as "Ready to send".
    state: operation.state ? normalizeContractState("melt", operation.state) : "UNPAID",
    metadata: { operationId: operation.id },
  };
}

/**
 * The first update a preview's payment has: it names the preview, which is all
 * one without a quote (BTC-05) can be known by. Every later update is matched
 * by the operation or quote it brings.
 */
export function publishPreparedMelt(
  bus: ColadaSubscriptionBus,
  localPreviewId: string,
  operation: MeltOperationLike,
): void {
  const entry = meltOperationToScreenActionEntry(operation);
  if (!entry) return;
  bus.publish({
    type: "melt.updated",
    entry: { ...entry, localPreviewId } as JsonRecord,
  });
}
