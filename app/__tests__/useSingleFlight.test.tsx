/**
 * @jest-environment node
 */

import { act, renderHook } from '@testing-library/react-native';

import { useSingleFlight } from '@/shared/hooks/useSingleFlight';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });

  return { promise, reject, resolve };
}

describe('useSingleFlight', () => {
  it('runs the winning call once and drops a concurrent duplicate', async () => {
    const gate = deferred<string>();
    const fn = jest.fn(() => gate.promise);
    const { result } = renderHook(() => useSingleFlight(fn));

    let winner!: Promise<string | undefined>;
    let duplicate!: Promise<string | undefined>;
    act(() => {
      winner = result.current();
      duplicate = result.current();
    });

    await expect(duplicate).resolves.toBeUndefined();
    expect(fn).toHaveBeenCalledTimes(1);

    gate.resolve('done');
    await expect(winner).resolves.toBe('done');
  });

  it('releases the lock after rejection', async () => {
    const first = deferred<string>();
    const fn = jest
      .fn<Promise<string>, []>()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValueOnce('retry');
    const { result } = renderHook(() => useSingleFlight(fn));

    let failed!: Promise<string | undefined>;
    act(() => {
      failed = result.current();
    });
    first.reject(new Error('failed'));
    await expect(failed).rejects.toThrow('failed');

    await expect(result.current()).resolves.toBe('retry');
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
