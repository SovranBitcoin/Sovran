import { disabledFeatureForRoute } from '@/shared/lib/nav/featureRoutes';

const row = JSON.stringify({
  id: 'send-1',
  type: 'send',
  mintUrl: 'https://mint.example',
  createdAt: 1_752_000_000_000,
});
const params = { historyView: '1', sendHistoryEntry: row };

describe('disabledFeatureForRoute', () => {
  it('lets a route through when its rail ships, and reads a history row only for a disabled one', () => {
    expect(disabledFeatureForRoute(['sendToken'], () => true, params)).toBeNull();
    expect(disabledFeatureForRoute(['sendToken'], () => false, params)).toBeNull();
    expect(disabledFeatureForRoute(['sendToken'], () => false, { historyView: '1' })).toBe('ecash');
    expect(disabledFeatureForRoute(['index'], () => false, params)).toBeNull();
  });

  it('parses no history row while the rail ships', () => {
    const parse = jest.spyOn(JSON, 'parse');
    try {
      for (let i = 0; i < 20; i += 1) disabledFeatureForRoute(['sendToken'], () => true, params);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });
});
