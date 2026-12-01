/**
 * @jest-environment node
 */

import { formatAmount } from '@/shared/lib/currency';

const mockWarn = jest.fn();
let mockPricelist: Record<string, { btc: number }> | null = null;

jest.mock('@/shared/stores/global/pricelistStore', () => ({
  usePricelistStore: { getState: () => ({ pricelist: mockPricelist }) },
}));

jest.mock('@/shared/stores/global/settingsStore', () => ({
  useSettingsStore: { getState: () => ({ displayBtc: 3 }) },
}));

jest.mock('@/shared/lib/logger', () => ({
  cashuLog: { warn: (...args: unknown[]) => mockWarn(...args) },
}));

describe('formatAmount rates', () => {
  beforeEach(() => {
    mockPricelist = { usd: { btc: 100_000 }, eur: { btc: 50_000 } };
    mockWarn.mockReset();
  });

  it('converts through the pricelist, and falls back per unit when a fiat is missing', () => {
    expect(formatAmount({ amount: 100_000_000, unit: 'sats' }, { displayAs: 'usd' })).toBe(
      '$100,000.00'
    );
    expect(formatAmount({ amount: 10_000, unit: 'eur' }, { displayAs: 'usd' })).toBe('$200.00');
    // gbp is absent from the pricelist: the built-in estimate stands in.
    expect(formatAmount({ amount: 47_800, unit: 'gbp' }, { displayAs: 'btc' })).toBe('0.01000000');
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('does not resolve inherited names as units', () => {
    expect(formatAmount({ amount: 100, unit: 'sats' }, { displayAs: 'constructor' })).toBe('0.00');
    expect(mockWarn).toHaveBeenCalledWith('currency.rate.unknown_unit', {
      unit: 'constructor',
      hasPricelist: true,
    });
  });

  it('builds no rate table per amount drawn', () => {
    const fromEntries = jest.spyOn(Object, 'fromEntries');
    try {
      for (let i = 0; i < 50; i += 1) formatAmount({ amount: 12_345, unit: 'usd' });
      expect(fromEntries).not.toHaveBeenCalled();
    } finally {
      fromEntries.mockRestore();
    }
  });
});
