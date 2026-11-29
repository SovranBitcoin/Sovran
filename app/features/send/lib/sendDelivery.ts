/**
 * What the amount screen tells the sender about the ecash before it leaves:
 * who can take it, and whether making and carrying it needs a network.
 *
 * Three facts, and only the last is derived:
 *
 *   - Lock. Whether the ecash is locked to a key (NUT-11).
 *   - Mint. Whether the mint has to act before the ecash exists. Proofs the
 *     wallet already holds that add up to the amount exactly are the token
 *     (ADR 0019); any other amount is a swap, and so is every lock.
 *   - Carrier. How the ecash reaches the other side once it exists: shown for
 *     the other phone to scan or tap, sent over the Bluetooth mesh, sent as a
 *     Nostr message, or posted to a server. The flow decides this before an
 *     amount is typed, and only the first two work with no internet. A Nut
 *     Drop also tries Nostr alongside the mesh when the peer advertises it;
 *     Bluetooth is the carrier it can complete on alone.
 *
 * The payment can complete offline exactly when the mint is not needed and
 * the carrier does not need the internet. So a locked send is never offline,
 * whatever carries it, and a send to a contact is never offline, whatever the
 * amount.
 *
 * Pure: no hooks, no I/O, so every row of the table is a unit test.
 */

import type { PaymentRequestDelivery } from 'wallet';

import type { SendLockMode } from './sendLockControl';

/** How the ecash reaches the other side. */
export type SendCarrier = 'scan' | 'bluetooth' | 'nostr' | 'server';

export interface SendDelivery {
  lock: 'locked' | 'unlocked';
  /** Null until an amount is entered, or where the wallet does not work it out. */
  needsMint: boolean | null;
  carrier: SendCarrier;
  /** `unknown` only while `needsMint` is, and the carrier could go offline. */
  network: 'not-needed' | 'needed' | 'unknown';
  /** The one thing to know, in a few words. */
  headline: string;
  /** Why: what the mint does, then how it gets there. */
  detail: string;
  /** Said on the amount line without a tap: something the wallet could not work out. */
  caution?: string;
}

interface SendDeliveryInput {
  destination?: string;
  lockMode: SendLockMode['mode'];
  locked: boolean;
  /** Who the ecash is for, when the flow knows. */
  recipientName: string | null;
  /** Whether held proofs make the amount exactly; null when not worked out. */
  canSendOffline: boolean | null;
  /** The notes at this mint could not be read, so whether the mint is needed is unknown. */
  notesUnavailable?: boolean;
  carrier: SendCarrier;
  /** The host a request's ecash is posted to, when the carrier is a server. */
  serverHost?: string | null;
}

const OFFLINE_CARRIERS: readonly SendCarrier[] = ['scan', 'bluetooth'];
const NOTES_UNAVAILABLE = 'The wallet could not read its notes at this mint.';

/**
 * The carrier of a NUT-18 request, from where the wallet says its ecash goes
 * (`paymentRequestDelivery`, which the send itself asks). A request the
 * wallet cannot deliver never reaches this: the amount screen refuses it.
 */
const REQUEST_CARRIER: Record<PaymentRequestDelivery['via'], SendCarrier> = {
  post: 'server',
  nostr: 'nostr',
  handOver: 'scan',
  none: 'scan',
};
export function requestCarrierOf(delivery: PaymentRequestDelivery): SendCarrier {
  return REQUEST_CARRIER[delivery.via];
}

/**
 * How a token shown on screen reaches whoever it is for. Said on the amount
 * screen before the send, and on the token screen of a payment request that
 * names no transport, where the payee is waiting for exactly this.
 */
export function scanHandOverSentence(name: string | null): string {
  return `${name ?? 'They'} scan${name ? 's' : ''} the QR code or tap${name ? 's' : ''} by NFC.`;
}

function carrySentence(
  carrier: SendCarrier,
  name: string | null,
  isRequest: boolean,
  serverHost: string | null
): string {
  switch (carrier) {
    case 'nostr':
      return name ? `Sent to ${name} over Nostr.` : 'Sent over Nostr.';
    case 'bluetooth':
      return name ? `Sent to ${name} over Bluetooth.` : 'Sent over Bluetooth.';
    case 'server':
      return serverHost ? `Sent to ${serverHost}.` : "Sent to the requester's server.";
    case 'scan':
      return isRequest ? 'You hand it over yourself.' : scanHandOverSentence(name);
  }
}

export function describeSendDelivery(input: SendDeliveryInput): SendDelivery | null {
  const { destination, lockMode, locked, recipientName, carrier } = input;
  const serverHost = input.serverHost ?? null;
  if (lockMode === 'hidden') return null;

  // A lock is a swap whatever is held, so unread notes change nothing for it.
  const notesUnavailable = input.notesUnavailable === true && !locked;
  const canSendOffline = notesUnavailable ? null : input.canSendOffline;
  const isRequest = destination === 'paymentRequest';
  const needsMint = locked ? true : canSendOffline === null ? null : !canSendOffline;
  const carrierOffline = OFFLINE_CARRIERS.includes(carrier);
  const network =
    needsMint === true || !carrierOffline
      ? 'needed'
      : needsMint === false
        ? 'not-needed'
        : 'unknown';

  const lockedTo = isRequest
    ? 'Locked by the request'
    : `Locked to ${recipientName ?? 'their key'}`;
  const state = notesUnavailable
    ? 'Notes unavailable'
    : network === 'not-needed'
      ? 'No internet needed'
      : network === 'needed'
        ? 'Needs internet'
        : 'Not locked';
  const headline = locked ? `${lockedTo} · needs internet` : state;

  const make = locked
    ? 'The mint applies the lock. '
    : notesUnavailable
      ? `${NOTES_UNAVAILABLE} `
      : needsMint === true
        ? 'The mint makes this amount. '
        : '';

  return {
    lock: locked ? 'locked' : 'unlocked',
    needsMint,
    carrier,
    network,
    headline,
    detail: `${make}${carrySentence(carrier, recipientName, isRequest, serverHost)}`,
    ...(notesUnavailable ? { caution: `Notes unavailable. ${NOTES_UNAVAILABLE}` } : {}),
  };
}
