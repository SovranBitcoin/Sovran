/**
 * `useCachedRead` — the one React consumer of `createQueryCacheStore`.
 *
 * Paints whatever the store holds SYNCHRONOUSLY (so a tab switch, re-entry or
 * key change never shows a spinner over data we already have), serves a fresh
 * entry with zero round-trips, revalidates a stale one in the background, and
 * supersedes in-flight work by generation + AbortSignal so a late completion
 * cannot paint the wrong key.
 *
 * It is not a second cache layer: the only state it owns is "what is in flight
 * for this mount" and "the last failure"; `data` is literally the store
 * selector. Persistence, LRU, scope and cold-start policy stay in the store
 * (hunch rule state/one-authority).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import { useStore } from 'zustand';

import {
  isSupersededError,
  type QueryCacheRunContext,
  type QueryCacheStore,
} from '@/shared/lib/cache/createQueryCacheStore';
import type { QueryCacheEntry } from '@/shared/lib/cache/queryCacheTypes';

type ReadMode = 'initial' | 'refresh' | 'revalidate';
type ReadSource = 'cache' | 'network' | 'seed' | 'partial';
export type ReadStatus = 'loading' | 'revalidating' | 'ready' | 'empty' | 'error';

interface CachedReadFetchContext<TData> extends QueryCacheRunContext<TData> {
  /** The entry that was on screen when the read started (stale-while-revalidate input). */
  cached: TData | undefined;
  /** Why this read runs: `'refresh'` is the user's pull / retry. */
  mode: ReadMode;
}

interface UseCachedReadOptions<TData> {
  store: QueryCacheStore<TData>;
  /** `null`/`undefined` disables the read (no viewer yet, client-only tab). */
  key: string | null | undefined;
  viewerKey: string;
  fetcher: (ctx: CachedReadFetchContext<TData>) => Promise<{ data: TData; cursor?: string }>;
  /**
   * A synchronous value from a PRIOR step (route seed, entity cache) shown
   * while the first fetch runs. Must be cheap: it is evaluated on render. It is
   * not written to the store, so a fetch still happens.
   */
  seed?: () => TData | undefined;
  /**
   * Treat a seed as this session's freshest page: it is written into the
   * store on first commit (same viewer key), so the first focus serves it
   * with zero round-trips instead of revalidating behind it. For a hand-over
   * from the screen that just fetched it, never for a derived guess.
   */
  seedFresh?: boolean;
  /**
   * Data present but nothing to show → `'empty'`; a result carrying an
   * "unavailable" marker (hunch rule ui/read-states) → `'error'`. Default: `'ready'`.
   */
  classify?: (data: TData) => 'ready' | 'empty' | 'error';
  /**
   * When the key changes to an UNCACHED key, keep the previous key's data on
   * screen as `'revalidating'` iff this returns true (a search refinement is
   * the same surface; a tab is not). Default: never.
   */
  keepPreviousData?: (previousKey: string, nextKey: string) => boolean;
  /** Revalidate on refocus when the entry is stale (default true). A fresh entry is never refetched. */
  focusRevalidate?: boolean;
  /**
   * Abort the in-flight run when the screen blurs (default false: the result
   * still belongs in the cache). Set for reads bound to a resource the screen
   * tears down on blur (a live session), whose late result would be wrong.
   */
  abortOnBlur?: boolean;
  enabled?: boolean;
}

interface UseCachedReadResult<TData> {
  data: TData | undefined;
  status: ReadStatus;
  /** Where the visible data came from. */
  source: ReadSource | undefined;
  stale: boolean;
  /** A `partial()` write from the current fetch is on screen; more is coming. */
  partial: boolean;
  isFetching: boolean;
  /** Which kind of read is in flight (`'refresh'` = user-triggered), or null. */
  mode: ReadMode | null;
  error: unknown;
  /** Forced refresh (pull-to-refresh / retry). Supersedes any in-flight run for this key. */
  refresh: () => void;
}

type Flight<TData> = {
  key: string;
  /** Identifies the run: only the flight it belongs to may be updated or cleared. */
  controller: AbortController;
  /** The entry on screen when the read started; a different object means the read landed. */
  startEntry: QueryCacheEntry<TData> | undefined;
  mode: ReadMode;
  partial: boolean;
};

export function useCachedRead<TData>(
  options: UseCachedReadOptions<TData>
): UseCachedReadResult<TData> {
  const {
    store,
    key,
    viewerKey,
    enabled = true,
    focusRevalidate = true,
    abortOnBlur = false,
  } = options;

  // 1. The visible value IS the store entry. A viewer-key mismatch reads as
  //    absent so a late completion for another profile can never paint here.
  //    Subscribe through zustand's static `useStore(api, selector)`: `store` is
  //    an argument, so calling a hook hanging off it (`store.useX()`) is a
  //    dynamic hook — the compiler either memoises it away (a member named
  //    `use` was cached and skipped → hooks-order crash) or bails out.
  const rawEntry = useStore(store.useCacheState, (s) => (key ? s.byKey[key] : undefined));
  const entry = rawEntry && rawEntry.viewerKey === viewerKey ? rawEntry : undefined;

  // 2. The last key that had data, so a key change can keep it on screen when
  //    the caller says the new key is the same conceptual surface. Kept in
  //    state (not a ref) so it is safe to read during render.
  const [lastKeyWithData, setLastKeyWithData] = useState<string | null>(null);
  useEffect(() => {
    if (entry && key) setLastKeyWithData(key);
  }, [entry, key]);
  const previousKey = lastKeyWithData && key && lastKeyWithData !== key ? lastKeyWithData : null;
  const previousEntry = useStore(store.useCacheState, (s) =>
    previousKey ? s.byKey[previousKey] : undefined
  );
  const keep =
    !entry &&
    !!key &&
    !!previousKey &&
    !!previousEntry &&
    previousEntry.viewerKey === viewerKey &&
    !!options.keepPreviousData?.(previousKey, key);

  // 3. Per-mount transient state — never data.
  const [flight, setFlight] = useState<Flight<TData> | null>(null);
  const [failure, setFailure] = useState<{ key: string; error: unknown } | null>(null);
  const fetcherRef = useRef(options.fetcher);
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    fetcherRef.current = options.fetcher;
  });

  // 3b. The seed is taken ONCE per key (it may be a destructive one-shot
  //     hand-over), through the derived-state pattern rather than a ref written
  //     in render. A `seedFresh` seed becomes the cached entry on first commit;
  //     this effect is declared BEFORE the focus effect so the initial read
  //     already finds it and serves it with zero round-trips.
  const [seedState, setSeedState] = useState<{ key: string | null; value: TData | undefined }>(
    () => ({ key: key ?? null, value: key ? options.seed?.() : undefined })
  );
  if (seedState.key !== (key ?? null)) {
    setSeedState({ key: key ?? null, value: key ? options.seed?.() : undefined });
  }
  const seedFresh = options.seedFresh ?? false;
  useEffect(() => {
    if (!seedFresh || !key || seedState.key !== key || seedState.value === undefined) return;
    if (store.getEntry(key)) return;
    store.setEntry(key, seedState.value, { viewerKey });
    store.markTouched(key);
  }, [seedFresh, key, seedState, store, viewerKey]);

  const start = useCallback(
    (mode: ReadMode) => {
      if (!enabled || !key) return;
      const cachedEntry = store.getEntry(key);
      const cachedForViewer =
        cachedEntry && cachedEntry.viewerKey === viewerKey ? cachedEntry : undefined;
      const force = mode === 'refresh';
      if (!force && cachedForViewer && store.isFresh(cachedForViewer)) {
        // Zero round-trips: the "use the cached version" rule.
        store.markTouched(key);
        return;
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setFlight({ key, controller, startEntry: cachedForViewer, mode, partial: false });

      void store
        .run(
          key,
          (ctx) =>
            fetcherRef.current({
              ...ctx,
              cached: cachedForViewer?.data,
              mode,
              partial: (data, cursor) => {
                if (!ctx.partial(data, cursor) || controller.signal.aborted) return false;
                setFlight((f) => (f?.controller === controller ? { ...f, partial: true } : f));
                return true;
              },
            }),
          viewerKey,
          { force, signal: controller.signal }
        )
        .then(() => {
          if (!controller.signal.aborted) setFailure(null);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted || isSupersededError(error)) return;
          setFailure({ key, error });
        })
        .finally(() => {
          if (controller.signal.aborted) return;
          setFlight((f) => (f?.controller === controller ? null : f));
        });
    },
    [enabled, key, store, viewerKey]
  );

  // 4. Focus drives the lifecycle: first focus (or a key change) is the
  //    initial read; a later refocus revalidates only when stale. Blur does NOT
  //    abort the store run — its result still belongs in the cache and the
  //    generation guard keeps it safe — it only stops this mount from
  //    observing it. Unmount aborts so nothing sets state afterwards.
  const focusedKeyRef = useRef<string | null>(null);
  useFocusEffect(
    useCallback(() => {
      if (!enabled || !key) return;
      const first = focusedKeyRef.current !== key;
      focusedKeyRef.current = key;
      if (first) start('initial');
      else if (focusRevalidate) start('revalidate');
      if (!abortOnBlur) return;
      return () => {
        abortRef.current?.abort();
        abortRef.current = null;
        // The aborted run's `finally` skips clearing its flight, and a refocus
        // on a still-fresh entry serves it without starting a new one.
        setFlight(null);
      };
    }, [enabled, key, focusRevalidate, abortOnBlur, start])
  );
  useEffect(() => () => abortRef.current?.abort(), []);

  // 5. Derive the visible value + status.
  const seeded = !entry && !keep ? seedState.value : undefined;
  // "In flight" ends the moment this read's result is in the store — the
  // flight state clears one commit later, and that gap must not read as a
  // revalidating→populated transition. A partial write does not end it.
  const landed = !!flight && !!entry && !flight.partial && entry !== flight.startEntry;
  const fetching = !!flight && flight.key === key && !landed;
  const failed = !!failure && failure.key === key;
  const stale = !!entry && !store.isFresh(entry);
  // A stored entry always paints, on a cold start too.
  const data: TData | undefined = entry ? entry.data : keep ? previousEntry!.data : seeded;
  let source: ReadSource | undefined;
  if (entry) source = flight?.partial && fetching ? 'partial' : fetching ? 'cache' : 'network';
  else if (keep) source = 'cache';
  else if (seeded !== undefined) source = 'seed';

  let status: ReadStatus;
  if (data !== undefined) {
    const cls = options.classify?.(data) ?? 'ready';
    if (cls === 'error') status = 'error';
    else if (fetching || keep || seeded !== undefined) status = 'revalidating';
    else status = cls;
  } else if (failed) status = 'error';
  else status = 'loading';

  const refresh = useCallback(() => start('refresh'), [start]);

  return {
    data,
    status,
    source,
    stale,
    partial: !!flight?.partial && fetching,
    isFetching: fetching,
    mode: fetching ? flight!.mode : null,
    error: failed ? failure!.error : null,
    refresh,
  };
}
