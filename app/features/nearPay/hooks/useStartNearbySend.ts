import { usePaymentFlowMachine } from 'wallet/react';
import { accountMintUrls } from 'wallet';
import type { BLEPeer } from 'bitchat-module';
import { useWalletContext } from '@/runtime/WalletProjection';
import { useOfflineStatus } from '@/runtime/connectivity';
import { useMintStore } from '@/shared/stores/profile/mintStore';
import { useNearPaySessionStore } from '@/shared/stores/runtime/nearPayStore';
import { clearPaymentContext } from '@/shared/stores/runtime/clearPaymentContext';
import { readProfileRecord } from '@/shared/lib/nostr/useEntityCache';
import { peerDisplayName } from '../lib/peerProfile';
import { resolveIdentityName } from '@/shared/lib/identity';
import { startNearPaySend } from '../lib/startNearPaySend';

/**
 * Destination-first entry shared by Send and the nearby list. `screenUnit` is
 * the unit the calling screen has pinned for its payment flow, when it pins
 * one: that is the unit the send would use, whatever the account shows.
 */
export function useStartNearbySend(screenUnit?: string) {
  const walletContext = useWalletContext();
  // No unit pin. A nearby send only starts when the unit in force is sat (the
  // gate checks), and then the machine's own unit is already sat. Pinning for
  // as long as this hook is mounted put sat over the Send screen's unit for
  // every other flow started from it.
  const machine = usePaymentFlowMachine({ walletContext });
  const { isOffline } = useOfflineStatus();
  return (peer: BLEPeer, beforeStart?: () => void) =>
    startNearPaySend({
      peer,
      name: peerDisplayName(peer),
      unit: screenUnit ?? useMintStore.getState().activeUnit,
      ourMints: accountMintUrls(walletContext),
      isOffline,
      open: (plan) => {
        clearPaymentContext('send.near_pay');
        useNearPaySessionStore.getState().start(
          {
            peerID: peer.peerID,
            nickname: recipientProfile(peer, plan.recipientPubkey).displayName,
            hasDirectLink: peer.hasDirectLink,
            lastSeen: peer.lastSeen,
            creq: peer.creq,
            nostrPubkeyHex: plan.recipientPubkey,
            walletCapabilityExpiresAt: peer.walletCapabilityExpiresAt,
          },
          'route'
        );
        beforeStart?.();
      },
      start: (plan) =>
        machine.startSendEcash({
          reset: true,
          p2pkLockPubkey: plan.lockPubkey,
          recipientPubkey: plan.recipientPubkey,
          allowedMints: plan.allowedMints,
          recipientProfile: recipientProfile(peer, plan.recipientPubkey),
        }),
    });
}

function recipientProfile(peer: BLEPeer, recipientPubkey: string) {
  const profile = readProfileRecord(recipientPubkey);
  return {
    displayName: resolveIdentityName({
      pubkey: recipientPubkey,
      nostrProfile: profile,
      bleNickname: peer.nickname,
    }),
    avatarUrl: profile?.picture ?? null,
    nip05: profile?.nip05 ?? null,
  };
}
