import { computeRebalancePlan } from '@/features/mint/components/rebalance/rebalancePlanner';
import { MIN_FEE_RESERVE } from '@/features/mint/components/rebalance/transferFee';

jest.mock('@/shared/stores/profile/mintDistributionStore', () => ({
  TOTAL_BASIS_POINTS: 10_000,
}));

const A = 'https://a.mint';
const B = 'https://b.mint';
const C = 'https://c.mint';

function singleTransfer(balance: number): number | undefined {
  const plan = computeRebalancePlan(
    [
      { mintUrl: A, balance },
      { mintUrl: B, balance: 0 },
    ],
    { [A]: 0, [B]: 10_000 }
  );
  return plan.steps[0]?.amount;
}

describe('computeRebalancePlan fee reserve', () => {
  it('reserves the 2% estimate in whole sats at exact boundaries', () => {
    expect(singleTransfer(1020)).toBe(1000);
    expect(singleTransfer(1019)).toBe(999);
    expect(singleTransfer(102)).toBe(97);
    expect(singleTransfer(10_200_000)).toBe(10_000_000);
  });

  it('plans the largest amount whose 200 bps fee still fits the balance', () => {
    for (let balance = 1; balance <= 20_000; balance++) {
      const amount = singleTransfer(balance);
      if (amount === undefined) continue;
      expect(amount * 10_200).toBeLessThanOrEqual(balance * 10_000);
      expect(amount).toBeLessThanOrEqual(balance - MIN_FEE_RESERVE);
      const next = amount + 1;
      expect(next * 10_200 > balance * 10_000 || next > balance - MIN_FEE_RESERVE).toBe(true);
    }
  });

  it('deducts a rounded-up integer fee before planning the next step from the same mint', () => {
    const plan = computeRebalancePlan(
      [
        { mintUrl: A, balance: 1000 },
        { mintUrl: B, balance: 0 },
        { mintUrl: C, balance: 0 },
      ],
      { [A]: 0, [B]: 3500, [C]: 6500 }
    );
    // 650 to C costs ceil(650 * 200 / 10_000) = 13, leaving 337 → floor(3_370_000 / 10_200) = 330.
    expect(plan.steps.map((step) => [step.toMintUrl, step.amount])).toEqual([
      [C, 650],
      [B, 330],
    ]);
    expect(plan.totalAmount).toBe(980);
  });

  it('rounds a fractional step fee up to the next sat', () => {
    const plan = computeRebalancePlan(
      [
        { mintUrl: A, balance: 802 },
        { mintUrl: B, balance: 0 },
        { mintUrl: C, balance: 0 },
      ],
      { [A]: 0, [B]: 5000, [C]: 5000 }
    );
    // 401 costs ceil(8.02) = 9, leaving 392 → floor(3_920_000 / 10_200) = 384.
    expect(plan.steps.map((step) => step.amount)).toEqual([401, 384]);
  });
});

describe('computeRebalancePlan and the split it is given', () => {
  const balances = (values: Record<string, number>) =>
    Object.entries(values).map(([mintUrl, balance]) => ({ mintUrl, balance }));
  const sum = (values: Record<string, number>) =>
    Object.values(values).reduce((total, value) => total + value, 0);

  it('leaves a mint the split does not name alone: no share was chosen for it', () => {
    const plan = computeRebalancePlan(balances({ [A]: 500, [B]: 500, [C]: 1000 }), {
      [A]: 5000,
      [B]: 5000,
    });

    expect(plan.steps).toEqual([]);
    expect(plan.targetBalances).toEqual({ [A]: 500, [B]: 500, [C]: 1000 });
  });

  it('shares out only the named mints’ money among them', () => {
    const plan = computeRebalancePlan(balances({ [A]: 1000, [B]: 0, [C]: 1000 }), {
      [A]: 5000,
      [B]: 5000,
    });

    expect(plan.targetBalances).toEqual({ [A]: 500, [B]: 500, [C]: 1000 });
    // 500 over target at A, less the 2% fee estimate.
    expect(plan.steps.map((step) => [step.fromMintUrl, step.toMintUrl, step.amount])).toEqual([
      [A, B, 490],
    ]);
  });

  it('empties a mint the split names at 0%', () => {
    const plan = computeRebalancePlan(balances({ [A]: 1020, [B]: 0 }), { [A]: 0, [B]: 10_000 });

    expect(plan.targetBalances).toEqual({ [A]: 0, [B]: 1020 });
    expect(plan.steps.map((step) => step.amount)).toEqual([1000]);
  });

  it.each([
    ['less than 100%', { [A]: 4000, [B]: 3000 }, { [A]: 571, [B]: 429 }],
    ['more than 100%', { [A]: 8000, [B]: 8000 }, { [A]: 500, [B]: 500 }],
    // A share for a mint that is no longer in the set is not counted.
    ['100% with a mint that is gone', { [A]: 3000, [B]: 3000, [C]: 4000 }, { [A]: 500, [B]: 500 }],
  ])('keeps the shares’ proportions when they add up to %s', (_name, split, targets) => {
    const plan = computeRebalancePlan(balances({ [A]: 100, [B]: 900 }), split);

    expect(plan.targetBalances).toEqual(targets);
    expect(sum(plan.targetBalances)).toBe(1000);
  });

  it.each([
    ['is empty', {}],
    ['gives every mint 0%', { [A]: 0, [B]: 0 }],
    ['holds no usable number', { [A]: Number.NaN, [B]: -5 }],
  ])('moves nothing when the split %s', (_name, split) => {
    const plan = computeRebalancePlan(balances({ [A]: 100, [B]: 900 }), split);

    expect(plan.steps).toEqual([]);
    expect(plan.targetBalances).toEqual({ [A]: 100, [B]: 900 });
  });

  it('plans no step for a shortfall under the threshold, and none is lost to it', () => {
    // B is 500 short, C is 3 short.
    const plan = computeRebalancePlan(balances({ [A]: 2000, [B]: 0, [C]: 497 }), {
      [A]: 5988,
      [B]: 2002,
      [C]: 2010,
    });

    expect(plan.targetBalances).toEqual({ [A]: 1495, [B]: 500, [C]: 502 });
    expect(plan.steps.map((step) => [step.toMintUrl, step.amount])).toEqual([[B, 495]]);
  });
});
