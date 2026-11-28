import { facade } from 'nostr';
import { normalizeURL } from 'nostr-tools/utils';

import { nostrLog } from '@/shared/lib/logger';
import { DEFAULT_RELAYS } from '@/shared/lib/nostr/outbox/defaults';
import { DM_RELAY_LIST_KIND, readDmRelays } from '@/shared/lib/nostr/outbox/nip17DmRelays';
import { getOwnWriteRelays } from '@/shared/lib/nostr/outbox/relayListStore';

// ---------------------------------------------------------------------------
// Where the payment inbox reads and listens.
//
// A NIP-17 sender delivers a gift wrap to the relays in the RECIPIENT's kind
// 10050 list (NIP-17, "Publishing"), and a NUT-18 payer delivers to the relay
// hints inside the payment request it was shown. Neither has to be one of the
// app's default relays. An inbox that reads the defaults alone never sees
// ecash sent where the sender was told to send it.
//
// So the inbox reads the union of:
//
//   - the default relays (what this app's own requests advertise today);
//   - the viewer's own kind 10050 relays, from their verified event, looked
//     up when the inbox is first used for an account and again every 30
//     minutes of use;
//   - the relay hints in the payment requests the wallet still holds open,
//     whatever build created them.
//
// Reading from more relays changes nothing on the wire that others see. This
// app does not PUBLISH a kind 10050 list: that is a separate decision.
//
// A relay that joins the set is listened on from then and read in full by the
// next read (the inbox tracks what it has read per relay).
// ---------------------------------------------------------------------------

/** How long a looked-up kind 10050 list stands before it is looked up again. */
const OWN_DM_RELAYS_REFRESH_MS = 30 * 60_000;
/** After a lookup that reached nobody: not again for this long. */
const OWN_DM_RELAYS_RETRY_MS = 60_000;
const LOOKUP_TIMEOUT_MS = 8_000;
/** Relays beyond the defaults, at most: anyone can put hints in a request they ask to be paid by. */
const MAX_EXTRA_RELAYS = 12;

/** One spelling per relay, for telling two urls of the same relay apart. */
function relayKey(url: string): string | null {
  try {
    const normalized = normalizeURL(url);
    const { protocol } = new URL(normalized);
    return protocol === 'wss:' || protocol === 'ws:' ? normalized : null;
  } catch {
    return null;
  }
}

const extras: { ownDmRelays: readonly string[]; paymentRequests: readonly string[] } = {
  ownDmRelays: [],
  paymentRequests: [],
};
const listeners = new Set<() => void>();
let union: readonly string[] = DEFAULT_RELAYS;

function recompute(): void {
  // The defaults keep their own spelling: it is the one the social relay tier
  // uses, so the two share a socket per relay instead of opening a second.
  const seen = new Set(DEFAULT_RELAYS.map((url) => relayKey(url) ?? url));
  const next = [...DEFAULT_RELAYS];
  for (const url of [...extras.ownDmRelays, ...extras.paymentRequests]) {
    const key = relayKey(url);
    if (!key || seen.has(key)) continue;
    if (next.length - DEFAULT_RELAYS.length >= MAX_EXTRA_RELAYS) break;
    seen.add(key);
    next.push(key);
  }
  if (next.length === union.length && next.every((url, index) => url === union[index])) return;
  union = next;
  nostrLog.info('nostr.paymentInbox.relays', {
    relays: union.length,
    ownDmRelays: extras.ownDmRelays.length,
    paymentRequestRelays: extras.paymentRequests.length,
  });
  for (const listener of [...listeners]) listener();
}

/** The inbox's relays, as the relay tier reads them. */
export const paymentInboxRelays: facade.relay.InboxRelaySet = {
  current: () => union,
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/** The relay hints of every payment request the wallet holds open, replacing the last set. */
export function setPaymentRequestRelays(urls: readonly string[]): void {
  extras.paymentRequests = [...urls];
  recompute();
}

let owner: { pubkey: string; nextLookupAt: number; inFlight: boolean } | null = null;

/**
 * Look up the viewer's own kind 10050 list when it has not been looked up for
 * this account, or not for a while. Returns at once; the relays join the set
 * when the verified event arrives. A list signed by anyone else, or dated in
 * the future, is not theirs and is ignored (`EventVerifier.authentic`).
 */
export function refreshOwnDmRelays(
  viewerPubkey: string,
  connection: facade.relay.RelayConnection,
  verifier: facade.EventVerifier = facade.sharedEventVerifier
): void {
  if (!viewerPubkey || !connection.readEachRelay) return;
  if (owner?.pubkey !== viewerPubkey) {
    // Another account's list is not this one's.
    owner = { pubkey: viewerPubkey, nextLookupAt: 0, inFlight: false };
    extras.ownDmRelays = [];
    recompute();
  }
  const state = owner;
  if (state.inFlight || Date.now() < state.nextLookupAt) return;
  state.inFlight = true;
  // Where a person's lists live: their own write relays, and the defaults.
  const lookupRelays = [...new Set([...DEFAULT_RELAYS, ...getOwnWriteRelays()])];
  void connection
    .readEachRelay([{ kinds: [DM_RELAY_LIST_KIND], authors: [viewerPubkey] }], {
      relays: lookupRelays,
      timeoutMs: LOOKUP_TIMEOUT_MS,
    })
    .then(async (read) => {
      const lists = await verifier.authentic(read.events, {
        authors: [viewerPubkey],
        kinds: [DM_RELAY_LIST_KIND],
      });
      if (owner !== state) return;
      state.inFlight = false;
      if (!read.answered) {
        state.nextLookupAt = Date.now() + OWN_DM_RELAYS_RETRY_MS;
        return;
      }
      state.nextLookupAt = Date.now() + OWN_DM_RELAYS_REFRESH_MS;
      const newest = lists.reduce<(typeof lists)[number] | undefined>(
        (best, event) => (!best || (event.created_at ?? 0) > (best.created_at ?? 0) ? event : best),
        undefined
      );
      extras.ownDmRelays = readDmRelays(newest);
      recompute();
    });
}

/** Forget everything but the defaults (tests, and nothing else). */
export function resetPaymentInboxRelaysForTests(): void {
  owner = null;
  extras.ownDmRelays = [];
  extras.paymentRequests = [];
  recompute();
}
