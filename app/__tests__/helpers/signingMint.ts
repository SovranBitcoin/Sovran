import {
  createBlindSignature,
  createNewMintKeys,
  pointFromHex,
  serializeMintKeys,
} from '@cashu/cashu-ts';
import type { WebSocketLike } from '@cashu/coco-core';

/**
 * A mint that signs, faked at the HTTP boundary, for tests that run the real
 * Coco over its in-memory storage. It holds Lightning quotes the test marks
 * paid (NUT-04) and issues each one once.
 */
export function signingMint() {
  const keys = createNewMintKeys(10, new Uint8Array(32).fill(7), { unit: 'sat' });
  const keyset = { id: keys.keysetId, unit: 'sat', active: true, input_fee_ppk: 0 };
  const quotes = new Map<string, { amount: number; paid: boolean; issued: boolean }>();
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

  const mint = {
    quotes,
    /** Requests to issue ecash, whether or not the mint agreed. */
    issueRequests: 0,
    historicalBolt11: false,
    /** False: the mint answers nothing, as when it is down or the phone is offline. */
    reachable: true,
    /** The quote as the mint answers a lookup (NUT-04, NUT-23). */
    quote(id: string) {
      const quote = quotes.get(id);
      if (!quote) return null;
      return {
        quote: id,
        method: 'bolt11',
        request: 'lnbc1fixture',
        unit: 'sat',
        amount: quote.amount,
        expiry: 1_700_000_000,
        state: quote.issued ? 'ISSUED' : quote.paid ? 'PAID' : 'UNPAID',
        amount_paid: quote.paid ? quote.amount : 0,
        amount_issued: quote.issued ? quote.amount : 0,
        updated_at: null,
      };
    },
    async fetch(input: unknown, init?: { body?: unknown }): Promise<Response> {
      if (!mint.reachable) throw new TypeError('Network request failed');
      const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
      if (path === '/v1/info') {
        return json({
          name: 'Signing mint',
          pubkey: `02${'a'.repeat(64)}`,
          version: 'test/1',
          contact: [],
          nuts: {
            4: { methods: [{ method: 'bolt11', unit: 'sat' }], disabled: false },
            5: { methods: [], disabled: false },
          },
        });
      }
      if (path === '/v1/keysets') return json({ keysets: [keyset] });
      if (path.startsWith('/v1/keys')) {
        return json({ keysets: [{ ...keyset, keys: serializeMintKeys(keys.pubKeys) }] });
      }
      if (path.startsWith('/v1/mint/quote/bolt11/')) {
        const quote = mint.quote(path.slice('/v1/mint/quote/bolt11/'.length));
        if (quote && mint.historicalBolt11) {
          const { quote: id, request, state, expiry } = quote;
          return json({ quote: id, request, state, paid: state !== 'UNPAID', expiry });
        }
        // What nutshell sends for a quote it does not have.
        return quote ? json(quote) : json({ detail: 'quote not found', code: 0 }, 400);
      }
      if (path === '/v1/mint/bolt11') {
        mint.issueRequests += 1;
        const body = JSON.parse(String(init?.body)) as {
          quote: string;
          outputs: { amount: number; B_: string }[];
        };
        const quote = quotes.get(body.quote);
        if (!quote?.paid) return json({ detail: 'quote not paid', code: 20001 }, 400);
        if (quote.issued) return json({ detail: 'quote already issued', code: 20002 }, 400);
        quote.issued = true;
        return json({
          signatures: body.outputs.map(({ amount, B_ }) => {
            const { C_ } = createBlindSignature(
              pointFromHex(B_),
              keys.privKeys[String(amount)],
              keys.keysetId
            );
            return { id: keys.keysetId, amount, C_: C_.toHex(true) };
          }),
        });
      }
      return json({ detail: `unhandled ${path}` }, 404);
    },
    /** A socket that never opens: Coco falls back to asking over HTTP. */
    socket(): WebSocketLike {
      return {
        send: () => undefined,
        close: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      };
    },
  };
  return mint;
}
