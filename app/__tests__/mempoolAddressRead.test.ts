import type { MempoolAddressStats } from 'wallet';
import {
  joinMempoolAddressRead,
  useMempoolAddressCache,
} from '@/shared/stores/global/mempoolAddressCache';

jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(async () => null),
  setItem: jest.fn(async () => {}),
  removeItem: jest.fn(async () => {}),
}));

const ADDRESS = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';
const STATS: MempoolAddressStats = {
  address: ADDRESS,
  chain_stats: {
    tx_count: 0,
    funded_txo_count: 0,
    funded_txo_sum: 0,
    spent_txo_count: 0,
    spent_txo_sum: 0,
  },
  mempool_stats: {
    tx_count: 0,
    funded_txo_count: 0,
    funded_txo_sum: 0,
    spent_txo_count: 0,
    spent_txo_sum: 0,
  },
};

describe('joinMempoolAddressRead spacing', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    useMempoolAddressCache.getState().clear();
  });
  afterEach(() => jest.useRealTimers());

  it('does not repeat a read that just succeeded', async () => {
    const fetcher = jest.fn(async () => STATS);
    const first = joinMempoolAddressRead(ADDRESS, fetcher)!;
    await first.done;
    first.leave();
    jest.advanceTimersByTime(2_000);
    expect(joinMempoolAddressRead(ADDRESS, fetcher)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(4_000);
    expect(joinMempoolAddressRead(ADDRESS, fetcher)).not.toBeNull();
  });

  it('reads again on a refocus 2 s after a failed read', async () => {
    const fetcher = jest.fn<Promise<MempoolAddressStats>, []>();
    fetcher.mockRejectedValueOnce(new Error('network down')).mockResolvedValueOnce(STATS);
    const first = joinMempoolAddressRead(ADDRESS, fetcher)!;
    await expect(first.done).rejects.toThrow('network down');
    first.leave();
    jest.advanceTimersByTime(2_000);
    const refocus = joinMempoolAddressRead(ADDRESS, fetcher);
    expect(refocus).not.toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
    await refocus!.done;
    refocus!.leave();
  });
});
