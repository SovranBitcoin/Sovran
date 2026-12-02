import React, { useCallback, useEffect } from 'react';
import type { AccessibilityActionEvent, LayoutChangeEvent } from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import { HistoryEntry, SendHistoryEntry } from '@cashu/coco-core';
import { withAlpha } from '@/shared/lib/color';

import Icon from 'assets/icons';
import { SwipeableRow } from '@/features/transactions/components/SwipeableRow';
import TransactionIcon from '@/features/transactions/components/TransactionIcon';
import { AmountFormatter } from '@/shared/ui/composed/AmountFormatter';
import { amountToNumber } from 'wallet/amount';
import { isCancellablePendingEcash, isP2PKLocked, isSendTokenCancelled } from 'wallet';
import {
  COLLAPSE_DURATION_MS,
  useIsCollapsing,
  useIsReclaiming,
} from '@/shared/stores/runtime/rollbackStore';
import { UntranslatedText } from '@/shared/ui/primitives/Text';
import { Pressable } from '@/shared/ui/primitives/Pressable';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import { VStack } from '@/shared/ui/primitives/View/VStack';
import { View } from '@/shared/ui/primitives/View/View';
import { formatAmount } from '@/shared/lib/currency';
import { formatDate } from '@/shared/lib/date';
import { isOutgoingTransaction } from '@/shared/lib/utils';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { getOnchainMintAddress } from '@/shared/lib/cashu/onchainMint';
import { navigateToTransactionDetail } from '@/shared/lib/nav/transactionDetailRoutes';
import { log, Log } from '@/shared/lib/logger';
import { useColadaTransactionAnnotation } from 'wallet/react';
import type { DistributionSource, ScanMethod } from 'wallet';
import { getTransactionRowLabel } from '../lib/transactionPresentation';

/**
 * Unified source for the row badge. Combines inbound (scan source) and
 * outbound (distribution) sources into one type so the icon switch and label
 * maps cover every value in one place.
 */
type TransactionSource = ScanMethod | DistributionSource;

/**
 * Icon name for each source value. Every value here MUST be present in the
 * registry at `assets/icons/index.tsx` — adding a brand-new icon also
 * requires running `node scripts/regenerate-icons.js` to refresh
 * `assets/icons/generated.json`. The values below are all icons that were already in
 * the registry, so no regeneration is needed.
 *
 * Adding a new source means: extend the union types in `scanHistoryStore.ts`
 * / `transactionDistributionStore.ts`, add an entry here, and add a label in
 * `getSourceLabel` in `Colada.tsx` — three touchpoints, all close
 * together.
 */
const SOURCE_ICONS: Record<TransactionSource, string> = {
  // Inbound (scan history)
  qr: 'stash:qr-code',
  nfc: 'lucide:nfc',
  paste: 'lucide:clipboard-paste',
  deeplink: 'lucide:link',
  ble: 'mdi:bluetooth',
  // Outbound (transaction distribution)
  copy: 'lets-icons:copy',
  share: 'ri:share-fill',
  airdrop: 'feather:wifi',
  displayed: 'stash:qr-code',
};

/**
 * Hook to get the source badge value for a transaction. Chains the scan
 * history store (inbound: qr/nfc/paste/deeplink) and the transaction
 * distribution store (outbound: copy/share/airdrop/displayed). Subscribes
 * to both so the row re-renders when either is linked or updated.
 *
 * The distribution store uses different keys per entry type:
 *  - mint entries: keyed by `quoteId` (deterministic, comes from the
 *    lightning quote, identical no matter which code path resolved it).
 *  - other types: keyed by historyEntry.id (no current writers, but
 *    available if outbound distribution is added for other flows later).
 *
 * Inbound takes precedence — if a transaction has both an inbound scan
 * and an outbound distribution (shouldn't happen in practice), the scan
 * is the more specific signal.
 */
const useTransactionSource = (historyEntry: HistoryEntry): TransactionSource | null => {
  // Pass the full entry so colada resolves the scan (id:) and distribution
  // (quote:) annotations across the entry's candidate keys.
  const annotation = useColadaTransactionAnnotation(historyEntry);
  return annotation.scan?.method ?? annotation.distribution?.source ?? null;
};

/** Returns BIP321 option kinds for a transaction, or null if not BIP321. */
const useBip321Options = (transactionId: string): string[] | null => {
  const annotation = useColadaTransactionAnnotation({ id: transactionId });
  const scan = annotation.scan;
  if (scan?.container !== 'bip321' || !scan.optionKinds?.length) return null;
  return scan.optionKinds;
};

/**
 * Row-UI state for the Transaction component. Renamed from `useHistoryEntry`
 * to avoid colliding with the canonical `useHistoryEntry` exported from
 * `features/transactions/hooks/useHistoryEntry.ts` (different semantics:
 * that one parses route params and subscribes to Colada's bus; this
 * one bundles row-display state + the navigate handler).
 */
const useTransactionRow = (historyEntry: HistoryEntry, amountOverride?: number) => {
  const isSend = isOutgoingTransaction(historyEntry);
  const isReceive = !isSend;

  const isRolledBack = historyEntry.type === 'send' && isSendTokenCancelled(historyEntry);

  const fiatAmount = formatAmount(
    {
      amount: Math.abs(amountOverride ?? amountToNumber(historyEntry.amount)),
      unit: historyEntry.unit,
    },
    { displayAs: 'usd' }
  );

  const handlePress = useCallback((): void => {
    log.debug('transaction.press', { type: historyEntry.type, id: historyEntry.id });
    navigateToTransactionDetail(historyEntry, 'transaction.row');
  }, [historyEntry]);

  return {
    isSend,
    isReceive,
    isRolledBack,
    fiatAmount,
    handlePress,
    displayLabel: getTransactionRowLabel(historyEntry),
  };
};

interface TransactionProps {
  historyEntry: HistoryEntry;
  /** Optional custom press handler - if provided, overrides default navigation */
  onPress?: (historyEntry: HistoryEntry) => void;
  /**
   * The money came back. A settled send that was refunded in full reads the
   * same as a cancelled one — dimmed, with the cancel glyph — because to the
   * person holding the wallet the outcome is identical: they have their sats.
   * The difference (a refund happened; a rollback did not) belongs on the
   * detail screen, not in a list the eye is scanning for direction.
   */
  returned?: boolean;
  /**
   * Show this instead of the entry's own amount. Used by a grouped request,
   * whose real cost is the payment minus the change and therefore lives on no
   * single leg.
   */
  amountOverride?: number;
  /**
   * Optional swipe-to-cancel handler. When provided AND the entry is a
   * cancellable pending ecash send, the row reveals a red Cancel track on
   * left-swipe and calls this on commit. Otherwise the row is a plain tap
   * target.
   */
  onCancel?: (historyEntry: SendHistoryEntry) => void;
}

const CANCEL_PENDING_SEND_ACTION = 'cancelPendingSend';
const CANCEL_PENDING_SEND_ACTIONS = [
  { name: CANCEL_PENDING_SEND_ACTION, label: 'Cancel pending send' },
];

/**
 * Post-success collapse: an explicit height animation, NOT a `layout`
 * transition. `height` is a layout prop, so Reanimated commits each frame
 * through Yoga and the rows below reflow in step, with no per-frame JS
 * render. The row's open height is captured from its own onLayout while
 * it is still open; the timing curve then shrinks it to zero.
 *
 * A per-row `layout={LinearTransition}` used to do this, and it also
 * animated every sibling whenever history changed. That is the trigger
 * for reanimated#10471 on Fabric: a row inserted or reordered while a
 * transition is in flight is parked at a neighbour's frame (rows drawn
 * on top of each other) or vanishes, and stays that way. The fix
 * (reanimated#10537) ships in 4.7, which needs React Native 0.86 — so
 * no row here may carry a layout transition until that upgrade lands.
 *
 * Only a send can collapse, so only a send row mounts this.
 */
function CollapseFrame({
  isCollapsing,
  children,
}: {
  isCollapsing: boolean;
  children: React.ReactNode;
}) {
  const collapse = useSharedValue(0);
  const openHeight = useSharedValue(0);
  useEffect(() => {
    if (!isCollapsing) return;
    collapse.set(withTiming(1, { duration: COLLAPSE_DURATION_MS, easing: Easing.linear }));
  }, [isCollapsing, collapse]);
  const handleLayout = (event: LayoutChangeEvent) => {
    // Once the collapse starts, onLayout reports the shrinking height —
    // the target must stay the height the row had while open.
    if (collapse.get() !== 0) return;
    openHeight.set(event.nativeEvent.layout.height);
  };
  const collapseStyle = useAnimatedStyle(() => {
    const progress = collapse.get();
    if (progress === 0) return { opacity: 1 };
    return { height: openHeight.get() * (1 - progress), opacity: 1 - progress };
  });
  return (
    <Animated.View className="overflow-hidden" style={collapseStyle} onLayout={handleLayout}>
      {children}
    </Animated.View>
  );
}

export const Transaction = React.memo((props: TransactionProps) => {
  const { historyEntry, onPress, onCancel, returned = false, amountOverride } = props;
  const [foreground, danger, success] = useThemeColor(['foreground', 'danger', 'success'] as const);

  const {
    isSend,
    isReceive,
    isRolledBack,
    fiatAmount,
    handlePress: defaultHandlePress,
    displayLabel,
  } = useTransactionRow(historyEntry, amountOverride);

  const handlePress = onPress ? () => onPress(historyEntry) : defaultHandlePress;

  // Get the source badge (inbound scan or outbound distribution) and BIP321
  // options — subscribes to both stores for reactivity.
  const transactionSource = useTransactionSource(historyEntry);
  const bip321Options = useBip321Options(historyEntry.id);
  const onchainAddress = getOnchainMintAddress(historyEntry);

  // testID encodes both type and unique id so log-doctor `phone test`
  // can target a row by prefix (`transaction-mint-`, `transaction-send-`,
  // …) without hardcoding session-variable data, AND lets you reference
  // a specific quote/transaction by full id when needed.
  const testID = `transaction-${historyEntry.type}-${historyEntry.id}`;

  // operationId only exists on SendHistoryEntry; empty string is a safe
  // fallback for the rollback-store hooks (`Set.has('')` returns false).
  const sendOperationId =
    historyEntry.type === 'send' ? (historyEntry as SendHistoryEntry).operationId : '';
  const cancellable = isCancellablePendingEcash(historyEntry);
  // Reads the annotation first and the token's proofs after, so a row still
  // shows the lock once the token itself is gone.
  const locked = isP2PKLocked(historyEntry);
  const isReclaiming = useIsReclaiming(sendOperationId);
  const isCollapsing = useIsCollapsing(sendOperationId);
  const swipeable = !!onCancel && cancellable;

  // A refund and a rollback leave the wallet in the same place, so they read
  // the same here.
  const settledWithoutSpending = isRolledBack || returned;

  // Swipe-to-cancel has no screen-reader equivalent, so the same commit is
  // offered as a custom accessibility action while the swipe is enabled.
  const cancelActionEnabled = swipeable && !isReclaiming && !isCollapsing;
  const handleAccessibilityAction = (event: AccessibilityActionEvent) => {
    if (event.nativeEvent.actionName === CANCEL_PENDING_SEND_ACTION && cancellable && onCancel) {
      onCancel(historyEntry);
    }
  };

  const row = (
    <Pressable
      key={historyEntry?.id}
      testID={testID}
      className="flex-row items-center justify-between px-4 py-5"
      style={settledWithoutSpending ? { opacity: 0.33 } : undefined}
      onPress={handlePress}
      accessibilityActions={cancelActionEnabled ? CANCEL_PENDING_SEND_ACTIONS : undefined}
      onAccessibilityAction={cancelActionEnabled ? handleAccessibilityAction : undefined}>
      <HStack gap={12} flex={1}>
        <TransactionIcon
          historyEntry={historyEntry}
          isLoading={isReclaiming}
          cancelled={settledWithoutSpending}
        />

        <VStack gap={0} flex={1}>
          <HStack justify="space-between" align="flex-end">
            <UntranslatedText color={foreground} bold size={14}>
              {displayLabel}
            </UntranslatedText>
            <AmountFormatter
              amount={amountOverride ?? historyEntry.amount}
              unit={historyEntry.unit}
              size={16}
              weight="heavy"
              color={isSend ? danger : success}
              sign={isSend ? '-' : isReceive ? '+' : null}
            />
          </HStack>

          <HStack justify="space-between" align="center">
            <HStack align="center" gap={4}>
              <UntranslatedText size={10} color={withAlpha(foreground, 0.8)}>
                {historyEntry?.createdAt
                  ? formatDate(historyEntry.createdAt, 'short-date-time')
                  : 'Unconfirmed'}
              </UntranslatedText>
              {transactionSource && (
                <Icon
                  name={SOURCE_ICONS[transactionSource]}
                  size={10}
                  color={withAlpha(foreground, 0.8)}
                />
              )}
              {locked && (
                // Metadata, not the primary cue: in a list, direction is what
                // the eye is scanning for, and the avatar's corner badge is
                // already carrying it. The row's own label carries "Locked"
                // for screen readers, since a 10px glyph cannot.
                <HStack accessible accessibilityRole="image" accessibilityLabel="Locked">
                  <Icon name="solar:key-bold" size={10} color={withAlpha(foreground, 0.8)} />
                </HStack>
              )}
              {bip321Options &&
                (() => {
                  const hasLightning = bip321Options.some(
                    (k) => k === 'lightningInvoice' || k === 'lightningAddress' || k === 'lnurlp'
                  );
                  const hasEcash = bip321Options.some(
                    (k) => k === 'paymentRequest' || k === 'ecashToken'
                  );
                  const hasOnchain = bip321Options.some((k) => k === 'onchainAddress');
                  const usedOnchain = !!onchainAddress;
                  const usedLightning = historyEntry.type === 'melt';
                  const usedEcash = !usedLightning && !usedOnchain;
                  // Sort: used method first
                  const items = [
                    hasLightning && { name: 'mdi:lightning-bolt', used: usedLightning },
                    hasEcash && { name: 'majesticons:coins', used: usedEcash },
                    hasOnchain && { name: 'hugeicons:blockchain-01', used: usedOnchain },
                  ].filter(Boolean) as { name: string; used: boolean }[];
                  items.sort((a, b) => (a.used === b.used ? 0 : a.used ? -1 : 1));
                  return items.map((item) => (
                    <Icon
                      key={item.name}
                      name={item.name}
                      size={10}
                      color={withAlpha(foreground, item.used ? 0.8 : 0.4)}
                    />
                  ));
                })()}
            </HStack>
            <UntranslatedText
              overpass
              bold
              size={10}
              color={withAlpha(foreground, 0.8)}
              className="self-end text-right">
              {fiatAmount}
            </UntranslatedText>
          </HStack>
        </VStack>
      </HStack>
    </Pressable>
  );

  const body = (
    <Log name="Transaction">
      {swipeable && cancellable && onCancel ? (
        <SwipeableRow
          testID={`${testID}-swipeable`}
          enabled={cancelActionEnabled}
          onCommit={() => onCancel(historyEntry)}>
          {row}
        </SwipeableRow>
      ) : (
        row
      )}
    </Log>
  );

  return historyEntry.type === 'send' ? (
    <CollapseFrame isCollapsing={isCollapsing}>{body}</CollapseFrame>
  ) : (
    <View className="overflow-hidden">{body}</View>
  );
});

Transaction.displayName = 'Transaction';
