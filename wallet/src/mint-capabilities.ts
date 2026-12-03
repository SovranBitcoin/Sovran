import { localizeReason, type LocalizedReason } from "./formatting/locales";
import { isSwitchableUnit, SWITCHABLE_UNITS } from "./units/registry";
import type {
  AmountEntryConstraints,
  MeltMethodOffer,
  AmountEntryMethodContext,
  MintCandidate,
  MintMethodCapabilityMap,
  MintMethodRequirement,
  MintMethodSupport,
  MintMethodUnitCapability,
  MintPaymentMethod,
  MintPaymentOperation,
  WalletContext,
} from "./types";

const DEFAULT_UNIT = "sat";
const METHODS: readonly MintPaymentMethod[] = ["bolt11", "bolt12", "onchain"];

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null;
}

function normalizeUnit(unit: string | undefined): string {
  return (unit || DEFAULT_UNIT).trim().toLowerCase();
}

function getNutSettings(
  mintInfo: unknown,
  nut: 4 | 5,
): UnknownRecord | undefined {
  if (!isRecord(mintInfo)) return undefined;
  const nuts = mintInfo.nuts;
  if (!isRecord(nuts)) return undefined;
  const direct = nuts[String(nut)];
  if (isRecord(direct)) return direct;
  const padded = nuts[`nut${String(nut).padStart(2, "0")}`];
  return isRecord(padded) ? padded : undefined;
}

function methodToString(method: unknown): string | null {
  if (typeof method === "string") return method;
  if (!isRecord(method)) return null;
  const known = method.Known ?? method.known ?? method.type ?? method.value;
  return typeof known === "string" ? known : null;
}

function readCapability(
  mintInfo: unknown,
  nut: 4 | 5,
  method: MintPaymentMethod,
  unit: string,
): MintMethodUnitCapability {
  const normalizedUnit = normalizeUnit(unit);
  const settings = getNutSettings(mintInfo, nut);
  const base = {
    disabled: false,
    method,
    unit: normalizedUnit,
  };

  if (settings?.disabled === true) {
    return {
      ...base,
      supported: false,
      disabled: true,
      reason: `NUT-${nut} is disabled`,
    };
  }

  const methods = settings?.methods;
  if (!Array.isArray(methods)) {
    return {
      ...base,
      supported: false,
      reason: `NUT-${nut} method-unit metadata is missing for unit ${normalizedUnit}`,
    };
  }

  const match = methods.find((entry) => {
    if (!isRecord(entry)) return false;
    const entryMethod = methodToString(entry.method);
    const entryUnit =
      typeof entry.unit === "string" ? normalizeUnit(entry.unit) : null;
    return entryMethod === method && entryUnit === normalizedUnit;
  });

  if (!isRecord(match)) {
    return {
      ...base,
      supported: false,
      reason: `NUT-${nut} method ${method} does not support unit ${normalizedUnit}`,
    };
  }

  // Read as the melt offers read them: a zero maximum is a limit that refuses
  // every amount, and a limit that is stated but cannot be read is not "no
  // limit". The method is then not supported, so nothing is received or paid
  // on a guess: an onchain deposit below the real minimum may never be credited.
  const statedMin = readStatedLimit(match.min_amount ?? match.minAmount);
  const statedMax = readStatedLimit(match.max_amount ?? match.maxAmount);
  if (statedMin === undefined || statedMax === undefined) {
    return {
      ...base,
      supported: false,
      reason: `NUT-${nut} method ${method} states an amount limit that cannot be read`,
    };
  }
  // A minimum past every payable amount admits nothing.
  if (statedMin === Number.POSITIVE_INFINITY) {
    return {
      ...base,
      supported: false,
      reason: `NUT-${nut} method ${method} states a minimum above every payable amount`,
    };
  }
  // A maximum past every payable amount limits nothing, and a zero minimum floors nothing.
  const maxAmount = finiteLimit(statedMax);
  return {
    ...base,
    supported: true,
    ...(statedMin ? { minAmount: statedMin } : {}),
    ...(maxAmount != null ? { maxAmount } : {}),
  };
}

/**
 * Every NUT-05 method the mint advertises for melting `unit`, whether or not
 * this wallet implements it, with the amount limits it states. Empty when
 * NUT-05 is disabled or unreadable.
 */
export function meltMethodOffersFromInfo(
  mintInfo: unknown,
  unit: string,
): MeltMethodOffer[] {
  const settings = getNutSettings(mintInfo, 5);
  if (settings?.disabled === true || !Array.isArray(settings?.methods)) {
    return [];
  }
  const normalizedUnit = normalizeUnit(unit);
  return settings.methods.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const method = methodToString(entry.method);
    const entryUnit =
      typeof entry.unit === "string" ? normalizeUnit(entry.unit) : null;
    if (!method || entryUnit !== normalizedUnit) return [];
    const minAmount = readStatedLimit(entry.min_amount);
    const maxAmount = readStatedLimit(entry.max_amount);
    // A limit that is stated but unreadable is not "no limit": the method is
    // left out, so nothing is paid on the strength of it.
    return minAmount === undefined || maxAmount === undefined
      ? []
      : [{ method, minAmount, maxAmount }];
  });
}

/**
 * A NUT-04/05 `min_amount` / `max_amount` exactly as the mint states it
 * (`<int|null>`, `nuts/04.md:181`, `nuts/05.md:266`): null when it states none (null or
 * absent), the number when it states one, zero included (a maximum of zero
 * melts nothing), and undefined when what it states is not a non-negative
 * whole number.
 *
 * A limit past `MAX_SAFE_INTEGER` is read as the whole number it is and
 * comes back as Infinity: above every amount this wallet can pay, which is
 * all a comparison needs. So a very large maximum admits the payment and a
 * very large minimum refuses it, and neither is rounded on the way.
 */
function readStatedLimit(value: unknown): number | null | undefined {
  if (value == null) return null;
  const units = wholeUnits(value);
  if (units === null || units < 0n) return undefined;
  return units > BigInt(Number.MAX_SAFE_INTEGER)
    ? Number.POSITIVE_INFINITY
    : Number(units);
}

function finiteLimit(limit: number | null | undefined): number | null {
  return typeof limit === "number" && Number.isFinite(limit) ? limit : null;
}

/**
 * An `AmountLike` as a whole number of units, without passing through a JS
 * number: the SDK's `Amount` gives its bigint (`toBigInt`), where its
 * `toNumber()` throws past 2^53. Null for anything that is not a whole
 * number, and for an object whose accessor throws.
 */
function wholeUnits(value: unknown): bigint | null {
  try {
    if (typeof value === "bigint") return value;
    if (typeof value === "number") {
      return Number.isInteger(value) ? BigInt(value) : null;
    }
    if (typeof value === "string") {
      return /^\d+$/.test(value.trim()) ? BigInt(value.trim()) : null;
    }
    if (!isRecord(value)) return null;
    if (typeof value.toBigInt === "function") {
      const units: unknown = (value.toBigInt as () => unknown).call(value);
      return typeof units === "bigint" ? units : null;
    }
    const amount = amountLikeToNumber(value);
    return Number.isSafeInteger(amount) ? BigInt(amount) : null;
  } catch {
    return null;
  }
}

/** An `AmountLike` as a number; NaN for anything that is not one. */
function amountLikeToNumber(value: unknown): number {
  return typeof value === "number" || typeof value === "bigint"
    ? Number(value)
    : typeof value === "string"
      ? // Digits only: no hex, exponent, sign, separator or fraction.
        /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : Number.NaN
      : isRecord(value) && typeof value.toNumber === "function"
        ? Number((value.toNumber as () => unknown).call(value))
        : Number.NaN;
}

/** NUT-17 websocket support — tri-state: undefined when info is absent. */
function readNut17Support(mintInfo: unknown): boolean | undefined {
  if (!isRecord(mintInfo)) return undefined;
  const nuts = mintInfo.nuts;
  if (!isRecord(nuts)) return undefined;
  const nut17 = nuts["17"] ?? nuts.nut17;
  if (!isRecord(nut17)) return false;
  const supported = nut17.supported;
  return Array.isArray(supported) && supported.length > 0;
}

export function deriveMintMethodSupportFromInfo(
  mintInfo: unknown,
  unit: string = DEFAULT_UNIT,
  keysetUnits?: readonly string[],
): MintMethodSupport {
  // A mint can only issue units it has keysets for. Some mints advertise
  // NUT-04/05 method-units they cannot serve (e.g. chorus lists bolt11/usd
  // with sat-only keysets and coco then throws "No valid keysets found"), so
  // when the caller knows the mint's actual keyset units, an unbacked unit
  // overrides the advertisement. undefined = unknown → trust the info.
  const normalizedUnit = normalizeUnit(unit);
  const unitIssued =
    keysetUnits == null ||
    keysetUnits.some((entry) => normalizeUnit(entry) === normalizedUnit);
  const readGated = (nut: 4 | 5, method: MintPaymentMethod) => {
    const capability = readCapability(mintInfo, nut, method, unit);
    if (unitIssued || !capability.supported) return capability;
    return {
      disabled: false,
      method,
      unit: normalizedUnit,
      supported: false,
      reason: `Mint advertises ${normalizedUnit} but has no ${normalizedUnit} keysets`,
    };
  };
  return {
    mint: Object.fromEntries(
      METHODS.map((method) => [method, readGated(4, method)]),
    ),
    melt: Object.fromEntries(
      METHODS.map((method) => [method, readGated(5, method)]),
    ),
    nut17: readNut17Support(mintInfo),
  };
}

/**
 * Available mints first, optionally ranked by recent picks. Below-minimum
 * mints follow by ascending minimum, then the other disabled mints.
 * Both initial and enriched rows use balance to break remaining ties.
 */
export function compareMintDisplayOrder(
  a: Pick<MintCandidate, "mintUrl" | "status" | "balance" | "reason">,
  b: Pick<MintCandidate, "mintUrl" | "status" | "balance" | "reason">,
  recentMintUrls?: readonly string[],
): number {
  const aDisabled = a.status === "disabled";
  const bDisabled = b.status === "disabled";
  if (aDisabled !== bDisabled) return aDisabled ? 1 : -1;
  if (!aDisabled && !bDisabled) {
    const aNotPreferred = a.reason?.code === "MINT_NOT_PREFERRED";
    const bNotPreferred = b.reason?.code === "MINT_NOT_PREFERRED";
    if (aNotPreferred !== bNotPreferred) return aNotPreferred ? 1 : -1;
    if (recentMintUrls?.length) {
      const aRank = recentMintUrls.indexOf(a.mintUrl);
      const bRank = recentMintUrls.indexOf(b.mintUrl);
      if (aRank !== bRank) {
        if (aRank === -1) return 1;
        if (bRank === -1) return -1;
        return aRank - bRank;
      }
    }
  }
  if (aDisabled && bDisabled) {
    const aBelowMin = a.reason?.code === "AMOUNT_BELOW_MINT_MIN";
    const bBelowMin = b.reason?.code === "AMOUNT_BELOW_MINT_MIN";
    if (aBelowMin !== bBelowMin) return aBelowMin ? -1 : 1;
    if (aBelowMin && bBelowMin) {
      const aMin = a.reason?.params?.min;
      const bMin = b.reason?.params?.min;
      if (typeof aMin === "number" && typeof bMin === "number" && aMin !== bMin) {
        return aMin - bMin;
      }
    }
  }
  return b.balance - a.balance;
}


/**
 * Units a mint advertises for minting (NUT-04 method-unit entries),
 * restricted to the wallet's switchable set. Falls back to sat when the
 * mint publishes no parseable method-unit metadata.
 */
export function deriveSupportedUnitsFromInfo(
  mintInfo: unknown,
  keysetUnits?: readonly string[],
): string[] {
  const settings = getNutSettings(mintInfo, 4);
  const methods = settings?.methods;
  if (!Array.isArray(methods)) return [DEFAULT_UNIT];
  // A mint can only issue units it has keysets for — advertised NUT-04
  // units without a backing keyset are dropped when keysetUnits is known
  // (undefined = unknown → trust the advertisement).
  const issued =
    keysetUnits == null
      ? null
      : new Set(keysetUnits.map((unit) => normalizeUnit(unit)));
  const units = new Set<string>();
  for (const entry of methods) {
    if (!isRecord(entry)) continue;
    const unit =
      typeof entry.unit === "string" ? normalizeUnit(entry.unit) : null;
    if (
      unit &&
      isSwitchableUnit(unit) &&
      (issued == null || issued.has(unit))
    ) {
      units.add(unit);
    }
  }
  if (units.size === 0) units.add(DEFAULT_UNIT);
  return [...units];
}

/**
 * The unit to land on when the preferred mint changes and the active unit
 * isn't among the mint's supported units: the supported unit holding the
 * highest balance AT THAT MINT, tie-broken by SWITCHABLE_UNITS display order
 * (sat first). Falls back to sat when the supported list is empty.
 */
export function pickHighestBalanceUnit(
  supportedUnits: readonly string[],
  balanceByUnit: Record<string, number>,
): string {
  const ordered = SWITCHABLE_UNITS.filter((unit) =>
    supportedUnits.includes(unit),
  );
  if (ordered.length === 0) return DEFAULT_UNIT;
  let best: string = ordered[0];
  for (const unit of ordered) {
    if ((balanceByUnit[unit] ?? 0) > (balanceByUnit[best] ?? 0)) best = unit;
  }
  return best;
}

/**
 * The mint to prefer when the user switches to a unit the current preferred
 * mint doesn't support: of the trusted mints advertising the unit, the one in
 * `recent` (newest first) the user picked last, else the one with the
 * highest balance IN THAT UNIT. Null when no trusted mint supports it (the
 * unit may still be reachable via held balances at an untrusted mint).
 */
export function pickMintForUnit(
  mints: readonly {
    mintUrl: string;
    mintInfo?: unknown;
    keysetUnits?: readonly string[];
  }[],
  unit: string,
  balanceByMint: Record<string, number>,
  recent: readonly string[] = [],
): string | null {
  const normalized = normalizeUnit(unit);
  const candidates = mints.filter(
    (mint) =>
      (mint.keysetUnits == null ||
        mint.keysetUnits.some((unit) => normalizeUnit(unit) === normalized)) &&
      deriveSupportedUnitsFromInfo(mint.mintInfo, mint.keysetUnits).includes(
        normalized,
      ),
  );
  if (candidates.length === 0) {
    return null;
  }
  const picked = recent.find((mintUrl) =>
    candidates.some((mint) => mint.mintUrl === mintUrl),
  );
  if (picked) return picked;
  let best = candidates[0];
  for (const mint of candidates) {
    if (
      (balanceByMint[mint.mintUrl] ?? 0) > (balanceByMint[best.mintUrl] ?? 0)
    ) {
      best = mint;
    }
  }
  return best.mintUrl;
}

interface ReceiveMethodMintResolution {
  mintUrl: string | null;
  source: "explicit" | "auto" | "none";
}

/**
 * Resolve the mint backing a standing receive rail (Bolt12 offer / Onchain
 * address). Policy: an EXPLICIT user pick is honored while that mint is
 * still trusted (even if it stopped advertising the method — the rail shows
 * its unsupported state rather than silently moving the user's choice) and
 * belongs to the active account: one pick is shared by every account, so a
 * pick across the testnut split is set aside, never left to back the rail.
 * Otherwise AUTO-pick the first trusted mint supporting the method. The
 * auto pick is derived, never persisted — untrusting that mint self-heals
 * to the next supporting one. The rails never fall back to the preferred
 * or npub.cash mints; the four selections are independent.
 */
export function resolveReceiveMethodMint(
  ctx: Pick<WalletContext, "trustedMintUrls" | "mintMethodCapabilities">,
  explicitMintUrl: string | undefined,
  requirement: MintMethodRequirement,
): ReceiveMethodMintResolution {
  if (explicitMintUrl && accountMintUrls(ctx).includes(explicitMintUrl)) {
    return { mintUrl: explicitMintUrl, source: "explicit" };
  }
  const auto = ctx.trustedMintUrls.find((mintUrl) => {
    const capability = getMintMethodCapability(ctx, mintUrl, requirement);
    return capability.supported && !capability.disabled;
  });
  return auto
    ? { mintUrl: auto, source: "auto" }
    : { mintUrl: null, source: "none" };
}

export function deriveMintMethodCapabilityMapFromTrustedMints(
  trustedMints: readonly {
    mintUrl: string;
    mintInfo?: unknown;
    /** Units the mint actually has keysets for; undefined = unknown. */
    keysetUnits?: readonly string[];
    /**
     * The mint belongs to the other side of the testnut split (a testnut mint
     * while a real account is active, or the reverse). Every method reads as
     * unsupported, so no rail, candidate list or auto-pick can route the
     * active account's funds through it. See units/accounts.
     */
    outsideAccount?: boolean;
  }[],
  unit: string = DEFAULT_UNIT,
): MintMethodCapabilityMap {
  return Object.fromEntries(
    trustedMints.map((mint) => [
      mint.mintUrl,
      mint.outsideAccount
        ? outsideAccountSupport(unit)
        : deriveMintMethodSupportFromInfo(mint.mintInfo, unit, mint.keysetUnits),
    ]),
  );
}

function outsideAccountSupport(unit: string): MintMethodSupport {
  const unsupported = (method: MintPaymentMethod) => ({
    supported: false,
    disabled: false,
    method,
    unit: normalizeUnit(unit),
    reason: "Mint belongs to a different account (test vs real funds)",
  });
  return {
    mint: Object.fromEntries(METHODS.map((m) => [m, unsupported(m)])),
    melt: Object.fromEntries(METHODS.map((m) => [m, unsupported(m)])),
    nut17: undefined,
    outsideAccount: true,
  };
}

/**
 * The trusted mints that belong to the active account. `trustedMintUrls` keeps
 * its trust meaning (a testnut token is still from a trusted mint while a real
 * account is active), so anything asking "which mints can serve this account?"
 * — a picker's rows, a payment request's mint list, the receive-as-ecash gate —
 * reads this instead.
 */
export function accountMintUrls(
  ctx: Pick<WalletContext, "trustedMintUrls" | "mintMethodCapabilities">,
): string[] {
  return ctx.trustedMintUrls.filter(
    (mintUrl) => !ctx.mintMethodCapabilities?.[mintUrl]?.outsideAccount,
  );
}

/**
 * The rows a FLOW picker may offer: the active account's mints only. A mint
 * across the testnut split is not a disabled option, it is not an option — the
 * unit switcher is how the user reaches it.
 *
 * Every `selectMint` step builds its rows through this, so the synchronous
 * fallback rows and the async enriched rows (`buildMintListItems`, which
 * applies the same rule) agree on the FIRST frame. They used to disagree, and
 * the picker visibly dropped rows a moment after opening.
 *
 * The wallet's own picker (`scope: 'selected'`) is the one caller that must NOT
 * use this: picking there moves the wallet to that mint's account.
 */
export function accountMintCandidates<T extends { mintUrl: string }>(
  ctx: Pick<WalletContext, "trustedMintUrls" | "mintMethodCapabilities">,
  candidates: readonly T[],
): T[] {
  const allowed = new Set(accountMintUrls(ctx));
  return candidates.filter((candidate) => allowed.has(candidate.mintUrl));
}

function missingCapability(
  requirement: MintMethodRequirement,
): MintMethodUnitCapability {
  const unit = normalizeUnit(requirement.unit);
  return {
    supported: false,
    disabled: false,
    method: requirement.method,
    unit,
    reason: `NUT method-unit metadata is missing for unit ${unit}`,
  };
}

export function getMintMethodCapability(
  ctx: Pick<WalletContext, "mintMethodCapabilities">,
  mintUrl: string,
  requirement: MintMethodRequirement,
): MintMethodUnitCapability {
  const support =
    ctx.mintMethodCapabilities?.[mintUrl]?.[requirement.operation]?.[
      requirement.method
    ];
  const unit = normalizeUnit(requirement.unit);
  if (!support) {
    return missingCapability(requirement);
  }
  // The map is derived for ONE unit, and a mint's methods and NUT-04/05 bounds
  // differ per unit. Answering a `sat` question from a `usd` map is not a
  // near-miss, it is a different mint capability — so a mismatch reads as "not
  // known for this unit" and the rail is offered only once the map catches up.
  // The wallet re-derives the map whenever the active unit changes, so this is
  // the window between the two, not a steady state.
  if (support.unit !== unit) {
    return missingCapability(requirement);
  }
  return support;
}

let enabledMethods: ReadonlySet<MintPaymentMethod> = new Set(METHODS);

/**
 * Restrict the payment methods this build offers (ADR 0021). The app calls
 * it once at startup from its feature set; a disabled method reads as
 * unavailable everywhere availability is computed.
 */
export function configureEnabledPaymentMethods(
  methods: readonly MintPaymentMethod[],
): void {
  enabledMethods = new Set(methods);
}

export function isMethodImplemented(
  requirement: MintMethodRequirement,
): boolean {
  // coco v2 implements every method/operation pair (bolt11, onchain and
  // bolt12 mint + melt), so only the build's feature set can rule one out.
  return enabledMethods.has(requirement.method);
}

function methodLabel(method: MintPaymentMethod): string {
  if (method === "bolt11") return "Lightning";
  if (method === "bolt12") return "BOLT 12";
  return "onchain";
}

function operationLabel(operation: MintPaymentOperation): string {
  return operation === "mint" ? "receive" : "send";
}

export function getCapabilityUnavailableReason(
  capability: MintMethodUnitCapability,
  requirement: MintMethodRequirement,
  amount?: number,
  locale: string = "en",
): LocalizedReason | null {
  if (!isMethodImplemented(requirement)) {
    return {
      code: "PAYMENT_METHOD_NOT_IMPLEMENTED",
      message: `${methodLabel(requirement.method)} ${operationLabel(requirement.operation)} is not supported yet`,
    };
  }
  if (capability.disabled) {
    return localizeReason("MINT_METHOD_DISABLED", locale);
  }
  if (!capability.supported) {
    return {
      code: "MINT_METHOD_UNSUPPORTED",
      message: `Mint does not support ${methodLabel(requirement.method)} ${operationLabel(
        requirement.operation,
      )}`,
    };
  }
  if (amount != null && amount > 0) {
    if (capability.minAmount != null && amount < capability.minAmount) {
      return localizeReason("AMOUNT_BELOW_MINT_MIN", locale, {
        min: capability.minAmount,
        unit: capability.unit,
      });
    }
    if (capability.maxAmount != null && amount > capability.maxAmount) {
      return localizeReason("AMOUNT_ABOVE_MINT_MAX", locale, {
        max: capability.maxAmount,
        unit: capability.unit,
      });
    }
  }
  return null;
}

export function hasMintSupportingMethod(
  ctx: Pick<WalletContext, "trustedMintUrls" | "mintMethodCapabilities">,
  requirement: MintMethodRequirement,
): boolean {
  return ctx.trustedMintUrls.some((mintUrl) => {
    const capability = getMintMethodCapability(ctx, mintUrl, requirement);
    return capability.supported && !capability.disabled;
  });
}

export function buildMethodAwareMintCandidates(
  ctx: Pick<
    WalletContext,
    "trustedMintUrls" | "mintBalances" | "mintMethodCapabilities"
  >,
  requirement: MintMethodRequirement,
  options: {
    amount?: number;
    allowedMints?: string[];
    requireBalance?: boolean;
    locale?: string;
  } = {},
): MintCandidate[] {
  const allowedSet = options.allowedMints?.length
    ? new Set(options.allowedMints)
    : null;
  const amount = options.amount;


  return ctx.trustedMintUrls.map((mintUrl) => {
    const balance = ctx.mintBalances[mintUrl] ?? 0;
    let reason: LocalizedReason | null = null;

    if (allowedSet && !allowedSet.has(mintUrl)) {
      reason = localizeReason("NOT_IN_PAYMENT_REQUEST", options.locale);
    } else {
      const capability = getMintMethodCapability(ctx, mintUrl, requirement);
      reason = getCapabilityUnavailableReason(
        capability,
        requirement,
        amount,
        options.locale,
      );
    }

    if (!reason && options.requireBalance) {
      if (amount != null && amount > 0 && balance < amount) {
        reason = localizeReason("INSUFFICIENT_BALANCE", options.locale);
      } else if ((amount == null || amount <= 0) && balance <= 0) {
        reason = localizeReason("NO_BALANCE", options.locale);
      }
    }

    return {
      mintUrl,
      balance,
      status: reason ? ("disabled" as const) : ("available" as const),
      reason,
    };
  });
}

export interface MintMethodAmountAvailability {
  /** Every trusted mint with its verdict, so a caller can explain the result. */
  candidates: MintCandidate[];
  selectedCandidate: MintCandidate | null;
  availableCandidates: MintCandidate[];
  selectedUnavailableReason: LocalizedReason | null;
  firstUnavailableReason: LocalizedReason | null;
  /**
   * Set when the amount alone rules out every candidate: at least one mint
   * supports the method but the amount falls outside its advertised NUT-04/05
   * bounds. Carries the LEAST strict bound across those mints (smallest
   * minimum / largest maximum) so "the smallest onchain mint wants 1 000 sat"
   * is what the user reads — not the bound of an arbitrary stricter mint.
   */
  amountBoundsReason: LocalizedReason | null;
}

function pickAmountBoundsReason(
  candidates: readonly MintCandidate[],
): LocalizedReason | null {
  const boundsParam = (reason: LocalizedReason): number | null => {
    const value =
      reason.code === "AMOUNT_BELOW_MINT_MIN"
        ? reason.params?.min
        : reason.params?.max;
    return typeof value === "number" ? value : null;
  };
  let best: LocalizedReason | null = null;
  for (const candidate of candidates) {
    const reason = candidate.reason;
    if (
      !reason ||
      (reason.code !== "AMOUNT_BELOW_MINT_MIN" &&
        reason.code !== "AMOUNT_ABOVE_MINT_MAX")
    ) {
      continue;
    }
    if (!best) {
      best = reason;
      continue;
    }
    // Below-min beats above-max only in that we keep the first kind seen;
    // within a kind, prefer the least strict bound (lowest min, highest max).
    if (best.code !== reason.code) continue;
    const bestValue = boundsParam(best);
    const nextValue = boundsParam(reason);
    if (bestValue == null || nextValue == null) continue;
    const nextIsLessStrict =
      reason.code === "AMOUNT_BELOW_MINT_MIN"
        ? nextValue < bestValue
        : nextValue > bestValue;
    if (nextIsLessStrict) best = reason;
  }
  return best;
}

export function evaluateMintMethodAmountAvailability(
  ctx: Pick<
    WalletContext,
    "trustedMintUrls" | "mintBalances" | "mintMethodCapabilities"
  >,
  requirement: MintMethodRequirement,
  options: {
    amount?: number;
    selectedMintUrl?: string;
    allowedMints?: string[];
    requireBalance?: boolean;
    locale?: string;
  } = {},
): MintMethodAmountAvailability {
  const candidates = buildMethodAwareMintCandidates(ctx, requirement, options);
  const selectedCandidate =
    options.selectedMintUrl && options.selectedMintUrl.length > 0
      ? (candidates.find(
          (candidate) => candidate.mintUrl === options.selectedMintUrl,
        ) ?? null)
      : null;
  const availableCandidates = candidates.filter(
    (candidate) => candidate.status !== "disabled",
  );
  const selectedUnavailableReason =
    selectedCandidate?.status === "disabled"
      ? (selectedCandidate.reason ?? null)
      : null;
  const firstUnavailableReason =
    selectedUnavailableReason ??
    candidates.find((candidate) => candidate.reason)?.reason ??
    null;
  const amountBoundsReason =
    availableCandidates.length === 0 ? pickAmountBoundsReason(candidates) : null;


  return {
    candidates,
    selectedCandidate,
    availableCandidates,
    selectedUnavailableReason,
    firstUnavailableReason,
    amountBoundsReason,
  };
}

export interface AmountEntryEnvelope {
  unit: string;
  /** Floor below which NO applicable method can proceed. null = no floor. */
  minAmount: number | null;
  /** Hard cap for typed input across applicable methods. null = uncapped. */
  maxAmount: number | null;
}

interface MethodBounds {
  min: number | null;
  max: number | null;
}

/**
 * Least-strict NUT-04/05 bounds for one method across the trusted mints that
 * support it: the smallest advertised minimum and the largest advertised
 * maximum. A supporting mint that publishes no bound on a side makes that
 * side unbounded (null). Returns null when no trusted mint supports the
 * method at all — the rail cannot fire, so it must not constrain typing.
 */
function methodBounds(
  ctx: Pick<WalletContext, "trustedMintUrls" | "mintMethodCapabilities">,
  requirement: MintMethodRequirement,
): MethodBounds | null {
  let supported = false;
  let min: number | null = null;
  let max: number | null = null;
  let minUnbounded = false;
  let maxUnbounded = false;
  for (const mintUrl of ctx.trustedMintUrls) {
    const capability = getMintMethodCapability(ctx, mintUrl, requirement);
    if (!capability.supported || capability.disabled) continue;
    supported = true;
    if (capability.minAmount == null) minUnbounded = true;
    else min = min == null ? capability.minAmount : Math.min(min, capability.minAmount);
    if (capability.maxAmount == null) maxUnbounded = true;
    else max = max == null ? capability.maxAmount : Math.max(max, capability.maxAmount);
  }
  if (!supported) return null;
  return { min: minUnbounded ? null : min, max: maxUnbounded ? null : max };
}

/**
 * The typed-input envelope for amount entry, per destination: the range
 * outside which NO rail in the Next menu could serve the amount, in minor
 * units of `unit`. The keypad hard-caps at `maxAmount`; `minAmount` gates
 * Next (mid-entry values are transiently below any minimum, so typing is
 * never blocked on the low side).
 *
 * Rails mirror amountEntryAvailability's menu. Ecash rails (NUT-18 receive,
 * token send, payment request) have no NUT-04/05 bounds, so any destination
 * that offers one is uncapped on both sides. In practice only `meltQuote`
 * (Lightning-only) yields a real envelope today.
 */
export function getUnitAmountEnvelope(
  ctx: Pick<WalletContext, "trustedMintUrls" | "mintMethodCapabilities">,
  unit: string,
  destination: AmountEntryConstraints["destination"] | undefined,
  /**
   * The method actually in play for this destination — `meltQuoteMethod` for a
   * melt, `mintQuoteMethod` for a mint. When known, the envelope reflects that
   * one rail's NUT-04/05 bounds; when omitted, it unions across all implemented
   * rails (loosest envelope).
   */
  method?: MintPaymentMethod,
): AmountEntryEnvelope {
  const normalizedUnit = normalizeUnit(unit);
  const uncapped: AmountEntryEnvelope = {
    unit: normalizedUnit,
    minAmount: null,
    maxAmount: null,
  };

  let requirements: MintMethodRequirement[];
  if (destination === "meltQuote") {
    // The envelope reflects the melt method actually being spent — a bolt11
    // invoice, a bolt12 offer, or an onchain address (set on the flow ctx at
    // scan time). onchain/bolt12 melts are first-class now, so their advertised
    // NUT-05 min/max (e.g. onchain's higher floor) apply to typing exactly like
    // Lightning's. Method unknown → union across all melt rails so the keypad
    // only clamps where NO rail could serve.
    const meltMethods: MintPaymentMethod[] = method
      ? [method]
      : ["bolt11", "bolt12", "onchain"];
    requirements = meltMethods.map((m) => ({
      operation: "melt",
      method: m,
      unit: normalizedUnit,
    }));
  } else if (destination === "mintQuote") {
    // Receive offers "as Ecash" (NUT-18 payment request — unbounded)
    // whenever a trusted mint exists, so the envelope only bites when the
    // user has no trusted mints, i.e. never.
    if (ctx.trustedMintUrls.length > 0) {
      return uncapped;
    }
    requirements = [
      { operation: "mint", method: "bolt11", unit: normalizedUnit },
      { operation: "mint", method: "onchain", unit: normalizedUnit },
    ];
  } else {
    // sendEcash / paymentRequest (ecash rails, balance-bound only) and
    // unknown destinations: never clamp typing.
    return uncapped;
  }

  const bounds = requirements
    .filter((requirement) => isMethodImplemented(requirement))
    .map((requirement) => methodBounds(ctx, requirement))
    .filter((entry): entry is MethodBounds => entry != null);
  // No rail can fire at any amount — availability gates Next; clamping the
  // keypad to an empty range would just fight the user.
  if (bounds.length === 0) return uncapped;

  const minAmount = bounds.some((entry) => entry.min == null)
    ? null
    : Math.min(...bounds.map((entry) => entry.min as number));
  const maxAmount = bounds.some((entry) => entry.max == null)
    ? null
    : Math.max(...bounds.map((entry) => entry.max as number));
  return { unit: normalizedUnit, minAmount, maxAmount };
}

export function createAmountEntryMethodContext(
  ctx: WalletContext,
): AmountEntryMethodContext {
  return {
    trustedMintUrls: ctx.trustedMintUrls,
    mintBalances: ctx.mintBalances,
    ...(ctx.preferredMintUrl ? { preferredMintUrl: ctx.preferredMintUrl } : {}),
    ...(ctx.mintMethodCapabilities
      ? { mintMethodCapabilities: ctx.mintMethodCapabilities }
      : {}),
  };
}

export function methodContextHasSupportingMint(
  ctx: AmountEntryMethodContext | undefined,
  requirement: MintMethodRequirement,
): boolean {
  if (!ctx) {
    return requirement.method === "bolt11";
  }
  return hasMintSupportingMethod(ctx, requirement);
}
