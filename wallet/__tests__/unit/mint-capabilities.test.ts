import { describe, expect, it } from 'vitest';

import {
  buildMethodAwareMintCandidates,
  compareMintDisplayOrder,
  deriveMintMethodCapabilityMapFromTrustedMints,
  deriveMintMethodSupportFromInfo,
  deriveSupportedUnitsFromInfo,
  evaluateMintMethodAmountAvailability,
  getCapabilityUnavailableReason,
  getMintMethodCapability,
  getUnitAmountEnvelope,
  meltMethodOffersFromInfo,
  pickMintForUnit,
} from '../../src/mint-capabilities';
import { supportedMethodsRefusal } from '../../src/payment-request';
import type { MintMethodRequirement, WalletContext } from '../../src/types';
import { MINT1, MINT2 } from '../_harness/fixtures';

describe('mint method capabilities', () => {
  it('requires explicit method-unit metadata', () => {
    const support = deriveMintMethodSupportFromInfo({});

    expect(support.mint.bolt11?.supported).toBe(false);
    expect(support.melt.bolt11?.supported).toBe(false);
    expect(support.mint.onchain?.supported).toBe(false);
    expect(support.melt.onchain?.supported).toBe(false);
  });

  it('recognizes onchain NUT-04 metadata as an implemented receive method (coco v2)', () => {
    const capabilities = deriveMintMethodCapabilityMapFromTrustedMints([
      {
        mintUrl: MINT1,
        mintInfo: {
          nuts: {
            '4': { methods: [{ method: 'onchain', unit: 'sat', min_amount: 100 }] },
          },
        },
      },
    ]);
    const requirement: MintMethodRequirement = {
      operation: 'mint',
      method: 'onchain',
      unit: 'sat',
    };

    const capability = getMintMethodCapability(
      { mintMethodCapabilities: capabilities },
      MINT1,
      requirement
    );

    expect(capability.supported).toBe(true);
    expect(capability.minAmount).toBe(100);
    expect(getCapabilityUnavailableReason(capability, requirement, 150)).toBeNull();
  });

  it('reports advertised amount bounds as unavailable reasons', () => {
    const capabilities = deriveMintMethodCapabilityMapFromTrustedMints([
      {
        mintUrl: MINT1,
        mintInfo: {
          nuts: {
            '4': {
              methods: [
                { method: 'onchain', unit: 'sat', min_amount: 1_000, max_amount: 500_000 },
              ],
            },
          },
        },
      },
    ]);
    const requirement: MintMethodRequirement = {
      operation: 'mint',
      method: 'onchain',
      unit: 'sat',
    };
    const capability = getMintMethodCapability(
      { mintMethodCapabilities: capabilities },
      MINT1,
      requirement
    );

    expect(getCapabilityUnavailableReason(capability, requirement, 100)).toMatchObject({
      code: 'AMOUNT_BELOW_MINT_MIN',
      message: 'Minimum 1,000 sat',
      params: { min: 1_000, unit: 'sat' },
    });
    expect(getCapabilityUnavailableReason(capability, requirement, 600_000)).toMatchObject({
      code: 'AMOUNT_ABOVE_MINT_MAX',
      message: 'Maximum 500,000 sat',
      params: { max: 500_000, unit: 'sat' },
    });
    // No amount yet (nothing typed) — bounds cannot rule the method out.
    expect(getCapabilityUnavailableReason(capability, requirement)).toBeNull();
    expect(getCapabilityUnavailableReason(capability, requirement, 1_000)).toBeNull();
    expect(getCapabilityUnavailableReason(capability, requirement, 500_000)).toBeNull();
  });

  it('treats disabled NUT settings as unavailable', () => {
    const support = deriveMintMethodSupportFromInfo({
      nuts: {
        '5': {
          disabled: true,
          methods: [{ method: 'bolt11', unit: 'sat' }],
        },
      },
    });

    expect(support.melt.bolt11?.supported).toBe(false);
    expect(support.melt.bolt11?.disabled).toBe(true);
  });

  it('builds selector candidates that disable mints without the requested method', () => {
    const wallet: WalletContext = {
      trustedMintUrls: [MINT1, MINT2],
      mintBalances: { [MINT1]: 1000, [MINT2]: 0 },
      proofAmounts: {},
      mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints([
        {
          mintUrl: MINT1,
          mintInfo: { nuts: { '4': { methods: [{ method: 'bolt11', unit: 'sat' }] } } },
        },
        {
          mintUrl: MINT2,
          mintInfo: { nuts: { '4': { methods: [{ method: 'onchain', unit: 'sat' }] } } },
        },
      ]),
    };

    const candidates = buildMethodAwareMintCandidates(wallet, {
      operation: 'mint',
      method: 'onchain',
      unit: 'sat',
    });

    expect(candidates).toMatchObject([
      // MINT2 advertises NUT-04 onchain and coco v2 implements it; MINT1
      // (bolt11-only) stays disabled for the onchain requirement.
      { mintUrl: MINT1, status: 'disabled' },
      { mintUrl: MINT2, status: 'available' },
    ]);
  });

  it('enforces advertised amount boundaries when building method candidates', () => {
    const wallet: WalletContext = {
      trustedMintUrls: [MINT1, MINT2],
      mintBalances: { [MINT1]: 0, [MINT2]: 0 },
      proofAmounts: {},
      mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints([
        {
          mintUrl: MINT1,
          mintInfo: {
            nuts: {
              '4': { methods: [{ method: 'bolt11', unit: 'sat', min_amount: 1_000 }] },
            },
          },
        },
        {
          mintUrl: MINT2,
          mintInfo: {
            nuts: {
              '4': { methods: [{ method: 'bolt11', unit: 'sat', min_amount: 100 }] },
            },
          },
        },
      ]),
    };

    // 500 sat clears MINT2's minimum (100) but not MINT1's (1 000): the pinned
    // MINT1 is disabled with the bounds reason while the rail itself stays
    // available through MINT2 — so no aggregate amountBoundsReason.
    const availability = evaluateMintMethodAmountAvailability(
      wallet,
      { operation: 'mint', method: 'bolt11', unit: 'sat' },
      { amount: 500, selectedMintUrl: MINT1 }
    );

    expect(availability.selectedCandidate).toMatchObject({ mintUrl: MINT1, status: 'disabled' });
    expect(availability.selectedUnavailableReason).toMatchObject({
      code: 'AMOUNT_BELOW_MINT_MIN',
      params: { min: 1_000, unit: 'sat' },
    });
    expect(availability.availableCandidates).toMatchObject([
      { mintUrl: MINT2, status: 'available' },
    ]);
    expect(availability.amountBoundsReason).toBeNull();

    expect(
      evaluateMintMethodAmountAvailability(
        wallet,
        { operation: 'mint', method: 'bolt11', unit: 'sat' },
        { amount: 1_000, selectedMintUrl: MINT1 }
      ).selectedCandidate
    ).toMatchObject({ mintUrl: MINT1, status: 'available' });

    // 50 sat is below every mint's minimum: the aggregate reason cites the
    // LEAST strict bound (MINT2's 100), not the arbitrary first mint's 1 000.
    const blocked = evaluateMintMethodAmountAvailability(
      wallet,
      { operation: 'mint', method: 'bolt11', unit: 'sat' },
      { amount: 50 }
    );
    expect(blocked.availableCandidates).toEqual([]);
    expect(blocked.amountBoundsReason).toMatchObject({
      code: 'AMOUNT_BELOW_MINT_MIN',
      message: 'Minimum 100 sat',
      params: { min: 100, unit: 'sat' },
    });
  });
});

describe('NUT-17 capability flag', () => {
  it('reports true when the mint advertises NUT-17 subscriptions', () => {
    const support = deriveMintMethodSupportFromInfo({
      nuts: { '17': { supported: [{ method: 'bolt11', unit: 'sat', commands: [] }] } },
    });
    expect(support.nut17).toBe(true);
  });

  it('reports false when info is present but NUT-17 is absent or empty', () => {
    expect(deriveMintMethodSupportFromInfo({ nuts: {} }).nut17).toBe(false);
    expect(deriveMintMethodSupportFromInfo({ nuts: { '17': { supported: [] } } }).nut17).toBe(
      false
    );
  });

  it('reports undefined (unknown) when mintInfo has not been fetched', () => {
    expect(deriveMintMethodSupportFromInfo(undefined).nut17).toBeUndefined();
  });
});

describe('compareMintDisplayOrder', () => {
  it.each([100, 1_000])('orders onchain minimums before unsupported mints at %i sats', (amount) => {
    const mints = [
      { mintUrl: 'https://unsupported.test', balance: 9_000, min: null },
      { mintUrl: 'https://high-min.test', balance: 500, min: 10_000 },
      { mintUrl: 'https://mid-min.test', balance: 100, min: 2_000 },
      { mintUrl: 'https://low-min.test', balance: 0, min: 1_000 },
    ];
    const ctx = {
      trustedMintUrls: mints.map((mint) => mint.mintUrl),
      mintBalances: Object.fromEntries(mints.map((mint) => [mint.mintUrl, mint.balance])),
      mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints(
        mints.map((mint) => ({
          mintUrl: mint.mintUrl,
          mintInfo: {
            nuts: {
              '4': {
                methods: mint.min == null
                  ? [{ method: 'bolt11', unit: 'sat' }]
                  : [{ method: 'onchain', unit: 'sat', min_amount: mint.min }],
              },
            },
          },
        }))
      ),
    };
    const availability = evaluateMintMethodAmountAvailability(
      ctx,
      { operation: 'mint', method: 'onchain', unit: 'sat' },
      { amount }
    );
    const rows = buildMethodAwareMintCandidates(
      ctx,
      { operation: 'mint', method: 'onchain', unit: 'sat' },
      { amount }
    ).sort(compareMintDisplayOrder);

    expect(rows.map((row) => row.mintUrl)).toEqual([
      'https://low-min.test',
      'https://mid-min.test',
      'https://high-min.test',
      'https://unsupported.test',
    ]);
    expect(rows[1].reason?.code).toBe('AMOUNT_BELOW_MINT_MIN');
    expect(rows[3].reason?.code).toBe('MINT_METHOD_UNSUPPORTED');
    if (amount < 1_000) {
      expect(availability.availableCandidates).toHaveLength(0);
      expect(availability.amountBoundsReason?.params?.min).toBe(1_000);
    } else {
      expect(availability.availableCandidates.map((candidate) => candidate.mintUrl)).toEqual([
        'https://low-min.test',
      ]);
      expect(availability.amountBoundsReason).toBeNull();
      expect(rows[0].status).toBe('available');
    }
  });

  it('sorts available first, then balance descending, keeping stable ties', () => {
    const rows = [
      { mintUrl: 'a', balance: 10, status: 'disabled' as const },
      { mintUrl: 'b', balance: 5 },
      { mintUrl: 'c', balance: 900, status: 'available' as const },
      { mintUrl: 'd', balance: 5 },
      { mintUrl: 'e', balance: 9000, status: 'disabled' as const },
    ];
    const sorted = [...rows].sort(compareMintDisplayOrder);
    expect(sorted.map((r) => r.mintUrl)).toEqual(['c', 'b', 'd', 'e', 'a']);
  });
});

describe('keyset-backed unit gating', () => {
  // The chorus case: NUT-04/05 advertise bolt11 usd/eur, but the mint only
  // serves sat keysets — attempting a usd quote throws coco's "No valid
  // keysets found". Advertised units without keysets must not be offered.
  const chorusInfo = {
    nuts: {
      '4': {
        methods: [
          { method: 'bolt11', unit: 'sat' },
          { method: 'bolt11', unit: 'usd' },
          { method: 'bolt11', unit: 'eur' },
        ],
      },
      '5': {
        methods: [
          { method: 'bolt11', unit: 'sat' },
          { method: 'bolt11', unit: 'usd' },
        ],
      },
    },
  };

  it('drops advertised units the mint has no keysets for', () => {
    expect(deriveSupportedUnitsFromInfo(chorusInfo, ['sat'])).toEqual(['sat']);
  });

  it('keeps advertised units when keysets back them', () => {
    expect(deriveSupportedUnitsFromInfo(chorusInfo, ['sat', 'usd'])).toEqual(['sat', 'usd']);
  });

  it('trusts the advertisement when keyset units are unknown', () => {
    expect(deriveSupportedUnitsFromInfo(chorusInfo)).toEqual(['sat', 'usd', 'eur']);
  });

  it('marks method capabilities unsupported for unbacked units', () => {
    const support = deriveMintMethodSupportFromInfo(chorusInfo, 'usd', ['sat']);
    expect(support.mint.bolt11?.supported).toBe(false);
    expect(support.mint.bolt11?.reason).toContain('no usd keysets');
    expect(support.melt.bolt11?.supported).toBe(false);

    const satSupport = deriveMintMethodSupportFromInfo(chorusInfo, 'sat', ['sat']);
    expect(satSupport.mint.bolt11?.supported).toBe(true);
  });

  it('pickMintForUnit keeps the earlier mint on a balance tie and reads a missing balance as 0', () => {
    const mints = [
      { mintUrl: MINT1, mintInfo: chorusInfo, keysetUnits: ['sat'] },
      { mintUrl: MINT2, mintInfo: chorusInfo, keysetUnits: ['sat'] },
    ];
    expect(pickMintForUnit(mints, 'sat', { [MINT1]: 7, [MINT2]: 7 })).toBe(MINT1);
    expect(pickMintForUnit(mints, 'sat', {})).toBe(MINT1);
    expect(pickMintForUnit(mints, 'sat', { [MINT2]: 1 })).toBe(MINT2);
  });

  it('pickMintForUnit skips mints without keysets for the unit', () => {
    const mints = [
      { mintUrl: MINT1, mintInfo: chorusInfo, keysetUnits: ['sat'] },
      { mintUrl: MINT2, mintInfo: chorusInfo, keysetUnits: ['sat', 'usd'] },
    ];
    expect(pickMintForUnit(mints, 'usd', { [MINT1]: 999, [MINT2]: 1 })).toBe(MINT2);
  });
});

describe('getUnitAmountEnvelope', () => {
  const boundedMelt = (min?: number, max?: number) => ({
    nuts: {
      '5': {
        methods: [
          {
            method: 'bolt11',
            unit: 'sat',
            ...(min != null ? { min_amount: min } : {}),
            ...(max != null ? { max_amount: max } : {}),
          },
        ],
      },
    },
  });
  const ctxFor = (mints: { mintUrl: string; mintInfo?: unknown }[], unit = 'sat') => ({
    trustedMintUrls: mints.map((m) => m.mintUrl),
    mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints(mints, unit),
  });

  it('meltQuote takes the least-strict bolt11 melt bounds across mints', () => {
    const ctx = ctxFor([
      { mintUrl: MINT1, mintInfo: boundedMelt(10, 50_000) },
      { mintUrl: MINT2, mintInfo: boundedMelt(100, 200_000) },
    ]);

    expect(getUnitAmountEnvelope(ctx, 'sat', 'meltQuote')).toEqual({
      unit: 'sat',
      minAmount: 10,
      maxAmount: 200_000,
    });
  });

  // A mint advertising bolt11/bolt12/onchain melt with DIFFERENT bounds per
  // method (onchain floors higher) — mirrors the cdk LDK/BDK test mint.
  const multiMethodMelt = {
    nuts: {
      '5': {
        methods: [
          { method: 'bolt11', unit: 'sat', min_amount: 1, max_amount: 500_000 },
          { method: 'bolt12', unit: 'sat', min_amount: 1, max_amount: 500_000 },
          { method: 'onchain', unit: 'sat', min_amount: 1_000, max_amount: 500_000 },
        ],
      },
    },
  };

  it('meltQuote reflects the SPECIFIC melt method bounds (onchain floor differs)', () => {
    const ctx = ctxFor([{ mintUrl: MINT1, mintInfo: multiMethodMelt }]);
    // onchain's advertised NUT-05 floor (1000) applies to typing, not bolt11's 1.
    expect(getUnitAmountEnvelope(ctx, 'sat', 'meltQuote', 'onchain')).toEqual({
      unit: 'sat',
      minAmount: 1_000,
      maxAmount: 500_000,
    });
    expect(getUnitAmountEnvelope(ctx, 'sat', 'meltQuote', 'bolt12')).toEqual({
      unit: 'sat',
      minAmount: 1,
      maxAmount: 500_000,
    });
    expect(getUnitAmountEnvelope(ctx, 'sat', 'meltQuote', 'bolt11')).toEqual({
      unit: 'sat',
      minAmount: 1,
      maxAmount: 500_000,
    });
  });

  it('meltQuote without a method unions all melt rails (loosest envelope)', () => {
    const ctx = ctxFor([{ mintUrl: MINT1, mintInfo: multiMethodMelt }]);
    expect(getUnitAmountEnvelope(ctx, 'sat', 'meltQuote')).toEqual({
      unit: 'sat',
      minAmount: 1,
      maxAmount: 500_000,
    });
  });

  it('a supporting mint without an advertised bound unbounds that side', () => {
    const ctx = ctxFor([
      { mintUrl: MINT1, mintInfo: boundedMelt(10, 50_000) },
      { mintUrl: MINT2, mintInfo: boundedMelt(undefined, undefined) },
    ]);

    expect(getUnitAmountEnvelope(ctx, 'sat', 'meltQuote')).toEqual({
      unit: 'sat',
      minAmount: null,
      maxAmount: null,
    });
  });

  it('mintQuote is uncapped whenever a trusted mint exists (ecash receive rail)', () => {
    const ctx = ctxFor([{ mintUrl: MINT1, mintInfo: boundedMelt(10, 50_000) }]);

    expect(getUnitAmountEnvelope(ctx, 'sat', 'mintQuote')).toEqual({
      unit: 'sat',
      minAmount: null,
      maxAmount: null,
    });
  });

  it('ecash destinations and unknown destinations never clamp', () => {
    const ctx = ctxFor([{ mintUrl: MINT1, mintInfo: boundedMelt(10, 50_000) }]);

    for (const destination of ['sendEcash', 'paymentRequest', undefined] as const) {
      expect(getUnitAmountEnvelope(ctx, 'sat', destination)).toEqual({
        unit: 'sat',
        minAmount: null,
        maxAmount: null,
      });
    }
  });

  it('no supporting mint means uncapped (availability gates Next instead)', () => {
    const ctx = ctxFor([{ mintUrl: MINT1, mintInfo: {} }]);

    expect(getUnitAmountEnvelope(ctx, 'sat', 'meltQuote')).toEqual({
      unit: 'sat',
      minAmount: null,
      maxAmount: null,
    });
  });

  it('bounds are per unit: usd bounds never leak into the sat envelope', () => {
    const usdInfo = {
      nuts: {
        '5': {
          methods: [
            { method: 'bolt11', unit: 'usd', min_amount: 5, max_amount: 1_000 },
            { method: 'bolt11', unit: 'sat', min_amount: 1 },
          ],
        },
      },
    };

    expect(
      getUnitAmountEnvelope(ctxFor([{ mintUrl: MINT1, mintInfo: usdInfo }], 'usd'), 'usd', 'meltQuote')
    ).toEqual({ unit: 'usd', minAmount: 5, maxAmount: 1_000 });
    expect(
      getUnitAmountEnvelope(ctxFor([{ mintUrl: MINT1, mintInfo: usdInfo }], 'sat'), 'sat', 'meltQuote')
    ).toEqual({ unit: 'sat', minAmount: 1, maxAmount: null });
  });
});

// NUT-05 (nuts/05.md:266): `min_amount` / `max_amount` are `<int|null>`.
describe('meltMethodOffersFromInfo: the limits a mint states', () => {
  const offers = (entry: Record<string, unknown>) =>
    meltMethodOffersFromInfo(
      { nuts: { '5': { methods: [{ method: 'bolt11', unit: 'sat', ...entry }] } } },
      'sat'
    );

  it('reads an absent or null limit as none stated', () => {
    expect(offers({})).toEqual([{ method: 'bolt11', minAmount: null, maxAmount: null }]);
    expect(offers({ min_amount: null, max_amount: null })).toEqual([
      { method: 'bolt11', minAmount: null, maxAmount: null },
    ]);
  });

  it('reads zero as zero, never as no limit', () => {
    expect(offers({ min_amount: 0, max_amount: 0 })).toEqual([
      { method: 'bolt11', minAmount: 0, maxAmount: 0 },
    ]);
    expect(offers({ max_amount: '0' })).toEqual([
      { method: 'bolt11', minAmount: null, maxAmount: 0 },
    ]);
    expect(offers({ max_amount: 0n })).toEqual([
      { method: 'bolt11', minAmount: null, maxAmount: 0 },
    ]);
  });

  it('reads every form cashu-ts types a limit as', () => {
    expect(offers({ min_amount: '10', max_amount: 500n })).toEqual([
      { method: 'bolt11', minAmount: 10, maxAmount: 500 },
    ]);
    expect(offers({ max_amount: { toNumber: () => 70 } })).toEqual([
      { method: 'bolt11', minAmount: null, maxAmount: 70 },
    ]);
  });

  // A limit that is stated but cannot be read is not "no limit": the method
  // is left out, so a request that needs it is refused.
  it.each([-1, 12.5, '0x10', 'lots', Number.NaN, -5n, {}, true])(
    'leaves out a method whose limit is %p',
    (limit) => {
      expect(offers({ max_amount: limit })).toEqual([]);
      expect(offers({ min_amount: limit })).toEqual([]);
    }
  );

  it('keeps the other methods of the unit', () => {
    expect(
      meltMethodOffersFromInfo(
        {
          nuts: {
            '5': {
              methods: [
                { method: 'bolt11', unit: 'sat', max_amount: 'lots' },
                { method: 'bolt12', unit: 'SAT', max_amount: 0 },
                { method: 'onchain', unit: 'usd' },
              ],
            },
          },
        },
        'sat'
      )
    ).toEqual([{ method: 'bolt12', minAmount: null, maxAmount: 0 }]);
  });
});

// A mint may state a limit no JS number holds exactly (cashu-ts types it
// `AmountLike`, and its `Amount.toNumber()` throws past 2^53). Such a limit
// is still a limit: it is compared as the whole number it is, so a very
// large maximum admits a small payment and a very large minimum refuses it.
describe('meltMethodOffersFromInfo: limits larger than a JS number holds', () => {
  const HUGE = 2n ** 64n - 1n;
  const sdkAmount = (units: bigint) => ({
    toBigInt: () => units,
    toNumber: () => {
      throw new Error('Amount exceeds MAX_SAFE_INTEGER');
    },
  });
  const offers = (...entries: Record<string, unknown>[]) =>
    meltMethodOffersFromInfo(
      { nuts: { '5': { methods: entries.map((entry) => ({ unit: 'sat', ...entry })) } } },
      'sat'
    );
  const info = { supportedMethods: [{ method: 'bolt11', fee: 0 }], mints: ['https://mint.one'] };
  const refusal = (entry: Record<string, unknown>, amount: number) =>
    supportedMethodsRefusal(info, 'https://mint.one', offers({ method: 'bolt11', ...entry }), amount);

  it.each([
    ['a bigint', HUGE],
    ['a digit string', HUGE.toString()],
    ['a number past MAX_SAFE_INTEGER', Number.MAX_SAFE_INTEGER + 2],
    ['an SDK Amount whose toNumber() throws', sdkAmount(HUGE)],
  ])('a huge maximum stated as %s admits a small payment', (_name, max) => {
    expect(offers({ method: 'bolt11', max_amount: max })).toHaveLength(1);
    expect(refusal({ max_amount: max }, 100)).toBeNull();
    // Still a limit when it is the minimum: nothing this wallet pays reaches it.
    expect(refusal({ min_amount: max }, 100)).toMatch(/cannot pay out this amount/);
  });

  it('keeps comparing an ordinary limit exactly', () => {
    expect(refusal({ max_amount: sdkAmount(99n) }, 100)).toMatch(/cannot pay out this amount/);
    expect(refusal({ max_amount: sdkAmount(100n) }, 100)).toBeNull();
  });

  it('leaves out only the method whose limit cannot be read, not the whole list', () => {
    const unreadable = {
      toNumber: () => {
        throw new Error('not a number');
      },
    };
    expect(
      offers({ method: 'bolt11', max_amount: unreadable }, { method: 'bolt12', max_amount: 500 })
    ).toEqual([{ method: 'bolt12', minAmount: null, maxAmount: 500 }]);
  });
});

// The amount screen and the rail menu read NUT-04/05 limits with the melt
// offers' reader: zero is a limit, and a limit past what a JS number holds is
// read without throwing.
describe('mint method capability: the limits a mint states', () => {
  const requirement: MintMethodRequirement = { operation: 'melt', method: 'bolt11', unit: 'sat' };
  const capabilityFor = (entry: Record<string, unknown>) =>
    deriveMintMethodSupportFromInfo(
      { nuts: { '5': { methods: [{ method: 'bolt11', unit: 'sat', ...entry }] } } },
      'sat'
    ).melt.bolt11!;

  it('reads a maximum of zero as a limit nothing fits under', () => {
    const capability = capabilityFor({ max_amount: 0 });
    expect(capability).toMatchObject({ supported: true, maxAmount: 0 });
    expect(getCapabilityUnavailableReason(capability, requirement, 1)).toMatchObject({
      code: 'AMOUNT_ABOVE_MINT_MAX',
    });
  });

  it('reads a minimum of zero as no floor', () => {
    expect(capabilityFor({ min_amount: 0 })).not.toHaveProperty('minAmount');
  });

  // One rule with the melt offers: a limit that is stated but cannot be read is
  // not "no limit". An onchain deposit below the mint's real minimum may never
  // be credited, so the method is not offered on a guess.
  it.each(['0x3e8', '1000.5', ' 1e3', '1,000', -1, 12.5, 'lots', Number.NaN, {}, true])(
    'does not support a method whose limit is %p',
    (limit) => {
      expect(capabilityFor({ min_amount: limit })).toMatchObject({ supported: false });
      expect(capabilityFor({ max_amount: limit })).toMatchObject({ supported: false });
      expect(capabilityFor({ min_amount: limit }).reason).toMatch(/cannot be read/);
    }
  );

  it('does not support a method whose minimum is above every amount this wallet can pay', () => {
    for (const min_amount of [Number.MAX_SAFE_INTEGER + 2, 2n ** 64n - 1n]) {
      expect(capabilityFor({ min_amount })).toMatchObject({ supported: false });
    }
  });

  it('keeps the other methods of a mint with one unreadable limit', () => {
    const support = deriveMintMethodSupportFromInfo(
      {
        nuts: {
          '4': {
            methods: [
              { method: 'bolt11', unit: 'sat', min_amount: 1 },
              { method: 'onchain', unit: 'sat', min_amount: '1,000' },
            ],
          },
        },
      },
      'sat'
    );

    expect(support.mint.bolt11).toMatchObject({ supported: true, minAmount: 1 });
    expect(support.mint.onchain).toMatchObject({ supported: false });
  });

  it('admits a small amount under a maximum stated as an SDK Amount past 2^53', () => {
    const capability = capabilityFor({
      max_amount: {
        toBigInt: () => 2n ** 64n - 1n,
        toNumber: () => {
          throw new Error('Amount exceeds MAX_SAFE_INTEGER');
        },
      },
    });
    expect(capability.supported).toBe(true);
    expect(getCapabilityUnavailableReason(capability, requirement, 100)).toBeNull();
  });
});
