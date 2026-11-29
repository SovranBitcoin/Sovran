/**
 * @jest-environment node
 */

import { act, renderHook } from '@testing-library/react-native';
import { AppState, type AppStateStatus } from 'react-native';

import { fetchMempoolAddressStats, type MempoolAddressStats } from 'wallet';

import { useMempoolAddressSummary } from '@/shared/hooks/useMempoolAddressSummary';
import { useMempoolAddressCache } from '@/shared/stores/global/mempoolAddressCache';

jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(async () => null),
  setItem: jest.fn(async () => {}),
  removeItem: jest.fn(async () => {}),
}));

jest.mock('wallet', () => ({
  ...jest.requireActual('wallet'),
  fetchMempoolAddressStats: jest.fn(),
}));

const fetchStats = jest.mocked(fetchMempoolAddressStats);
const ADDRESS = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';
const POLL_MS = 70_000;
let appStateListeners: ((state: AppStateStatus) => void)[] = [];

function moveApp(state: AppStateStatus): void {
  Object.defineProperty(AppState, 'currentState', { value: state, configurable: true });
  act(() => appStateListeners.forEach((listener) => listener(state)));
}

function stats(mempoolSats = 0): MempoolAddressStats {
  const empty = {
    tx_count: 0,
    funded_txo_count: 0,
    funded_txo_sum: 0,
    spent_txo_count: 0,
    spent_txo_sum: 0,
  };
  const mempool = mempoolSats
    ? { ...empty, tx_count: 1, funded_txo_count: 1, funded_txo_sum: mempoolSats }
    : empty;
  return { address: ADDRESS, chain_stats: empty, mempool_stats: mempool };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

describe('useMempoolAddressSummary', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    useMempoolAddressCache.getState().clear();
    fetchStats.mockResolvedValue(stats());
    jest.spyOn(console, 'debug').mockImplementation(() => undefined);
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
    appStateListeners = [];
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
      appStateListeners.push(listener as (state: AppStateStatus) => void);
      const subscription: ReturnType<typeof AppState.addEventListener> = { remove: jest.fn() };
      return subscription;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('reads the address on mount, then every 70 seconds until unmounted', async () => {
    const { result, unmount } = renderHook(() => useMempoolAddressSummary(ADDRESS));
    await flush();
    expect(fetchStats).toHaveBeenCalledTimes(1);
    expect(result.current.summary).toMatchObject({ address: ADDRESS, totalReceivedSats: 0 });

    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_MS);
    });
    expect(fetchStats).toHaveBeenCalledTimes(2);

    unmount();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_MS * 3);
    });
    expect(fetchStats).toHaveBeenCalledTimes(2);
  });

  it('reads nothing while disabled, and reads again once shown', async () => {
    const { rerender, unmount } = renderHook(
      ({ enabled }: { enabled: boolean }) => useMempoolAddressSummary(ADDRESS, { enabled }),
      { initialProps: { enabled: false } }
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_MS * 3);
    });
    expect(fetchStats).not.toHaveBeenCalled();

    rerender({ enabled: true });
    await flush();
    expect(fetchStats).toHaveBeenCalledTimes(1);

    rerender({ enabled: false });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_MS * 3);
    });
    expect(fetchStats).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('stops once the summary is settled, keeping the summary', async () => {
    const { result, unmount } = renderHook(() =>
      useMempoolAddressSummary(ADDRESS, { isSettled: () => true })
    );
    await flush();
    expect(fetchStats).toHaveBeenCalledTimes(1);
    expect(result.current.summary).toMatchObject({ address: ADDRESS });

    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_MS * 3);
    });
    expect(fetchStats).toHaveBeenCalledTimes(1);
    expect(result.current.summary).toMatchObject({ address: ADDRESS });

    unmount();
  });

  // A deposit that arrives while the address is hidden must show as soon as
  // it is shown again, not after the cache's freshness window plus one poll:
  // the standing address only rotates once it sees the deposit.
  it('reads afresh when shown again, even with a recent cached empty balance', async () => {
    const { result, rerender, unmount } = renderHook(
      ({ enabled }: { enabled: boolean }) => useMempoolAddressSummary(ADDRESS, { enabled }),
      { initialProps: { enabled: true } }
    );
    await flush();
    expect(fetchStats).toHaveBeenCalledTimes(1);

    rerender({ enabled: false });
    fetchStats.mockResolvedValue(stats(5_000));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10_000);
    });

    rerender({ enabled: true });
    await flush();
    expect(fetchStats).toHaveBeenCalledTimes(2);
    expect(result.current.summary).toMatchObject({ unconfirmedTxCount: 1 });

    unmount();
  });

  it('stops in the background, then reads at once on return and every 70 seconds after', async () => {
    moveApp('active');
    const { unmount } = renderHook(() => useMempoolAddressSummary(ADDRESS));
    await flush();
    expect(fetchStats).toHaveBeenCalledTimes(1);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(20_000);
    });
    moveApp('background');
    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_MS * 2);
    });
    expect(fetchStats).toHaveBeenCalledTimes(1);

    moveApp('active');
    await flush();
    expect(fetchStats).toHaveBeenCalledTimes(2);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_MS - 1);
    });
    expect(fetchStats).toHaveBeenCalledTimes(2);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1);
    });
    expect(fetchStats).toHaveBeenCalledTimes(3);

    unmount();
  });

  it('reads nothing without an address', async () => {
    renderHook(() => useMempoolAddressSummary(null));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_MS * 3);
    });
    expect(fetchStats).not.toHaveBeenCalled();
  });

  it('shares one read between every consumer of the same address', async () => {
    const first = renderHook(() => useMempoolAddressSummary(ADDRESS));
    const second = renderHook(() => useMempoolAddressSummary(ADDRESS));
    await flush();
    expect(fetchStats).toHaveBeenCalledTimes(1);
    expect(first.result.current.summary).toMatchObject({ address: ADDRESS });
    expect(second.result.current.summary).toMatchObject({ address: ADDRESS });
    first.unmount();
    second.unmount();
  });

  it('does not read again when shown within a few seconds of a finished read', async () => {
    const { rerender, unmount } = renderHook(
      ({ enabled }: { enabled: boolean }) => useMempoolAddressSummary(ADDRESS, { enabled }),
      { initialProps: { enabled: true } }
    );
    await flush();
    expect(fetchStats).toHaveBeenCalledTimes(1);

    rerender({ enabled: false });
    rerender({ enabled: true });
    await flush();
    expect(fetchStats).toHaveBeenCalledTimes(1);

    rerender({ enabled: false });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5_000);
    });
    rerender({ enabled: true });
    await flush();
    expect(fetchStats).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('never writes the answer of a read that was abandoned or replaced', async () => {
    const answers: ((value: MempoolAddressStats) => void)[] = [];
    fetchStats.mockImplementation(
      () =>
        new Promise<MempoolAddressStats>((resolve) => {
          answers.push(resolve);
        })
    );
    const { result, rerender, unmount } = renderHook(
      ({ enabled }: { enabled: boolean }) => useMempoolAddressSummary(ADDRESS, { enabled }),
      { initialProps: { enabled: true } }
    );
    await flush();
    rerender({ enabled: false });
    rerender({ enabled: true });
    await flush();
    expect(fetchStats).toHaveBeenCalledTimes(2);

    // The newer read answers first; the abandoned one lands after it.
    await act(async () => answers[1](stats(0)));
    await act(async () => answers[0](stats(9_000)));
    expect(useMempoolAddressCache.getState().byAddress[ADDRESS]?.stats.mempool_stats.tx_count).toBe(
      0
    );
    expect(result.current.summary).toMatchObject({ unconfirmedTxCount: 0 });
    unmount();
  });

  describe('after a failed read', () => {
    const setup = async () => {
      fetchStats.mockRejectedValueOnce(new Error('503'));
      const view = renderHook(
        ({ enabled }: { enabled: boolean }) => useMempoolAddressSummary(ADDRESS, { enabled }),
        { initialProps: { enabled: true } }
      );
      await flush();
      expect(fetchStats).toHaveBeenCalledTimes(1);
      const refocus = async (afterMs: number) => {
        await act(async () => {
          await jest.advanceTimersByTimeAsync(afterMs);
        });
        view.rerender({ enabled: false });
        view.rerender({ enabled: true });
        await flush();
      };
      return { ...view, refocus };
    };

    it('does not read at once on refocus, but once when the spacing window ends', async () => {
      const { refocus, unmount } = await setup();
      await refocus(2_000);
      expect(fetchStats).toHaveBeenCalledTimes(1);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(2_900);
      });
      expect(fetchStats).toHaveBeenCalledTimes(1);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(200);
      });
      expect(fetchStats).toHaveBeenCalledTimes(2);
      unmount();
    });

    it('schedules one retry however often it is refocused inside the window', async () => {
      const { refocus, unmount } = await setup();
      await refocus(1_000);
      await refocus(500);
      await refocus(500);
      expect(fetchStats).toHaveBeenCalledTimes(1);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(4_000);
      });
      expect(fetchStats).toHaveBeenCalledTimes(2);
      unmount();
    });

    it('schedules nothing when blurred before the window ends', async () => {
      const { refocus, rerender, unmount } = await setup();
      await refocus(2_000);
      rerender({ enabled: false });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10_000);
      });
      expect(fetchStats).toHaveBeenCalledTimes(1);
      unmount();
    });
  });
});
