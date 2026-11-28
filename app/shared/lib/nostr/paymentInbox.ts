import { facade } from 'nostr';

import { bridgeNostrLoggerOnce } from '@/shared/lib/nostr/nostrLogBridge';
import { DEFAULT_RELAYS } from '@/shared/lib/nostr/outbox/defaults';
import { paymentInboxRelays, refreshOwnDmRelays } from '@/shared/lib/nostr/paymentInboxRelays';
import { sharedRelayConnection } from '@/shared/lib/nostr/relayConnection';

// ---------------------------------------------------------------------------
// The payment inbox: the viewer's NIP-17 gift wraps, read and listened for on
// the relays a payer delivers to.
//
// Ecash sent as a direct message and NUT-18 payment-request replies arrive
// here, so this is money. It is deliberately NOT part of the social data
// layer: Settings → Network lets a person switch the relay tier off ("Ask
// relays directly when the cache can't answer"), which is a choice about where
// profiles and contacts load from. With the inbox inside that layer, the same
// switch silently stopped payments arriving. The inbox always uses the relays,
// whatever the tier switches say.
//
// The relays are the default set, the viewer's own kind 10050 relays and the
// relays named in open payment requests (`paymentInboxRelays.ts`), over the
// connection the relay tier uses, so a default relay is not given a second
// socket for it.
// ---------------------------------------------------------------------------

export type PaymentInbox = Pick<facade.NostrDataLayer, 'getDmEnvelopes' | 'subscribeDmEnvelopes'>;

let memo: PaymentInbox | null = null;

/** The inbox, or null when no relay is configured at all. */
export function getPaymentInbox(): PaymentInbox | null {
  bridgeNostrLoggerOnce();
  if (DEFAULT_RELAYS.length === 0) return null;
  if (memo) return memo;
  const connection = sharedRelayConnection(DEFAULT_RELAYS);
  const tier = facade.relay.createRelayTier({ connection, inboxRelays: paymentInboxRelays });
  // A data layer of the one tier: the same read logging and failure shape the
  // callers already handle. Its entity cache is never written to.
  const layer = facade.createNostrDataLayer({ tiers: [tier] });
  memo = {
    // Each use is also the moment to make sure the viewer's own DM relays are
    // known: looked up once per account, then every half hour of use.
    getDmEnvelopes(request) {
      refreshOwnDmRelays(request.viewerPubkey, connection);
      return layer.getDmEnvelopes(request);
    },
    subscribeDmEnvelopes(request, onEnvelope) {
      refreshOwnDmRelays(request.viewerPubkey, connection);
      return layer.subscribeDmEnvelopes(request, onEnvelope);
    },
  };
  return memo;
}
