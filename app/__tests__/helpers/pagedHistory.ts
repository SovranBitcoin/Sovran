/**
 * A stand-in for `useHistoryWithMelts` that pages like the real read model:
 * each page size keeps its own window, the first page is there at once, and
 * `loadMore` brings the next page. A screen that never asks for more sees
 * only the newest page.
 *
 *   jest.mock('@/features/transactions/hooks/useHistoryWithMelts', () =>
 *     jest.requireActual('./helpers/pagedHistory').pagedHistoryModule);
 *   import { setPagedHistory } from './helpers/pagedHistory';
 *   setPagedHistory(entries); // before each render
 */
import { useSyncExternalStore } from 'react';
import type { HistoryEntry } from '@cashu/coco-core';

interface Snapshot {
  history: HistoryEntry[];
  hasMore: boolean;
  isFetching: boolean;
  loadFailed: boolean;
  moreFailed: boolean;
  loadedBackTo: number | null;
  loadMore: () => Promise<void>;
  refresh: () => Promise<void>;
}
interface Window {
  snapshot: Snapshot;
  listeners: Set<() => void>;
}

let source: readonly HistoryEntry[] = [];
let held = false;
let failNext = false;
const windows = new Map<number, Window>();

/**
 * Replace the wallet's history, newest first, and forget every loaded page,
 * as a switch to another wallet does: mounted readers start over on page one.
 * `held` keeps the first page in flight: nothing yet, more to come.
 */
export function setPagedHistory(
  entries: readonly HistoryEntry[],
  options: { held?: boolean } = {}
): void {
  source = entries;
  held = options.held ?? false;
  failNext = false;
  const retired = [...windows.values()];
  windows.clear();
  for (const window of retired) for (const listener of window.listeners) listener();
}

/** The next page asked for cannot be read; the one after that can. */
export function failNextPage(): void {
  failNext = true;
}

/** How many entries each page size has loaded: what a screen made Coco read. */
export function loadedCounts(): Record<number, number> {
  return Object.fromEntries(
    [...windows].map(([size, window]) => [size, window.snapshot.history.length])
  );
}

function windowFor(pageSize: number): Window {
  const existing = windows.get(pageSize);
  if (existing) return existing;
  const window: Window = { snapshot: undefined as never, listeners: new Set() };
  // One loadMore per window, as the read model keeps one per store.
  let loaded = held ? 0 : pageSize;
  let moreFailed = false;
  const loadMore = async () => {
    if (held) return;
    moreFailed = failNext;
    failNext = false;
    if (!moreFailed) loaded = Math.min(source.length, loaded + pageSize);
    window.snapshot = show();
    for (const listener of window.listeners) listener();
  };
  const refresh = async () => {};
  const show = (): Snapshot => ({
    history: source.slice(0, loaded),
    hasMore: held || loaded < source.length,
    isFetching: held,
    loadFailed: false,
    moreFailed,
    loadedBackTo: source.slice(0, loaded).at(-1)?.createdAt ?? null,
    loadMore,
    refresh,
  });
  window.snapshot = show();
  windows.set(pageSize, window);
  return window;
}

function useHistoryWithMelts(pageSize = 100): Snapshot {
  const window = windowFor(pageSize);
  return useSyncExternalStore(
    (listener) => {
      window.listeners.add(listener);
      return () => void window.listeners.delete(listener);
    },
    () => windowFor(pageSize).snapshot
  );
}

export const pagedHistoryModule = { useHistoryWithMelts };
