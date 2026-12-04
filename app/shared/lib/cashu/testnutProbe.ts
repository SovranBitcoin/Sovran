/**
 * Local test-mint detector. A FakeWallet mint marks an unpaid 1-unit NUT-04
 * bolt11 quote PAID without anyone paying it (at once or within ~1–2 s), and a
 * mint on testnet, signet, regtest or simnet hands out an invoice for that network.
 * A real mainnet Lightning mint does neither.
 */
import { z } from 'zod';
import { parseWith } from '@sovranbitcoin/schemas';
import { decodeBolt11Invoice } from 'wallet';
import { fetchJson } from '@/shared/lib/apiClient';
import { isKnownTestnutHost } from './knownTestnutHosts';

export { isKnownTestnutHost };

const DEFAULT_PROBE_DELAY_MS = 2_500;
const DEFAULT_TIMEOUT_MS = 5_000;

const KeysetsSchema = z.looseObject({
  keysets: z
    .array(
      z.looseObject({
        unit: z.string().optional(),
        active: z.boolean().optional(),
      })
    )
    .optional(),
});

const QuoteSchema = z.looseObject({
  quote: z.string().optional(),
  request: z.string().optional().catch(undefined),
  state: z.string().optional(),
  paid: z.boolean().optional(),
});

const parseKeysets = parseWith(KeysetsSchema, 'mint/v1/keysets');
const parseQuote = parseWith(QuoteSchema, 'mint/v1/mint/quote/bolt11');

type QuotePayload = z.infer<typeof QuoteSchema>;

/**
 * A well-formed invoice for testnet, signet, regtest or lnd's simnet (`lntb`, `lntbs`, `lnbcrt`,
 * `lnsb`) is test money. The networks are named and the decoder checks the encoding, so other
 * `ln…` strings (`lnurl1…`, a BOLT 12 `lno1…`, a bare `lntb1q`) are no verdict.
 */
const forTestNetwork = (invoice = '') =>
  /^ln(tbs?|bcrt|sb)\d/i.test(invoice) && decodeBolt11Invoice(invoice) !== null;

function interpretQuoteState(payload: QuotePayload): boolean | null {
  if (payload.paid === true) return true;
  if (typeof payload.state === 'string') {
    const upper = payload.state.toUpperCase();
    if (upper === 'PAID' || upper === 'ISSUED') return true;
    if (upper === 'UNPAID') return false;
  }
  if (payload.paid === false) return false;
  return null;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function pickProbeUnit(
  baseUrl: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<string> {
  const result = await fetchJson(
    `${baseUrl}/v1/keysets`,
    parseKeysets,
    'mint/testnut/keysets',
    { method: 'GET' },
    { signal, timeoutMs }
  );
  if (result.isErr()) return 'sat';
  const keysets = result.value.keysets ?? [];
  const activeUnits = keysets
    .filter((ks) => ks.active !== false && typeof ks.unit === 'string' && ks.unit !== 'auth')
    .map((ks) => (ks.unit as string).toLowerCase());
  if (activeUnits.includes('sat')) return 'sat';
  return activeUnits[0] ?? 'sat';
}

interface ProbeMintTestnutOptions {
  signal?: AbortSignal;
  delayMs?: number;
  timeoutMs?: number;
}

/**
 * Probe one mint via NUT-04: `true` for a known testnut host, a test-network
 * invoice or an unpaid quote that turns PAID; `false` if it stays UNPAID;
 * `null` if the mint is unreachable, aborted or unsupported.
 */
export async function probeMintTestnut(
  mintUrl: string,
  options: ProbeMintTestnutOptions = {}
): Promise<boolean | null> {
  if (isKnownTestnutHost(mintUrl)) return true;
  const { signal, delayMs = DEFAULT_PROBE_DELAY_MS, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  if (signal?.aborted) return null;

  const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(mintUrl) ? mintUrl : `https://${mintUrl}`;
  const baseUrl = normalized.replace(/\/+$/, '');
  const unit = await pickProbeUnit(baseUrl, timeoutMs, signal);
  if (signal?.aborted) return null;

  const created = await fetchJson(
    `${baseUrl}/v1/mint/quote/bolt11`,
    parseQuote,
    'mint/testnut/quote_create',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 1, unit }),
    },
    { signal, timeoutMs }
  );
  if (created.isErr()) return null;

  const immediate = interpretQuoteState(created.value);
  if (immediate === true || forTestNetwork(created.value.request)) return true;

  const quoteId = created.value.quote;
  if (!quoteId) return immediate;

  const completed = await abortableDelay(delayMs, signal);
  if (!completed) return null;

  const checked = await fetchJson(
    `${baseUrl}/v1/mint/quote/bolt11/${encodeURIComponent(quoteId)}`,
    parseQuote,
    'mint/testnut/quote_check',
    { method: 'GET' },
    { signal, timeoutMs }
  );
  if (checked.isErr()) return null;
  return interpretQuoteState(checked.value);
}
