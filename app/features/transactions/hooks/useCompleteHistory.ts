import { useEffect } from 'react';
import { log } from '@/shared/lib/logger';
import { useHistoryWithMelts } from './useHistoryWithMelts';

// Most wallets fit in one read; the rest is read right after it. One size for
// every reader of the whole history, so they share one loaded store.
const COMPLETE_HISTORY_PAGE_SIZE = 500;
// The wallet home's own page: its list, and usually the whole month.
const RECENT_HISTORY_PAGE_SIZE = 100;

/**
 * History read on, page by page, until it reaches back past `since` or Coco
 * has no more.
 *
 * `coverage` is whether that range is all here. Only `complete` makes a miss,
 * a count or a total final; `failed` is a page that could not be read, and
 * `retry` asks for it again (so does reaching the end of the history list).
 */
function useHistoryBackTo(since: number, pageSize: number) {
  const result = useHistoryWithMelts(pageSize);
  const { isFetching, hasMore, loadMore, refresh, loadFailed, moreFailed, loadedBackTo } = result;

  const covered = !hasMore || (loadedBackTo !== null && loadedBackTo < since);
  const failed = !covered && (loadFailed || moreFailed);
  // Before the first page lands, the store's own read is the one in flight.
  const wantsMore = !covered && !failed && loadedBackTo !== null;
  useEffect(() => {
    if (isFetching || !wantsMore) return;
    log.info('transactions.history.load_more', { loadedBackTo });
    void loadMore();
  }, [isFetching, wantsMore, loadMore, loadedBackTo]);

  const coverage: 'complete' | 'failed' | 'loading' = covered
    ? 'complete'
    : failed
      ? 'failed'
      : 'loading';
  return { ...result, coverage, retry: loadFailed ? refresh : loadMore };
}

/**
 * The whole wallet history, for an answer the person expects to be complete:
 * every payment with someone, the legs of one transfer, a count of matches.
 * It costs a read per 500 entries, so it is not for the screen the app opens on.
 */
export function useCompleteHistory() {
  return useHistoryBackTo(-Infinity, COMPLETE_HISTORY_PAGE_SIZE);
}

/**
 * The newest page of history, read further back only when this calendar month
 * does not fit in it: the wallet home's list, and all of the month it charts.
 */
export function useMonthHistory() {
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  return useHistoryBackTo(monthStart, RECENT_HISTORY_PAGE_SIZE);
}
