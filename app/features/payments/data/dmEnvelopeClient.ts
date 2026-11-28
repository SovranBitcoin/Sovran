/**
 * The viewer's opaque DM inbox, as the ecash auto-redeem reads it. Decryption
 * and peer filtering stay on-device.
 *
 * The inbox is an INDEX only: it returns the opaque encrypted envelopes (kind
 * 1059 gift wraps + kind 4 legacy) that reference the viewer. Decryption,
 * sender identification, and bucketing stay client-side in `dmDecryptPipeline`.
 *
 * Reads go through the payment inbox (`paymentInbox.ts`), not the social data
 * layer: ecash in a message is money and must keep arriving whatever
 * Settings → Network has switched off.
 */
import type { facade } from 'nostr';

import type { DmEnvelope, DmEnvelopePage } from './dmEnvelopeTypes';
import { paymentLog } from '@/shared/lib/logger';
import { getPaymentInbox } from '@/shared/lib/nostr/paymentInbox';

const EMPTY_PAGE: DmEnvelopePage = { envelopes: [], hasNextPage: false };

/** Map a resolved answer to the app's `DmEnvelopePage`. A relay cannot page
 *  gift wraps (their dates are randomised), says so with a null cursor, and
 *  has by then returned everything it holds for the request: that page is the
 *  last. Asking again would have every relay send the same inbox a second
 *  time. A transport that does page keeps going while pages hold envelopes. */
function toDmEnvelopePage(resolved: facade.ResolvedDmEnvelopes): DmEnvelopePage {
  const envelopes: DmEnvelope[] = resolved.envelopes.map((e) => ({
    id: e.id,
    pubkey: e.pubkey,
    kind: e.kind,
    createdAt: e.createdAtSec,
    content: e.content,
    tags: e.tags,
    ...(e.sig ? { sig: e.sig } : {}),
  }));
  return {
    envelopes,
    hasNextPage: envelopes.length > 0 && resolved.cursor !== null,
    ...(resolved.received === undefined ? {} : { received: resolved.received }),
    ...(resolved.incompleteRelays?.length ? { incompleteRelays: resolved.incompleteRelays } : {}),
  };
}

/**
 * DM envelopes addressed to the viewer (kind 1059/4 by `#p`), from the relays.
 *
 * Always the whole inbox, from each relay to the end of what it holds: no
 * `since` and no limit. A gift wrap's `created_at` is not when a relay got it
 * (it is backdated, may be published days late, and relays copy events to each
 * other late), so no date bound can be shown to cover what a relay holds.
 * Reading it all again is cheap: a wrap already seen costs no signature check
 * and no decryption. The envelopes stay opaque; decryption happens above in
 * `dmDecryptPipeline`.
 *
 * The page is what a majority of relays returned. A slower relay keeps being
 * read to its end and its envelopes come through `onLate`; one that did not
 * answer is named in `incompleteRelays` and can be read again alone (`relays`).
 */
export async function fetchDmEnvelopes(args: {
  viewer: string;
  until?: number;
  limit?: number;
  refresh?: boolean;
  signal?: AbortSignal;
  readId?: string;
  /** Read only these relays. */
  relays?: readonly string[];
  /** A relay finished after the page was handed over: its new envelopes, and whether it reached its end. */
  onLate?: (page: DmEnvelopePage, relay: { url: string; complete: boolean }) => void;
}): Promise<DmEnvelopePage> {
  const layer = getPaymentInbox();
  if (!layer) {
    paymentLog.debug('payment.dm.envelopes.no_tiers');
    return EMPTY_PAGE;
  }
  // The app's `until` (wrap arrival seconds) becomes the cursor; a relay does
  // not honour it and returns its whole inbox.
  const { onLate } = args;
  const result = await layer.getDmEnvelopes({
    viewerPubkey: args.viewer,
    ...(typeof args.until === 'number' ? { cursor: { createdAt: args.until, id: '' } } : {}),
    ...(args.relays ? { relays: args.relays } : {}),
    ...(onLate
      ? {
          onLateEnvelopes: (
            envelopes: facade.DmEnvelope[],
            relay: { url: string; complete: boolean }
          ) => onLate(toDmEnvelopePage({ tier: 'relay', envelopes, cursor: null }), relay),
        }
      : {}),
    ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
    ...(args.refresh ? { refresh: true } : {}),
    ...(args.signal ? { signal: args.signal } : {}),
    ...(args.readId ? { readId: args.readId } : {}),
  });
  return result.match(
    (resolved) => {
      paymentLog.debug('payment.dm.envelopes.resolved', {
        tier: resolved.tier,
        envelopes: resolved.envelopes.length,
      });
      return toDmEnvelopePage(resolved);
    },
    (error) => {
      paymentLog.debug('payment.dm.envelopes.exhausted', {
        attempts: error.attempts.map((a) => `${a.tier}=${a.outcome}`),
      });
      throw new Error('Message history is unavailable', { cause: error });
    }
  );
}

/**
 * Live push of envelopes addressed to the viewer. Each arrival is delivered as
 * a one-envelope page so the consumer's existing decrypt path handles it;
 * dedupe is the consumer's (seen-id set). A dropped relay socket is
 * re-attached with backoff and asks that relay for the whole inbox again: a
 * wrap stored while the socket was down can carry any date. Wraps already
 * delivered are dropped by id before any signature check. Returns an
 * unsubscribe.
 */
export function subscribeDmEnvelopesLive(
  viewer: string,
  onPage: (page: DmEnvelopePage) => void
): () => void {
  const layer = getPaymentInbox();
  if (!layer || !viewer) return () => {};
  return layer.subscribeDmEnvelopes({ viewerPubkey: viewer }, (envelope) => {
    const page = toDmEnvelopePage({ tier: 'relay', envelopes: [envelope], cursor: null });
    paymentLog.debug('payment.dm.envelopes.live', { envelopes: page.envelopes.length });
    onPage(page);
  });
}
