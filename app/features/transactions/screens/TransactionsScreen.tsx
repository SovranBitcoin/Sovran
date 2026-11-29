import { E2EAccessibilityProbe } from '@/shared/lib/e2e/E2EAccessibilityProbe';
/**
 * @fileoverview Shared Transactions screen component
 *
 * This module provides the core UI and logic for the transactions list.
 * It is used by both standalone and flow-based route wrappers.
 *
 * Features:
 * - Native Stack header handles title and buttons
 * - Sticky month selector with blur/gradient below header (via Screen)
 * - One virtualized transaction list across all months: month pills jump the
 *   list to the first section of that month, and manual scrolling moves the
 *   pill highlight to the month currently at the top of the viewport.
 * - Filter support via external props (from filter flow)
 * - Inline pending-ecash sweep: when tab=Pending and the visible bucket has
 *   cancellable ecash sends, surfaces a "Cancel N pending" footer that
 *   reclaims every visible row, plus per-row swipe-to-cancel.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { View } from '@/shared/ui/primitives/View/View';
import {
  Transactions,
  type TransactionsHandle,
} from '@/features/transactions/components/Transactions';
import { MonthSelector } from '@/features/transactions/components/MonthSelector';
import type { MonthItem } from '@/features/transactions/lib/months';
import { HistoryEntry, SendHistoryEntry } from '@cashu/coco-core';
import { useHistoryWithMelts } from '@/features/transactions/hooks/useHistoryWithMelts';
import { Screen } from '@/shared/ui/composed/Screen';
import { BottomButtons } from '@/shared/ui/composed/BottomButtons';
import { ButtonHandler } from '@/shared/ui/composed/ButtonHandler';
import { paramPopup, staticPopup } from '@/shared/lib/popup';
import { log, useLifecycleLogger, mintUrlLogFields } from '@/shared/lib/logger';
import { useManager } from '@cashu/coco-react';
import { attemptRollback } from '@/shared/lib/cashu/utils';
import { useRollbackStore } from '@/shared/stores/runtime/rollbackStore';
import { useOfflineStatus } from '@/runtime/connectivity';
import { belongsToAccount } from '@/shared/lib/cashu/accountScope';
import { useIsTestnutMint } from '@/shared/stores/global/mintTestnutStore';
import { cancellableSendsNow, matchesTransactionFilters } from 'wallet';
import { pendingSweepOf } from '../lib/pendingSweep';
import type { TransactionFilters } from '../components/TransactionsFilterContext';

const MONTH_SELECTOR_HEIGHT = 48;

// Most wallets fit in one read. The rest is read right after it, so every month
// is offered and the list stops changing before anyone can tap a date.
const HISTORY_PAGE_SIZE = 500;

interface TransactionsScreenProps {
  /** The filters chosen in the filter flow; `status` picks the tab. */
  filters: TransactionFilters;
  /** Called when a transaction is tapped - used for flow-aware navigation */
  onTransactionPress?: (historyEntry: HistoryEntry) => void;
}

export function TransactionsScreen({ filters, onTransactionPress }: TransactionsScreenProps) {
  useLifecycleLogger('TransactionsScreen');
  const manager = useManager();
  const { isOffline } = useOfflineStatus();

  const { currency: selectedCurrency, paymentType, direction, status: tab, mintUrl } = filters;
  const isTestnutMint = useIsTestnutMint();

  /** The month tapped, or the one the reader scrolled to. Not a filter. */
  const [selectedMonth, setSelectedMonth] = useState<string | null>(null);

  const [totalHeaderHeight, setTotalHeaderHeight] = useState(0);
  const transactionsRef = useRef<TransactionsHandle>(null);

  const [visiblePendingEcash, setVisiblePendingEcash] = useState<SendHistoryEntry[]>([]);
  const [isSweeping, setIsSweeping] = useState(false);

  const reclaimOne = async (operationId: string): Promise<boolean> => {
    const { start, succeed, fail } = useRollbackStore.getState();
    start(operationId);
    const ok = await attemptRollback(manager, operationId);
    if (ok) succeed(operationId);
    else fail(operationId);
    return ok;
  };

  const handleCancelOne = async (entry: SendHistoryEntry) => {
    if (useRollbackStore.getState().inFlight.has(entry.operationId)) return;
    if (cancellableSendsNow([entry], isOffline).length === 0) {
      staticPopup('cancel-transaction-offline');
      return;
    }
    log.info('transactions.pending.cancel.one', {
      operationId: entry.operationId,
      ...mintUrlLogFields(entry.mintUrl),
    });
    await reclaimOne(entry.operationId);
  };

  // What "cancel all" will take back right now, and what its button says.
  const sweep = pendingSweepOf(visiblePendingEcash, isOffline, selectedCurrency);

  const handleSweepVisible = async () => {
    if (isSweeping || !sweep) return;
    const { targets } = sweep;
    log.info('transactions.pending.sweep.visible.start', { count: targets.length });
    setIsSweeping(true);

    let success = 0;
    let failed = 0;
    for (const tx of targets) {
      const ok = await reclaimOne(tx.operationId);
      if (ok) success++;
      else failed++;
    }

    setIsSweeping(false);
    log.info('transactions.pending.sweep.visible.complete', { success, failed });

    if (failed === 0) {
      paramPopup('rollback-success', { count: success });
    } else {
      paramPopup('rollback-partial', { success, failed, total: targets.length });
    }
  };

  const { history, isFetching, loadMore, hasMore } = useHistoryWithMelts(HISTORY_PAGE_SIZE);

  // Read on until it is all here. A page that brought nothing (a failed read)
  // is not asked for again from here; reaching the end of the list retries it.
  const requestedAtRef = useRef(0);
  useEffect(() => {
    if (isFetching || !hasMore || history.length <= requestedAtRef.current) return;
    requestedAtRef.current = history.length;
    log.info('transactions.history.load_more', { loaded: history.length });
    void loadMore();
  }, [isFetching, hasMore, loadMore, history.length]);

  // No month in the key: the active month changes as the user scrolls, and a
  // remount on every month change would reset the scroll position it tracks.
  const listKey = `${paymentType}-${direction}-${tab}-${selectedCurrency}-${mintUrl}`;

  const filteredByTypeHistory = history.filter((historyEntry) => {
    if (!belongsToAccount(selectedCurrency, historyEntry, isTestnutMint)) return false;
    if (!matchesTransactionFilters(historyEntry, { paymentType, direction })) return false;
    return true;
  });

  const parsedAccount = { unit: selectedCurrency };

  // The list is the single source of truth for months: it reports the months
  // actually present in its rendered sections (including swap-only months and
  // annotation-filter gaps), so the pills always match what is scrollable.
  const [months, setMonths] = useState<MonthItem[]>([]);

  // Keep the pill highlight valid: default to the newest month on first
  // paint, and re-home it when a filter change drops the current month.
  useEffect(() => {
    if (months.length === 0) return;
    if (!selectedMonth || !months.some((m) => m.key === selectedMonth)) {
      setSelectedMonth(months[0].key);
    }
  }, [months, selectedMonth]);

  const handlePillSelect = (key: string) => {
    setSelectedMonth(key);
    transactionsRef.current?.scrollToMonth(key);
  };

  // A filter/tab change remounts the FlashList (new `listKey`) at the top;
  // jump back to the already-selected month so the viewport lands where the
  // pill says it is, before the new list is drawn.
  const lastListKeyRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (lastListKeyRef.current === listKey) return;
    lastListKeyRef.current = listKey;
    if (selectedMonth) transactionsRef.current?.scrollToMonth(selectedMonth);
  }, [listKey, selectedMonth]);

  const monthSelectorContent = (
    <MonthSelector months={months} selectedMonth={selectedMonth} onMonthChange={handlePillSelect} />
  );

  // Reserves the full header height; the wrapper derives it from a frame-0-stable
  // value on iOS, so this spacer no longer reflows on a late header settle.
  const listHeader = <View style={{ height: totalHeaderHeight }} />;

  // Footer: cancel-all button. Only on the Pending tab — surfacing a sweep
  // action while the user browses 'All' (mostly historical) mixes intents.
  // Since the list spans all months, the sweep covers every cancellable
  // pending send in the list, not just the month currently on screen; the
  // button label carries the exact count and amount.
  const sweepFooter =
    tab === 'Pending' && sweep ? (
      <BottomButtons>
        <ButtonHandler
          buttons={[
            {
              text: isSweeping ? 'Cancelling...' : sweep.label,
              accessibilityLabel: sweep.accessibilityLabel,
              variant: 'primary',
              icon: 'mdi:broom',
              loading: isSweeping,
              disabled: isSweeping,
              testID: 'transactions-cancel-visible-pending',
              onPress: handleSweepVisible,
            },
          ]}
        />
      </BottomButtons>
    ) : undefined;

  return (
    <Screen
      name="TransactionsScreen"
      headerGradient
      headerAppearance="gradient-tabs"
      stickyContent={monthSelectorContent}
      stickyContentHeight={MONTH_SELECTOR_HEIGHT}
      scroll="custom"
      footer={sweepFooter}
      onHeaderHeightChange={setTotalHeaderHeight}>
      <E2EAccessibilityProbe
        testID="screen-transactions"
        accessibilityLabel="Transaction history"
      />
      <Transactions
        ref={transactionsRef}
        listKey={listKey}
        account={{ ...parsedAccount, unit: selectedCurrency }}
        showMore={false}
        history={filteredByTypeHistory}
        isFetching={isFetching}
        hasMore={hasMore}
        filter={direction}
        type={paymentType}
        mintUrlFilter={mintUrl}
        source={filters.source}
        lock={filters.lock}
        counterparty={filters.counterparty}
        zap={filters.zap}
        at="all"
        tab={tab}
        onTransactionPress={onTransactionPress}
        onCancelPendingEcash={handleCancelOne}
        onVisiblePendingEcashChange={setVisiblePendingEcash}
        onMonthsChange={setMonths}
        onVisibleMonthChange={setSelectedMonth}
        onEndReached={hasMore ? loadMore : undefined}
        header={listHeader}
        disableContentInsetAdjustment
      />
    </Screen>
  );
}
