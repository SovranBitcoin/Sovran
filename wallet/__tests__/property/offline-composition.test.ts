import { describe, expect, it } from "vitest";
import * as fc from "fast-check";

import {
  buildExactOfflineAmountIndex,
  composeSatoshis,
} from "../../src/offline";

type ExpectedComposition = {
  exactMatch: boolean;
  nearestLower: number | null;
  nearestUpper: number | null;
};

/** Coco's offline selection, as written there: the largest proof that still fits, in turn. */
function walkLandsOn(largestFirst: readonly number[], amount: number): boolean {
  let remaining = amount;
  for (const proof of largestFirst) if (proof <= remaining) remaining -= proof;
  return remaining === 0;
}

/**
 * The model: try every amount the proofs could add up to, one walk each, and
 * read the answer off the amounts the walk lands on. Slow and obviously right,
 * where `composeSatoshis` answers from a single walk.
 */
function referenceComposition(
  coins: readonly number[],
  target: number,
): ExpectedComposition {
  const largestFirst = coins
    .filter((value) => Number.isInteger(value) && value > 0)
    .sort((a, b) => b - a);
  const total = largestFirst.reduce((sum, proof) => sum + proof, 0);
  const landedOn: number[] = [];
  for (let amount = 1; amount <= total; amount += 1) {
    if (walkLandsOn(largestFirst, amount)) landedOn.push(amount);
  }
  return {
    exactMatch: landedOn.includes(target),
    nearestLower: landedOn.filter((sum) => sum <= target).at(-1) ?? null,
    nearestUpper: landedOn.find((sum) => sum >= target) ?? null,
  };
}

function expectCompositionToMatchReference(
  coins: number[],
  target: number,
): void {
  const expected = referenceComposition(coins, target);
  const actual = composeSatoshis(coins, target);

  expect({
    exactMatch: actual.exactMatch,
    nearestLower: actual.nearestLower,
    nearestUpper: actual.nearestUpper,
  }).toEqual(expected);
}

describe("composeSatoshis properties", () => {
  it("matches a walk-per-amount model of Coco's largest-first selection, for any denominations", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 32 }), {
          minLength: 1,
          maxLength: 50,
        }),
        fc.integer({ min: 1, max: 1_600 }),
        (coins, target) => {
          expectCompositionToMatchReference(coins, target);
        },
      ),
      { numRuns: 150 },
    );
  });

  it("matches the model for large-value proof sets", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 24 }), {
          minLength: 21,
          maxLength: 32,
        }),
        fc.integer({ min: 1, max: 300 }),
        (baseCoins, baseTarget) => {
          const scale = 100_000;
          const coins = baseCoins.map((coin) => coin * scale);
          const target = baseTarget * scale;
          const expected = referenceComposition(baseCoins, baseTarget);
          const actual = composeSatoshis(coins, target);

          expect({
            exactMatch: actual.exactMatch,
            nearestLower:
              actual.nearestLower == null ? null : actual.nearestLower / scale,
            nearestUpper:
              actual.nearestUpper == null ? null : actual.nearestUpper / scale,
          }).toEqual(expected);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("indexes exactly the amounts the walk lands on", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 40 }), {
          minLength: 1,
          maxLength: 14,
        }),
        (coins) => {
          const largestFirst = [...coins].sort((a, b) => b - a);
          const total = coins.reduce((sum, proof) => sum + proof, 0);
          const landedOn: number[] = [];
          for (let amount = 1; amount <= total; amount += 1) {
            if (walkLandsOn(largestFirst, amount)) landedOn.push(amount);
          }
          expect(buildExactOfflineAmountIndex(coins).reachableSums).toEqual(
            landedOn,
          );
        },
      ),
      { numRuns: 150 },
    );
  });

  it("returns reachable, ordered bounds around every non-exact target", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 64 }), {
          minLength: 1,
          maxLength: 50,
        }),
        fc.integer({ min: 1, max: 3_200 }),
        (coins, target) => {
          const reachable = new Set<number>([0]);
          for (const coin of coins) {
            for (const sum of [...reachable]) reachable.add(sum + coin);
          }

          const result = composeSatoshis(coins, target);
          if (result.nearestLower != null) {
            expect(result.nearestLower).toBeLessThanOrEqual(target);
            expect(reachable.has(result.nearestLower)).toBe(true);
          }
          if (result.nearestUpper != null) {
            expect(result.nearestUpper).toBeGreaterThanOrEqual(target);
            expect(reachable.has(result.nearestUpper)).toBe(true);
          }
          expect(result.exactMatch).toBe(
            result.nearestLower === target && result.nearestUpper === target,
          );
        },
      ),
      { numRuns: 150 },
    );
  });
});
