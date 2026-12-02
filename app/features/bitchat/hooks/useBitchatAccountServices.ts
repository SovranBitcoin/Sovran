import { useNearbyDiscovery } from '@/features/nearPay/hooks/useNearbyDiscovery';
import { useEffect } from 'react';
import {
  addBLEDeliveryStatusListener,
  addBLEPrivateMessageListener,
  type BLEPrivateMessageEvent,
} from 'bitchat-module';
import { useBitchatDmMessagesStore } from '@/features/bitchat/stores/bitchatDmMessages';
import { isSovranProtocolMessage } from '../lib/sovranProtocol';
import { useNutDropAutoRedeem } from '@/features/nearPay/hooks/useNutDropAutoRedeem';
import { bitchatLog, useInitMount } from '@/shared/lib/logger';
import { readNutDropDm } from '@/features/nearPay/lib/nutDropDm';
import { cashuP2pkPubkeyFromNostrHex } from '@/shared/lib/protocolIds';
import { useNostrKeysContext } from '@/shared/providers/NostrKeysProvider';

/**
 * A Nut Drop arrives as a private DM whose entire content is a cashu token.
 * One the redeem queue takes (`useNutDropAutoRedeem`), and the echo of our own,
 * must NOT render as a chat bubble. One the queue declines is shown: nothing
 * else would tell the person it arrived. A normal chat message that merely
 * embeds a token (with surrounding text) is left alone.
 */
function isQueuedTokenDm(event: BLEPrivateMessageEvent, myPubkey33: string | null): boolean {
  const drop = readNutDropDm(event.content, myPubkey33);
  return !!drop && (event.isOwn || !drop.declined);
}

/**
 * BitChat for one account: nearby discovery bookkeeping, Nut Drop
 * auto-redeem and the DM listeners. Called by the account scope (inside the
 * wallet core) so everything resets when the profile switches. Discovery
 * starts BLE only while a nearby view holds the radio (`useNearbyRadio`) and
 * the app is in the foreground.
 */
export function useBitchatAccountServices(): void {
  useInitMount('BitchatBLEProvider');
  useNearbyDiscovery();

  // Nut Drop auto-redeem: classifies every inbound private DM against the
  // active profile's P2PK lock key and redeems locked-to-me OR bearer tokens
  // via the persisted queue. Lives here (not on a screen) so drops are captured
  // and redeemed regardless of which surface is open.
  useNutDropAutoRedeem();
  const { keys } = useNostrKeysContext();
  const myPubkey33 = keys ? cashuP2pkPubkeyFromNostrHex(keys.pubkey) : null;

  // App-wide BLE-DM message + delivery-status listeners. Mounted here (not
  // on the DM screen) so:
  //   1. Inbound DMs aren't dropped while the DM screen is closed — they're
  //      buffered in the store and rendered the next time the user opens it.
  //   2. Delivery status transitions for in-flight outbound messages keep
  //      flowing even if the user navigates away mid-send, so the bubble
  //      reflects the true final state on return.
  // Independent of `nickname` — once the mesh has started, these listeners
  // should live for the whole account scope.
  useEffect(() => {
    const appendIncoming = useBitchatDmMessagesStore.getState().appendIncoming;
    const applyDeliveryStatus = useBitchatDmMessagesStore.getState().applyDeliveryStatus;

    bitchatLog.info('bitchat.provider.dm_listeners_mounted');

    const msgSub = addBLEPrivateMessageListener((event) => {
      // Nut Drop token DMs queued by useNutDropAutoRedeem stay out of the chat
      // thread so a payment never shows up as a raw-token bubble.
      // Only the chat skips a protocol message; its own listeners still get it.
      if (isSovranProtocolMessage(event.content) || isQueuedTokenDm(event, myPubkey33)) {
        bitchatLog.info('bitchat.provider.dm_token_suppressed', {
          peerID: event.peerID,
          contentLen: event.content.length,
          isOwn: event.isOwn,
        });
        return;
      }
      bitchatLog.info('bitchat.provider.dm_inbound', {
        peerID: event.peerID,
        contentLen: event.content.length,
        isOwn: event.isOwn,
      });
      appendIncoming(event);
    });
    const statusSub = addBLEDeliveryStatusListener((event) => {
      bitchatLog.info('bitchat.provider.dm_status', {
        messageID: event.messageID,
        status: event.status,
        reason: event.reason,
      });
      applyDeliveryStatus(event);
    });

    return () => {
      msgSub.remove();
      statusSub.remove();
    };
  }, [myPubkey33]);
}
