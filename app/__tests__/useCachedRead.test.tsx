import { act, renderHook } from '@testing-library/react-native';

import { createQueryCacheStore } from '@/shared/lib/cache/createQueryCacheStore';
import { useCachedRead } from '@/shared/lib/read/useCachedRead';

jest.mock('@/shared/lib/logger', () => ({
  monotonicNow: () => Date.now(),
  storeLog: { info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));
jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  }),
}));
// Focus effects run as plain effects in tests (same seam mintChangesLoading uses).
jest.mock('expo-router', () => {
  const React = jest.requireActual<typeof import('react')>('react');
  return {
    useFocusEffect: (effect: () => void | (() => void)) => React.useEffect(effect, [effect]),
  };
});

type Page = { items: string[]; read?: { status: 'ok' | 'unavailable' } };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let seq = 0;
function makeStore(staleTtlMs = 60_000) {
  seq += 1;
  return createQueryCacheStore<Page>({
    scope: 'session',
    name: `read-test-${seq}`,
    staleTtlMs,
    persist: false,
  });
}

const flush = () => act(async () => {});

describe('useCachedRead', () => {
  it('on a cold start paints the stored entry while it revalidates', async () => {
    const store = makeStore(0);
    store.setEntry('k', { items: ['yesterday'] }, { viewerKey: 'v' });
    const { result } = renderHook(() =>
      useCachedRead<Page>({
        store,
        key: 'k',
        viewerKey: 'v',
        fetcher: () => new Promise(() => {}),
      })
    );
    await flush();
    expect(result.current).toMatchObject({
      status: 'revalidating',
      data: { items: ['yesterday'] },
    });
  });

  it('a fresh entry serves with zero round-trips', async () => {
    const store = makeStore();
    store.setEntry('k', { items: ['a'] }, { viewerKey: 'v' });
    const fetcher = jest.fn();
    const { result } = renderHook(() =>
      useCachedRead<Page>({ store, key: 'k', viewerKey: 'v', fetcher })
    );
    await flush();
    expect(result.current.status).toBe('ready');
    expect(result.current.data?.items).toEqual(['a']);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('a stale entry paints immediately as revalidating, then settles ready', async () => {
    const store = makeStore(0);
    store.setEntry('k', { items: ['old'] }, { viewerKey: 'v' });
    const fetch = deferred<{ data: Page }>();
    const { result } = renderHook(() =>
      useCachedRead<Page>({
        store,
        key: 'k',
        viewerKey: 'v',
        fetcher: () => fetch.promise,
      })
    );
    await flush();
    expect(result.current.status).toBe('revalidating');
    expect(result.current.data?.items).toEqual(['old']);
    await act(async () => {
      fetch.resolve({ data: { items: ['new'] } });
    });
    // Data updated to fresh; the 0ms TTL makes it "stale" again immediately but the read is settled.
    expect(result.current.data?.items).toEqual(['new']);
    expect(result.current.isFetching).toBe(false);
  });

  it('a miss shows loading with no data, then ready', async () => {
    const store = makeStore();
    const fetch = deferred<{ data: Page }>();
    const { result } = renderHook(() =>
      useCachedRead<Page>({
        store,
        key: 'k',
        viewerKey: 'v',
        fetcher: () => fetch.promise,
      })
    );
    await flush();
    expect(result.current.status).toBe('loading');
    expect(result.current.data).toBeUndefined();
    await act(async () => {
      fetch.resolve({ data: { items: ['x'] } });
    });
    expect(result.current.status).toBe('ready');
  });

  it('a key change to an uncached key never shows the previous data unless keepPreviousData says so', async () => {
    const store = makeStore();
    store.setEntry('a', { items: ['A'] }, { viewerKey: 'v' });
    const fetch = deferred<{ data: Page }>();
    const { result, rerender } = renderHook(
      ({ key, keep }: { key: string; keep: boolean }) =>
        useCachedRead<Page>({
          store,
          key,
          viewerKey: 'v',
          fetcher: () => fetch.promise,
          keepPreviousData: keep ? () => true : undefined,
        }),
      { initialProps: { key: 'a', keep: false } }
    );
    await flush();
    expect(result.current.data?.items).toEqual(['A']);

    rerender({ key: 'b', keep: false });
    await flush();
    expect(result.current.status).toBe('loading');
    expect(result.current.data).toBeUndefined();

    rerender({ key: 'b', keep: true });
    await flush();
    expect(result.current.status).toBe('revalidating');
    expect(result.current.data?.items).toEqual(['A']);
  });

  it('refresh() supersedes the in-flight run; the stale result is never applied', async () => {
    const store = makeStore();
    const first = deferred<{ data: Page }>();
    const second = deferred<{ data: Page }>();
    let call = 0;
    const { result } = renderHook(() =>
      useCachedRead<Page>({
        store,
        key: 'k',
        viewerKey: 'v',
        fetcher: () => (++call === 1 ? first.promise : second.promise),
      })
    );
    await flush();
    act(() => result.current.refresh());
    await flush();
    await act(async () => {
      second.resolve({ data: { items: ['second'] } });
    });
    await act(async () => {
      first.resolve({ data: { items: ['first'] } });
    });
    expect(result.current.data?.items).toEqual(['second']);
    expect(store.getEntry('k')?.data.items).toEqual(['second']);
  });

  it('a revalidate during a cold initial read still writes the result', async () => {
    const store = makeStore();
    const first = deferred<{ data: Page }>();
    const second = deferred<{ data: Page }>();
    let call = 0;
    const { result, rerender } = renderHook(
      ({ focusKey }: { focusKey: number }) =>
        useCachedRead<Page>({
          store,
          key: 'k',
          viewerKey: 'v',
          // A new identity per render stands in for a refocus (revalidate).
          fetcher: () => (++call === 1 ? first.promise : second.promise),
          focusRevalidate: focusKey >= 0,
        }),
      { initialProps: { focusKey: 0 } }
    );
    await flush();
    // Refocus: start('revalidate') aborts the initial read's controller and starts again.
    rerender({ focusKey: -1 });
    rerender({ focusKey: 1 });
    await flush();
    await act(async () => {
      first.resolve({ data: { items: ['first'] } });
      second.resolve({ data: { items: ['second'] } });
    });
    expect(store.getEntry('k')).toBeDefined();
    expect(result.current.status).toBe('ready');
  });

  it('returning to a key whose read was abandoned starts it again and writes', async () => {
    const store = makeStore();
    const pending: Record<string, ReturnType<typeof deferred<{ data: Page }>>[]> = {};
    const { result, rerender } = renderHook(
      ({ key }: { key: string }) =>
        useCachedRead<Page>({
          store,
          key,
          viewerKey: 'v',
          fetcher: () => {
            const d = deferred<{ data: Page }>();
            (pending[key] ??= []).push(d);
            return d.promise;
          },
        }),
      { initialProps: { key: 'ab' } }
    );
    await flush();
    rerender({ key: 'abc' });
    await flush();
    rerender({ key: 'ab' });
    await flush();
    await act(async () => {
      for (const d of pending.ab ?? []) d.resolve({ data: { items: ['ab'] } });
    });
    expect(store.getEntry('ab')?.data.items).toEqual(['ab']);
    expect(result.current.status).toBe('ready');
  });

  it('a second mount on the same key keeps the shared read when the first unmounts', async () => {
    const store = makeStore();
    const fetch = deferred<{ data: Page }>();
    let partial!: (data: Page) => boolean;
    const fetcher = jest.fn((ctx: { partial: (data: Page) => boolean }) => {
      partial = ctx.partial;
      return fetch.promise;
    });
    const useRead = () => useCachedRead<Page>({ store, key: 'k', viewerKey: 'v', fetcher });
    const first = renderHook(useRead);
    const second = renderHook(useRead);
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(1);
    first.unmount();
    // The fetcher still belongs to a live read: its early value is accepted.
    let accepted = false;
    act(() => {
      accepted = partial({ items: ['early'] });
    });
    expect(accepted).toBe(true);
    // An early value is not the answer: the mount that joined is still reading.
    expect(second.result.current).toMatchObject({
      status: 'revalidating',
      partial: true,
      isFetching: true,
      data: { items: ['early'] },
    });
    await act(async () => {
      fetch.resolve({ data: { items: ['done'] } });
    });
    expect(second.result.current).toMatchObject({
      status: 'ready',
      partial: false,
      isFetching: false,
      data: { items: ['done'] },
    });
  });

  it('an empty early value does not read as an empty result for a mount that joined', async () => {
    const store = makeStore();
    const fetch = deferred<{ data: Page }>();
    let partial!: (data: Page) => boolean;
    const fetcher = (ctx: { partial: (data: Page) => boolean }) => {
      partial = ctx.partial;
      return fetch.promise;
    };
    const useRead = () =>
      useCachedRead<Page>({
        store,
        key: 'k',
        viewerKey: 'v',
        fetcher,
        classify: (data) => (data.items.length === 0 ? 'empty' : 'ready'),
      });
    const first = renderHook(useRead);
    const second = renderHook(useRead);
    await flush();
    act(() => void partial({ items: [] }));
    for (const mount of [first, second]) {
      expect(mount.result.current).toMatchObject({ status: 'revalidating', partial: true });
    }
    await act(async () => {
      fetch.resolve({ data: { items: [] } });
    });
    for (const mount of [first, second]) {
      expect(mount.result.current).toMatchObject({ status: 'empty', partial: false });
    }
  });

  it('a failure with retained data keeps it on screen; without data it is an error', async () => {
    const store = makeStore(0);
    store.setEntry('k', { items: ['kept'] }, { viewerKey: 'v' });
    const { result } = renderHook(() =>
      useCachedRead<Page>({
        store,
        key: 'k',
        viewerKey: 'v',
        fetcher: () => Promise.reject(new Error('offline')),
      })
    );
    await flush();
    expect(result.current.data?.items).toEqual(['kept']);
    expect(result.current.status).toBe('ready');
    expect(result.current.error).toBeInstanceOf(Error);

    const empty = makeStore();
    const { result: r2 } = renderHook(() =>
      useCachedRead<Page>({
        store: empty,
        key: 'k',
        viewerKey: 'v',
        fetcher: () => Promise.reject(new Error('offline')),
      })
    );
    await flush();
    expect(r2.current.status).toBe('error');
  });

  it('classify maps zero items to empty and an unavailable marker to error', async () => {
    const store = makeStore();
    store.setEntry('e', { items: [] }, { viewerKey: 'v' });
    store.setEntry('u', { items: [], read: { status: 'unavailable' } }, { viewerKey: 'v' });
    const classify = (page: Page) =>
      page.read?.status === 'unavailable' ? 'error' : page.items.length === 0 ? 'empty' : 'ready';
    const { result: e } = renderHook(() =>
      useCachedRead<Page>({
        store,
        key: 'e',
        viewerKey: 'v',
        fetcher: jest.fn(),
        classify,
      })
    );
    const { result: u } = renderHook(() =>
      useCachedRead<Page>({
        store,
        key: 'u',
        viewerKey: 'v',
        fetcher: jest.fn(),
        classify,
      })
    );
    await flush();
    expect(e.current.status).toBe('empty');
    expect(u.current.status).toBe('error');
  });

  it('an entry written for another viewer reads as absent', async () => {
    const store = makeStore();
    store.setEntry('k', { items: ['theirs'] }, { viewerKey: 'other' });
    const fetch = deferred<{ data: Page }>();
    const { result } = renderHook(() =>
      useCachedRead<Page>({
        store,
        key: 'k',
        viewerKey: 'me',
        fetcher: () => fetch.promise,
      })
    );
    await flush();
    expect(result.current.data).toBeUndefined();
    expect(result.current.status).toBe('loading');
  });

  it('partial() paints early data as revalidating+partial until the run completes', async () => {
    const store = makeStore();
    let partialFn!: (data: Page) => void;
    const fetch = deferred<{ data: Page }>();
    const { result } = renderHook(() =>
      useCachedRead<Page>({
        store,
        key: 'k',
        viewerKey: 'v',
        fetcher: (ctx) => {
          partialFn = ctx.partial;
          return fetch.promise;
        },
      })
    );
    await flush();
    act(() => partialFn({ items: ['early'] }));
    await flush();
    expect(result.current.data?.items).toEqual(['early']);
    expect(result.current.status).toBe('revalidating');
    expect(result.current.partial).toBe(true);
    await act(async () => {
      fetch.resolve({ data: { items: ['early', 'late'] } });
    });
    expect(result.current.partial).toBe(false);
    expect(result.current.status).toBe('ready');
  });

  it('fetch context carries the read mode (refresh vs initial)', async () => {
    const store = makeStore();
    const modes: string[] = [];
    const { result } = renderHook(() =>
      useCachedRead<Page>({
        store,
        key: 'k',
        viewerKey: 'v',
        fetcher: async ({ mode }) => {
          modes.push(mode);
          return { data: { items: ['x'] } };
        },
      })
    );
    await flush();
    await act(async () => {
      result.current.refresh();
    });
    expect(modes).toEqual(['initial', 'refresh']);
  });

  it('unmount aborts the in-flight run so nothing sets state afterwards', async () => {
    const store = makeStore();
    let signal: AbortSignal | undefined;
    const { unmount } = renderHook(() =>
      useCachedRead<Page>({
        store,
        key: 'k',
        viewerKey: 'v',
        fetcher: (ctx) => {
          signal = ctx.signal;
          return new Promise(() => {});
        },
      })
    );
    await flush();
    unmount();
    expect(signal?.aborted).toBe(true);
  });
});
