import { useEffect, useState } from 'react';

import { useManagerContext } from '@cashu/coco-react';

import { cashuLog } from '@/shared/lib/logger';

/** How long the local quote row may take before the screen goes on without it. */
const READ_TIMEOUT_MS = 1000;

/** A melt quote's expiry (unix seconds), and what is known of it. */
interface MeltQuoteExpiry {
  /** Absent when the quote has none, or when none could be read. */
  expiry: number | undefined;
  /**
   * The quote row is being read, for READ_TIMEOUT_MS at most. Until then
   * nothing may be said about the payment: no title, no live Pay.
   */
  reading: boolean;
}

const validExpiry = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/**
 * The expiry of the quote a melt entry stands on. A live preview carries it
 * (`meltQuoteExpiresAt`, from the payment flow's own quote); otherwise it is
 * read once from the LOCAL quote row: no mint request. No quote at all has
 * no expiry. A read that lands late still counts. The value belongs to the
 * quote it was read for, never to the next one, so a stale expiry is not drawn
 * on another payment.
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
    if (!key) return;
    const timer = setTimeout(
      () => setRead((held) => (held?.key === key ? held : { key, expiry: undefined })),
      READ_TIMEOUT_MS
    );
    return () => clearTimeout(timer);
  }, [key]);

  useEffect(() => {
    if (!manager || !mintUrl || !quoteId || !key) return;
    let mounted = true;
    manager.quotes.melt
      .get({ mintUrl, quoteId })
      .then((quote) => {
        if (!mounted) return;
        setRead({ key, expiry: validExpiry((quote as { expiry?: unknown } | null)?.expiry) });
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

  if (carriedExpiry !== undefined) return { expiry: carriedExpiry, reading: false };
  if (!key) return { expiry: undefined, reading: false };
  return read?.key === key
    ? { expiry: read.expiry, reading: false }
    : { expiry: undefined, reading: true };
}
