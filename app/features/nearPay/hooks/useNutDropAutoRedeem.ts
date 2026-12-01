import { useEffect, useRef } from 'react';
import { AppState } from 'react-native';
import {
  addBLEPrivateMessageListener,
  beginBLEBackgroundTask,
  endBLEBackgroundTask,
} from 'bitchat-module';
import { classifyMeshToken, meshTokenDedupeKey } from 'wallet';

import { isSovranProtocolMessage } from '@/features/bitchat/lib/sovranProtocol';
import { drainNutDropRedeemQueue } from '@/features/nearPay/lib/nutDropAutoRedeem';
import { cashuP2pkPubkeyFromNostrHex } from '@/shared/lib/protocolIds';
import { paymentLog, mintUrlLogFields, redactError } from '@/shared/lib/logger';
import { useNostrKeysContext } from '@/shared/providers/NostrKeysProvider';
import { useOfflineStatus } from '@/runtime/connectivity';
import {
  fitsNutDropQueue,
  useNutDropRedeemQueueStore,
} from '@/shared/stores/profile/nutDropRedeemQueueStore';
import { extractCashuToken } from '@/shared/ui/composed/chat/extractCashuToken';

/**
 * App-wide Nut Drop receive pipeline. Mounted in useBitchatAccountServices (inside
 * AccountScopedProviders, so it remounts per profile and classifies against
 * the ACTIVE profile's P2PK key).
 *
 * Every Nut Drop token arrives as a private Noise DM (encrypted to us). Each
 * DM is classified against my key: locked-to-me OR bearer → enqueue for
 * auto-redeem (a DM is addressed to us, so a bearer token in it is ours);
 * locked-to-other → ignore (shouldn't reach us in a DM).
 *
 * Drain triggers: message arrival, app foreground, offline→online, and
 * profile mount (manager init catches entries queued while dead).
 */
/**
 * Drain wrapped in an iOS background-task assertion when the app is
 * backgrounded — a BLE wake gives only ~10s by default, not enough for the
 * mint swap. Android no-ops (handle -1): the mesh foreground service already
 * keeps the process alive. The token is persisted BEFORE the drain, so an
 * expired budget only delays redemption to the next foreground drain.
 */
async function drainWithBackgroundBudget(): Promise<void> {
  if (AppState.currentState === 'active') {
    paymentLog.info('near_pay.redeem.drain_trigger', { trigger: 'message_active' });
    return drainNutDropRedeemQueue();
  }
  paymentLog.info('near_pay.redeem.background_budget.start', { appState: AppState.currentState });
  // Android's no-op handle doubles as the fallback: a failed assertion only
  // shortens the budget, it must not stop the drain.
  const handle = await beginBLEBackgroundTask('nutdrop-redeem').catch((error: unknown) => {
    paymentLog.warn('near_pay.redeem.background_budget.begin_failed', {
      error: redactError(error),
    });
    return -1;
  });
  try {
    await drainNutDropRedeemQueue();
  } finally {
    paymentLog.info('near_pay.redeem.background_budget.end', { handle });
    void endBLEBackgroundTask(handle).catch((error: unknown) => {
      paymentLog.warn('near_pay.redeem.background_budget.end_failed', {
        error: redactError(error),
      });
    });
  }
}

/** Fire-and-forget drain for event handlers and effects. */
function drainInBackground(run: () => Promise<void>): void {
  void run().catch(() => {
    // Already logged as near_pay.redeem.drain.failed; the entries stay queued
    // for the next trigger.
  });
}

export function useNutDropAutoRedeem(): void {
  const { keys } = useNostrKeysContext();
  const { isOffline } = useOfflineStatus();
  const myPubkey33 = keys ? cashuP2pkPubkeyFromNostrHex(keys.pubkey) : null;
  const wasOffline = useRef(isOffline);

  useEffect(() => {
    if (!myPubkey33 || !keys) {
      paymentLog.info('near_pay.mesh.runtime_skipped', { hasKeys: !!keys });
      return;
    }

    paymentLog.info('near_pay.redeem.listener_mounted');
    const subscription = addBLEPrivateMessageListener((event) => {
      // Capabilities and payments are never a bare token; skip the scan.
      if (event.isOwn || isSovranProtocolMessage(event.content)) return;
      const token = extractCashuToken(event.content);
      if (!token || token.trim() !== event.content.trim()) return;

      const classified = classifyMeshToken(token, myPubkey33);
      // A private DM is addressed to us, so redeem locked-to-me OR bearer; only
      // ignore a token locked to a different key (shouldn't reach us in a DM).
      if (classified.classification === 'locked-to-other') {
        paymentLog.debug('near_pay.redeem.ignored_locked_to_other', {
          senderPeerID: event.peerID,
        });
        return;
      }
      if (classified.classification === 'invalid') {
        // Its amount could not be read, and a bad amount fails the whole stored queue.
        paymentLog.warn('near_pay.redeem.ignored_invalid', { senderPeerID: event.peerID });
        return;
      }
      if (!classified.mintUrl) {
        paymentLog.warn('near_pay.redeem.ignored_missing_mint', {
          classification: classified.classification,
          senderPeerID: event.peerID,
        });
        return;
      }

      const tokenHash = meshTokenDedupeKey(token);
      const entry = {
        token,
        mintUrl: classified.mintUrl,
        amount: classified.amount,
        unit: classified.unit ?? 'sat',
        senderPeerID: event.peerID,
      };
      if (!fitsNutDropQueue(tokenHash, entry)) {
        // Left for the person to paste by hand, as the message path does: a
        // nearby peer must not be able to queue an entry an older release's
        // reader would fail the whole queue on.
        paymentLog.warn('near_pay.redeem.ignored_over_limit', {
          tokenHash: tokenHash.slice(0, 12),
          tokenLength: token.length,
          mintUrlLength: entry.mintUrl.length,
          unitLength: entry.unit.length,
          senderPeerID: event.peerID,
        });
        return;
      }
      const enqueued = useNutDropRedeemQueueStore.getState().enqueue(tokenHash, entry);
      paymentLog.info('near_pay.redeem.token_received', {
        tokenHash: tokenHash.slice(0, 12),
        classification: classified.classification,
        amount: classified.amount,
        ...mintUrlLogFields(classified.mintUrl),
        enqueued,
        senderPeerID: event.peerID,
      });
      drainInBackground(drainWithBackgroundBudget);
    });

    // Mount-time drain: catches entries persisted while the app was dead or
    // the previous drain was interrupted mid-flight.
    paymentLog.info('near_pay.redeem.drain_trigger', { trigger: 'mount' });
    drainInBackground(drainNutDropRedeemQueue);

    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        paymentLog.info('near_pay.redeem.drain_trigger', { trigger: 'app_active' });
        drainInBackground(drainNutDropRedeemQueue);
      }
    });

    return () => {
      subscription.remove();
      appStateSub.remove();
    };
  }, [keys, myPubkey33]);

  // Offline → online: retry anything parked on mint unreachability.
  useEffect(() => {
    if (wasOffline.current && !isOffline) {
      paymentLog.info('near_pay.redeem.drain_trigger', { trigger: 'offline_to_online' });
      drainInBackground(drainNutDropRedeemQueue);
    }
    wasOffline.current = isOffline;
  }, [isOffline]);
}
