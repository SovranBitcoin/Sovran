import {
  monthItemFromKey,
  monthItemsFromKeys,
  monthKeyOf,
} from '@/features/transactions/lib/months';

describe('monthKeyOf', () => {
  it('zero-pads the month', () => {
    expect(monthKeyOf(new Date(2026, 0, 15).getTime())).toBe('2026-01');
    expect(monthKeyOf(new Date(2025, 11, 31).getTime())).toBe('2025-12');
  });
});

describe('monthItemFromKey', () => {
  it('builds labels from a key', () => {
    expect(monthItemFromKey('2026-07')).toEqual({
      key: '2026-07',
      label: 'July',
      fullLabel: 'July 2026',
      year: 2026,
      month: 6,
    });
  });

  it('rejects malformed keys', () => {
    expect(monthItemFromKey('2026-13')).toBeNull();
    expect(monthItemFromKey('garbage')).toBeNull();
  });
});

describe('monthItemsFromKeys', () => {
  it('dedupes and sorts newest-first', () => {
    const items = monthItemsFromKeys(['2025-12', '2026-02', '2025-12', '2026-01']);
    expect(items.map((m) => m.key)).toEqual(['2026-02', '2026-01', '2025-12']);
  });

  it('drops invalid keys', () => {
    expect(monthItemsFromKeys(['bogus', '2026-01']).map((m) => m.key)).toEqual(['2026-01']);
  });
});
