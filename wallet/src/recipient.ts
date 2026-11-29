// ---------------------------------------------------------------------------
// Recipient resolution — Lightning Address → Nostr pubkey
//
// Source: NIP-05 only (`/.well-known/nostr.json?name=<local>`).
//
// LNURL pay-params also carry a `nostrPubkey` field, but it is NOT the
// recipient's identity — per NIP-57:
//
//   "nostrPubkey is the nostr pubkey your server will use to sign zap
//    receipt events"
//
// Every user of a given LN-address provider shares the same `nostrPubkey`
// (the server's zap-receipt signing key). Using it would show the same
// "Pay <provider>" header for every recipient on the same domain. NIP-05
// is the only signal that maps the local-part to a per-user identity.
//
// Best-effort: any failure (timeout, non-2xx, schema mismatch, missing
// `names[<local>]` entry) returns `null`. The amount-entry screen reads
// this value cosmetically — the melt flow does not depend on it.
// ---------------------------------------------------------------------------

import * as nip19 from 'nostr-tools/nip19';
import { getConversationKey } from 'nostr-tools/nip44';
import { parseLightningAddress } from './lnurl';
import { logger } from './logger';
import { fetchNip05Pubkey } from './nip05';
import { type RequestControls } from './safeFetch';

/** Any valid secret key: only whether the other side's key lifts matters. */
const ANY_SECRET_KEY = new Uint8Array(32).fill(1);

/** What a hex pubkey, `npub1…` or `nprofile1…` (optionally `nostr:`) decodes to. */
function decodeNostrIdentity(
  input: string,
): { pubkey: string; relays?: string[] } | undefined {
  const value = input.trim().replace(/^nostr:/i, '');
  if (/^[0-9a-f]{64}$/i.test(value)) return { pubkey: value.toLowerCase() };
  try {
    const decoded = nip19.decode(value);
    if (decoded.type === 'npub') return { pubkey: decoded.data };
    if (decoded.type === 'nprofile') return decoded.data;
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Who a payment request's Nostr target names, when a message can be sent to
 * them: a key of exactly 32 bytes that is the x of a point on the curve, and
 * the relays an nprofile carries. An npub can decode to fewer bytes, and
 * most 32-byte strings are no key; NIP-44 encryption to either fails, so
 * neither is a recipient (the check is the lift that encryption starts with).
 *
 * The one reading of a target: the transport choice, the payee shown and the
 * direct-message sender all ask it, so it is usable for all of them or none.
 */
export function parseNostrRecipient(
  input: string,
): { pubkey: string; relays?: string[] } | undefined {
  const recipient = decodeNostrIdentity(input);
  if (!recipient || !/^[0-9a-f]{64}$/.test(recipient.pubkey)) return undefined;
  try {
    getConversationKey(ANY_SECRET_KEY, recipient.pubkey);
    return recipient;
  } catch {
    return undefined;
  }
}

/**
 * Normalize a Nostr identity string (hex pubkey, `npub1…`, `nprofile1…`,
 * optionally `nostr:`-prefixed) to a lowercase x-only hex pubkey, for
 * display and matching. Undefined when the input is none of those.
 */
export function normalizeNostrPubkey(input: string): string | undefined {
  return decodeNostrIdentity(input)?.pubkey;
}

/**
 * Best-effort: resolve a melt target to a recipient Nostr hex pubkey for
 * UI use only. Returns `null` for non-Lightning-Address targets (bech32
 * LNURL, BOLT-11, ecash tokens, payment requests) — those flows already
 * carry richer recipient signals through other channels.
 */
export async function resolveRecipientPubkey(
  meltTarget: string,
  controls: RequestControls = {}
): Promise<string | null> {
  if (!parseLightningAddress(meltTarget)) return null;

  const nip05 = await fetchNip05Pubkey(meltTarget, controls);
  if (nip05) {
    logger.debug('recipient.resolved.nip05');
  }
  return nip05;
}
