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
import { logger } from './logger';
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

function proofSummary(proofAmounts: number[]): {
  proofCount: number;
  validProofCount: number;
  proofTotal: number;
} {
  const valid = proofAmounts.filter(isPositiveInteger);
  return {
    proofCount: proofAmounts.length,
    validProofCount: valid.length,
    proofTotal: valid.reduce((total, amount) => total + amount, 0),
  };
}

function logCompositionResult(
  coins: number[],
  result: CompositionResult,
  reason: string,
): void {
  logger.debug('offline.composeSatoshis.result', {
    ...proofSummary(coins),
    target: result.target,
    exactMatch: result.exactMatch,
    hasNearestLower: result.nearestLower != null,
    nearestLower: result.nearestLower,
    hasNearestUpper: result.nearestUpper != null,
    nearestUpper: result.nearestUpper,
    elapsedMs: result.elapsedMs,
    reason,
  });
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
 * Whether the notes Coco would send for `amount` must not leave as they are:
 * one is withheld (keyset not stored, or expired), or redeeming them costs all
 * of it (NUT-02, per input), which the recipient's wallet rejects. Replays
 * Coco's selection, which weighs neither. False for a plain list.
 */
function feeConsumes(coins: HeldNotes, amount: number): boolean {
  const fees = coins.feesPpk;
  if (!fees) return false;
  let withheld = false;
  const order = coins
    .map((_, index) => index)
    .sort(
      (a, b) =>
        coins[b]! - coins[a]! ||
        (fees[a] ?? Infinity) - (fees[b] ?? Infinity),
    );
  let remaining = amount;
  let ppk = 0;
  for (const index of order) {
    const coin = coins[index]!;
    if (coin <= 0 || coin > remaining) continue;
    remaining -= coin;
    ppk += fees[index] ?? 0;
    withheld ||= coins.withheld?.[index] === true;
  }
  return remaining === 0 && (withheld || Math.ceil(ppk / 1000) >= amount);
}

/**
 * The largest amount `feeConsumes` could refuse: the most any selection can
 * cost to redeem, or any amount at all once a note is withheld. 0 for a plain
 * list.
 */
function maxRedemptionFee(coins: HeldNotes): number {
  if (coins.withheld?.includes(true)) return Infinity;
  const ppk = (coins.feesPpk ?? []).reduce<number>(
    (total, fee) => total + (fee ?? 0),
    0,
  );
  return Math.ceil(ppk / 1000);
}

// ---------------------------------------------------------------------------
// Public: Satoshi composition
// ---------------------------------------------------------------------------

/**
 * Whether Coco can send `target` from these proofs as they are, and the
 * nearest amounts below and above it that it can.
 */
export function composeSatoshis(
  coins: HeldNotes,
  target: number,
): CompositionResult {
  const t0 = performance.now();
  const done = (
    exactMatch: boolean,
    nearestLower: number | null,
    nearestUpper: number | null,
    reason: string,
  ): CompositionResult => {
    const result = compositionResult(
      exactMatch,
      target,
      nearestLower,
      nearestUpper,
      t0,
    );
    logCompositionResult(coins, result, reason);
    return result;
  };

  const valid = coins.filter((c) => c > 0);
  if (valid.length === 0) {
    return done(
      false,
      null,
      null,
      coins.length === 0 ? 'empty-proofs' : 'no-positive-proofs',
    );
  }

  const totalSum = valid.reduce((a, b) => a + b, 0);
  // A double cannot hold these exactly: `[2 ** 53, 1]` sums to `2 ** 53`.
  // An answer would be made up, so there is none.
  if (
    !valid.every(Number.isSafeInteger) ||
    !Number.isSafeInteger(totalSum) ||
    !Number.isSafeInteger(target)
  ) {
    return done(false, null, null, 'unsafe-amounts');
  }

  if (target <= 0) {
    return done(false, null, Math.min(...valid), 'non-positive-target');
  }

  const largestFirst = [...valid].sort((a, b) => b - a);
  const bounds = largestFirstBounds(largestFirst, target);
  // Only an amount no larger than the dearest redemption can be consumed.
  const dearest = maxRedemptionFee(coins);
  if (
    dearest === 0 ||
    (bounds.lower > dearest && (bounds.upper ?? Infinity) > dearest)
  ) {
    return done(
      bounds.lower === target,
      bounds.lower || null,
      bounds.upper,
      'largest-first',
    );
  }
  // The nearest amounts either side that a recipient can still redeem.
  let lower = bounds.lower;
  while (lower > 0 && feeConsumes(coins, lower)) {
    lower = largestFirstBounds(largestFirst, lower - 1).lower;
  }
  let upper = bounds.upper;
  while (upper !== null && feeConsumes(coins, upper)) {
    const next = largestFirstBounds(largestFirst, upper + 1);
    upper = next.lower === upper + 1 ? next.lower : next.upper;
  }
  return done(lower === target, lower || null, upper, 'largest-first-less-fee');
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
    logger.debug('offline.composeFiat.result', {
      ...proofSummary(coins),
      requestedFiat: result.requestedFiat,
      satsPerFiat,
      satoshiIntervalLow: satoshiInterval[0],
      satoshiIntervalHigh: satoshiInterval[1],
      exactFiatMatch: result.exactFiatMatch,
      matchedSatoshis: result.matchedSatoshis,
      hasNearestLowerFiat: false,
      hasNearestUpperFiat: false,
      elapsedMs: result.elapsedMs,
    });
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
  logger.debug('offline.composeFiat.result', {
    ...proofSummary(coins),
    requestedFiat: result.requestedFiat,
    satsPerFiat,
    satoshiIntervalLow: satoshiInterval[0],
    satoshiIntervalHigh: satoshiInterval[1],
    exactFiatMatch: result.exactFiatMatch,
    matchedSatoshis: result.matchedSatoshis,
    hasNearestLowerFiat: result.nearestLowerFiat != null,
    nearestLowerSatoshis: result.nearestLowerFiat?.satoshis ?? null,
    hasNearestUpperFiat: result.nearestUpperFiat != null,
    nearestUpperSatoshis: result.nearestUpperFiat?.satoshis ?? null,
    elapsedMs: result.elapsedMs,
  });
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
  proofAmounts: HeldNotes,
): ExactOfflineAmountIndex {
  const valid = proofAmounts.filter(isPositiveInteger);
  const total = valid.reduce((a, b) => a + b, 0);

  if (valid.length === 0 || total === 0) {
    logger.debug('offline.exactAmountIndex.result', {
      ...proofSummary(proofAmounts),
      reachableCount: 0,
      reason: 'empty',
    });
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
  const reachableSums = [...sums]
    .filter((s) => s > 0 && !(s <= dearest && feeConsumes(proofAmounts, s)))
    .sort((a, b) => a - b);
  logger.debug('offline.exactAmountIndex.result', {
    ...proofSummary(proofAmounts),
    reachableCount: reachableSums.length,
    reason: 'built',
  });
  return {
    reachableSums,
    totalReadyBalance: total,
  };
}
