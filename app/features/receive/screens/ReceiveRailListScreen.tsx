import { ScreenScrollView } from '@/shared/ui/composed/ScreenScrollView';
/**
 * "View all" screen for a receive rail — payment requests, onchain addresses,
 * or bolt12 offers. A real `(receive-flow)` route (not a bottom sheet) so that
 * tapping a paid row PUSHES its transaction detail into the same stack and
 * slides in from the side — mirroring mint info → reviews.
 *
 * Row tap is status-driven (see `receiveRailItems`):
 * - copyable (reusable / awaiting) → copy the value.
 * - paid with a resolved transaction → push that transaction's detail.
 * - paid/replaced/expired with nothing to open → a short toast explaining why
 *   copying is disabled (a paid address/request is hidden for privacy).
 */

import React, { memo, useCallback, useEffect, useRef, useState } from 'react';

import { Stack, useFocusEffect } from 'expo-router';
import { ListGroup, Separator } from '@/shared/ui/composed/ListGroup';
import { PressableFeedback } from '@/shared/ui/primitives/PressableFeedback';
import { setStringAsync } from 'expo-clipboard';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { z } from 'zod';
import { withAlpha } from '@/shared/lib/color';

import type { Manager } from '@cashu/coco-core';
import { isTestnutUnit, standingPaymentRequestKey } from 'wallet';
import { useColadaManager } from 'wallet/react';
import {
  buildBolt12Items,
  buildOnchainItems,
  buildPaymentRequestItems,
  isRailItemCopyable,
  type ReceiveRail,
  type RailStatus,
  type ReceiveRailItem,
} from '@/features/receive/lib/receiveRailItems';
import { EmptyState } from '@/shared/ui/composed/EmptyState';
import { Surface } from '@/shared/ui/composed/Surface';
import { MintIcon } from '@/shared/ui/composed/MintIcon';
import { Badge } from '@/shared/ui/primitives/Badge';
import { Button } from '@/shared/ui/primitives/Button';
import { EnhancedHaptics } from '@/shared/ui/primitives/Haptics';
import { Spinner } from '@/shared/ui/primitives/Spinner';
import { Text } from '@/shared/ui/primitives/Text';
import { View } from '@/shared/ui/primitives/View/View';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import { isTestnutMint } from '@/shared/stores/global/mintTestnutStore';
import { useMintStore } from '@/shared/stores/profile/mintStore';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { useRouteParams } from '@/shared/lib/nav/useRouteParams';
import { truncateMiddle } from '@/shared/lib/strings';
import { formatAmount } from '@/shared/lib/currency';
import { formatRelative } from '@/shared/lib/date';
import { copyPopup, paramPopup, staticPopup } from '@/shared/lib/popup';
import { navigateToTransactionDetail } from '@/shared/lib/nav/transactionDetailRoutes';
import { paymentLog } from '@/shared/lib/logger';
import { Log } from '@/shared/lib/loggerUI';
import Icon from 'assets/icons';
import { E2EAccessibilityProbe } from '@/shared/lib/e2e/E2EAccessibilityProbe';

type BadgeVariant = React.ComponentProps<typeof Badge>['variant'];

const RAIL_TITLE: Record<ReceiveRail, string> = {
  paymentRequest: 'Payment requests',
  onchain: 'Onchain addresses',
  bolt12: 'Bolt12 offers',
};

const RAIL_LOAD_FAILED_TITLE: Record<ReceiveRail, string> = {
  paymentRequest: "Couldn't load payment requests",
  onchain: "Couldn't load onchain addresses",
  bolt12: "Couldn't load Bolt12 offers",
};

// `secondary` renders its text in `surface-secondary` (a near-background tone)
// — illegible on the faint badge fill. Use `primary` (foreground text) for the
// neutral states so "Reusable"/"Expired" read clearly.
const STATUS_BADGE: Record<RailStatus, { label: string; variant: BadgeVariant; icon?: string }> = {
  reusable: { label: 'Reusable', variant: 'primary', icon: 'mdi:refresh' },
  awaiting: { label: 'Awaiting', variant: 'warning' },
  paid: { label: 'Paid', variant: 'success', icon: 'fluent:checkmark-16-filled' },
  cancelled: { label: 'Replaced', variant: 'error' },
  expired: { label: 'Expired', variant: 'primary' },
  inactive: { label: 'Inactive', variant: 'primary' },
};

// Why a non-copyable row can't be copied — shown as a toast on tap when there
// is also no transaction to open.
const NON_COPYABLE_TOAST: Record<
  Exclude<RailStatus, 'reusable' | 'awaiting'>,
  { title: string; message: string }
> = {
  paid: {
    title: 'Already paid',
    message: 'This is hidden to protect your privacy — reusing it would link your payments.',
  },
  cancelled: { title: 'Replaced', message: 'This was replaced by a newer request.' },
  expired: { title: 'Expired', message: 'This address is no longer valid.' },
  inactive: {
    title: 'Inactive',
    message: "This mint is no longer one of your mints, so payments here aren't watched.",
  },
};

// How long a copy tap waits for a reload in flight before giving up.
const REFRESH_WAIT_MS = 4_000;

async function loadRailItems(
  manager: Manager,
  rail: ReceiveRail,
  unit: string
): Promise<ReceiveRailItem[]> {
  const standingQuotes = useMintStore.getState().standingQuotes;
  if (rail === 'paymentRequest') {
    return buildPaymentRequestItems(manager, {
      standingId: standingQuotes[standingPaymentRequestKey(unit)],
    });
  }
  const standingIds = new Set(Object.values(standingQuotes));
  const items = await (rail === 'onchain'
    ? buildOnchainItems(manager, { standingIds })
    : buildBolt12Items(manager, { standingIds }));
  // Coco lists every mint's quotes; keep the active account's side of the
  // testnut split so a test mint's addresses never sit among real ones.
  const testnutAccount = isTestnutUnit(useMintStore.getState().activeUnit);
  return items.filter((item) => !item.mintUrl || isTestnutMint(item.mintUrl) === testnutAccount);
}

// Live "coco is watching this for a payment" indicator for the reusable rails
// (onchain / bolt12), shown only when `item.listening === true` (see
// `receiveRailItems` — it mirrors coco's own watch gate). A row coco isn't
// watching falls through to its status badge instead ("Expired" / "Paid"), so
// this pill is always the affirmative "Listening" state. The green dot pulses
// (nativewind `animate-pulse`, the same utility the Skeleton primitive uses).
const ListeningPill = memo(function ListeningPill({ green }: { green: string }) {
  return (
    <HStack align="center" gap={5}>
      <View
        className="animate-pulse"
        style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: green }}
      />
      <Text size={12} bold color={green}>
        Listening
      </Text>
    </HStack>
  );
});

interface ReceiveRailRowProps {
  item: ReceiveRailItem;
  muted: string;
  accent: string;
  green: string;
  onPress: (item: ReceiveRailItem) => void;
}

const ReceiveRailRow = memo(function ReceiveRailRow({
  item,
  muted,
  accent,
  green,
  onPress,
}: ReceiveRailRowProps) {
  const badge = STATUS_BADGE[item.status];
  const copyable = isRailItemCopyable(item.status);

  const descriptionParts = [
    item.amount
      ? formatAmount(
          { amount: item.amount.value, unit: item.amount.unit },
          { useUserPreference: true }
        )
      : null,
    item.mintName,
    formatRelative(item.createdAt, 'compact'),
  ].filter((part): part is string => !!part);

  const action = copyable ? 'Copy' : item.linkEntry ? 'Open' : 'Unavailable';
  return (
    <PressableFeedback
      animation={false}
      testID={`receive-rail-item-${item.key}`}
      accessibilityRole="button"
      accessibilityLabel={[
        `${action} ${truncateMiddle(item.request, 'detail')}`,
        item.listening === true && item.status !== 'paid' ? 'Listening' : badge.label,
        ...descriptionParts,
      ].join(', ')}
      accessibilityState={{ selected: item.isCurrent }}
      onPress={() => onPress(item)}>
      <PressableFeedback.Scale>
        <ListGroup.Item disabled>
          <ListGroup.ItemPrefix>
            {item.mintUrl ? (
              <MintIcon iconUrl={item.mintIconUrl} name={item.mintName} size={32} />
            ) : (
              <Icon name="ph:coins" size={22} color={muted} />
            )}
          </ListGroup.ItemPrefix>
          <ListGroup.ItemContent>
            <ListGroup.ItemTitle numberOfLines={1}>
              {truncateMiddle(item.request, 'detail')}
            </ListGroup.ItemTitle>
            <ListGroup.ItemDescription numberOfLines={1}>
              {descriptionParts.join(' · ')}
            </ListGroup.ItemDescription>
          </ListGroup.ItemContent>
          <ListGroup.ItemSuffix>
            <HStack align="center" gap={8}>
              {item.isCurrent ? <Icon name="mdi:check" size={18} color={accent} /> : null}
              {/* Reusable rails (onchain/bolt12) show the live "Listening" pill
                  while the quote is live. Other rows fall to their status
                  badge: "Expired" (a past expiry), "Inactive" (mint no longer
                  trusted) or "Paid" + tap-through.
                  Payment requests keep their status badge (different transport). */}
              {item.listening === true && item.status !== 'paid' ? (
                <ListeningPill green={green} />
              ) : (
                <Badge variant={badge.variant} icon={badge.icon} size={12}>
                  {badge.label}
                </Badge>
              )}
              {copyable ? (
                <Icon name="lets-icons:copy" size={18} color={muted} />
              ) : item.linkEntry ? (
                <Icon name="mdi:chevron-right" size={18} color={muted} />
              ) : null}
            </HStack>
          </ListGroup.ItemSuffix>
        </ListGroup.Item>
      </PressableFeedback.Scale>
      <PressableFeedback.Ripple />
    </PressableFeedback>
  );
});

const ParamsSchema = z.object({
  rail: z.enum(['paymentRequest', 'onchain', 'bolt12']),
  unit: z.string().max(16).default('sat'),
});

export function ReceiveRailListScreen() {
  const params = useRouteParams(ParamsSchema, { where: 'receive-flow.railList' });
  const manager = useColadaManager();
  const insets = useSafeAreaInsets();
  const [background, foreground, accent, green] = useThemeColor([
    'surface',
    'foreground',
    'accent',
    'success',
  ] as const);
  const muted = withAlpha(foreground, 0.4);

  const rail = params?.rail;
  const unit = params?.unit ?? 'sat';
  const [state, setState] = useState<{
    loading: boolean;
    failed: boolean;
    items: ReceiveRailItem[];
    /** The rail and unit `items` were loaded for. */
    loadedFor?: string;
  }>({
    loading: true,
    failed: false,
    items: [],
  });
  // Bumped by Retry, by a trust change and by a copy that found its mint
  // untrusted: each reloads the list from Coco.
  const [reloadCount, setReloadCount] = useState(0);
  const reload = useCallback(() => setReloadCount((count) => count + 1), []);

  // An onchain address or bolt12 offer is watched only while its mint is
  // trusted, so a trust change while the list is open reloads it.
  useEffect(() => {
    if (!rail || rail === 'paymentRequest') return;
    const offs = [manager.on('mint:trusted', reload), manager.on('mint:untrusted', reload)];
    return () => offs.forEach((off) => off());
  }, [manager, rail, reload]);

  // Loaded on every focus too: trust may have changed on another screen. A
  // trust change or Retry shows the spinner until the new rows are known. A
  // plain refocus keeps the rows already drawn until the new ones arrive, so
  // coming back from a detail screen does not flash a spinner; a copy re-checks
  // trust itself, so a row gone stale in that moment cannot hand anything out.
  const shownReload = useRef(reloadCount);
  // The reload a refocus has in flight, if any. A row drawn before it started
  // may be stale (a single-use request that completed while the list was
  // covered), so a tap waits for it and acts on the row it returns.
  const pendingRefresh = useRef<Promise<ReceiveRailItem[] | null> | null>(null);
  const loadOnFocus = useCallback(() => {
    if (!rail) return;
    let cancelled = false;
    paymentLog.debug('receive.rail_list.load', { rail, reload: reloadCount });
    const loadingFor = `${rail}:${unit}`;
    const refocusOnly = shownReload.current === reloadCount;
    shownReload.current = reloadCount;
    setState((shown) =>
      refocusOnly && shown.items.length > 0 && shown.loadedFor === loadingFor
        ? shown
        : { loading: true, failed: false, items: [] }
    );
    const refresh = loadRailItems(manager, rail, unit);
    const tracked = refresh.then(
      (items) => items,
      () => null
    );
    pendingRefresh.current = tracked;
    void tracked.then(() => {
      if (pendingRefresh.current === tracked) pendingRefresh.current = null;
    });
    void (async () => {
      try {
        const items = await refresh;
        if (!cancelled) setState({ loading: false, failed: false, items, loadedFor: loadingFor });
      } catch (error) {
        paymentLog.warn('receive.rail_list.load_failed', {
          rail,
          error: error instanceof Error ? error.message : String(error),
        });
        if (!cancelled) setState({ loading: false, failed: true, items: [] });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [manager, rail, unit, reloadCount]);
  useFocusEffect(loadOnFocus);

  const copyItem = useCallback(
    async (item: ReceiveRailItem) => {
      // The row's trust was read when the list loaded. Ask again now, so a row
      // gone stale never hands out an address or offer Coco is not watching.
      if (item.rail !== 'paymentRequest' && item.mintUrl) {
        let trusted: boolean;
        try {
          trusted = await manager.mint.isTrustedMint(item.mintUrl);
        } catch (error) {
          paymentLog.warn('receive.rail_list.copy_failed', {
            rail: item.rail,
            error: error instanceof Error ? error.message : String(error),
          });
          staticPopup('copy-failed');
          return;
        }
        if (!trusted) {
          paymentLog.info('receive.rail_list.copy_blocked', {
            rail: item.rail,
            status: 'inactive',
          });
          paramPopup('action-unavailable', NON_COPYABLE_TOAST.inactive);
          reload();
          return;
        }
      }
      void EnhancedHaptics.copyHaptic();
      try {
        await setStringAsync(item.request);
      } catch (error) {
        paymentLog.warn('receive.rail_list.copy_failed', {
          rail: item.rail,
          error: error instanceof Error ? error.message : String(error),
        });
        staticPopup('copy-failed');
        return;
      }
      copyPopup(item.copyTarget);
      paymentLog.info('receive.rail_list.copied', { rail: item.rail, status: item.status });
    },
    [manager, reload]
  );

  const actOnRow = useCallback(
    (item: ReceiveRailItem) => {
      if (isRailItemCopyable(item.status)) {
        void copyItem(item);
        return;
      }
      if (item.linkEntry) {
        // Push the transaction detail into this same (receive-flow) stack — it
        // slides in from the side, and Back returns to this list.
        paymentLog.info('receive.rail_list.open_transaction', { rail: item.rail });
        navigateToTransactionDetail(item.linkEntry, 'receive_rail_list');
        return;
      }
      // Non-copyable with nothing to open — explain why (privacy for paid).
      const toast =
        NON_COPYABLE_TOAST[item.status as keyof typeof NON_COPYABLE_TOAST] ??
        NON_COPYABLE_TOAST.paid;
      paymentLog.info('receive.rail_list.copy_blocked', { rail: item.rail, status: item.status });
      paramPopup('action-unavailable', toast);
    },
    [copyItem]
  );

  // The one rule is `isRailItemCopyable(status)`, for the drawn row and the
  // tapped one alike. While a reload is in flight the drawn row may be stale,
  // so the tap waits for it (a few seconds at most) and uses the row it found.
  const handlePress = useCallback(
    async (item: ReceiveRailItem) => {
      const refresh = pendingRefresh.current;
      if (!refresh) {
        actOnRow(item);
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const items = await Promise.race([
        refresh,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), REFRESH_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
      if (!items) {
        paymentLog.warn('receive.rail_list.refresh_unavailable', { rail: item.rail });
        staticPopup('copy-failed');
        return;
      }
      const fresh = items.find((candidate) => candidate.key === item.key);
      actOnRow(fresh ?? { ...item, status: 'cancelled', linkEntry: undefined });
    },
    [actOnRow]
  );

  if (!params || !rail) return null;

  const topPad = insets.top + 48;

  return (
    <Log name="ReceiveRailListScreen" style={{ flex: 1, backgroundColor: background }}>
      <Stack.Screen options={{ title: RAIL_TITLE[rail] }} />
      {__DEV__ && !state.loading && !state.failed && state.items.length === 0 && (
        <E2EAccessibilityProbe
          testID={`receive-rail-list-empty-${rail}`}
          accessibilityLabel={`${RAIL_TITLE[rail]} loaded with no entries`}
        />
      )}
      {__DEV__ && state.failed && (
        <E2EAccessibilityProbe
          testID={`receive-rail-list-failed-${rail}`}
          accessibilityLabel={RAIL_LOAD_FAILED_TITLE[rail]}
        />
      )}
      <ScreenScrollView
        bottomSpacing={32}
        // Android form-sheet: top-edge drag dismisses, mid-scroll scrolls.
        nestedScrollEnabled
        contentContainerStyle={{
          paddingHorizontal: 8,
          paddingTop: topPad,
        }}
        showsVerticalScrollIndicator={false}>
        {state.loading ? (
          <View
            className="items-center py-12"
            testID="receive-rail-list-loading"
            accessibilityLabel={`Loading ${RAIL_TITLE[rail].toLowerCase()}`}
            accessibilityRole="progressbar">
            <Spinner size={32} />
          </View>
        ) : state.failed ? (
          <EmptyState
            icon="mdi:cloud-off-outline"
            title={RAIL_LOAD_FAILED_TITLE[rail]}
            subtitle="Nothing was changed. Try again."
            action={
              <Button
                testID="receive-rail-list-retry"
                text="Try again"
                variant="secondary"
                onPress={reload}
              />
            }
          />
        ) : state.items.length === 0 ? (
          <Text size={14} className="text-muted mt-6 text-center">
            Nothing here yet.
          </Text>
        ) : (
          <Surface>
            <ListGroup variant="transparent">
              {state.items.map((item, index) => (
                <React.Fragment key={item.key}>
                  {index > 0 ? <Separator className="mx-4" /> : null}
                  <ReceiveRailRow
                    item={item}
                    muted={muted}
                    accent={accent}
                    green={green}
                    onPress={handlePress}
                  />
                </React.Fragment>
              ))}
            </ListGroup>
          </Surface>
        )}
      </ScreenScrollView>
    </Log>
  );
}
