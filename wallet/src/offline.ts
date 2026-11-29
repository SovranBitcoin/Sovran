// ---------------------------------------------------------------------------
// Proof Composition Primitives
//
// Which amounts leave the wallet as they are, with no swap and so no mint.
// The wallet uses these to power its own proof-selection UX (round up/down
// suggestions, proof picker, etc.).
//
// One rule, Coco's: an offline send takes the largest proof that still fits,
// then the next (`selectStoredProofs`, app/patches/README.coco-offline-send.md).
// An amount is exact here only when that walk lands on it, so the screen never
// promises a send Coco would refuse. When every denomination divides the next
// larger one, as powers of two do, that is every sum the proofs can make; with
// other denominations a sum can exist that the walk misses (4, 3, 3 holds 6,
// and the walk takes the 4), and it is not offered.
// ---------------------------------------------------------------------------

import type { HeldNotes } from './heldNotes';
import type {
  ExactOfflineAmountIndex,
  CompositionResult,
  FiatCompositionResult,
} from './types';

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function isPositiveInteger(value: number): boolean {
  return Number.isInteger(value) && value > 0;
}

function roundFiat(value: number): number {
  return Math.round(value * 100) / 100;
}

// ---------------------------------------------------------------------------
// Composition result constructor
// ---------------------------------------------------------------------------

function compositionResult(
  exactMatch: boolean,
  target: number,
  nearestLower: number | null,
  nearestUpper: number | null,
  startedAt: number,
): CompositionResult {
  return {
    exactMatch,
    target,
    nearestLower,
    nearestUpper,
    elapsedMs: performance.now() - startedAt,
  };
}

// ---------------------------------------------------------------------------
// The largest-first walk
// ---------------------------------------------------------------------------

/**
 * The amounts on either side of `target` that the largest-first walk lands on.
 *
 * `lower` is what the walk takes for `target` itself: taking a proof that fits
 * always beats skipping it, since everything after it adds up to less than the
 * walk would then allow. `upper` reads the same walk backwards: where a proof
 * was taken the answer is that proof plus the answer for the rest; where it was
 * too large, the proof alone is a candidate, and so is whatever the smaller
 * proofs after it make.
 */
function largestFirstBounds(
  largestFirst: readonly number[],
  target: number,
): { lower: number; upper: number | null } {
  const taken: boolean[] = [];
  let remaining = target;
  for (const proof of largestFirst) {
    const fits = proof <= remaining;
    taken.push(fits);
    if (fits) remaining -= proof;
  }

  let upper = remaining === 0 ? 0 : Infinity;
  for (let index = largestFirst.length - 1; index >= 0; index -= 1) {
    const proof = largestFirst[index]!;
    upper = taken[index] ? proof + upper : Math.min(proof, upper);
  }
  return {
    lower: target - remaining,
    upper: Number.isFinite(upper) ? upper : null,
  };
}

/**
 * The notes that may be sent at all. A withheld note (keyset not stored, or
 * expired) is left out before anything is searched: a failed keyset read
 * withholds every note, and that must cost one pass, not a walk per sum.
 */
function soundNotes(coins: HeldNotes): HeldNotes {
  const { withheld, feesPpk } = coins;
  if (!feesPpk || !withheld?.includes(true)) return coins;
  const amounts: number[] = [];
  const fees: (number | null)[] = [];
  withheld.forEach((isWithheld, index) => {
    if (isWithheld) return;
    amounts.push(coins[index]!);
    fees.push(feesPpk[index] ?? 0);
  });
  return Object.assign(amounts, { feesPpk: fees });
}

/**
 * Whether Coco's selection for `amount` is one the wallet would not send: it
 * takes a withheld note (Coco picks from every note, by face value), or
 * redeeming it costs all of it (NUT-02, per input), which the recipient's
 * wallet rejects. Coco's order is replayed, its ties read against us; never
 * true for a plain list. Sorts once, so each amount is one pass.
 */
function refusedSelections(held: HeldNotes): (amount: number) => boolean {
  const fees = held.feesPpk;
  if (!fees) return () => false;
  const order = held
    .map((coin, index) => ({
      coin,
      fee: fees[index] ?? Infinity,
      withheld: held.withheld?.[index] === true,
    }))
    .filter(({ coin }) => coin > 0)
    .sort(
      (a, b) =>
        b.coin - a.coin ||
        (a.fee === b.fee ? 0 : a.fee - b.fee) ||
        Number(b.withheld) - Number(a.withheld),
    );
  return (amount) => {
    let remaining = amount;
    let ppk = 0;
    for (const { coin, fee, withheld } of order) {
      if (coin > remaining) continue;
      if (withheld) return true;
      remaining -= coin;
      ppk += Number.isFinite(fee) ? fee : 0;
    }
    return remaining === 0 && Math.ceil(ppk / 1000) >= amount;
  };
}

/** The most any selection of these notes can cost to redeem; 0 for a plain list. */
function maxRedemptionFee(coins: HeldNotes): number {
  const ppk = (coins.feesPpk ?? []).reduce<number>(
    (total, fee) => total + (fee ?? 0),
    0,
  );
  return Math.ceil(ppk / 1000);
}

/** Refused amounts stepped over while looking for a nearest one among withheld notes. */
const MAX_WITHHELD_STEPS = 64;

// ---------------------------------------------------------------------------
// Public: Satoshi composition
// ---------------------------------------------------------------------------

/**
 * Whether Coco can send `target` from these proofs as they are, and the
 * nearest amounts below and above it that it can.
 */
export function composeSatoshis(
  held: HeldNotes,
  target: number,
): CompositionResult {
  const coins = soundNotes(held);
  const t0 = performance.now();
  const done = (
    exactMatch: boolean,
    nearestLower: number | null,
    nearestUpper: number | null,
  ): CompositionResult =>
    compositionResult(exactMatch, target, nearestLower, nearestUpper, t0);

  const valid = coins.filter((c) => c > 0);
  if (valid.length === 0) {
    return done(false, null, null);
  }

  const totalSum = valid.reduce((a, b) => a + b, 0);
  // A double cannot hold these exactly: `[2 ** 53, 1]` sums to `2 ** 53`.
  // An answer would be made up, so there is none.
  if (
    !valid.every(Number.isSafeInteger) ||
    !Number.isSafeInteger(totalSum) ||
    !Number.isSafeInteger(target)
  ) {
    return done(false, null, null);
  }

  if (target <= 0) {
    return done(false, null, Math.min(...valid));
  }

  const largestFirst = [...valid].sort((a, b) => b - a);
  const bounds = largestFirstBounds(largestFirst, target);
  // Only an amount no larger than the dearest redemption F can be consumed,
  // and F is at most one unit per 1000 ppk held. With no withheld note the
  // loops below therefore end within F + 1 amounts each; with one, they stop
  // after a fixed number. Each amount is one pass over the notes.
  const dearest = maxRedemptionFee(coins);
  const withholds = coins.length !== held.length;
  if (
    !withholds &&
    (dearest === 0 ||
      (bounds.lower > dearest && (bounds.upper ?? Infinity) > dearest))
  ) {
    return done(bounds.lower === target, bounds.lower || null, bounds.upper);
  }
  const refused = refusedSelections(held);
  const steps = withholds ? MAX_WITHHELD_STEPS : dearest;
  // The nearest amounts either side that would be sent.
  let lower = bounds.lower;
  for (let left = steps; lower > 0 && refused(lower); left -= 1) {
    lower = left > 0 ? largestFirstBounds(largestFirst, lower - 1).lower : 0;
  }
  let upper = bounds.upper;
  for (let left = steps; upper !== null && refused(upper); left -= 1) {
    const next = largestFirstBounds(largestFirst, upper + 1);
    upper = left <= 0 ? null : next.lower === upper + 1 ? next.lower : next.upper;
  }
  return done(lower === target, lower || null, upper);
}

// ---------------------------------------------------------------------------
// Public: Fiat composition
// ---------------------------------------------------------------------------

/**
 * Analyze whether a fiat amount maps to an exact satoshi composition,
 * accounting for the rounding window where multiple sat values display
 * as the same fiat amount.
 */
export function composeFiat(
  coins: HeldNotes,
  fiatAmount: number,
  satsPerFiat: number,
): FiatCompositionResult {
  const t0 = performance.now();

  const fiatLow = fiatAmount - 0.005;
  const fiatHigh = fiatAmount + 0.005;
  const satLow = Math.max(1, Math.ceil(fiatLow * satsPerFiat));
  const satHigh = Math.floor(fiatHigh * satsPerFiat - 0.000001);
  const satoshiInterval: [number, number] = [satLow, satHigh];

  const highResult = composeSatoshis(coins, satHigh);

  let matchedSatoshis: number | null = null;
  if (highResult.exactMatch) {
    matchedSatoshis = satHigh;
  } else if (
    highResult.nearestLower !== null &&
    highResult.nearestLower >= satLow
  ) {
    matchedSatoshis = highResult.nearestLower;
  }

  let lowResult: CompositionResult | null = null;
  if (matchedSatoshis === null) {
    lowResult = composeSatoshis(coins, satLow);
    if (lowResult.exactMatch) {
      matchedSatoshis = satLow;
    } else if (
      lowResult.nearestUpper !== null &&
      lowResult.nearestUpper <= satHigh
    ) {
      matchedSatoshis = lowResult.nearestUpper;
    }
  }

  if (matchedSatoshis !== null) {
    const result: FiatCompositionResult = {
      requestedFiat: fiatAmount,
      satoshiInterval,
      exactFiatMatch: true,
      matchedSatoshis,
      nearestLowerFiat: null,
      nearestUpperFiat: null,
      elapsedMs: performance.now() - t0,
    };
    return result;
  }

  let nearestLowerFiat: { fiat: number; satoshis: number } | null = null;
  if (highResult.nearestLower !== null && highResult.nearestLower < satLow) {
    nearestLowerFiat = {
      fiat: roundFiat(highResult.nearestLower / satsPerFiat),
      satoshis: highResult.nearestLower,
    };
  } else if (lowResult?.nearestLower != null) {
    nearestLowerFiat = {
      fiat: roundFiat(lowResult.nearestLower / satsPerFiat),
      satoshis: lowResult.nearestLower,
    };
  }

  let nearestUpperFiat: { fiat: number; satoshis: number } | null = null;
  if (highResult.nearestUpper !== null && highResult.nearestUpper > satHigh) {
    nearestUpperFiat = {
      fiat: roundFiat(highResult.nearestUpper / satsPerFiat),
      satoshis: highResult.nearestUpper,
    };
  } else {
    const upperResult = composeSatoshis(coins, satHigh + 1);
    if (upperResult.exactMatch) {
      nearestUpperFiat = {
        fiat: roundFiat((satHigh + 1) / satsPerFiat),
        satoshis: satHigh + 1,
      };
    } else if (upperResult.nearestUpper !== null) {
      nearestUpperFiat = {
        fiat: roundFiat(upperResult.nearestUpper / satsPerFiat),
        satoshis: upperResult.nearestUpper,
      };
    }
  }

  const result: FiatCompositionResult = {
    requestedFiat: fiatAmount,
    satoshiInterval,
    exactFiatMatch: false,
    matchedSatoshis: null,
    nearestLowerFiat,
    nearestUpperFiat,
    elapsedMs: performance.now() - t0,
  };
  return result;
}

// ---------------------------------------------------------------------------
// Public: Index & ranges
// ---------------------------------------------------------------------------

/**
 * Every amount Coco can send from these proofs as they are: the sums the
 * largest-first walk lands on. Built smallest proof first. A proof either
 * joins a sum the smaller ones make, or is skipped, which the walk only does
 * for a sum smaller than the proof.
 */
export function buildExactOfflineAmountIndex(
  held: HeldNotes,
): ExactOfflineAmountIndex {
  // The balance counts every note; only the sound ones are offered.
  const total = held.filter(isPositiveInteger).reduce((a, b) => a + b, 0);
  const proofAmounts = soundNotes(held);
  const valid = proofAmounts.filter(isPositiveInteger);

  if (valid.length === 0) {
    return { reachableSums: [], totalReadyBalance: total };
  }

  let sums = new Set<number>([0]);
  for (const proof of [...valid].sort((a, b) => a - b)) {
    const next = new Set<number>();
    for (const sum of sums) {
      next.add(proof + sum);
      if (sum < proof) next.add(sum);
    }
    sums = next;
  }
  const dearest = maxRedemptionFee(proofAmounts);
  const refused = refusedSelections(held);
  const withholds = proofAmounts.length !== held.length;
  const reachableSums = [...sums]
    .filter((s) => s > 0 && !((withholds || s <= dearest) && refused(s)))
    .sort((a, b) => a - b);
  return {
    reachableSums,
    totalReadyBalance: total,
  };
}
