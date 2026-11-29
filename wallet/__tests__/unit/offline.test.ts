/**
 * DO NOT modify tests to make them pass.
 * Tests define expected behavior — they are the specification.
 * If a test fails, fix the implementation, not the test.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * offline.ts — Proof Composition Math
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * When the wallet is offline, it can't swap proofs with the mint — it must
 * compose a payment from the exact proof denominations it already has, and
 * only by the rule Coco's offline send selects with: the largest proof that
 * still fits, then the next.
 *
 * Example: User has proofs [1, 2, 4, 8, 16, 32, 64, 128, 256, 512] sats.
 * To send exactly 100 sats offline, we need to find a subset that sums
 * to 100. With power-of-2 denominations: 4 + 32 + 64 = 100. ✓
 *
 * But if proofs are [512, 256, 128, 64, 32, 8] and the user wants 100,
 * no exact combination works — the closest are 96 (64+32) and 104 (64+32+8).
 * The user must choose: send less (96) or more (104) than intended.
 *
 * An amount counts as exact only when that walk lands on it. With power-of-2
 * proofs that is every sum the proofs can make. With other denominations a
 * sum can exist that the walk misses: [4, 3, 3] holds 6, but the walk takes
 * the 4 first, Coco refuses the send, and so 6 is not offered.
 *
 * composeSatoshis returns:
 *   - exactMatch: boolean — does the walk land on the exact target?
 *   - nearestLower: closest amount below target the walk lands on ("round down")
 *   - nearestUpper: closest amount above target the walk lands on ("round up")
 *   - target: the original target amount
 *
 * composeFiat does the same but in fiat terms — it finds the sat amount
 * that rounds to the target fiat amount at the given exchange rate.
 *
 * buildExactOfflineAmountIndex precomputes every amount the walk lands on
 * for a proof set, used to quickly check "can we send exactly X sats?".
 */

import { describe, it, expect } from 'vitest';
import {
  composeSatoshis,
  composeFiat,
  buildExactOfflineAmountIndex,
} from '../../src/offline';
import { resolveAmount } from '../../src/amount-actions/resolve';

// ---------------------------------------------------------------------------
// composeSatoshis — edge cases
// ---------------------------------------------------------------------------

/**
 * Edge cases test boundary conditions: empty inputs, zeros, exact limits,
 * and impossible targets. These catch off-by-one errors and null pointer
 * issues in the composition algorithms.
 */
describe('composeSatoshis — edge cases', () => {
  it('returns no match for empty coins', () => {
    // No proofs available → can't compose anything
    const result = composeSatoshis([], 100);
    expect(result.exactMatch).toBe(false);
    expect(result.nearestLower).toBeNull();
    expect(result.nearestUpper).toBeNull();
  });

  it('returns no match for all-zero coins', () => {
    // Proofs with 0 value are useless — can't compose any positive sum
    const result = composeSatoshis([0, 0, 0], 100);
    expect(result.exactMatch).toBe(false);
  });

  it('handles target <= 0', () => {
    // Target of 0 or negative doesn't make sense for a payment.
    // The algorithm should still return valid results without crashing.
    const result = composeSatoshis([1, 2, 4], 0);
    expect(result.exactMatch).toBe(false);
    // The smallest possible sum (1) becomes the nearest upper
    expect(result.nearestUpper).toBe(1);
  });

  it('handles target exactly equal to total sum', () => {
    // 1+2+4 = 7. Target is 7. This is the "use all proofs" case.
    // Should be an exact match using every proof in the set.
    const result = composeSatoshis([1, 2, 4], 7);
    expect(result.exactMatch).toBe(true);
    expect(result.target).toBe(7);
  });

  it('handles target exceeding total sum', () => {
    // 1+2+4 = 7 total. Target is 100. Impossible to reach.
    // nearestLower should be 7 (everything we have).
    // nearestUpper should be null (can't go above our total).
    const result = composeSatoshis([1, 2, 4], 100);
    expect(result.exactMatch).toBe(false);
    expect(result.nearestLower).toBe(7); // total sum is all we can offer
    expect(result.nearestUpper).toBeNull(); // nothing above target
  });

  it('finds exact match when a single coin equals target', () => {
    // One of the proofs (4) exactly matches the target.
    // The algorithm should find this without combining multiple proofs.
    const result = composeSatoshis([1, 2, 4, 8], 4);
    expect(result.exactMatch).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// composeSatoshis — algorithm selection
// ---------------------------------------------------------------------------

describe('composeSatoshis — the largest-first rule', () => {
  it('does not call exact a sum the walk misses', () => {
    // 3 + 3 = 6, but Coco takes the 4 first and then nothing fits the 2 left.
    expect(composeSatoshis([4, 3, 3], 6)).toMatchObject({
      exactMatch: false,
      nearestLower: 4,
      nearestUpper: 7,
    });
    // 4 + 4 = 8, but the 6 goes first.
    expect(composeSatoshis([6, 4, 4], 8)).toMatchObject({
      exactMatch: false,
      nearestLower: 6,
      nearestUpper: 10,
    });
  });

  it('offers as nearest amounts only ones the walk lands on', () => {
    const coins = [4, 3, 3];
    for (const target of [1, 2, 5, 6, 8, 9]) {
      const { nearestLower, nearestUpper } = composeSatoshis(coins, target);
      for (const offered of [nearestLower, nearestUpper]) {
        if (offered != null) expect(composeSatoshis(coins, offered).exactMatch).toBe(true);
      }
    }
  });

  it('finds exact match from standard denominations', () => {
    // Power-of-2 proofs are the standard Cashu denomination set.
    // They can represent any amount as a binary number.
    const coins = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512];
    const result = composeSatoshis(coins, 100);
    expect(result.exactMatch).toBe(true);
  });

  it('finds nearest lower and upper when no exact match', () => {
    // With coins [3, 5, 7], target 4:
    //   Lower: 3 (just the 3 coin)
    //   Upper: 5 (just the 5 coin)
    //   No combination sums to exactly 4
    const coins = [3, 5, 7];
    const result = composeSatoshis(coins, 4);
    expect(result.exactMatch).toBe(false);
    expect(result.nearestLower).toBe(3);
    expect(result.nearestUpper).toBe(5);
  });

  it('finds nearest for non-power-of-2 denominations', () => {
    // Real-world scenario: proofs with "awkward" amounts from partial swaps.
    // [10, 25, 50], target 30:
    //   Lower: 25 (just 25)
    //   Upper: 35 (10 + 25)
    //   Exact 30 isn't reachable with these denominations
    const coins = [10, 25, 50];
    const result = composeSatoshis(coins, 30);
    expect(result.exactMatch).toBe(false);
    expect(result.nearestLower).toBe(25);
    expect(result.nearestUpper).toBe(35); // 10 + 25
  });
});

// ---------------------------------------------------------------------------
// composeSatoshis — larger inputs (bitset-dp / meet-in-the-middle)
// ---------------------------------------------------------------------------

/**
 * For larger proof sets (>20), the exhaustive algorithm is too slow.
 * These tests verify the fallback algorithms handle real-world proof counts.
 *
 * Algorithm selection:
 *   - >20 proofs, small total sum → bitset-dp (DP with bitmask optimization)
 *   - >20 proofs, large total sum → meet-in-the-middle (split & combine)
 *
 * "Small sum" vs "large sum" is determined by a threshold that balances
 * memory usage (bitset-dp) vs computation (meet-in-the-middle).
 */
describe('composeSatoshis — larger inputs', () => {
  it('handles 25 proofs with small sums', () => {
    // 25 coins valued 1..25, total sum = 325.
    // 25 + 24 + 23 + 22 = 94, then the 6 makes 100.
    const coins = Array.from({ length: 25 }, (_, i) => i + 1);
    const result = composeSatoshis(coins, 100);
    expect(result.exactMatch).toBe(true);
  });

  it('handles 25 proofs with large sums', () => {
    // 25 coins valued 100k, 200k, ..., 2500k.
    const coins = Array.from({ length: 25 }, (_, i) => (i + 1) * 100_000);
    // 350k is not a multiple of 100k, so nothing makes it.
    const result = composeSatoshis(coins, 350_000);
    expect(result.exactMatch).toBe(false);
    expect(result.nearestLower).toBe(300_000);
    expect(result.nearestUpper).toBe(400_000);
  });

  /**
   * The walk is one pass over the proofs, so thousands of them cost no more
   * than sorting, and both nearest amounts are real sets of these proofs.
   */
  it('offers both nearest amounts from thousands of non-power-of-two proofs', () => {
    const coins = Array.from({ length: 3000 }, (_, i) => (i % 2 === 0 ? 100_003 : 70_001));
    const total = coins.reduce((a, b) => a + b, 0);
    const target = 5_000_000;
    const started = performance.now();
    const result = composeSatoshis(coins, target);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(result.exactMatch).toBe(false);
    expect(result.nearestUpper).not.toBeNull();
    expect(result.nearestUpper!).toBeGreaterThan(target);
    expect(result.nearestUpper!).toBeLessThanOrEqual(total);
    expect(result.nearestUpper! - target).toBeLessThan(100_003);
    expect(result.nearestLower!).toBeLessThan(target);
    expect(target - result.nearestLower!).toBeLessThan(100_003);
    // Both are whole sats made of these proofs: a*100_003 + b*70_001.
    for (const amount of [result.nearestLower!, result.nearestUpper!]) {
      const reachable = Array.from({ length: 1501 }, (_, a) => a).some((a) => {
        const rest = amount - a * 100_003;
        return rest >= 0 && rest % 70_001 === 0 && rest / 70_001 <= 1500;
      });
      expect(reachable).toBe(true);
    }
  });

  it('still offers a round-up from thousands of proofs in many denominations', () => {
    // 3000 distinct amounts: too many bundles to search completely.
    const coins = Array.from({ length: 3000 }, (_, i) => 1001 + i * 33);
    const total = coins.reduce((a, b) => a + b, 0);
    const target = 5_000_003;
    const result = composeSatoshis(coins, target);
    expect(result.nearestUpper).not.toBeNull();
    expect(result.nearestUpper!).toBeGreaterThanOrEqual(target);
    expect(result.nearestUpper!).toBeLessThanOrEqual(total);
    expect(result.nearestLower).not.toBeNull();
    expect(result.nearestLower!).toBeLessThanOrEqual(target);
  });

  it('does not offer a sum of thousands of proofs that the walk misses', () => {
    const coins = Array.from({ length: 3000 }, (_, i) => (i % 2 === 0 ? 100_003 : 70_001));
    // 30 × 100_003 + 20 × 70_001 is held, but the walk takes 43 of the larger
    // proof first and one of the smaller, leaving 29_980 nothing fits.
    const target = 30 * 100_003 + 20 * 70_001;
    const result = composeSatoshis(coins, target);
    expect(result.exactMatch).toBe(false);
    expect(result.nearestLower).toBe(43 * 100_003 + 70_001);
    expect(result.nearestUpper).toBe(44 * 100_003);
  });
});

// ---------------------------------------------------------------------------
// composeSatoshis — real-world proof sets
// ---------------------------------------------------------------------------

/**
 * Standard Cashu mints issue proofs in power-of-2 denominations:
 * [1, 2, 4, 8, 16, 32, 64, 128, 256, 512] sats.
 *
 * This is by design — power-of-2 denominations guarantee that ANY
 * amount from 1 to (total sum) can be exactly composed. It's the
 * binary number system applied to ecash.
 *
 * These tests verify the common case: a well-funded wallet with
 * standard denominations should always find exact matches.
 */
describe('composeSatoshis — realistic proofs', () => {
  it('composes from standard power-of-2 proofs', () => {
    const coins = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512];
    // Total = 1023. Any amount 1..1023 should be exactly composable
    // because each coin is a power of 2 (like binary digits).
    expect(composeSatoshis(coins, 1).exactMatch).toBe(true);
    expect(composeSatoshis(coins, 100).exactMatch).toBe(true);
    expect(composeSatoshis(coins, 1023).exactMatch).toBe(true);
  });

  it('cannot compose amounts beyond total', () => {
    // 1+2+4+...+512 = 1023. 1024 is impossible.
    const coins = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512];
    expect(composeSatoshis(coins, 1024).exactMatch).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// composeFiat
// ---------------------------------------------------------------------------

/**
 * composeFiat wraps composeSatoshis but works in fiat terms. Given a fiat
 * amount and exchange rate, it:
 *   1. Computes the sat range that rounds to the target fiat amount
 *   2. Tries composeSatoshis for each sat amount in that range
 *   3. Returns the best fiat match
 *
 * This handles the common UX where users think in dollars/euros:
 * "Send $0.10" → find proofs that compose to ~100 sats at current rate.
 *
 * The "rounding window" is key: $0.10 at 1 BTC = $100k means 100 sats,
 * but any amount from ~95-104 sats would also display as "$0.10" after
 * rounding. If we can compose 96 sats but not 100, that's still $0.10.
 */
describe('composeFiat', () => {
  it('finds exact fiat match within rounding window', () => {
    const coins = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512];
    // satsPerFiat = 1000 means 1 fiat unit = 1000 sats
    // 0.1 fiat = 100 sats. Power-of-2 proofs can compose 100 exactly.
    const result = composeFiat(coins, 0.1, 1000);
    expect(result.exactFiatMatch).toBe(true);
    expect(result.matchedSatoshis).toBeTruthy();
  });

  it('returns satoshiInterval for the fiat rounding window', () => {
    // The satoshiInterval tells us the range of sat amounts that all
    // display as the same fiat value after rounding.
    const coins = [100, 200];
    const result = composeFiat(coins, 0.1, 1000);
    expect(result.satoshiInterval).toHaveLength(2);
    // [minSat, maxSat] — minSat should be ≤ maxSat
    expect(result.satoshiInterval[0]).toBeLessThanOrEqual(result.satoshiInterval[1]);
  });

  it('returns nearest lower/upper fiat when no match', () => {
    // Only have a 500-sat proof. Looking for $0.30 = 300 sats.
    // Can't compose 300 from a single 500-sat proof (only 0 or 500).
    const coins = [500];
    const result = composeFiat(coins, 0.3, 1000);
    if (!result.exactFiatMatch) {
      // Should find either a lower or upper fiat alternative
      expect(
        result.nearestLowerFiat !== null || result.nearestUpperFiat !== null
      ).toBe(true);
    }
  });
});

describe('fiat amount offline optimization', () => {
  const fiatEntry = {
    inputMode: 'fiat' as const,
    rawInput: '0.01',
    numericValue: 0.01,
    unit: 'sat',
    proofAmounts: [20],
    btcPrice: 100_000_000 / 2100,
    offlineOptimization: true,
  };

  it('submits composable sats inside the fiat rounding window instead of center sats', () => {
    const result = resolveAmount(fiatEntry);

    expect(result.displayFiat).toBe(0.01);
    expect(result.displayAmount).toBe(20);
    expect(result.effectiveAmount).toEqual({ value: 20, unit: 'sat' });
    expect(result.autoOptimized).toBe(true);
  });

  it('keeps a one-cent amount sendable with only the optimized sats available', () => {
    const result = resolveAmount(fiatEntry);

    expect(result.effectiveAmount.value).toBe(20);
    expect(result.canSendOffline).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// buildExactOfflineAmountIndex
// ---------------------------------------------------------------------------

/**
 * buildExactOfflineAmountIndex precomputes the set of all amounts the
 * largest-first walk lands on. This is used by the amount entry screen to
 * show the user which amounts are "sendable" offline.
 *
 * For example, proofs [1, 2, 4] make {1, 2, 3, 4, 5, 6, 7}; proofs [4, 3, 3]
 * make {3, 4, 7, 10} and not 6.
 *
 * The index also includes `totalReadyBalance` — the sum of all proofs,
 * which is the maximum possible offline send amount.
 */
describe('buildExactOfflineAmountIndex', () => {
  it('returns all reachable sums for small proof set', () => {
    // With proofs [1, 2, 4] we can make:
    //   1=1, 2=2, 3=1+2, 4=4, 5=1+4, 6=2+4, 7=1+2+4
    const index = buildExactOfflineAmountIndex([1, 2, 4]);
    expect(index.reachableSums).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(index.totalReadyBalance).toBe(7);
  });

  it('leaves out a sum the walk misses, and agrees with composeSatoshis on every amount', () => {
    const proofs = [4, 3, 3];
    const index = buildExactOfflineAmountIndex(proofs);
    expect(index.reachableSums).toEqual([3, 4, 7, 10]);
    for (let amount = 1; amount <= index.totalReadyBalance; amount += 1) {
      expect(index.reachableSums.includes(amount)).toBe(
        composeSatoshis(proofs, amount).exactMatch,
      );
    }
  });

  it('returns empty for no proofs', () => {
    // No proofs → nothing reachable, total balance is 0
    const index = buildExactOfflineAmountIndex([]);
    expect(index.reachableSums).toHaveLength(0);
    expect(index.totalReadyBalance).toBe(0);
  });

  it('filters out non-positive values', () => {
    // 0 and negative values are invalid proof amounts. Only the 2-sat
    // proof should be used.
    const index = buildExactOfflineAmountIndex([0, -1, 2]);
    expect(index.reachableSums).toEqual([2]);
    expect(index.totalReadyBalance).toBe(2);
  });

  it('does not include 0 in reachable sums', () => {
    // The "empty subset" sums to 0, but sending 0 sats isn't meaningful.
    // The reachable sums should start at the smallest positive composition.
    const index = buildExactOfflineAmountIndex([1, 2]);
    expect(index.reachableSums).not.toContain(0);
  });
});

// ---------------------------------------------------------------------------
// composeSatoshis — amounts a double cannot hold, and large proofs
// ---------------------------------------------------------------------------

describe('composeSatoshis — unsafe amounts and large proofs', () => {
  it('never reports a total that rounding made up', () => {
    // 2 ** 53 + 1 rounds to 2 ** 53 as a double.
    const result = composeSatoshis([2 ** 53, 1], 2 ** 53 + 1);
    expect(result.exactMatch).toBe(false);
    expect(result.nearestLower).toBeNull();
    expect(result.nearestUpper).toBeNull();
    expect(composeSatoshis([2 ** 53, 1], 2 ** 53).exactMatch).toBe(false);
    expect(composeSatoshis([Number.MAX_SAFE_INTEGER, 1], 5).exactMatch).toBe(false);
  });

  it('reads small proofs past many large ones, and still takes the largest that fits', () => {
    const coins = [
      ...Array.from({ length: 37 }, () => 6),
      3,
      3,
      3,
      5,
      ...Array.from({ length: 41 }, (_, i) => 2_000_001 + i),
    ];
    // 3 + 5 = 8 is held, but the walk takes a 6 first: 6, or 6 + 3.
    const result = composeSatoshis(coins, 8);
    expect(result.exactMatch).toBe(false);
    expect(result.nearestLower).toBe(6);
    expect(result.nearestUpper).toBe(9);
    expect(composeSatoshis(coins, 9).exactMatch).toBe(true);
  });

  it('gives the nearest amounts around a target only large proofs pass', () => {
    const coins = [
      ...Array.from({ length: 37 }, () => 6),
      ...Array.from({ length: 41 }, (_, i) => 2_000_001 + i),
    ];
    const result = composeSatoshis(coins, 7);
    expect(result.exactMatch).toBe(false);
    expect(result.nearestLower).toBe(6);
    expect(result.nearestUpper).toBe(12);
  });
});
