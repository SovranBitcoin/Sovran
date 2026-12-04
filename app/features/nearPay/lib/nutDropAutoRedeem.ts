import { AppState } from 'react-native';
import {
  createMeshRedeemOrchestrator,
  classifyMeshToken,
  type MeshRedeemOrchestrator,
  TransactionAnnotation,
  meshTokenDedupeKey,
} from 'wallet';
import { createDefaultOperations } from 'wallet/operations';
import { meshRedeemPhase } from 'wallet/redeemEntry';
import { useBLEPeerDirectory } from '@/features/bitchat/hooks/useBLEPeers';

import { CocoManager } from '@/shared/lib/cashu/manager';
import { describeError } from '@/shared/lib/errors';
import { requireOfflineTokenDleq } from '@/shared/lib/cashu/offlineReceiveDleq';
import { peerNostrPubkey } from '@/features/nearPay/lib/peerProfile';
import { RECEIVE_PENDING_TOAST_COPY } from '@/shared/lib/popup/paymentStatusCopy';
import { readProfileRecord } from '@/shared/lib/nostr/useEntityCache';
import { useNutDropRedeemQueueStore } from '@/shared/stores/profile/nutDropRedeemQueueStore';
import { setTransactionAnnotation } from '@/shared/stores/profile/transactionAnnotationStore';
import { paymentToasts, toastKey } from '@/shared/stores/runtime/paymentStatusStore';
import { useWalletLifecycleStore } from '@/shared/stores/global/walletLifecycleStore';
import { isSafeToMint } from '@/shared/stores/global/walletRestorePhase';
import { paymentLog, mintUrlLogFields } from '@/shared/lib/logger';

/**
 * Drains the persisted Nut Drop redeem queue through colada's mesh redeem
 * orchestrator. Colada owns the gates (manager init, NUT-13 restore settled,
 * mint trust — never auto-trust a mint pushed at us over the mesh), the
 * retry ordering, and the receive itself (`executeAutoRedeem`, which
 * resolves the canonical operation-derived history id —
 * retiring the old direct-coco exception). This module owns what's
 * app-shaped: the persisted queue store behind the port and the toast
 * pipeline. Tokens arrive as private Noise DMs (classified in
 * `useNutDropAutoRedeem`), so there is no sender to push status back to.
 */

function restoreSettled(): boolean {
  return isSafeToMint(useWalletLifecycleStore.getState().restoreStatus);
}

function getManager() {
  return CocoManager.isInitialized() ? CocoManager.getInstance() : null;
}

let orchestrator: MeshRedeemOrchestrator | null = null;

function getOrchestrator(): MeshRedeemOrchestrator {
  if (orchestrator) return orchestrator;

  // A dedicated default-operations bag just for the background receive —
  // the colada React instance lives in the provider tree and this drain
  // must run with no screen mounted.
  const executeAutoRedeem: Parameters<
    typeof createMeshRedeemOrchestrator
  >[0]['executeAutoRedeem'] = async ({ tokenString: token, mintUrl, manager }) => {
    // Nut Drop is an offline transport even when internet happens to be
    // available at redemption time. Verify every proof locally before the
    // orchestrator can treat the queued bearer value as received.
    //
    // A token that arrived as a Nostr message is not an offline receive: it is
    // redeemed online, where the mint's swap is the verification, exactly as
    // for a pasted token. Requiring an offline proof there would strand ecash
    // from wallets that do not attach one.
    const source =
      useNutDropRedeemQueueStore.getState().byTokenHash[meshTokenDedupeKey(token)]?.source;
    if (source !== 'nostr') await requireOfflineTokenDleq(manager, token, mintUrl);
    if (getManager() !== manager) throw new Error('Wallet profile changed');
    const executeAutoRedeemBase = createDefaultOperations({
      getManager: () => manager,
    }).executeAutoRedeem;
    if (!executeAutoRedeemBase) throw new Error('colada executeAutoRedeem operation missing');
    return executeAutoRedeemBase({
      tokenString: token,
      mintUrl,
      // The toast started for this token is this receive operation's from
      // here: only that operation's wallet events finish it.
      onPrepared: (operationId) =>
        paymentToasts.bind(
          toastKey.redeem(meshTokenDedupeKey(token)),
          toastKey.receive(mintUrl, operationId)
        ),
    });
  };

  orchestrator = createMeshRedeemOrchestrator({
    getManager,
    isRestoreSettled: restoreSettled,
    executeAutoRedeem,
    queue: {
      prune: () => useNutDropRedeemQueueStore.getState().prune(),
      entries: () => useNutDropRedeemQueueStore.getState().byTokenHash,
      markStatus: (tokenHash, status, error) =>
        useNutDropRedeemQueueStore.getState().markStatus(tokenHash, status, error),
      scheduleRetry: (tokenHash, error) =>
        useNutDropRedeemQueueStore.getState().scheduleRetry(tokenHash, error),
    },
    onRedeeming: (tokenHash, entry) => {
      paymentLog.info('near_pay.redeem.queue.redeeming', {
        tokenHash: tokenHash.slice(0, 12),
        ...mintUrlLogFields(entry.mintUrl),
        amount: entry.amount,
        unit: entry.unit,
        appState: AppState.currentState,
        visibleToast: AppState.currentState === 'active',
      });
      // Same toast as a manually redeemed token: once the receive has its
      // operation, coco's receive-op:finalized / history:updated events of
      // that operation finish it through usePaymentStatusListener.
      // Only when the user can see it; backgrounded redeems surface through
      // the transaction history.
      if (AppState.currentState !== 'active') {
        paymentLog.info('near_pay.redeem.toast_suppressed', {
          tokenHash: tokenHash.slice(0, 12),
          reason: 'app_not_active',
          appState: AppState.currentState,
        });
        return;
      }
      paymentToasts.start(toastKey.redeem(tokenHash), {
        kind: 'payment',
        variant: 'receive-ecash',
        mintUrl: entry.mintUrl,
        amount: entry.amount,
        unit: entry.unit,
      });
    },
    onFailed: (tokenHash, entry, recorded) => {
      paymentLog.warn('near_pay.redeem.queue.failed', {
        tokenHash: tokenHash.slice(0, 12),
        ...mintUrlLogFields(entry.mintUrl),
        amount: entry.amount,
        unit: entry.unit,
        recorded,
      });
      const key = toastKey.redeem(tokenHash);
      const toast = paymentToasts.get(key);
      if (toast?.content.kind !== 'payment') {
        paymentLog.info('near_pay.redeem.toast_update_suppressed', {
          tokenHash: tokenHash.slice(0, 12),
          recorded,
          reason: 'no_toast_for_token',
        });
        return;
      }
      // Back in line for another attempt: say it is kept for later instead of
      // presenting an error. The toast closes itself; the redeem's result is
      // still told when it comes.
      if (recorded === 'retrying') {
        paymentLog.info('near_pay.redeem.toast_waiting', {
          tokenHash: tokenHash.slice(0, 12),
          expectedNext: 'retry_when_online_or_backoff_elapsed',
        });
        paymentToasts.report(key, 'slow', { ...toast.content, ...RECEIVE_PENDING_TOAST_COPY });
        return;
      }
      paymentToasts.report(key, 'failed', {
        ...toast.content,
        subtitle: describeError(
          recorded === 'spent'
            ? new Error('Token was already redeemed')
            : new Error('Redeem failed'),
          'cashu'
        ).text,
      });
    },
    onRedeemed: (tokenHash, entry, historyEntryId, alreadyReceived) => {
      // The wallet already held this token (a receive the app was killed or
      // switched away in, or one made by hand). No wallet event will finish
      // the toast this run started, and the money is not news: close it.
      if (alreadyReceived) paymentToasts.dismiss(toastKey.redeem(tokenHash));
      if (!historyEntryId) return;
      // `source` and `senderPubkey` are app-side fields of the stored entry;
      // the orchestrator's entry type only carries what it needs to redeem.
      const stored = useNutDropRedeemQueueStore.getState().byTokenHash[tokenHash];
      // Legacy inputs can be bearer or locked. Redeemed proofs are swapped
      // for fresh ones, so the proof-secret fallback can't see the original
      // lock — annotate the resulting receive so it shows the lock badge.
      const patch: TransactionAnnotation = {
        ...(classifyMeshToken(entry.token, '').classification === 'locked-to-other'
          ? { lock: { type: 'p2pk' as const, direction: 'incoming' as const } }
          : {}),
        // Arrived over the BLE/bitchat mesh — surfaces a bluetooth source badge.
        ...(stored?.source === 'nostr' ? {} : { scan: { method: 'ble' as const } }),
      };
      if (stored?.source === 'nostr') {
        // Sent to us as a Nostr message: the sender is the counterparty.
        if (stored.senderPubkey) {
          const cached = readProfileRecord(stored.senderPubkey);
          patch.counterparty = {
            pubkey: stored.senderPubkey,
            direction: 'sender',
            ...(cached?.picture ? { avatarUrl: cached.picture } : {}),
          };
        }
        setTransactionAnnotation(`id:${historyEntryId}`, patch);
        return;
      }
      // Resolve the sender's Nostr identity from the live BLE peer registry
      // (peerID → nostrPubkeyHex via the authenticated wallet capability) so the row
      // can show their avatar. Avatar URL comes from the warm kind-0 cache when
      // present; otherwise the row falls back to a pubkey-seeded identicon.
      const peer = entry.senderPeerID
        ? useBLEPeerDirectory.getState().peers.find((p) => p.peerID === entry.senderPeerID)
        : undefined;
      const pubkey = peer ? peerNostrPubkey(peer) : null;
      if (pubkey) {
        const cached = readProfileRecord(pubkey);
        patch.counterparty = {
          pubkey,
          direction: 'sender',
          ...(peer?.nickname ? { displayName: peer.nickname } : {}),
          ...(cached?.picture ? { avatarUrl: cached.picture } : {}),
        };
      }
      setTransactionAnnotation(`id:${historyEntryId}`, patch);
    },
  });
  return orchestrator;
}

export async function drainNutDropRedeemQueue(): Promise<void> {
  const phases = Object.values(useNutDropRedeemQueueStore.getState().byTokenHash).map((entry) =>
    meshRedeemPhase(entry)
  );
  paymentLog.info('near_pay.redeem.drain.start', {
    entries: phases.length,
    pending: phases.filter((phase) => phase.kind === 'waiting').length,
    redeeming: phases.filter((phase) => phase.kind === 'redeeming').length,
    restoreSettled: restoreSettled(),
    hasManager: !!getManager(),
    appState: AppState.currentState,
  });
  try {
    await getOrchestrator().drain();
    paymentLog.info('near_pay.redeem.drain.done');
  } catch (error) {
    paymentLog.error('near_pay.redeem.drain.failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
