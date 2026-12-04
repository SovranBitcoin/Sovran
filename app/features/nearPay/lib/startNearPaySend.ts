import { toRealUnit } from 'wallet';

import { paymentLog } from '@/shared/lib/logger';
import { acknowledgeSheet as acknowledge } from '@/shared/lib/popup/popups/acknowledgeSheet';
import { useNearPaySessionStore } from '@/shared/stores/runtime/nearPayStore';

import { nearPayPeerTapLog, planNearPaySend } from './nearPaySendDecision';

/**
 * Informs the user that a Nut Drop can't be sent because we share no mint the
 * recipient accepts (read from their `creq`). A token from a mint they don't
 * accept would be unredeemable, so the send is blocked. Single acknowledge.
 *
 * (Nut Drops deliver as a private Noise DM encrypted to the recipient, so there
 * is no public-exposure consent — only this mint-compatibility notice.)
 */
function notifyNoSharedMint(displayName: string): Promise<void> {
  return acknowledge({
    title: 'No shared mint',
    testID: 'near-pay-no-shared-mint-ok',
    description: `You and ${displayName} don't have a mint in common, so they couldn't redeem the payment. Add one of their mints to pay them.`,
    icon: 'mdi:bank-off-outline',
  });
}

/**
 * Nut Drops are denominated in sats (the machine is pinned to `sat`), but the
 * wallet context the send draws on is scoped to the ACTIVE account's unit. On a
 * fiat account those balances are cents, which the pinned machine would read as
 * sats — so the send is blocked until a Bitcoin account (real or test) is
 * active. Single acknowledge.
 */
function notifyNutDropNeedsBitcoinAccount(): Promise<void> {
  return acknowledge({
    title: 'Switch to Bitcoin',
    testID: 'near-pay-needs-bitcoin-account-ok',
    description: 'Nut Drops send sats. Switch to your Bitcoin account to pay someone nearby.',
    icon: 'mdi:bitcoin',
  });
}

function notifyNearbyNeedsConnection(): Promise<void> {
  return acknowledge({
    title: 'Connect to lock this payment',
    testID: 'near-pay-needs-connection-ok',
    description:
      'An internet connection is needed to create a payment only this recipient can unlock.',
    icon: 'mdi:lock-outline',
  });
}

/** A fresh, authenticated wallet capability is required before creating a send. */
function notifyNutDropPeerNotReady(displayName: string): Promise<void> {
  return acknowledge({
    title: 'Not ready for Nut Drop',
    testID: 'near-pay-peer-not-ready-ok',
    description: `${displayName} has not advertised a Sovran payment request yet. Keep both apps open nearby and try again.`,
    icon: 'mdi:bluetooth-off',
  });
}

/** The start itself failed: nothing was created, so the person can simply try again. */
function notifyNearbySendNotStarted(displayName: string): Promise<void> {
  return acknowledge({
    title: 'Payment not started',
    testID: 'near-pay-start-failed-ok',
    description: `Something went wrong before the payment to ${displayName} began. Nothing was sent. Tap them again to retry.`,
    icon: 'mdi:alert-circle-outline',
  });
}

type NearPayLockPlan = Extract<ReturnType<typeof planNearPaySend>, { mode: 'lock' }>;

/** Sessions whose start has not settled yet. */
const startingSessions = new Set<string>();

/**
 * The one way a nearby send starts, for the radar and for the peer rows on
 * Send and the nearby list: the same checks and notices, one start per tap on
 * a peer, and a failed start that says so.
 */
export async function startNearPaySend(args: {
  peer: Parameters<typeof nearPayPeerTapLog>[0]['peer'] &
    Parameters<typeof planNearPaySend>[0]['peer'];
  /** What the notices call this peer. */
  name: string;
  /** The unit the send would use. */
  unit: string;
  ourMints: readonly string[];
  isOffline: boolean;
  /** Starts the Near Pay session for the peer, with whatever the surface shows for it. */
  open: (plan: NearPayLockPlan) => void;
  start: (plan: NearPayLockPlan) => Promise<void>;
  /** Unwinds what `open` showed. Runs only while its session is still the active one. */
  onFailed?: () => void;
}): Promise<void> {
  const { peer, name, ourMints, isOffline } = args;
  const session = () => useNearPaySessionStore.getState().active;
  const current = session();
  // A second tap on the peer whose start is still under way.
  if (current && startingSessions.has(current.id) && current.recipient.peerID === peer.peerID)
    return;
  if (toRealUnit(args.unit) !== 'sat') {
    paymentLog.info('near_pay.peer.needs_bitcoin_account', { peerID: peer.peerID });
    return notifyNutDropNeedsBitcoinAccount();
  }
  const plan = planNearPaySend({ peer, ourMints, isOffline });
  paymentLog.info('near_pay.peer.tap', nearPayPeerTapLog({ peer, plan, ourMints, isOffline }));
  // No valid creq ⇒ not confirmed patched; no mint in common ⇒ the recipient
  // couldn't redeem. Block BEFORE any session or selection state.
  if (plan.mode === 'block') {
    paymentLog.info(
      plan.reason === 'no-shared-mint' ? 'near_pay.peer.no_shared_mint' : 'near_pay.peer.not_ready',
      { peerID: peer.peerID, reason: plan.reason }
    );
    if (plan.reason === 'offline') return notifyNearbyNeedsConnection();
    if (plan.reason === 'no-shared-mint') return notifyNoSharedMint(name);
    return notifyNutDropPeerNotReady(name);
  }
  paymentLog.info('near_pay.peer.select', {
    peerID: peer.peerID,
    hasDirectLink: peer.hasDirectLink,
    isConnected: peer.isConnected,
  });
  args.open(plan);
  const sessionID = session()?.id;
  if (sessionID) startingSessions.add(sessionID);
  let failed = false;
  try {
    paymentLog.info('near_pay.start_send', { peerID: peer.peerID });
    await args.start(plan);
  } catch (error) {
    failed = true;
    paymentLog.error('near_pay.peer.start_send_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (sessionID) startingSessions.delete(sessionID);
  // Another peer can be picked while a start is under way: a late failure
  // unwinds only its own selection, never the newer one.
  if (!failed || session()?.id !== sessionID) return;
  useNearPaySessionStore.getState().clear();
  args.onFailed?.();
  return notifyNearbySendNotStarted(name);
}
