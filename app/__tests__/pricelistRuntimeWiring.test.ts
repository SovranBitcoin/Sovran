/**
 * The account price feed as the runtime wires it: the real feed writing the
 * real store. The feed's "older snapshot" guard reads the server time the
 * store keeps, so the wiring has to hand that time through.
 */
import { AppState } from 'react-native';
import { ok } from 'neverthrow';

import { fetchBtcRates } from '@/shared/lib/apiClient';
import { POLL_MS } from '@/shared/lib/pricelistFeed';
import { usePricelistStore } from '@/shared/stores/global/pricelistStore';
import { startPricelistFeed } from '@/runtime/AppRuntime';

jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(() => Promise.resolve(null)),
  setItem: jest.fn(() => Promise.resolve()),
  removeItem: jest.fn(() => Promise.resolve()),
}));
jest.mock('@/shared/lib/apiClient', () => ({
  ...jest.requireActual('@/shared/lib/apiClient'),
  fetchBtcRates: jest.fn(),
}));
jest.mock('@/runtime/connectivity', () => ({
  getOfflineStatus: () => ({ isOffline: false, isDisconnected: false }),
  subscribeOfflineStatus: () => () => undefined,
  startConnectivity: () => () => undefined,
}));

const NOW = 1_800_000_000;
const fetcher = fetchBtcRates as jest.MockedFunction<typeof fetchBtcRates>;

function snapshot(usd: number, updatedAt: number, source: 'coinbase' | 'mempool') {
  const rates = Object.fromEntries(
    ['USD', 'EUR', 'GBP', 'CHF'].map((code) => [code, { price: usd, at: updatedAt }])
  );
  return ok({ rates, updatedAt, degraded: false, source }) as Awaited<
    ReturnType<typeof fetchBtcRates>
  >;
}

let stop: (() => void) | null = null;

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW * 1000);
  jest.spyOn(Math, 'random').mockReturnValue(1);
  jest
    .spyOn(AppState, 'addEventListener')
    .mockReturnValue({ remove: jest.fn() } as unknown as ReturnType<
      typeof AppState.addEventListener
    >);
  usePricelistStore.setState(usePricelistStore.getInitialState());
  fetcher.mockReset();
});

afterEach(() => {
  stop?.();
  stop = null;
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('runtime price feed → pricelist store', () => {
  it('stores the server time a price was stamped with', async () => {
    fetcher.mockResolvedValueOnce(snapshot(77_000, NOW - 30, 'coinbase'));
    stop = startPricelistFeed();
    await jest.advanceTimersByTimeAsync(0);

    expect(usePricelistStore.getState().getBtcPrice('usd')).toBe(77_000);
    expect(usePricelistStore.getState().serverUpdatedAt).toBe(NOW - 30);
  });

  it('keeps the newer cached price when a fallback snapshot is older', async () => {
    fetcher
      .mockResolvedValueOnce(snapshot(77_000, NOW, 'coinbase'))
      .mockResolvedValueOnce(snapshot(70_000, NOW - 60 * 60, 'mempool'));
    stop = startPricelistFeed();
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(POLL_MS);

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(usePricelistStore.getState().getBtcPrice('usd')).toBe(77_000);
    expect(usePricelistStore.getState().serverUpdatedAt).toBe(NOW);
  });

  it('refreshes a price stamped in the future after the phone clock is set back', async () => {
    // Saved while the phone clock ran two days ahead (Coinbase stamps the phone's time).
    usePricelistStore.getState().setBtcPrices({ USD: 70_000 }, NOW + 2 * 24 * 60 * 60);
    fetcher.mockResolvedValueOnce(snapshot(77_000, NOW, 'coinbase'));
    stop = startPricelistFeed();
    await jest.advanceTimersByTimeAsync(0);

    expect(usePricelistStore.getState().getBtcPrice('usd')).toBe(77_000);
    expect(usePricelistStore.getState().serverUpdatedAt).toBe(NOW);
  });
});
