import { useSettingsStore } from '@/shared/stores/global/settingsStore';
import { MOCK_SWAP_GROUPS } from '@/shared/stores/runtime/mockDataStore';
/**
 * @fileoverview Swap Transaction Detail Screen
 *
 * Displays a grouped swap run composed of multiple steps.
 * Layout follows the same pattern as Lightning send / receive / SendToken screens:
 *   1. Header with total amount + swap icon
 *   2. Leg cards
 *   3. Section with metadata (Status, Steps, Fees, Date)
 *
 * When legs are part of a middleman chain, they are grouped into a single card.
 * Failed direct legs are hidden when a successful chain covers the same route.
 * Consecutive entries on the same mint omit the redundant arrow separator.
 */

import React, { useCallback, useMemo, useState } from 'react';
import { StyleSheet } from 'react-native';
import { MeltQuoteState } from '@cashu/cashu-ts';
import { asHistoryEntry } from '@/shared/lib/cashu/syntheticHistory';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  Easing,
  LinearTransition,
} from 'react-native-reanimated';
import { View } from '@/shared/ui/primitives/View/View';
import { Text, UntranslatedText } from '@/shared/ui/primitives/Text';
import { VStack } from '@/shared/ui/primitives/View/VStack';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import { Spacer } from '@/shared/ui/primitives/View/Spacer';
import { Screen } from '@/shared/ui/composed/Screen';
import { TransactionDetailShell } from '@/features/transactions/components/detail/TransactionDetailShell';
import { HistoryLoadRetry } from '@/features/transactions/components/HistoryLoadRetry';
import { useCompleteHistory } from '@/features/transactions/hooks/useCompleteHistory';
import type { HistoryEntry, MeltHistoryEntry, MintHistoryEntry } from '@cashu/coco-core';
import { amountToNumber } from 'wallet/amount';
import { navigateToTransactionDetail } from '@/shared/lib/nav/transactionDetailRoutes';
import {
  useSwapTransactionsStore,
  type SwapGroup,
  type SwapLeg,
} from '@/shared/stores/profile/swapTransactionsStore';
import { withAlpha } from '@/shared/lib/color';
import { DetailsList } from '@/shared/ui/composed/DetailsList';
import { AmountFormatter } from '@/shared/ui/composed/AmountFormatter';
import { MintIcon } from '@/shared/ui/composed/MintIcon';
import {
  TransferEntryRow,
  TransferSeparator,
  TransferCard,
  TransferErrorBanner,
} from '@/shared/blocks/transfer';
import { formatDate } from '@/shared/lib/date';
import { formatAmount } from '@/shared/lib/currency';
import { getMintDisplayName, normalizeMintUrlKey } from '@/shared/lib/url';
import { swapGroupOutcome, type SwapGroupOutcome } from '@/shared/lib/cashu/swapGroupPhase';
import { useSwapMintInfo } from '../hooks/useSwapMintInfo';
import {
  groupAdjacentChains,
  type ChainGroup,
} from '@/features/mint/components/rebalance/groupSteps';
import { getTransactionActionDirection } from '@/features/transactions/lib/transactionPresentation';
import Icon from 'assets/icons';
import { Pressable } from '@/shared/ui/primitives/Pressable';
import { SELECTION_HAPTICS } from '@/shared/ui/primitives/Haptics';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { log, useLifecycleLogger } from '@/shared/lib/logger';

interface Props {
  groupId: string | undefined;
}

// -----------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------

/** The melt row drawn for a leg whose melt Coco history lacks (v3 melts); never counted as history. */
function standInMelt(leg: SwapLeg, group: SwapGroup): MeltHistoryEntry | undefined {
  if (!leg.meltQuoteId) return undefined;
  const id = leg.meltOperationId ?? leg.id;
  return asHistoryEntry({
    id,
    source: 'legacy',
    legacyHistoryId: id,
    operationId: id,
    createdAt: group.createdAt,
    updatedAt: group.createdAt,
    mintUrl: leg.fromMintUrl,
    unit: group.unit,
    type: 'melt' as const,
    quoteId: leg.meltQuoteId,
    // A settling leg's melt was paid; only the destination is outstanding.
    state:
      leg.localStatus === 'done' || leg.localStatus === 'settling'
        ? MeltQuoteState.PAID
        : leg.localStatus === 'paymentPending'
          ? MeltQuoteState.PENDING
          : MeltQuoteState.UNPAID,
    amount: leg.amount,
  }) as MeltHistoryEntry;
}

// -----------------------------------------------------------------------
// Helpers for building TransferEntryRow props from history entries
// -----------------------------------------------------------------------

function buildSwapEntryRowProps(
  historyEntry: MintHistoryEntry | MeltHistoryEntry,
  mintIconUrl: string | undefined,
  mintName: string
) {
  const type = getTransactionActionDirection(historyEntry.type);
  const numericAmount = amountToNumber(historyEntry.amount);
  const fiatAmount = formatAmount(
    { amount: Math.abs(numericAmount), unit: historyEntry.unit },
    { displayAs: 'usd' }
  );

  const handlePress = () => {
    navigateToTransactionDetail(historyEntry, 'swap.transaction.row');
  };

  return {
    type,
    mintIconUrl,
    mintName,
    amount: numericAmount,
    unit: historyEntry.unit,
    subtitle: historyEntry.createdAt
      ? formatDate(historyEntry.createdAt, 'short-date-time')
      : 'Unconfirmed',
    secondarySubtitle: fiatAmount,
    onPress: handlePress,
    testID: `swap-leg-${historyEntry.type}-${historyEntry.id}`,
  };
}

// -----------------------------------------------------------------------
// Sub-component: compact collapsed row for a leg group
// -----------------------------------------------------------------------

interface CollapsedLegGroupProps {
  legGroup: ChainGroup<SwapLeg>;
  mintInfoMap: Record<string, { name?: string; icon_url?: string } | null>;
}

const CollapsedLegGroup = React.memo(({ legGroup, mintInfoMap }: CollapsedLegGroupProps) => {
  const foreground = useThemeColor('foreground');

  // Source = first leg's from, Destination = last leg's to
  const firstLeg = legGroup.items[0];
  const lastLeg = legGroup.items[legGroup.items.length - 1];
  const srcUrl = firstLeg?.fromMintUrl ?? '';
  const dstUrl = lastLeg?.toMintUrl ?? '';
  const srcInfo = mintInfoMap[srcUrl];
  const dstInfo = mintInfoMap[dstUrl];
  const srcName = getMintDisplayName(srcUrl, srcInfo);
  const dstName = getMintDisplayName(dstUrl, dstInfo);

  return (
    <View style={styles.collapsedRow}>
      {/* Row 1: [mint a] → [mint b] — equal width */}
      <HStack gap={8} align="center">
        <HStack gap={8} align="center" flex={1}>
          <MintIcon iconUrl={srcInfo?.icon_url} size={28} name={srcName} />
          <UntranslatedText
            bold
            size={13}
            color={withAlpha(foreground, 0.9)}
            numberOfLines={1}
            style={{ flex: 1 }}>
            {srcName}
          </UntranslatedText>
        </HStack>
        <View style={[styles.collapsedArrow, { backgroundColor: withAlpha(foreground, 0.33) }]}>
          <Icon name="mdi:arrow-right" size={10} color="#fff" />
        </View>
        <HStack gap={8} align="center" flex={1}>
          <MintIcon iconUrl={dstInfo?.icon_url} size={28} name={dstName} />
          <UntranslatedText
            bold
            size={13}
            color={withAlpha(foreground, 0.9)}
            numberOfLines={1}
            style={{ flex: 1 }}>
            {dstName}
          </UntranslatedText>
        </HStack>
      </HStack>
    </View>
  );
});
CollapsedLegGroup.displayName = 'CollapsedLegGroup';

/** The Status line: a swap whose money may still move reads Running until it is reconciled. */
function statusLabel(outcome: SwapGroupOutcome): string {
  switch (outcome) {
    case 'inProgress':
      return 'Running';
    case 'failed':
      return 'Failed';
    case 'finished':
      return 'Complete';
    case 'cancelled':
      return 'Cancelled';
    default: {
      const exhaustive: never = outcome;
      return exhaustive;
    }
  }
}

// -----------------------------------------------------------------------
// Main screen
// -----------------------------------------------------------------------

export function SwapTransactionScreen({ groupId }: Props) {
  useLifecycleLogger('SwapTransactionScreen');
  const [foreground, muted, danger, success] = useThemeColor([
    'foreground',
    'muted',
    'danger',
    'success',
  ] as const);
  const accentColor = muted;
  const mockMode = useSettingsStore((state) => state.mockMode);
  const liveGroup = useSwapTransactionsStore((state) =>
    groupId ? state.groups[groupId] : undefined
  );
  const group = mockMode && groupId ? MOCK_SWAP_GROUPS[groupId] : liveGroup;
  const { history, coverage, retry } = useCompleteHistory();
  const [expanded, setExpanded] = useState(false);
  const chevronRotation = useSharedValue(0);

  const toggleExpanded = useCallback(() => {
    log.debug('tx.swap.toggle_expanded', { groupId });
    // Animate outside the state updater: React may run an updater twice.
    chevronRotation.set(
      withTiming(expanded ? 0 : 180, {
        duration: 280,
        easing: Easing.bezier(0.25, 0.1, 0.25, 1),
      })
    );
    setExpanded(!expanded);
  }, [chevronRotation, expanded, groupId]);

  const chevronAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${chevronRotation.get()}deg` }],
  }));

  const mintUrls = useMemo(() => {
    if (!group) return [];
    const urls = new Set<string>();
    for (const leg of group.legs) {
      urls.add(leg.fromMintUrl);
      urls.add(leg.toMintUrl);
      if (leg.chainPath) {
        for (const url of leg.chainPath) urls.add(url);
      }
    }
    return Array.from(urls);
  }, [group]);

  const mintInfoMap = useSwapMintInfo(mintUrls);

  // A quote id is unique only at one mint, for one kind of quote: with all of
  // history read, another mint's entry can carry the same one.
  const quoteEntry = useMemo(() => {
    const byQuote = new Map<string, HistoryEntry[]>();
    for (const entry of history) {
      if (entry.type !== 'mint' && entry.type !== 'melt') continue;
      const quoteId = (entry as any).quoteId as string | undefined;
      if (!quoteId) continue;
      const key = `${entry.type}:${quoteId}`;
      const entries = byQuote.get(key);
      if (entries) entries.push(entry);
      else byQuote.set(key, [entry]);
    }
    return (type: 'mint' | 'melt', quoteId: string | undefined, mintUrl: string) => {
      const entries = quoteId ? byQuote.get(`${type}:${quoteId}`) : undefined;
      if (!entries) return undefined;
      const mint = normalizeMintUrlKey(mintUrl);
      // Of a mint's own, the later entry in history, as before. A lone entry
      // is the leg's even if its mint URL was saved spelled another way.
      const own = entries.filter((entry) => normalizeMintUrlKey(entry.mintUrl) === mint);
      return own.pop() ?? (entries.length === 1 ? entries[0] : undefined);
    };
  }, [history]);

  // Group legs by chainId for visual grouping, then filter out standalone
  // legs whose route was superseded by a middleman chain.
  const legGroups = useMemo(() => {
    if (!group) return [];
    const raw = groupAdjacentChains(group.legs);

    // Collect routes covered by a chain group
    const chainRoutes = new Set<string>();
    for (const lg of raw) {
      if (!lg.chainId || !lg.chainPath || lg.chainPath.length < 3) continue;
      const src = lg.chainPath[0];
      const dst = lg.chainPath[lg.chainPath.length - 1];
      chainRoutes.add(`${src}→${dst}`);
    }

    // Remove standalone legs whose route is covered by a chain
    return raw.filter((lg) => {
      if (lg.chainId) return true;
      const leg = lg.items[0];
      if (!leg) return true;
      const routeKey = `${leg.fromMintUrl}→${leg.toMintUrl}`;
      return !chainRoutes.has(routeKey);
    });
  }, [group]);

  // ── Totals for the header and footer, and each shown leg's history, looked up once ──
  const { totalReceived, totalSent, totalFees, stepCount, resolvedGroups } = useMemo(() => {
    if (!group)
      return { totalReceived: 0, totalSent: 0, totalFees: 0, stepCount: 0, resolvedGroups: [] };

    // The header's figures. A routed swap passes through its middle mints, so
    // only what arrived at the end of the route, or left its start, counts.
    let received = 0;
    let sent = 0;
    // Every hop's in and out, for the fee.
    let minted = 0;
    let spent = 0;
    let steps = 0;
    let hasMintHistory = false;

    const resolvedGroups = legGroups.map((lg) => {
      steps += lg.items.length;
      const resolved = lg.items.map((leg) => {
        const route = leg.chainPath && leg.chainPath.length >= 3 ? leg.chainPath : null;
        const arrives = !route || leg.toMintUrl === route[route.length - 1];
        const departs = !route || leg.fromMintUrl === route[0];
        // Use actual history entry amounts where available; fall back to leg amounts
        const mintEntry = quoteEntry('mint', leg.mintQuoteId, leg.toMintUrl) as
          MintHistoryEntry | undefined;
        const meltEntry = quoteEntry('melt', leg.meltQuoteId, leg.fromMintUrl) as
          MeltHistoryEntry | undefined;

        if (mintEntry) {
          const amount = Math.abs(amountToNumber(mintEntry.amount));
          minted += amount;
          if (arrives) received += amount;
          hasMintHistory = true;
        }
        if (meltEntry) {
          const melted = Math.abs(amountToNumber(meltEntry.amount));
          if (departs) sent += melted;
          spent += melted;
        } else if (leg.amount > 0) {
          if (departs) sent += leg.amount; // fallback for synthetic melts
          // A failed leg with no sign of either side never sent anything. One
          // whose mint arrived did, even if its melt is not loaded.
          if (leg.localStatus !== 'failed' || mintEntry) spent += leg.amount;
        }
        return { leg, mintEntry, meltEntryForDisplay: meltEntry ?? standInMelt(leg, group) };
      });
      return { ...lg, resolved };
    });

    // Don't compute fees until mint history is loaded — otherwise received=0
    // makes it look like everything was lost to fees. A run that was stopped
    // with nothing still moving may never load any.
    const ready =
      hasMintHistory || (group.state === 'cancelled' && swapGroupOutcome(group) !== 'inProgress');

    return {
      totalReceived: received,
      totalSent: sent,
      totalFees: ready ? Math.max(0, spent - minted) : 0,
      stepCount: steps,
      resolvedGroups,
    };
  }, [group, legGroups, quoteEntry]);

  if (!groupId || !group) {
    log.warn('tx.swap.not_found', { groupId });
    return (
      <Screen name="SwapTransactionScreen">
        <View style={styles.center}>
          <Text color={withAlpha(foreground, 0.66)}>Swap not found.</Text>
        </View>
      </Screen>
    );
  }

  const outcome = swapGroupOutcome(group);
  log.debug('tx.swap.display', {
    groupId,
    outcome,
    legCount: legGroups.length,
    totalReceived,
    totalFees,
  });

  const unit = group.unit || 'sat';
  const headerColor = outcome === 'cancelled' || outcome === 'failed' ? danger : success;
  const fiatAmount = formatAmount(
    { amount: totalReceived || totalSent, unit },
    {
      displayAs: unit === 'usd' ? 'sats' : 'usd',
      currencyDisplay: unit === 'usd' ? 'name' : 'symbol',
    }
  );

  return (
    <TransactionDetailShell screenName="SwapTransactionScreen" footer={null}>
      <VStack gap={12}>
        {/* ── Header: amount + swap icon (matches HistoryEntryHeader pattern) ── */}
        <HStack align="center" justify="space-between" className="p-5 pb-0 pt-0">
          <VStack>
            <HStack align="center">
              <Spacer size={8} />
              <AmountFormatter
                amount={totalReceived || totalSent}
                unit={unit}
                size={28}
                weight="heavy"
                color={headerColor}
              />
            </HStack>
            <Text overpass size={18} color={withAlpha(foreground, 0.9)} bold>
              <Text overpass size={18} color={withAlpha(foreground, 0.9)} style={{ marginLeft: 8 }}>
                {fiatAmount}
              </Text>
            </Text>
          </VStack>

          {/* Swap icon — same style as TransactionIcon in HistoryEntryHeader */}
          <View className="scale-125 transform p-4">
            <Icon name="mdi:swap-horizontal" size={28} color={withAlpha(foreground, 0.9)} />
          </View>
        </HStack>

        {/* Without every page of history, a leg's rows and the fee may be
            missing below: say so, never show the gap as the answer. */}
        {coverage === 'failed' ? (
          <HistoryLoadRetry
            title="Couldn't load all of this swap"
            onRetry={() => void retry()}
            testID="swap-load-retry"
          />
        ) : null}

        {/* ── Disclosure toggle (animated chevron, like SwiftUI DisclosureGroup) ── */}
        <Pressable
          onPress={toggleExpanded}
          haptics={SELECTION_HAPTICS}
          accessibilityRole="button"
          accessibilityLabel="Transactions"
          accessibilityState={{ expanded }}
          testID="swap-legs-toggle"
          style={{ marginHorizontal: 16 }}>
          <HStack align="center" justify="space-between" style={styles.toggleHeader}>
            <UntranslatedText bold size={13} color={withAlpha(foreground, 0.66)}>
              Transactions
            </UntranslatedText>
            <Animated.View style={chevronAnimatedStyle}>
              <Icon
                name="material-symbols:keyboard-arrow-down-rounded"
                size={16}
                color={withAlpha(foreground, 0.5)}
              />
            </Animated.View>
          </HStack>
        </Pressable>

        {/* ── Leg cards: expanded or collapsed (Reanimated layout transition) ── */}
        <Animated.View layout={LinearTransition.duration(280)}>
          {expanded ? (
            resolvedGroups.map((legGroup, groupIdx) => {
              const isChain = legGroup.chainId != null;

              return (
                <View key={legGroup.id} style={{ marginHorizontal: 16 }}>
                  {groupIdx > 0 ? <View style={styles.legSpacer} /> : null}

                  <TransferCard accentColor={accentColor}>
                    {/* Render each leg in the group */}
                    {legGroup.resolved.map(({ leg, mintEntry, meltEntryForDisplay }, legIdx) => {
                      const fromInfo = mintInfoMap[leg.fromMintUrl];
                      const toInfo = mintInfoMap[leg.toMintUrl];
                      const fromName = getMintDisplayName(leg.fromMintUrl, fromInfo);
                      const toName = getMintDisplayName(leg.toMintUrl, toInfo);
                      const hasError = leg.localStatus === 'failed';

                      // Skip the separator between chained legs when the previous
                      // leg's destination is the same mint as this leg's source
                      const prevLeg = legIdx > 0 ? legGroup.items[legIdx - 1] : null;
                      const sameMintAsPrev =
                        prevLeg != null && prevLeg.toMintUrl === leg.fromMintUrl;

                      return (
                        <View key={leg.id}>
                          {/* Separator between chained legs (skip if same mint) */}
                          {isChain && legIdx > 0 && !sameMintAsPrev && (
                            <TransferSeparator failed={hasError} />
                          )}

                          {/* Melt row (send from source) */}
                          {meltEntryForDisplay ? (
                            <TransferEntryRow
                              {...buildSwapEntryRowProps(
                                meltEntryForDisplay,
                                fromInfo?.icon_url,
                                fromName
                              )}
                            />
                          ) : null}

                          {/* Colored separator between melt → mint */}
                          {meltEntryForDisplay && mintEntry ? (
                            <TransferSeparator failed={hasError} />
                          ) : null}

                          {/* Mint row (receive on destination) */}
                          {mintEntry ? (
                            <TransferEntryRow
                              {...buildSwapEntryRowProps(mintEntry, toInfo?.icon_url, toName)}
                            />
                          ) : null}

                          {/* Error banner */}
                          {hasError && leg.errorMessage ? (
                            <TransferErrorBanner message={leg.errorMessage} />
                          ) : null}
                        </View>
                      );
                    })}
                  </TransferCard>
                </View>
              );
            })
          ) : (
            /* ── Collapsed: compact summary per leg group ── */
            <View style={{ marginHorizontal: 16 }}>
              <TransferCard accentColor={accentColor}>
                {legGroups.map((legGroup, groupIdx) => (
                  <React.Fragment key={legGroup.id}>
                    {groupIdx > 0 && (
                      <View
                        style={{
                          height: StyleSheet.hairlineWidth,
                          backgroundColor: withAlpha(foreground, 0.1),
                          marginHorizontal: 16,
                        }}
                      />
                    )}
                    <CollapsedLegGroup legGroup={legGroup} mintInfoMap={mintInfoMap} />
                  </React.Fragment>
                ))}
              </TransferCard>
            </View>
          )}
        </Animated.View>

        {/* ── Section: metadata (below the cards, matching other screens) ── */}
        <DetailsList
          items={[
            {
              title: 'Status',
              value: statusLabel(outcome),
            },
            { title: 'Steps', value: String(stepCount) },
            ...(totalFees > 0
              ? [
                  {
                    title: 'Total Fees',
                    value: `${totalFees} ${unit}`,
                  },
                ]
              : []),
            {
              title: 'Date',
              value: formatDate(group.createdAt, 'short-date-time'),
            },
          ]}
        />
      </VStack>
    </TransactionDetailShell>
  );
}

const styles = StyleSheet.create({
  toggleHeader: {
    paddingVertical: 4,
    paddingHorizontal: 4,
  },
  collapsedRow: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 4,
  },
  collapsedArrow: {
    width: 16,
    height: 16,
    borderRadius: 8,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
  },
  legSpacer: {
    height: 8,
  },
  center: {
    flex: 1,
    padding: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
