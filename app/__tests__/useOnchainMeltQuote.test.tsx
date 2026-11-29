/**
 * @jest-environment node
 */

import { act, renderHook } from '@testing-library/react-native';

import { useManagerContext } from '@cashu/coco-react';

import { useOnchainMeltQuote } from '@/shared/hooks/useOnchainMeltQuote';

jest.mock('@cashu/coco-react', () => ({
  useManagerContext: jest.fn(),
}));

const mockedUseManagerContext = jest.mocked(useManagerContext);

const MINT_URL = 'https://mint.example';
const QUOTE_ID = 'quote-a';
const POLL_MS = 12_000;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });

  return { promise, reject, resolve };
}

function installRefresh(refresh: jest.Mock): void {
  mockedUseManagerContext.mockReturnValue(
    Object.assign(Object.create(null), {
      manager: {
        quotes: {
          melt: { refresh },
        },
      },
    })
  );
}

async function flushEffects(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

describe('useOnchainMeltQuote', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    jest.spyOn(console, 'debug').mockImplementation(() => undefined);
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('refreshes immediately and then at the exact twelve-second cadence', async () => {
    const refresh = jest.fn().mockResolvedValue({ state: 'PENDING' });
    installRefresh(refresh);

    const { result, unmount } = renderHook(() => useOnchainMeltQuote(MINT_URL, QUOTE_ID));
    await flushEffects();

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenLastCalledWith({ mintUrl: MINT_URL, quoteId: QUOTE_ID });
    expect(result.current.state).toBe('PENDING');

    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_MS - 1);
    });
    expect(refresh).toHaveBeenCalledTimes(1);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(1);
    });
    expect(refresh).toHaveBeenCalledTimes(2);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_MS);
    });
    expect(refresh).toHaveBeenCalledTimes(3);

    unmount();
  });

  it('skips the poll while the page is not active and resumes at the next tick', async () => {
    const refresh = jest.fn().mockResolvedValue({ state: 'PENDING' });
    installRefresh(refresh);

    const { rerender, unmount } = renderHook(
      ({ active }: { active: boolean }) => useOnchainMeltQuote(MINT_URL, QUOTE_ID, { active }),
      { initialProps: { active: true } }
    );
    await flushEffects();
    expect(refresh).toHaveBeenCalledTimes(1);

    rerender({ active: false });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_MS * 3);
    });
    expect(refresh).toHaveBeenCalledTimes(1);

    rerender({ active: true });
    // Becoming active again neither restarts the watch nor fires an extra read.
    await flushEffects();
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_MS);
    });
    expect(refresh).toHaveBeenCalledTimes(2);

    unmount();
  });

  it('stops every future poll once a PAID quote includes its outpoint', async () => {
    const refresh = jest.fn().mockResolvedValue({
      outpoint: `${'a'.repeat(64)}:0`,
      state: 'PAID',
    });
    installRefresh(refresh);

    const { result, unmount } = renderHook(() => useOnchainMeltQuote(MINT_URL, QUOTE_ID));
    await flushEffects();

    expect(result.current.state).toBe('PAID');
    expect(refresh).toHaveBeenCalledTimes(1);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_MS * 5);
    });
    expect(refresh).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('retains the last quote after a rejection and continues polling', async () => {
    const refresh = jest
      .fn()
      .mockResolvedValueOnce({ state: 'PENDING' })
      .mockRejectedValueOnce(new Error('mint offline'))
      .mockResolvedValueOnce({ state: 'UNPAID' });
    installRefresh(refresh);

    const { result, unmount } = renderHook(() => useOnchainMeltQuote(MINT_URL, QUOTE_ID));
    await flushEffects();
    expect(result.current.state).toBe('PENDING');

    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_MS);
    });
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(result.current.state).toBe('PENDING');
    expect(result.current.isLoading).toBe(false);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_MS);
    });
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(result.current.state).toBe('UNPAID');

    unmount();
  });

  it("never shows quote A's settled state as quote B's", async () => {
    // State is claimed for a quote in an effect, one render after the id
    // changes. For that render nothing stored may be exposed: A's PAID and
    // outpoint would be drawn on B's payment.
    const refresh = jest.fn(({ quoteId }: { quoteId: string }) =>
      quoteId === 'quote-a'
        ? Promise.resolve({ state: 'PAID', outpoint: 'aa:0' })
        : new Promise<Record<string, unknown>>(() => undefined)
    );
    installRefresh(refresh);
    const seen: { quoteId: string; state: string | null; outpoint: string | null }[] = [];

    const { rerender, result, unmount } = renderHook(
      ({ quoteId }: { quoteId: string }) => {
        const quote = useOnchainMeltQuote(MINT_URL, quoteId);
        seen.push({ quoteId, state: quote.state, outpoint: quote.outpoint });
        return quote;
      },
      { initialProps: { quoteId: 'quote-a' } }
    );
    await flushEffects();
    expect(result.current).toMatchObject({ state: 'PAID', outpoint: 'aa:0' });

    rerender({ quoteId: 'quote-b' });
    await flushEffects();
    expect(seen.filter((render) => render.quoteId === 'quote-b')).not.toHaveLength(0);
    for (const render of seen.filter((entry) => entry.quoteId === 'quote-b')) {
      expect(render).toMatchObject({ state: null, outpoint: null });
    }

    unmount();
  });

  it('asks again when the read that decides an off-chain verdict fails', async () => {
    // Polling stops on PAID. With no outpoint yet, one follow-up read decides
    // between "no transaction" and "published late"; if it fails and nothing
    // is scheduled, the page waits on a verdict that never comes.
    const refresh = jest
      .fn()
      .mockResolvedValueOnce({ state: 'PAID' })
      .mockRejectedValueOnce(new Error('mint unreachable'))
      .mockResolvedValue({ state: 'PAID' });
    installRefresh(refresh);

    const { result, unmount } = renderHook(() => useOnchainMeltQuote(MINT_URL, QUOTE_ID));
    await flushEffects();
    expect(result.current.offchainSettled).toBe(false);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(3_000);
    });
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(result.current.offchainSettled).toBe(false);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(3_000);
    });
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(result.current.offchainSettled).toBe(true);

    unmount();
  });

  it('stops asking an unreachable mint for the verdict after a few tries', async () => {
    const refresh = jest
      .fn()
      .mockResolvedValueOnce({ state: 'PAID' })
      .mockRejectedValue(new Error('mint unreachable'));
    installRefresh(refresh);

    const { unmount } = renderHook(() => useOnchainMeltQuote(MINT_URL, QUOTE_ID));
    await flushEffects();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(60 * 60_000);
    });
    // The first read, the confirm re-check, and six retries of it.
    expect(refresh).toHaveBeenCalledTimes(8);

    unmount();
  });

  it('ignores a late quote A result after the hook switches to quote B', async () => {
    const quoteA = deferred<Record<string, unknown>>();
    const quoteB = deferred<Record<string, unknown>>();
    const refresh = jest.fn(({ quoteId }: { quoteId: string }) =>
      quoteId === 'quote-a' ? quoteA.promise : quoteB.promise
    );
    installRefresh(refresh);

    const { rerender, result, unmount } = renderHook(
      ({ quoteId }: { quoteId: string }) => useOnchainMeltQuote(MINT_URL, quoteId),
      { initialProps: { quoteId: 'quote-a' } }
    );
    expect(refresh).toHaveBeenCalledWith({ mintUrl: MINT_URL, quoteId: 'quote-a' });

    rerender({ quoteId: 'quote-b' });
    expect(refresh).toHaveBeenCalledWith({ mintUrl: MINT_URL, quoteId: 'quote-b' });

    quoteA.resolve({ state: 'PAID' });
    await flushEffects();
    expect(result.current.state).toBeNull();

    quoteB.resolve({ state: 'PENDING' });
    await flushEffects();
    expect(result.current.state).toBe('PENDING');

    unmount();
  });

  it.each([
    { mintUrl: null, quoteId: QUOTE_ID },
    { mintUrl: MINT_URL, quoteId: null },
  ])('clears state and schedules nothing for falsy arguments: %p', async (nextArgs) => {
    const refresh = jest.fn().mockResolvedValue({ state: 'PENDING' });
    installRefresh(refresh);

    const { rerender, result, unmount } = renderHook(
      ({ mintUrl, quoteId }: { mintUrl: string | null; quoteId: string | null }) =>
        useOnchainMeltQuote(mintUrl, quoteId),
      { initialProps: { mintUrl: MINT_URL, quoteId: QUOTE_ID } }
    );
    await flushEffects();
    expect(result.current.state).toBe('PENDING');

    rerender(nextArgs);
    expect(result.current.state).toBeNull();
    expect(result.current.isLoading).toBe(false);

    const callsAtClear = refresh.mock.calls.length;
    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_MS * 5);
    });
    expect(refresh).toHaveBeenCalledTimes(callsAtClear);

    unmount();
  });

  it('does not start a poll read while the previous one is still in flight', async () => {
    const slow = deferred<Record<string, unknown>>();
    const refresh = jest
      .fn()
      .mockResolvedValueOnce({ state: 'PENDING' })
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValue({ state: 'PENDING' });
    installRefresh(refresh);

    const { result, unmount } = renderHook(() => useOnchainMeltQuote(MINT_URL, QUOTE_ID));
    await flushEffects();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_MS);
    });
    expect(refresh).toHaveBeenCalledTimes(2);

    // The slow read is still out: the next tick asks nothing.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_MS);
    });
    expect(refresh).toHaveBeenCalledTimes(2);

    slow.resolve({ state: 'PAID', outpoint: `${'b'.repeat(64)}:1` });
    await flushEffects();
    expect(result.current.state).toBe('PAID');
    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_MS * 3);
    });
    expect(refresh).toHaveBeenCalledTimes(2);

    unmount();
  });

  it('schedules no retry when a verdict read fails after unmount', async () => {
    const confirm = deferred<Record<string, unknown>>();
    const refresh = jest
      .fn()
      .mockResolvedValueOnce({ state: 'PAID' })
      .mockReturnValueOnce(confirm.promise);
    installRefresh(refresh);

    const { unmount } = renderHook(() => useOnchainMeltQuote(MINT_URL, QUOTE_ID));
    await flushEffects();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(3_000);
    });
    expect(refresh).toHaveBeenCalledTimes(2);

    unmount();
    confirm.reject(new Error('mint offline'));
    await flushEffects();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(120_000);
    });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('suppresses a late state write after unmount', async () => {
    const pending = deferred<Record<string, unknown>>();
    const refresh = jest.fn(() => pending.promise);
    installRefresh(refresh);

    const { result, unmount } = renderHook(() => useOnchainMeltQuote(MINT_URL, QUOTE_ID));
    expect(result.current.state).toBeNull();
    expect(result.current.isLoading).toBe(true);

    unmount();
    pending.resolve({ state: 'PAID' });
    await flushEffects();

    expect(result.current.state).toBeNull();
    expect(result.current.isLoading).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
