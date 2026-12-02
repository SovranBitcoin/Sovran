import { useSettingsStore } from '@/shared/stores/global/settingsStore';
import { MOCK_SWAP_GROUPS } from '@/shared/stores/runtime/mockDataStore';
import React, {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Platform, StyleSheet, useWindowDimensions } from 'react-native';

import { guardedRouter as router } from '@/shared/hooks/useGuardedRouter';
import { useLatestRef } from '@/shared/hooks/useLatestRef';
import { useScreenBottomPadding, useScreenInsets } from '@/shared/hooks/useScreenInsets';

import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { withAlpha } from '@/shared/lib/color';
import { groupBy } from '@/shared/lib/groupBy';

import { HistoryEntry, SendHistoryEntry } from '@cashu/coco-core';

import Icon from 'assets/icons';
import { SwapTransactionRow } from '@/features/transactions/components/SwapTransactionRow';
import { Transaction } from '@/features/transactions/components/Transaction';
import { transactionsRouteParams } from '@/features/transactions/components/TransactionsFilterContext';
import { aiRequestDisplayAmount } from '@/features/transactions/lib/aiRequestPresentation';
import { navigateToAiRequest } from '@/shared/lib/nav/transactionDetailRoutes';
import { SectionHeading } from '@/shared/ui/composed/SectionHeading';
import { Surface } from '@/shared/ui/composed/Surface';
import { useStylePaint } from '@/shared/styles/appStyle';
import { Spinner } from '@/shared/ui/primitives/Spinner';
import { StateSwitch } from '@/shared/ui/composed/StateSwitch';
import { toViewState } from '@/shared/lib/viewState';
import { Text } from '@/shared/ui/primitives/Text';
import { Pressable } from '@/shared/ui/primitives/Pressable';
import { Spacer } from '@/shared/ui/primitives/View/Spacer';
import { VStack } from '@/shared/ui/primitives/View/VStack';
import { View } from '@/shared/ui/primitives/View/View';
import { formatDate } from '@/shared/lib/date';
import { monthItemsFromKeys, monthKeyOf, type MonthItem } from '@/features/transactions/lib/months';
import { mintHistoryEntryExpired } from '@/shared/lib/utils';
import {
  bucketTransaction,
  getCounterparty,
  getZap,
  getScanSource,
  getSwap,
  groupAiRequests,
  isAiRequestLeg,
  isCancellablePendingEcash,
  isP2PKLocked,
  matchesTransactionFilters,
  type AiRequestGroup,
  type ScanMethod,
  type TransactionDirection,
  type TransactionPaymentType,
} from 'wallet';
import { log, Log, SHOW_LOGS, timedDerive } from '@/shared/lib/logger';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { useRollbackStore } from '@/shared/stores/runtime/rollbackStore';
import { belongsToAccount } from '@/shared/lib/cashu/accountScope';
import { useIsTestnutMint } from '@/shared/stores/global/mintTestnutStore';
import {
  useSwapTransactionsStore,
  type SwapGroup,
} from '@/shared/stores/profile/swapTransactionsStore';
import { ScrollHapticsBoundary } from '@/shared/ui/primitives/Haptics';

// ---------------------------------------------------------------------------
// Timeline item: a discriminated union so transactions and swap groups can
// live in the same sorted list.
// ---------------------------------------------------------------------------

type TimelineItem =
  | { kind: 'transaction'; data: HistoryEntry }
  | { kind: 'swap'; data: SwapGroup }
  | { kind: 'ai'; data: AiRequestGroup };

function getTimelineCreatedAt(item: TimelineItem): number {
  return item.data.createdAt;
}

function getTimelineKey(item: TimelineItem): string {
  if (item.kind === 'swap') return `swap-${item.data.id}`;
  if (item.kind === 'ai') return `ai-${item.data.groupId}`;
  const entry = item.data;
  if (entry.id) return entry.id;
  // Bearer tokens MUST NOT become React keys; Math.random() destroys list
  // diffing. Derive a deterministic composite from invariant fields.
  return `${entry.type}-${entry.createdAt}-${entry.amount}`;
}

// ---------------------------------------------------------------------------

interface Account {
  unit: string;
}

interface Section {
  title: string;
  data: TimelineItem[];
  index?: string;
  /** "YYYY-MM" of the section's date — drives month jump + viewport tracking. */
  monthKey: string;
}

/** Day sections of an already newest-first list, newest day first. */
function sectionsFor(items: TimelineItem[], prefix: string): Section[] {
  const byDay = groupBy(items, (item) => formatDate(getTimelineCreatedAt(item), 'long-date'));
  return Object.keys(byDay)
    .map((title) => ({ title, createdAt: getTimelineCreatedAt(byDay[title][0]) }))
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(({ title, createdAt }) => ({
      title,
      data: byDay[title],
      index: `${prefix}-${title}`,
      monthKey: monthKeyOf(createdAt),
    }));
}

/** Imperative surface for the virtualized timeline (month pill jumps). */
export interface TransactionsHandle {
  scrollToMonth: (monthKey: string) => void;
}

const DATE_HEADER_HEIGHT = 30;

const sectionKey = (section: Section) => section.index ?? section.title;

// Days with the same number of rows are equally tall, so FlashList's per-type
// estimate of a day it has not drawn is that day's real height: scrolling up
// into days a jump passed over does not move the ones on screen.
const sectionType = (section: Section) => section.data.length;

// Reveal gate: how long the section content must hold still before the list
// is shown, and the cap after which it shows regardless (so a busy wallet
// with in-flight operations can't spin forever).
const SETTLE_DEBOUNCE_MS = 150;
const SETTLE_MAX_WAIT_MS = 700;

// FlashList v2 enables maintainVisibleContentPosition by default. On this
// list the header spacer grows after mount (native header measures late) and
// history arrives in waves (coco page + melts + annotations), so the anchor
// drifts and first paint lands scrolled below the top with the rows above it
// not yet drawn. A history timeline needs top-anchored behavior, not
// chat-style anchoring — disable it.
const MVCP_DISABLED = { disabled: true };

interface Props {
  header?: React.ReactElement | (() => React.ReactElement) | null;
  listKey?: string;
  account: Account;
  showMore: boolean;
  /**
   * Embedded mode (use with `showMore`): renders the per-person/relationship
   * list inside another screen. Hides the global "View all" link, shows all
   * date groups (no one-day cap), and skips the swap-store injection so the list
   * is driven purely by the passed `history`.
   */
  embedded?: boolean;
  history: HistoryEntry[];
  isFetching?: boolean; // Loading state for fetching transactions
  /** The history could not be read: the empty list says so, never "none found". */
  loadFailed?: boolean;
  /** Read the history again after a failure. */
  onRetry?: () => void;
  /** Older history is still to come; the virtualized list waits for it (capped). */
  hasMore?: boolean;
  // Filtering options
  filter?: TransactionDirection;
  type?: TransactionPaymentType;
  mintUrlFilter?: string;
  /** Annotation filters (default 'all'). */
  source?: 'all' | ScanMethod;
  lock?: 'all' | 'locked' | 'unlocked';
  counterparty?: 'all' | 'with';
  /** 'zaps' = only melts that paid for a nostr post. */
  zap?: 'all' | 'zaps';
  at?: 'all' | 'at';
  tab?: 'All' | 'Confirmed' | 'Pending' | 'Expired';
  hideExpired?: boolean; // If true, expired transactions will be filtered out
  /** Optional custom press handler for transactions */
  onTransactionPress?: (historyEntry: HistoryEntry) => void;
  /**
   * When true, disables automatic content inset adjustment.
   * Use when header spacing is handled externally (e.g., via ModalLayoutWrapper).
   */
  disableContentInsetAdjustment?: boolean;
  /**
   * Cancel a single pending ecash send. When provided, cancellable rows
   * become left-swipeable; the swipe-commit handler calls this with the
   * full SendHistoryEntry.
   */
  onCancelPendingEcash?: (entry: SendHistoryEntry) => void;
  /**
   * Reports the cancellable pending ecash sends in the rendered list (all
   * months — the list is one scrollable surface) so a parent screen can show
   * a "Cancel all" footer that respects the active non-month filters. Fires
   * on every filter/history change.
   */
  onVisiblePendingEcashChange?: (entries: SendHistoryEntry[]) => void;
  /**
   * Reports the months actually present in the rendered sections (newest
   * first) so a parent can render month pills that always match the list —
   * including swap-only months and post-annotation-filter gaps.
   */
  onMonthsChange?: (months: MonthItem[]) => void;
  /**
   * Reports the month of the topmost visible section as the user scrolls,
   * so a parent can highlight the month the viewport is currently on.
   */
  onVisibleMonthChange?: (monthKey: string) => void;
  /**
   * Called when the list nears its end so the parent can fetch the next
   * history page (virtualized mode only).
   */
  onEndReached?: () => void;
  /** Imperative handle for month pill jumps (virtualized mode only). */
  ref?: React.Ref<TransactionsHandle>;
}

/** A derivation slower than this is reported. */
const SLOW_DERIVE_MS = 20;

/** The entries of `history` that belong to the account and the chosen mint, in order. */
export function scopeHistory(
  history: readonly HistoryEntry[],
  scope: {
    accountUnit: string;
    isTestnutMint: (mintUrl: string) => boolean;
    mintUrlFilter: string;
  }
): HistoryEntry[] {
  const { accountUnit, isTestnutMint, mintUrlFilter } = scope;
  return history.filter(
    (entry) =>
      belongsToAccount(accountUnit, entry, isTestnutMint) &&
      (mintUrlFilter === 'all' || entry.mintUrl === mintUrlFilter)
  );
}

/** The scoped entries that render as their own row under the active filters, in order. */
export function filterScopedHistory(
  scopedHistory: readonly HistoryEntry[],
  filters: Required<
    Pick<Props, 'filter' | 'type' | 'source' | 'lock' | 'counterparty' | 'zap' | 'hideExpired'>
  > & { groupedRowsShown: boolean }
): HistoryEntry[] {
  const { filter, type, source, lock, counterparty, zap, hideExpired, groupedRowsShown } = filters;
  return scopedHistory.filter((historyEntry) => {
    // Hide legs that belong to a swap group — colada surfaces the group as a
    // single row. The swap annotation (merged onto the entry) is the signal,
    // so the app no longer reaches into the swap store's quoteId index.
    if (getSwap(historyEntry)?.groupId) return false;

    // Same reason, for the two legs of one AI request: the send and the
    // change it came back as are shown as one row — but only on the view
    // that renders one.
    if (groupedRowsShown && isAiRequestLeg(historyEntry)) return false;

    if (!matchesTransactionFilters(historyEntry, { paymentType: type, direction: filter })) {
      return false;
    }

    // Annotation-driven filters (source/transport, P2PK lock, counterparty, zap).
    if (source !== 'all' && getScanSource(historyEntry)?.method !== source) return false;
    if (lock !== 'all' && isP2PKLocked(historyEntry) !== (lock === 'locked')) return false;
    if (counterparty === 'with' && !getCounterparty(historyEntry)?.pubkey) return false;
    if (zap === 'zaps' && !getZap(historyEntry)?.eventId) return false;

    // Filter out expired transactions if hideExpired is true
    if (hideExpired) {
      const isExpired =
        historyEntry.type === 'mint' &&
        String(historyEntry.state) === 'UNPAID' &&
        mintHistoryEntryExpired(historyEntry);
      if (isExpired) return false;

      // Filter out unpaid melt quotes
      if (historyEntry.type === 'melt' && String(historyEntry.state) === 'UNPAID') {
        return false;
      }
    }

    return true;
  });
}

/** The gap between the list's cards, headings and status blocks. */
const LIST_GAP = 8;

export const Transactions = React.memo(
  ({
    header,
    listKey,
    account,
    showMore,
    embedded = false,
    history,
    isFetching = false,
    loadFailed = false,
    onRetry,
    hasMore = false,
    filter = 'all',
    type = 'all',
    mintUrlFilter = 'all',
    source = 'all',
    lock = 'all',
    counterparty = 'all',
    zap = 'all',
    tab = 'All',
    hideExpired = false,
    onTransactionPress,
    disableContentInsetAdjustment = false,
    onCancelPendingEcash,
    onVisiblePendingEcashChange,
    onMonthsChange,
    onVisibleMonthChange,
    onEndReached,
    ref,
  }: Props) => {
    const manualBottomPadding = useScreenBottomPadding();
    const { bottom } = useScreenInsets();
    const bottomPadding = Math.max(
      0,
      manualBottomPadding - (!disableContentInsetAdjustment && Platform.OS === 'ios' ? bottom : 0)
    );
    const foreground = useThemeColor('foreground');
    const { height: screenHeight } = useWindowDimensions();

    // Operation ids that are still showing the post-success collapse
    // animation. Keeping them pinned in the Pending bucket gives the
    // Transaction row time to play its height-collapse before unmount —
    // without this, the FlashList virtualizer recycles the view as soon as
    // its state flips to `rolledBack`, killing the animation mid-frame.
    const collapsing = useRollbackStore((s) => s.collapsing);

    const mockMode = useSettingsStore((state) => state.mockMode);
    const liveSwapGroups = useSwapTransactionsStore((state) => state.groups);
    const swapGroupsById = mockMode ? MOCK_SWAP_GROUPS : liveSwapGroups;

    const isTestnutMint = useIsTestnutMint();
    // A swap saves the real unit on either side of the testnut split, so its
    // mints place the group. Its row stands for its hidden legs, so it shows
    // wherever one of them would: on the account of each mint it moved money
    // through (two, once a mint is found to be a test mint after the swap),
    // and in a mint's view when that mint is one of them.
    const swapGroups = useMemo(
      () =>
        Object.values(swapGroupsById).filter((group) => {
          const inAccount = (mintUrl?: string) =>
            belongsToAccount(account.unit, { unit: group.unit, mintUrl }, isTestnutMint);
          const mints = group.legs.flatMap((leg) => [
            leg.fromMintUrl,
            leg.toMintUrl,
            ...(leg.chainPath ?? []),
          ]);
          if (mintUrlFilter !== 'all') {
            return mints.includes(mintUrlFilter) && inAccount(mintUrlFilter);
          }
          // No leg saved yet: nothing to place it by, so it goes by unit alone.
          return mints.length === 0 ? inAccount() : mints.some(inAccount);
        }),
      [swapGroupsById, account.unit, isTestnutMint, mintUrlFilter]
    );

    // Grouped rows replace their legs, so they may only do so on the view that
    // actually renders them. Under a direction/type filter — or embedded in a
    // per-person view — the group is not injected, and hiding its legs there
    // would make a real payment vanish from the list.
    const groupedRowsShown = !embedded && filter === 'all' && type === 'all';

    // Grouped from the SAME account/mint-filtered history the rows come from,
    // so a group never outlives the legs the list is showing.
    // The account and mint scope is walked once, and both the AI groups and the
    // rows below read the result.
    const scopedHistory = useMemo(
      () =>
        timedDerive(
          {
            event: 'transactions.scope.slow',
            logger: log,
            thresholdMs: SLOW_DERIVE_MS,
            params: (result) => ({ input: history.length, output: result.length }),
          },
          () => scopeHistory(history, { accountUnit: account.unit, isTestnutMint, mintUrlFilter })
        ),
      [history, account.unit, isTestnutMint, mintUrlFilter]
    );

    const aiGroups = useMemo(
      () => (groupedRowsShown ? groupAiRequests(scopedHistory) : []),
      [groupedRowsShown, scopedHistory]
    );

    const filteredHistory = useMemo(
      () =>
        timedDerive(
          {
            event: 'transactions.filter.slow',
            logger: log,
            thresholdMs: SLOW_DERIVE_MS,
            params: (result) => ({ input: history.length, output: result.length }),
          },
          () =>
            filterScopedHistory(scopedHistory, {
              filter,
              type,
              source,
              lock,
              counterparty,
              zap,
              hideExpired,
              groupedRowsShown,
            })
        ),
      [
        history.length,
        scopedHistory,
        filter,
        type,
        source,
        lock,
        counterparty,
        hideExpired,
        zap,
        groupedRowsShown,
      ]
    );

    // Build unified timeline: mix history entries + swap groups chronologically
    const timelineItems: TimelineItem[] = useMemo(() => {
      const txItems: TimelineItem[] = filteredHistory.map((entry) => ({
        kind: 'transaction' as const,
        data: entry,
      }));

      // Only include swap items when showing all filters / types. Embedded mode
      // (per-person relationship view) is driven purely by the passed history —
      // swaps are self-rebalances with no counterparty, so never inject them.
      if (!groupedRowsShown) return txItems;

      const swapItems: TimelineItem[] = swapGroups.map((group) => ({
        kind: 'swap' as const,
        data: group,
      }));
      const aiItems: TimelineItem[] = aiGroups.map((group) => ({
        kind: 'ai' as const,
        data: group,
      }));

      return [...txItems, ...swapItems, ...aiItems];
    }, [filteredHistory, swapGroups, aiGroups, groupedRowsShown]);

    const sortedTimeline = useMemo(
      () => [...timelineItems].sort((a, b) => getTimelineCreatedAt(b) - getTimelineCreatedAt(a)),
      [timelineItems]
    );

    const { pending, confirmed, expired } = useMemo(
      () =>
        groupBy(sortedTimeline, (item: TimelineItem) => {
          // Swap items are always "confirmed"
          if (item.kind === 'swap') return 'confirmed';
          // An AI request is only unsettled while a leg is still in flight;
          // a refunded one is FINISHED, not expired — its money is back.
          if (item.kind === 'ai') return item.data.state === 'pending' ? 'pending' : 'confirmed';

          const historyEntry = item.data;
          const isCollapsingGhost =
            historyEntry.type === 'send' &&
            collapsing.has((historyEntry as SendHistoryEntry).operationId);

          // Single colada classifier: handles expired mint quotes, pending
          // sends, and unredeemed (executing) receives in one place.
          return bucketTransaction(historyEntry, { isCollapsingGhost });
        }),
      [sortedTimeline, collapsing]
    );

    const sections = useMemo(() => {
      const buildSections = () => {
        // Home shows only the newest day of each bucket; embedded mode keeps every day.
        const createSections = (items: TimelineItem[], prefix: string) => {
          const all = sectionsFor(items, prefix);
          return showMore && !embedded ? all.slice(0, 1) : all;
        };

        const pendingSections = createSections(pending || [], 'pending');
        const confirmedSections = createSections(confirmed || [], 'confirmed');
        const expiredSections = createSections(expired || [], 'expired');

        return {
          pending: pendingSections,
          confirmed: confirmedSections,
          expired: expiredSections,
          all: [...pendingSections, ...confirmedSections, ...expiredSections],
        };
      };
      return timedDerive(
        {
          event: 'transactions.sections.slow',
          logger: log,
          thresholdMs: SLOW_DERIVE_MS,
          params: (result) => ({
            pending: result.pending.length,
            confirmed: result.confirmed.length,
            expired: result.expired.length,
          }),
        },
        buildSections
      );
    }, [pending, confirmed, expired, showMore, embedded]);

    const [settled, setSettled] = useState(() => history.length > 0 && !isFetching && !hasMore);

    const sectionsToDisplay = useMemo(() => {
      // Initial history fetch: coco's page hasn't landed yet, but the
      // persisted swap-group store hydrates synchronously — rendering swaps
      // alone paints an old month first, then every newer entry inserts
      // above it when the page arrives (log-confirmed: swap-only frame at
      // t+0, full 89-row frame at t+2s). Hold the list empty so the
      // isFetching spinner shows until real history is in. The same goes for
      // the pages behind the first: an older one adds pending rows above the
      // confirmed ones, confirmed rows above the expired ones, and months.
      if ((isFetching && filteredHistory.length === 0) || (hasMore && !settled)) return [];
      log.debug('transactions.sections_computed', {
        tab,
        pending: sections.pending.length,
        confirmed: sections.confirmed.length,
        expired: sections.expired.length,
        total: sections.all.length,
      });
      if (tab === 'Pending') return sections.pending;
      if (tab === 'Confirmed') return sections.confirmed;
      if (tab === 'Expired') return sections.expired;
      return sections.all;
    }, [sections, tab, isFetching, hasMore, settled, filteredHistory.length]);

    // Embedded (per-person) list groups purely by date — no pending/confirmed/
    // expired split — so each date renders once under a single date header.
    const embeddedSections = useMemo<Section[]>(
      () => (embedded ? sectionsFor(sortedTimeline, 'embedded') : []),
      [embedded, sortedTimeline]
    );

    // Cancellable subset of the visible pending bucket: ecash sends only.
    // Used by the parent screen to drive the "Cancel N pending" footer.
    const visiblePendingEcash = useMemo<SendHistoryEntry[]>(() => {
      const out: SendHistoryEntry[] = [];
      for (const item of pending || []) {
        if (item.kind === 'transaction' && isCancellablePendingEcash(item.data)) {
          out.push(item.data);
        }
      }
      return out;
    }, [pending]);

    // Only emit when the cancellable id-set actually changes — `pending`'s
    // reference churns on every history mutation, but the screen only
    // cares when a cancellable row appears or disappears.
    const lastEmittedSignatureRef = useRef<string>('');
    useEffect(() => {
      if (!onVisiblePendingEcashChange) return;
      const signature = visiblePendingEcash.map((e) => e.operationId).join('|');
      if (signature === lastEmittedSignatureRef.current) return;
      lastEmittedSignatureRef.current = signature;
      onVisiblePendingEcashChange(visiblePendingEcash);
    }, [visiblePendingEcash, onVisiblePendingEcashChange]);

    // Reveal only once all history is in and the list has settled ABOVE THE
    // FOLD. History arrives in waves (coco pages, annotation and
    // receive-supplement merges); frames shown as they land paint partial
    // content that visibly reshuffles. The FlashList stays mounted-but-
    // invisible so it measures beneath the spinner, and is revealed once the
    // HEAD of the list (first rows — what the user will actually see) has
    // held still for SETTLE_DEBOUNCE_MS, capped at SETTLE_MAX_WAIT_MS from
    // first data. If history is already loaded when this instance mounts,
    // reveal immediately.
    const hasSettleData = !(isFetching && filteredHistory.length === 0);
    const headSignature = useMemo(() => {
      const keys: string[] = [];
      for (const section of sectionsToDisplay) {
        for (const item of section.data) {
          keys.push(getTimelineKey(item));
          if (keys.length >= 12) return keys.join('|');
        }
      }
      return keys.join('|');
    }, [sectionsToDisplay]);
    useEffect(() => {
      if (settled || !hasSettleData || hasMore) return;
      const timer = setTimeout(() => setSettled(true), SETTLE_DEBOUNCE_MS);
      return () => clearTimeout(timer);
      // headSignature restarts the debounce only when the top of the list
      // changes — "settled" means the visible head held still for a window.
    }, [settled, hasSettleData, hasMore, headSignature]);
    useEffect(() => {
      if (settled || !hasSettleData) return;
      const timer = setTimeout(() => setSettled(true), SETTLE_MAX_WAIT_MS);
      return () => clearTimeout(timer);
      // No sectionsToDisplay here: this is the churn-proof upper bound.
    }, [settled, hasSettleData]);
    // The section count is the payload of the settle log, not its trigger.
    const sectionsToDisplayRef = useLatestRef(sectionsToDisplay);
    useEffect(() => {
      if (settled) {
        log.info('transactions.render.settled', { items: sectionsToDisplayRef.current.length });
      }
    }, [settled, sectionsToDisplayRef]);

    // Render-order diagnostics: the exact order the list renders, one line
    // per change. Types + dates only — no amounts, mints, or tokens.
    const lastRenderSignatureRef = useRef('');
    useEffect(() => {
      // Do not stringify every row for a log that will be dropped: release
      // builds, and dev builds with verbose logging off.
      if (!SHOW_LOGS || log.isLevelEnabled?.('info') === false) return;
      const rows: string[] = [];
      for (const section of sectionsToDisplay) {
        for (const item of section.data) {
          rows.push(
            `${item.kind === 'swap' ? 'swap' : item.kind === 'ai' ? 'ai' : item.data.type}@${new Date(
              getTimelineCreatedAt(item)
            )
              .toISOString()
              .slice(0, 10)}`
          );
        }
      }
      const signature = rows.join(',');
      if (signature === lastRenderSignatureRef.current) return;
      lastRenderSignatureRef.current = signature;
      log.info('transactions.render.order', {
        tab,
        listKey: listKey ?? null,
        sections: sectionsToDisplay.length,
        items: rows.length,
        monthsInOrder: sectionsToDisplay.map((s) => s.monthKey).join(','),
        first30: rows.slice(0, 30).join(','),
        last5: rows.slice(-5).join(','),
      });
    }, [sectionsToDisplay, tab, listKey]);

    // Months present in the rendered sections, newest first. Emitted with a
    // signature guard (same pattern as the pending-ecash report) so the parent
    // only re-renders its pills when the month set actually changes. The
    // sentinel start value guarantees the first emission fires even when the
    // list mounts empty.
    const monthItems = useMemo(
      () => monthItemsFromKeys(sectionsToDisplay.map((section) => section.monthKey)),
      [sectionsToDisplay]
    );
    const lastMonthsSignatureRef = useRef<string | null>(null);
    useEffect(() => {
      if (!onMonthsChange) return;
      const signature = monthItems.map((m) => m.key).join('|');
      if (signature === lastMonthsSignatureRef.current) return;
      lastMonthsSignatureRef.current = signature;
      onMonthsChange(monthItems);
    }, [monthItems, onMonthsChange]);

    const flashListRef = useRef<FlashListRef<Section>>(null);

    // A tapped month owns the viewport until the reader scrolls: its first
    // section goes back to the top after every layout, whatever arrived or was
    // measured, and scroll events do not report a month.
    // `away` counts the scroll events since the last one that reported `y`; it
    // is null until the phone has reported `y` once.
    const jumpRef = useRef<{
      listKey?: string;
      key: string;
      y: number;
      away: number | null;
    } | null>(null);
    // Content height that lets a month near the end reach the top.
    const [jumpRoom, setJumpRoom] = useState(0);

    const holdJump = () => {
      const list = flashListRef.current;
      const jump = jumpRef.current;
      if (!list || !jump) return;
      const layout = list.getLayout(
        sectionsToDisplay.findIndex((section) => sectionKey(section) === jump.key)
      );
      if (!layout) return;
      // The header spacer is as tall as the chrome drawn over the list, so a
      // section is just under that chrome when the offset is its own y.
      const needed = layout.y + list.getWindowSize().height;
      const natural =
        list.getFirstItemOffset() + list.getChildContainerDimensions().height + bottomPadding;
      const room = needed > natural ? needed : 0;
      // There already, and a scroll that just began must not be undone.
      if (jump.away !== null && jump.y === layout.y && jumpRoom === room) return;
      jump.y = layout.y;
      jump.away = null;
      setJumpRoom(room);
      list.scrollToOffset({ offset: jump.y, animated: false });
    };

    // Draws and measures the days around the target before the list moves;
    // `holdJump` then owns the exact offset (FlashList stops short near the end).
    const drawJump = () => {
      const list = flashListRef.current;
      const key = jumpRef.current?.key;
      const index = sectionsToDisplay.findIndex((section) => sectionKey(section) === key);
      if (list?.getLayout(index)) {
        void list.scrollToIndex({ index, viewOffset: -list.getFirstItemOffset() });
      }
      holdJump();
    };

    const scrollToMonth = (monthKey: string) => {
      const index = sectionsToDisplay.findIndex((section) => section.monthKey === monthKey);
      log.info('transactions.month.scroll', {
        monthKey,
        index,
        sections: sectionsToDisplay.length,
      });
      const key = sectionsToDisplay[index] && sectionKey(sectionsToDisplay[index]);
      const held = jumpRef.current;
      if (held?.away === 0 && held.key === key && held.listKey === listKey) return;
      jumpRef.current = key ? { listKey, key, y: 0, away: null } : null;
      setJumpRoom(0);
      drawJump();
    };
    useImperativeHandle(ref, () => ({ scrollToMonth }));

    const handleScroll = (event: { nativeEvent: { contentOffset: { y: number } } }) => {
      const { y } = event.nativeEvent.contentOffset;
      const list = flashListRef.current;
      if (!list) return;
      const jump = jumpRef.current;
      if (jump) {
        const distance = Math.abs(y - jump.y);
        if (distance < 1) jump.away = 0;
        else if (jump.away === null) {
          // Sent before the jump reached the phone. FlashList followed it, so
          // the days at the target may be gone again.
          if (distance > list.getWindowSize().height) drawJump();
        }
        // Scrolled without a drag: the status bar, VoiceOver. One event alone is
        // FlashList's short stop, which `holdJump` has already corrected.
        else if (++jump.away > 1) jumpRef.current = null;
      }
      if (jumpRef.current) return;
      const below = sectionsToDisplay.findIndex(
        (_, index) => (list.getLayout(index)?.y ?? 0) > y + DATE_HEADER_HEIGHT
      );
      const current = (below < 0 ? sectionsToDisplay.length : below) - 1;
      const monthKey = sectionsToDisplay[Math.max(0, current)]?.monthKey;
      if (monthKey) onVisibleMonthChange?.(monthKey);
    };

    const renderTimelineItem = useCallback(
      (item: TimelineItem) => {
        const key = getTimelineKey(item);
        if (item.kind === 'swap') {
          return <SwapTransactionRow key={key} group={item.data} />;
        }
        if (item.kind === 'ai') {
          const group = item.data;
          const paymentLeg = group.legs[0];
          if (!paymentLeg) return null;
          // Deliberately the ORDINARY transaction row. A grouped request is
          // still one payment; giving it its own visual language would make
          // the list harder to scan to say something the detail screen says
          // better. All the group changes is the amount and, when the money
          // came back, the cancelled treatment.
          //
          // The amount is NOT the net: a fully refunded request nets to zero,
          // and a row reading "0" claims nothing happened. It shows what was
          // sent — red, signed `-`, dimmed under the cancel glyph — because
          // that is what the wallet did, and the dimming is what says it came
          // back. `aiRequestDisplayAmount` owns that choice for both surfaces.
          return (
            <Transaction
              key={key}
              historyEntry={paymentLeg}
              amountOverride={aiRequestDisplayAmount(group)}
              returned={group.state === 'refunded'}
              onPress={() => navigateToAiRequest(group.groupId)}
            />
          );
        }
        return (
          <Transaction
            key={key}
            historyEntry={item.data}
            onPress={onTransactionPress}
            onCancel={onCancelPendingEcash}
          />
        );
      },
      [onCancelPendingEcash, onTransactionPress]
    );

    const renderSection = useCallback(
      ({ item: section }: { item: Section; index?: number }) => (
        <VStack gap={4} className="mb-4">
          <Text size={14} heavy color={withAlpha(foreground, 0.33)} style={styles.dateHeader}>
            {section.title}
          </Text>
          <Surface>{section.data.map(renderTimelineItem)}</Surface>
        </VStack>
      ),
      [foreground, renderTimelineItem]
    );

    const resolvedHeader = useMemo(
      () => <View>{typeof header === 'function' ? header() : header}</View>,
      [header]
    );

    const emptyComponent = useMemo(
      () => (
        // While the first page is in flight the list is empty, so this renders
        // in place of the rows. Match the feed's loading affordance (a centered
        // spinner) instead of flashing the "No transactions found" card, which
        // reads as "you have none" when we simply haven't loaded yet.
        <StateSwitch
          state={toViewState<never[]>({ data: isFetching ? undefined : [], isLoading: isFetching })}
          wave="none"
          exit="none"
          renderLoading={() => <Spinner size={22} style={{ alignSelf: 'center', marginTop: 48 }} />}
          renderEmpty={() => (
            <View className="pt-8">
              {loadFailed ? (
                <Pressable
                  onPress={onRetry}
                  accessibilityRole="button"
                  testID="transactions-load-retry">
                  <EmptyStateCard
                    icon="mdi:cloud-off-outline"
                    title="Couldn't load your transactions"
                    subtitle="Tap to try again"
                  />
                </Pressable>
              ) : (
                <EmptyStateCard
                  title="No transactions found"
                  subtitle="Try adjusting your filters or check back later"
                />
              )}
            </View>
          )}
          renderData={() => null}
        />
      ),
      [isFetching, loadFailed, onRetry]
    );

    if (embedded) {
      // Non-virtualized, date-grouped list for embedding inside a detail
      // screen's ScrollView (one date header per date, no status containers).
      return (
        <View className="w-full">
          {/* The date is the card's own heading, inside it: floating above the
              card it read as belonging to whatever sat over it on the page. */}
          {embeddedSections.map((section) => (
            <View key={section.index ?? section.title} className="mb-2">
              <Surface>
                <SectionHeading tone="caption" label={section.title} />
                {section.data.map(renderTimelineItem)}
              </Surface>
            </View>
          ))}
        </View>
      );
    }

    if (showMore) {
      if (isFetching) {
        return (
          <View
            className="flex items-center"
            style={{
              minHeight: screenHeight / 2,
            }}>
            <Spacer size={24} />
            <Spinner size={32} color={withAlpha(foreground, 0.33)} />
            <Text heavy size={16} style={{ color: withAlpha(foreground, 0.66) }}>
              Loading Transactions...
            </Text>
            <Text color={withAlpha(foreground, 0.4)} size={16}>
              Please wait while we fetch your history
            </Text>
          </View>
        );
      }

      if (timelineItems.length === 0) {
        return <EmptyStateCard title="No History" subtitle="Your history will show up here" />;
      }

      // The home is two clearly named blocks: what is still in flight, then
      // what has settled. Each card says which it is and, quietly beneath it,
      // the day. Expired requests are neither, so they are not on the home at
      // all; the history page lists them.
      const renderStatus = (label: string, sects: Section[]) =>
        sects.map((section) => (
          <Surface key={section.index ?? section.title}>
            <SectionHeading tone="status" label={label} detail={section.title} />
            {section.data.map(renderTimelineItem)}
          </Surface>
        ));

      return (
        <View className="w-full">
          {/* One tight step (8) between cards, as the list had before the
              style tokens: at 24 and 12 it read as separate pages. */}
          <VStack gap={LIST_GAP}>
            {renderStatus('Pending', sections.pending)}
            {renderStatus('Confirmed', sections.confirmed)}
            {sections.confirmed.length > 0 ? (
              <Pressable
                onPress={() =>
                  router.navigate({
                    pathname: '/transactions',
                    params: transactionsRouteParams({
                      currency: account.unit,
                      status: 'Confirmed',
                    }),
                  })
                }
                testID="transactions-view-all"
                accessibilityRole="link"
                accessibilityLabel="View all transactions">
                <ViewAllButton count={filteredHistory.length} />
              </Pressable>
            ) : null}
          </VStack>
        </View>
      );
    }

    return (
      <Log name="Transactions">
        <View style={styles.listContainer}>
          <View
            style={[styles.listContainer, !settled && styles.listHidden]}
            pointerEvents={settled ? 'auto' : 'none'}>
            <ScrollHapticsBoundary>
              <FlashList
                key={listKey}
                ref={flashListRef}
                style={{ flex: 1 }}
                // Android: this timeline renders inside the transactions form-sheet;
                // opt into nested scrolling so dragging it down scrolls the list
                // instead of dismissing the sheet. No-op when not sheet-nested.
                nestedScrollEnabled
                data={sectionsToDisplay}
                keyExtractor={sectionKey}
                getItemType={sectionType}
                // FlashList v2 measures section heights synchronously, so there is no
                // estimate to supply. A collapsing transaction row animates its own
                // height (Transaction.tsx, an explicit timing on the height prop);
                // the sections below reflow as FlashList re-measures (the legend-only
                // `itemLayoutAnimation` that animated sibling reflow has no v2
                // equivalent, so that reflow is now immediate).
                drawDistance={400}
                maintainVisibleContentPosition={MVCP_DISABLED}
                onEndReached={onEndReached}
                // One full viewport of lookahead: with small history pages the
                // next fetch must start before the user reaches the end, or
                // fast scrolling hits a visible wait.
                onEndReachedThreshold={1}
                contentInsetAdjustmentBehavior={
                  disableContentInsetAdjustment ? 'never' : 'automatic'
                }
                ListHeaderComponent={resolvedHeader}
                ListEmptyComponent={emptyComponent}
                onScroll={handleScroll}
                scrollEventThrottle={16}
                onScrollBeginDrag={() => {
                  jumpRef.current = null;
                }}
                onCommitLayoutEffect={holdJump}
                renderItem={renderSection}
                contentContainerStyle={{
                  paddingHorizontal: 16,
                  paddingBottom: bottomPadding,
                  minHeight: jumpRoom,
                }}
              />
            </ScrollHapticsBoundary>
          </View>
          {!settled && (
            <View style={styles.settleOverlay} pointerEvents="none">
              <Spinner size={22} />
            </View>
          )}
        </View>
      </Log>
    );
  }
);

Transactions.displayName = 'Transactions';

/** A full-width secondary button in the style's control paint. */
function ViewAllButton({ count }: { count: number }) {
  const paint = useStylePaint();
  const { control } = paint.style.size;
  return (
    <View
      style={[
        styles.viewAll,
        paint.secondary.container,
        { height: control, borderRadius: Math.min(paint.style.radius.control, control / 2) },
      ]}>
      <Text medium size={15} family={paint.style.type.family} color={paint.secondary.content}>
        View all ({count})
      </Text>
    </View>
  );
}

function EmptyStateCard({
  title,
  subtitle,
  icon = 'fluent:clock-12-filled',
}: {
  title: string;
  subtitle: string;
  icon?: string;
}) {
  const paint = useStylePaint();
  // On a bare surface the group above already supplies the breathing room.
  const paddingVertical = paint.cardIsBare ? paint.style.space.item : paint.style.space.section;
  return (
    <Surface>
      <View style={[styles.emptyState, { gap: paint.style.space.related, paddingVertical }]}>
        <Icon name={icon} size={28} color={paint.text.tertiary} />
        <Text semibold size={16} color={paint.text.primary} style={styles.centered}>
          {title}
        </Text>
        <Text size={14} color={paint.text.secondary} style={styles.centered}>
          {subtitle}
        </Text>
      </View>
    </Surface>
  );
}

const styles = StyleSheet.create({
  listContainer: {
    flex: 1,
  },
  // Kept mounted so FlashList measures and settles beneath the spinner.
  listHidden: {
    opacity: 0,
  },
  settleOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dateHeader: {
    height: DATE_HEADER_HEIGHT,
  },
  viewAll: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  centered: {
    textAlign: 'center',
  },
  emptyState: {
    alignItems: 'center',
    paddingHorizontal: 24,
  },
});
