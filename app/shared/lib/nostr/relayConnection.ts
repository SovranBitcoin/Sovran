import { AppState } from 'react-native';
import { facade } from 'nostr';

import { pauseInBackground } from '@/shared/lib/nostr/pauseInBackground';

// ---------------------------------------------------------------------------
// One relay connection (one socket per relay) for everything in the facade
// that talks to the default relays: the social data layer's relay tier and the
// payment inbox. Built once per relay set and kept across data-layer rebuilds,
// so a tier toggle or an account switch does not open a second set of sockets
// beside the first, and the gift-wrap signature verdicts it remembers are not
// thrown away. Sockets open on first use and close when idle; holding the
// connection costs nothing by itself.
//
// It follows the app in and out of the background, as the account's
// `NostrClient` does (`runtime/nostrClient.ts`). They are two pools with their
// own reconnect timers, and pausing one does not pause the other: in the
// background this one stops redialling dropped relays, and on return it has
// every live subscription (the payment inbox's) listening again at once,
// including on a relay whose socket died without saying so.
// ---------------------------------------------------------------------------

let shared: {
  key: string;
  connection: facade.relay.RelayConnection;
  stopPausing: () => void;
} | null = null;

export function sharedRelayConnection(relays: readonly string[]): facade.relay.RelayConnection {
  const key = relays.join(',');
  if (shared?.key === key) return shared.connection;
  shared?.stopPausing();
  const connection = facade.relay.createRelayPoolConnection({ relays: [...relays] });
  const stopPausing = pauseInBackground(
    {
      pause: () => connection.pause?.(),
      resume: () => connection.resume?.(),
    },
    AppState
  );
  shared = { key, connection, stopPausing };
  return connection;
}
