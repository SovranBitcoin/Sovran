import { useLayoutEffect, useRef } from 'react';
import { Platform, StyleSheet, useWindowDimensions, type View as RNView } from 'react-native';
import { usePullToAiRefreshControl } from '@/shared/blocks/PullToAiRefreshControl';

import {
  HistoryLoadRetry,
  useMonthHistory,
  ReceivedThisMonth,
  SpentThisMonth,
  Transactions,
} from '@/features/transactions';
import { transactionsRouteParams } from '@/features/transactions/components/TransactionsFilterContext';
import { useBackgroundConfig } from '@/shared/lib/theme/backgroundBlur';
import { Account } from '@/features/wallet/components/Account';
import { MessageEcashToReview } from '@/features/payments/components/MessageEcashToReview';
import { hasFeature } from '@/shared/config/features';
import { BitcoinNearYou } from '@/features/wallet/components/BitcoinNearYou';
import { BootEntrance } from '@/shared/ui/composed/BootEntrance';
import { setQRButtonFrame } from '@/shared/lib/qrButtonAnchor';
import { useHeaderHeight } from '@/navigation/headerLayout';
import { LayoutDebugWrapper } from '@/shared/ui/composed/LayoutDebugWrapper';
import { HomeTop } from '@/features/wallet/home/HomeLayouts';
import type { HomeActions } from '@/features/wallet/home/types';
import { useAppStyle } from '@/shared/styles/appStyle';
import { View } from '@/shared/ui/primitives/View/View';
import { guardedRouter as router } from '@/shared/hooks/useGuardedRouter';
import { usePaymentFlowMachine } from 'wallet/react';
import { useWalletContext } from '@/runtime/WalletProjection';
import { useSwapStatusStore } from '@/shared/stores/runtime/swapStatusStore';
import { clearPaymentContext, scanRootToken } from '@/shared/stores/runtime/clearPaymentContext';
import { useAmbientNfcArm } from '@/features/wallet/hooks/useAmbientNfcArm';
import { useWalletTabFocusPublisher } from '@/features/wallet/hooks/useWalletTabFocusPublisher';
import { Log, useLifecycleLogger, walletLog } from '@/shared/lib/logger';
import { toRealUnit } from 'wallet';
import { useActiveUnit } from '@/features/wallet/hooks/useActiveUnit';
import {
  useContentHeightStore,
  WalletGradientOverlay,
} from '@/features/wallet/components/WalletGradientOverlay';

// The wallet-screen transaction list shows EVERY account's entries;
// Transactions treats unit 'all' as unfiltered.
const ALL_UNITS_ACCOUNT = { unit: 'all' };
// Android's default header row is 56dp vs iOS's 44pt — shrink the gap by the
// structural delta so the balance sits at the same visual offset.
const WALLET_HEADER_TO_BALANCE_GAP = Platform.select({ android: 12, default: 24 }) as number;

export function WalletScreen() {
  useLifecycleLogger('WalletScreen');
  useBackgroundConfig({ blurMode: 'partial' });

  const { height: windowHeight } = useWindowDimensions();
  // The boot splash docks on the QR button, measured within the top of the scroll content.
  const headerHeight = useHeaderHeight();
  const topRef = useRef<RNView>(null);
  useLayoutEffect(() => {
    const node = topRef.current;
    if (!node) return;
    setQRButtonFrame({ node, insetTop: Platform.OS === 'ios' ? headerHeight : null });
    return () => setQRButtonFrame(null);
  }, [headerHeight]);
  // Phone-dimension floor for the balance region. It grows naturally with its
  // contents (PENDING/RESERVED/REDEEMING pills) above this minimum so nothing
  // clips, and stays balanced when empty. The boot-splash → QR morph remeasures
  // the QR position just before morphing, so a content-driven height is safe.
  const minBalanceHeight = Math.max(windowHeight * 0.22, 200);
  const style = useAppStyle();

  // A docked layout pins its actions over the scroller; the scroller reserves
  // exactly the bar's measured height so the last row clears it.
  const { store: contentHeight, onContentSizeChange } = useContentHeightStore();

  // The active mint unit scopes the whole wallet view (balance, machine,
  // history filter, receive/send defaults). Persisted per profile.
  const { unit: activeUnit } = useActiveUnit();
  const account = { unit: activeUnit };

  // ALL units, unfiltered: the transaction list is shared by every carousel
  // account, so switching accounts never reloads it — which was the
  // remaining content shift on commit (the list re-filtered and re-rendered
  // exactly as the unit landed). The newest page, read further back only when
  // the month the charts total does not fit in it: this is the screen the app
  // opens on, and all of history is not its to read.
  const { history, refresh, coverage, retry } = useMonthHistory();
  const handlePullToAiRefresh = () => {
    void refresh();
  };
  const pullToAi = usePullToAiRefreshControl({ onRefresh: handlePullToAiRefresh });

  const walletContext = useWalletContext();
  const machine = usePaymentFlowMachine({ walletContext });

  // While a multi-leg swap is running, Receive, Send, Scan and Split on this
  // screen are gated (the ambient NFC listener is not). Coco's mint/melt
  // services serialize through a per-instance lock, and the user kicking off a
  // Send/Receive/Swap/Split Bill in parallel can stall the swap or surface
  // "operation already in progress" errors. Greying out is the cheapest
  // user-visible indicator.
  const isSwapping = useSwapStatusStore((s) => s.active?.state === 'running');

  const handleReceive = () => {
    walletLog.info('wallet.action.receive', { unit: account.unit });
    clearPaymentContext('wallet.receive');
    void machine.startReceive({ reset: true });
  };

  // Opens at once: the camera asks for permission, then clears the context.
  const handleScanQR = () => {
    walletLog.info('wallet.action.scan_qr', { unit: account.unit });
    router.navigate({
      pathname: '/camera',
      // Payment routes carry the mint's REAL unit, never the account unit.
      params: { root: scanRootToken(), unit: toRealUnit(account.unit) },
    });
  };

  const handleSend = async () => {
    walletLog.info('wallet.action.send', { unit: account.unit });
    clearPaymentContext('wallet.send');
    // Destination-first: open the Send method chooser (QR / Create Ecash / NFC
    // / Nut Drop + destination input + contact search) rather than jumping
    // straight to amount entry. The chosen method drives the rest of the flow.
    await machine.startSend({ reset: true });
  };

  const handleTheme = () => {
    walletLog.info('wallet.theme.tap');
    router.navigate('/preview');
  };

  const handleSplit = () => {
    walletLog.info('wallet.swap.tap', { unit: account.unit });
    router.navigate({
      pathname: '/(mint-flow)/distribution',
      params: { unit: account.unit },
    });
  };

  // Android hybrid tap-to-pay: the ambient focus loop owns NFC scanning.
  // The wallet screen no longer has an NFC button (the affordance lives in
  // the Send modal) but the ambient listener stays armed here so tapping a
  // terminal still works from the home screen.
  useAmbientNfcArm(machine);

  // Feeds the boot splash gate: lets it fast-forward the splash→QR morph
  // overlay if this tab blurs mid-boot (the overlay renders above the tab
  // navigator and would otherwise ghost over feed/notifications).
  useWalletTabFocusPublisher();

  const handleHistory = () => {
    walletLog.info('wallet.history.tap');
    // Opens on the account the wallet is showing, as the pending and
    // View-all links do, rather than the sat default.
    router.navigate({
      pathname: '/transactions',
      params: transactionsRouteParams({ currency: account.unit }),
    });
  };

  const handleMap = () => {
    walletLog.info('wallet.map.tap');
    router.navigate('/map');
  };

  // Every home action, once. The active style's layout decides where each one
  // sits; none of them re-declares a handler or a testID.
  const actions: HomeActions = {
    receive: {
      id: 'receive',
      label: 'Receive',
      icon: 'lucide:arrow-down-left',
      systemIcon: 'arrow.down.left',
      testID: 'wallet-receive',
      onPress: handleReceive,
    },
    send: {
      id: 'send',
      label: 'Send',
      icon: 'lucide:arrow-up-right',
      systemIcon: 'arrow.up.right',
      testID: 'wallet-send',
      onPress: () => void handleSend(),
    },
    scan: {
      id: 'scan',
      label: 'Scan',
      icon: 'mdi:qrcode-scan',
      testID: 'qr-scan-button',
      onPress: () => void handleScanQR(),
    },
    split: {
      id: 'split',
      label: 'Split',
      menuText: 'Balance split',
      description: 'Rebalance funds across mints',
      icon: 'mdi:swap-horizontal',
      systemIcon: 'arrow.left.arrow.right',
      testID: 'wallet-split',
      disabled: isSwapping,
      onPress: handleSplit,
    },
    theme: {
      id: 'theme',
      label: 'Theme',
      description: 'Change wallet appearance',
      icon: 'mdi:palette',
      systemIcon: 'paintpalette',
      testID: 'wallet-theme',
      onPress: handleTheme,
    },
    history: {
      id: 'history',
      label: 'History',
      description: 'Every payment in and out',
      icon: 'mdi:history',
      systemIcon: 'clock.arrow.circlepath',
      testID: 'wallet-history',
      onPress: handleHistory,
    },
    map: {
      id: 'map',
      label: 'Near me',
      menuText: 'Bitcoin near me',
      description: 'Places that accept Bitcoin',
      icon: 'mdi:map-marker-radius',
      systemIcon: 'mappin.and.ellipse',
      testID: 'wallet-map',
      onPress: handleMap,
    },
  };

  return (
    <BootEntrance>
      <LayoutDebugWrapper
        onContentSizeChange={onContentSizeChange}
        refreshControl={pullToAi.refreshControl}
        contentContainerStyle={styles.scrollContent}>
        <Log name="WalletScreen" style={styles.screen}>
          <WalletGradientOverlay store={contentHeight} />

          <View ref={topRef} collapsable={false} style={styles.topArea}>
            <HomeTop
              actions={actions}
              balance={<Account minHeight={minBalanceHeight} />}
              paymentsLocked={isSwapping}
            />
          </View>

          <View
            style={[
              styles.content,
              { gap: style.space.group, paddingHorizontal: style.space.gutter },
            ]}>
            {/* Ecash waiting to be received is one more card of payments, so it
                sits at the list's own step from Pending, not a section away. */}
            <View style={styles.payments}>
              {hasFeature('ecashMessages') ? <MessageEcashToReview /> : null}
              <Transactions
                account={ALL_UNITS_ACCOUNT}
                showMore={true}
                history={history}
                hideExpired={true}
                onVisiblePendingEcashChange={
                  __DEV__
                    ? (entries) =>
                        walletLog.info('wallet.layout.pending_visible', { count: entries.length })
                    : undefined
                }
              />
            </View>
            {/* A month of nothing is two empty charts. They appear with the
                first payment, once the whole month is read: part of a month
                is not charted as its total. */}
            {coverage === 'failed' ? (
              <HistoryLoadRetry
                title="Couldn't load this month's totals"
                onRetry={() => void retry()}
                testID="wallet-month-load-retry"
              />
            ) : history.length > 0 && coverage === 'complete' ? (
              <>
                <SpentThisMonth history={history} unit={account.unit} />
                <ReceivedThisMonth history={history} unit={account.unit} />
              </>
            ) : null}
            <BitcoinNearYou />
          </View>
        </Log>
      </LayoutDebugWrapper>
    </BootEntrance>
  );
}

const styles = StyleSheet.create({
  // The step `Transactions` keeps between its own cards.
  payments: { gap: 8 },
  scrollContent: {
    flexGrow: 1,
    padding: 0,
  },
  screen: {
    flexGrow: 1,
  },
  topArea: {
    paddingTop: WALLET_HEADER_TO_BALANCE_GAP,
  },
  content: {
    gap: 16,
    paddingHorizontal: 16,
    paddingTop: 2,
  },
});
