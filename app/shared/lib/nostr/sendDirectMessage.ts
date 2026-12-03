/**
 * @fileoverview Sovran-side NIP-17 direct-message publisher.
 *
 * Decodes an nprofile, builds a kind-1059 gift wrap via `buildRecipientGiftWrap`
 * (no sender self-copy — payment-request DMs don't need one), and publishes
 * through nostr-tools' `SimplePool`. Resolves once the first relay accepts;
 * rejects once every relay rejects, or with a `TimeoutError` if no relay
 * accepts within `timeoutMs`.
 *
 * Real-world relay availability is poor: public relays regularly stall on
 * publish under load. nostr-tools'
 * per-relay promises may never settle when the socket stalls (no heartbeat),
 * and `Promise.any` only rejects when every relay rejects, so a fully-stalled
 * relay set leaves the caller's await hanging until TCP eventually fails. We
 * bound the publish with `withTimeout` so the caller always gets a definite
 * answer.
 *
 * Where the wrap goes is NIP-17's decision, not ours. The nprofile's own relay
 * hints win: in a NUT-18 request the payee named that target themselves, which
 * is a stronger statement of "reach me here" than anything we could look up.
 * With no hints we fall back to their `kind:10050` DM relay list, and with
 * neither we refuse — NIP-17 makes a missing list mean "not ready to receive",
 * and this payload carries live proofs, so guessing a relay set spends the
 * sender's ecash into a mailbox the payee never opens.
 *
 * A new payment goes only to `wss://` relays, hints and `kind:10050` alike. The
 * wrap is encrypted on any of them, but over a plain `ws://` connection anyone
 * on the path sees who is being paid, and from which address. An envelope
 * saved before this rule keeps the relays it was prepared with.
 *
 * The relay pool and the DM-relay lookup are injected through
 * `createDirectMessageSender`, so tests can supply fakes;
 * `sendDirectMessageToRelays` is the app's `SimplePool` wiring.
 */

import { z } from 'zod';
import { SimplePool } from 'nostr-tools/pool';

import { parseNostrRecipient, withTimeout } from 'wallet';

import { nostrLog } from '@/shared/lib/logger';
import { createDmRelayResolver } from '@/shared/lib/nostr/dmRelayDiscovery';

import { DEFAULT_RELAYS } from '@/shared/lib/nostr/outbox/defaults';
import { normalizeDmRelay } from '@/shared/lib/nostr/outbox/nip17DmRelays';
import { buildRecipientGiftWrap } from './nip17';

/**
 * The relay set we advertise as our own inbox: embedded as the relay hints in
 * the NUT-18 nostr-transport nprofiles we hand out, and queried when we need to
 * discover somebody else's `kind:10050`.
 *
 * Derived directly from `DEFAULT_RELAYS` (excluding Vertex, which is a DVM
 * people-search relay and not read by our payment inbox) so every advertised
 * hint is a relay Sovran's payment inbox actually listens on.
 *
 * It is deliberately not a publish target for a counterparty's DM. Our own
 * requests always carry these as hints, so a hint-less nprofile is always
 * somebody else's, and these relays say nothing about where *they* read.
 */
export const PAYMENT_RELAYS: readonly string[] = DEFAULT_RELAYS;

/** How long to wait for the first relay OK before failing the publish. */
const DEFAULT_PUBLISH_TIMEOUT_MS = 15_000;

/** The slice of nostr-tools' `SimplePool` this publisher needs. */
export type DirectMessageRelayPool = Pick<SimplePool, 'publish' | 'close'>;

/**
 * The recipient declared no inbox: no relay hints on their nprofile and no
 * `kind:10050` DM relay list. NIP-17 says not to send, and the caller
 * (`executePaymentRequest`) rolls the prepared proofs back on this throw.
 */
export class NoDirectMessageRelaysError extends Error {
  readonly pubkey: string;
  /** `plainOnly`: they did declare relays, but none over `wss://`. */
  constructor(pubkey: string, plainOnly = false) {
    super(
      plainOnly
        ? "This contact can only be reached over a connection that isn't secure, so the payment wasn't sent."
        : "This contact hasn't published where to reach them, so the payment wasn't sent."
    );
    this.name = 'NoDirectMessageRelaysError';
    this.pubkey = pubkey;
  }
}

/** What one publish carries, for the saved envelope and for the hints read into it. */
const MAX_PUBLISH_RELAYS = 32;
const MAX_RELAY_URL_LENGTH = 2048;

/** A relay url a new payment may be sent to: one the pool can take, over `wss://`. */
const isSecureRelay = (url: string) => normalizeDmRelay(url)?.startsWith('wss://') ?? false;

export const PreparedDirectMessageSchema = z.object({
  event: z.object({
    id: z.string().regex(/^[0-9a-f]{64}$/),
    pubkey: z.string().regex(/^[0-9a-f]{64}$/),
    sig: z.string().regex(/^[0-9a-f]{128}$/),
    kind: z.literal(1059),
    created_at: z.number().int(),
    tags: z.array(z.array(z.string().max(2048)).max(8)).max(32),
    content: z.string().max(256_000),
  }),
  relays: z.array(z.string().max(MAX_RELAY_URL_LENGTH)).min(1).max(MAX_PUBLISH_RELAYS),
});
type PreparedDirectMessage = z.infer<typeof PreparedDirectMessageSchema>;

interface SendDirectMessageParams {
  senderPrivateKey: Uint8Array;
  nprofile: string;
  message: string;
  timeoutMs?: number;
}

/**
 * A payment request's nostr target is normally an nprofile, but payers also
 * meet a bare npub or hex key (NUT-26 can carry the key without relays, and
 * Macadamia accepts both). Those carry no hints, so `kind:10050` decides.
 * Read by the wallet's own parser, the one that chose this transport and
 * named its payee, so the three cannot disagree about a target.
 */
function recipientOf(target: string): { pubkey: string; relays?: string[] } {
  const recipient = parseNostrRecipient(target);
  if (recipient) return recipient;
  nostrLog.warn('nostr.sendDirectMessage.invalidNprofile', {
    inputPreview: target.trim().slice(0, 30),
  });
  throw new Error('Invalid nprofile format');
}

/**
 * Build a DM publisher over an injected relay-pool factory. Each publish opens
 * a pool, publishes, and closes the relays it used.
 */
export function createDirectMessageSender(deps: {
  openPool: () => DirectMessageRelayPool;
  /** NIP-17 `kind:10050` lookup, used only when the nprofile carries no hints. */
  resolveDmRelays: (pubkey: string) => Promise<string[]>;
}) {
  async function prepare(params: SendDirectMessageParams): Promise<PreparedDirectMessage> {
    const { pubkey, relays } = recipientOf(params.nprofile);
    // The payee wrote the hints, and the pool and the saved envelope each fail
    // whole on one they cannot take: a hint that is no relay url is left out,
    // as it is from a kind:10050 list, and so are those past what a publish carries.
    const named = [...new Set(relays ?? [])].filter(
      (url) => url.length <= MAX_RELAY_URL_LENGTH && normalizeDmRelay(url) !== null
    );
    const hinted = named.filter(isSecureRelay).slice(0, MAX_PUBLISH_RELAYS);
    // No hints: ask the recipient where they read DMs. Never guess — a wrap on
    // the wrong relay is spent ecash the payee will never see.
    const listed = hinted.length > 0 ? [] : await deps.resolveDmRelays(pubkey);
    const uniqueRelays = [...new Set(hinted.length > 0 ? hinted : listed.filter(isSecureRelay))];

    nostrLog.info('nostr.sendDirectMessage.publish', {
      pubkeyPreview: pubkey.slice(0, 12) + '…',
      relayCount: uniqueRelays.length,
      source: hinted.length > 0 ? 'nprofile' : 'kind10050',
    });

    if (uniqueRelays.length === 0) {
      nostrLog.warn('nostr.sendDirectMessage.noDeclaredRelays', {
        pubkeyPreview: pubkey.slice(0, 12) + '…',
      });
      throw new NoDirectMessageRelaysError(pubkey, named.length + listed.length > 0);
    }

    const { recipientWrap } = buildRecipientGiftWrap({
      content: params.message,
      senderPrivateKey: params.senderPrivateKey,
      recipientPublicKey: pubkey,
    });

    return PreparedDirectMessageSchema.parse({ event: recipientWrap, relays: uniqueRelays });
  }

  async function publish(prepared: PreparedDirectMessage, timeoutMs = DEFAULT_PUBLISH_TIMEOUT_MS) {
    const pool = deps.openPool();
    try {
      await withTimeout(
        Promise.any(pool.publish(prepared.relays, prepared.event)),
        timeoutMs,
        'sendDirectMessage publish'
      );
      nostrLog.info('nostr.sendDirectMessage.published');
    } finally {
      pool.close(prepared.relays);
    }
  }
  // Callers needing durable retries persist prepare() before the first publish.
  return Object.assign(
    async (params: SendDirectMessageParams) => publish(await prepare(params), params.timeoutMs),
    { prepare, publish }
  );
}

/** App wiring: a short-lived nostr-tools `SimplePool` per publish, and a
 *  `kind:10050` lookup over the relays we already keep open for payments. */
export const sendDirectMessageToRelays = createDirectMessageSender({
  openPool: () => new SimplePool(),
  resolveDmRelays: createDmRelayResolver({
    openPool: () => new SimplePool(),
    discoveryRelays: PAYMENT_RELAYS,
  }),
});
