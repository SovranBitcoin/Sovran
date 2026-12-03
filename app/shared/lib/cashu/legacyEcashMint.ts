import { CheckStateEnum, Mint, MintOperationError, MintQuoteState, Wallet } from '@cashu/cashu-ts';
import { z } from 'zod';
import { LegacyClaimFault, type LegacyClaimPorts } from 'wallet';

/**
 * Whether a mint's refusal says it has no such quote. Neither mint has an
 * error code for this, so its wording is all there is:
 *
 * - nutshell raises a plain exception, sent as code 0, "quote not found";
 * - cdk sends code 50000, "Unknown quote". It sends the same code for
 *   "Payment state is unknown" and for database and backend failures, which
 *   say nothing about whether ecash is waiting.
 *
 * Any other refusal is not an answer. The invoice is asked about again and,
 * if it never resolves, keeps the old row.
 */
function saysQuoteIsUnknown(error: unknown): boolean {
  if (!(error instanceof MintOperationError)) return false;
  return (
    (error.code === 0 && error.message === 'quote not found') ||
    (error.code === 50000 && error.message === 'Unknown quote')
  );
}

/**
 * The three questions the redux-era claim puts to a mint. All are reads that
 * any mint answers without the wallet trusting it or holding its keys: proof
 * states are asked by the hash of each secret (NUT-07), and a quote by its id.
 */

/** A mint that has not answered by now counts as unreachable for this launch. */
const MINT_DEADLINE_MS = 15_000;

async function withDeadline<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new LegacyClaimFault('transient')), MINT_DEADLINE_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Proofs per NUT-07 request, as cashu-ts batches them. One request, one deadline. */
const STATE_BATCH_SIZE = 500;

// Nutshell 0.16's BOLT11 response predates amount, unit and the accounting pair.
const HistoricalPaidQuote = z.strictObject({
  quote: z.string(),
  request: z.string().min(1),
  paid: z.literal(true),
  state: z.enum(['PAID', 'ISSUED']),
  expiry: z.number().int().nonnegative().nullable(),
});

export const legacyEcashMint: LegacyClaimPorts['mint'] = {
  async checkStates(mintUrl, proofs) {
    const wallet = new Wallet(mintUrl);
    const states = [];
    // One at a time, so a large group at a slow mint is never one race against one deadline.
    for (let start = 0; start < proofs.length; start += STATE_BATCH_SIZE) {
      const batch = proofs.slice(start, start + STATE_BATCH_SIZE);
      states.push(
        ...(await withDeadline(
          wallet.checkProofsStates(batch.map(({ id, secret }) => ({ id, secret })))
        ))
      );
    }
    return states.map(({ state }) =>
      state === CheckStateEnum.SPENT
        ? 'SPENT'
        : state === CheckStateEnum.UNSPENT
          ? 'UNSPENT'
          : 'PENDING'
    );
  },

  async keysetUnits(mintUrl) {
    const { keysets } = await withDeadline(new Mint(mintUrl).getKeySets());
    return new Map(keysets.map((keyset) => [keyset.id, keyset.unit]));
  },

  async quoteState({ mintUrl, mintQuoteId, amount, unit }) {
    try {
      // Inspect the wire pair before cashu-ts can derive both counters from state
      // when just one is absent. Keep its normal HTTP error handling.
      let partialAccounting = false;
      // Keep cashu-ts's mint transport and its HTTP error contract.
      // eslint-disable-next-line no-restricted-properties
      const fetchFromMint = globalThis.fetch;
      const mint = new Mint(mintUrl, {
        requestFetch: Object.assign(
          async (...args: Parameters<typeof fetch>) => {
            const response = await fetchFromMint(...args);
            if (!response.ok) return response;
            const raw: unknown = await response.clone().json();
            if (!raw || typeof raw !== 'object') return response;
            const hasAccounting = 'amount_paid' in raw || 'amount_issued' in raw;
            if (hasAccounting) {
              partialAccounting =
                Reflect.get(raw, 'amount_paid') == null ||
                Reflect.get(raw, 'amount_issued') == null;
              return response;
            }
            const historical = HistoricalPaidQuote.safeParse(raw);
            if (historical.success && historical.data.quote === mintQuoteId) {
              return new Response(JSON.stringify({ ...historical.data, amount, unit }));
            }
            return response;
          },
          { preconnect: fetchFromMint.preconnect }
        ),
      });
      const quote = await withDeadline(mint.checkMintQuoteBolt11(mintQuoteId));
      // An answer about some other quote is no answer, and must never be minted from.
      if (
        partialAccounting ||
        quote.quote !== mintQuoteId ||
        !quote.amount.equals(amount) ||
        quote.unit !== unit
      )
        throw new LegacyClaimFault('transient');
      const { state, expiry, amount_paid: paid, amount_issued: issued } = quote;
      const expirySec = typeof expiry === 'number' && Number.isFinite(expiry) ? expiry : null;
      if (state === MintQuoteState.PAID && paid.equals(amount) && issued.isZero())
        return { state: 'paid', expirySec, quote };
      if (state === MintQuoteState.ISSUED && paid.equals(amount) && issued.equals(amount))
        return { state: 'issued', expirySec };
      if (state === MintQuoteState.UNPAID && paid.isZero() && issued.isZero())
        return { state: 'unpaid', expirySec };
      // A state this wallet does not know proves nothing.
      throw new LegacyClaimFault('transient');
    } catch (error) {
      if (saysQuoteIsUnknown(error)) return { state: 'unknown-quote', expirySec: null };
      throw error;
    }
  },
};
