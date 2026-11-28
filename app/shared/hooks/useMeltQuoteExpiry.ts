import { useEffect, useState } from 'react';

import { useManagerContext } from '@cashu/coco-react';

import { cashuLog } from '@/shared/lib/logger';

/** A melt quote's expiry (unix seconds), and whether it is known yet. */
export interface MeltQuoteExpiry {
  expiry: number | undefined;
  /**
   * False only while the quote row is being read. Until then nothing may be
   * said about whether the quote can still be paid: no title, no live Pay.
   */
  known: boolean;
}

const validExpiry = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;

/**
 * The expiry of the quote a melt entry stands on. A live preview carries it
 * (`meltQuoteExpiresAt`, from the payment flow's own quote); otherwise it is
 * read once from the LOCAL quote row: no mint request. Unknown until that read
 * lands; known and undefined for a quote this wallet has no row for, or no
 * quote at all. The value belongs to the quote it was read for, never to the
 * next one, so a stale expiry is not drawn on another payment.
 */
export function useMeltQuoteExpiry(
  mintUrl: string | null | undefined,
  entry: { quoteId?: string; metadata?: Record<string, string> } | null | undefined
): MeltQuoteExpiry {
  const previewQuoteId = entry?.metadata?.meltQuoteId;
  const quoteId = entry?.quoteId || previewQuoteId;
  // Only while the entry still stands on the quote the preview was made with.
  const carried = quoteId === previewQuoteId ? entry?.metadata?.meltQuoteExpiresAt : undefined;
  const { manager } = useManagerContext();
  const carriedExpiry = validExpiry(Number(carried));
  const key = carriedExpiry === undefined && mintUrl && quoteId ? `${mintUrl}|${quoteId}` : null;
  const [read, setRead] = useState<{ key: string; expiry: number | undefined } | null>(null);

  useEffect(() => {
    if (!manager || !mintUrl || !quoteId || !key) return;
    let mounted = true;
    manager.quotes.melt
      .get({ mintUrl, quoteId })
      .then((quote) => {
        if (mounted) {
          setRead({ key, expiry: validExpiry((quote as { expiry?: unknown } | null)?.expiry) });
        }
      })
      .catch((error: unknown) => {
        cashuLog.warn('send.melt_quote.expiry_read_failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        // Nothing more will be learned; the screen goes on without it.
        if (mounted) setRead({ key, expiry: undefined });
      });
    return () => {
      mounted = false;
    };
  }, [manager, mintUrl, quoteId, key]);

  if (carriedExpiry !== undefined) return { expiry: carriedExpiry, known: true };
  if (!key) return { expiry: undefined, known: true };
  return read && read.key === key
    ? { expiry: read.expiry, known: true }
    : { expiry: undefined, known: false };
}
