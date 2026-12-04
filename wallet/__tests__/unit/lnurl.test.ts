/**
 * DO NOT modify tests to make them pass.
 * Tests define expected behavior — they are the specification.
 * If a test fails, fix the implementation, not the test.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * lnurl.ts — LNURL trust boundary
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * `requestInvoiceFromLnurl` sits on the melt critical path: a hostile
 * lightning-address provider that returns a bolt11 encoding 100k sats when
 * the user asked for 100 would otherwise reach `mgr.ops.melt.prepare` and
 * drain the user's balance. These tests pin the four boundary checks:
 *   1. The callback URL is composed via `URL.searchParams.set`, so a
 *      callback that already carries `?token=…` doesn't produce double-`?`.
 *   2. The callback's protocol is `https:` (or `http:` for `.onion`); a
 *      pay-params payload that returns an `http://` clearnet callback is
 *      rejected with `LNURL_INSECURE_CALLBACK`.
 *   3. The bolt11 returned by the callback is decoded and its msat amount
 *      is asserted to equal the request — mismatch surfaces as
 *      `LNURL_INVOICE_AMOUNT_MISMATCH`.
 *   4. Both fetches are bounded by `safeFetch`'s timeout so a stalled
 *      provider cannot wedge the melt flow indefinitely.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeBolt11Invoice } from '../../src/bolt11';
import { defaultDetectors } from '../../src/detectors';
import { LnurlError, decodeUrlOrAddress, requestInvoiceFromLnurl } from '../../src/lnurl';

// 21-sat bolt11 invoice used as the "good" callback response.
// Decodes to 21000 msats (LUD-06 amount).
const BOLT11_21_SATS =
  'lnbc210n1p56amv8sp5v5gvxh0swyje66pcxtqtqh3qmzxd74fkxhjmzgzw7nff9fuhcdgqpp566zkpvgxn832cg06ghlk48tqntffkp6nsemw8g836pjfw4tdhdmsdqgde6hgv3kxqyjw5qcqpjrzjqwryaup9lh50kkranzgcdnn2fgvx390wgj5jd07rwr3vxeje0glc7rf05uqqg8gqqqqqqqlgqqqqrucqjq9qxpqysgqrdvjgsemgtxs3wa38xf8qs3awqf5ksw0d3mpm07t9yl7xkasyzgz8rw5qlas6r4ers68u7nmgvqsgar4t9lr47fwlaue302nrasdekgqnvfjmp';

const PAY_PARAMS_URL = 'https://example.com/.well-known/lnurlp/alice';

const okJson = (body: unknown): Response =>
  ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => body,
  }) as unknown as Response;

const httpError = (status: number): Response =>
  ({
    ok: false,
    status,
    statusText: 'Bad Gateway',
    json: async () => ({}),
  }) as unknown as Response;

interface Plan {
  payParams: unknown;
  invoiceResponse: unknown | { httpError: number };
}

let fetchCalls: { url: string; init?: RequestInit }[] = [];

function installFetch(plan: Plan, opts: { stallInvoice?: boolean } = {}) {
  fetchCalls = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    fetchCalls.push({ url, init });
    if (url.includes('/.well-known/lnurlp/')) {
      return okJson(plan.payParams);
    }
    if (opts.stallInvoice) {
      // Resolve only when the abort signal trips; that's how safeFetch's
      // timeout reaches us. If the test passes a real signal, we surface
      // an AbortError on abort so isAbortError() recognises it.
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const onAbort = () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (signal?.aborted) onAbort();
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    if (
      typeof plan.invoiceResponse === 'object' &&
      plan.invoiceResponse !== null &&
      'httpError' in plan.invoiceResponse
    ) {
      return httpError((plan.invoiceResponse as { httpError: number }).httpError);
    }
    return okJson(plan.invoiceResponse);
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  fetchCalls = [];
});

describe('requestInvoiceFromLnurl — happy path', () => {
  it('returns the invoice when the callback amount matches the request', async () => {
    installFetch({
      payParams: {
        callback: 'https://example.com/lnurl-pay/cb',
        minSendable: 1000,
        maxSendable: 1_000_000_000,
        metadata: '[]',
        tag: 'payRequest',
      },
      invoiceResponse: { pr: BOLT11_21_SATS },
    });

    const invoice = await requestInvoiceFromLnurl('alice@example.com', 21);
    expect(invoice).toBe(BOLT11_21_SATS);
  });

  // The owner's decision: the mint pays the invoice, so the mint's clock
  // decides whether it has expired. A phone whose clock is wrong would
  // otherwise refuse invoices that pay fine.
  it('returns an invoice this clock says has expired, for the mint to judge', async () => {
    const { timestampSec, expirySec } = decodeBolt11Invoice(BOLT11_21_SATS)!;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime((timestampSec! + (expirySec ?? 3600) + 86_400) * 1000);
    try {
      installFetch({
        payParams: {
          callback: 'https://example.com/lnurl-pay/cb',
          minSendable: 1000,
          maxSendable: 1_000_000_000,
          metadata: '[]',
          tag: 'payRequest',
        },
        invoiceResponse: { pr: BOLT11_21_SATS },
      });

      expect(await requestInvoiceFromLnurl('alice@example.com', 21)).toBe(BOLT11_21_SATS);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses URL.searchParams to merge amount with a pre-existing query string', async () => {
    // LUD-06 callbacks routinely look like `…?token=abc`. Naive concat
    // would produce `…?token=abc?amount=21000`, breaking the URL.
    installFetch({
      payParams: {
        callback: 'https://example.com/lnurl-pay/cb?token=abc',
        minSendable: 1000,
        maxSendable: 1_000_000_000,
        metadata: '[]',
        tag: 'payRequest',
      },
      invoiceResponse: { pr: BOLT11_21_SATS },
    });

    await requestInvoiceFromLnurl('alice@example.com', 21);

    const callbackCall = fetchCalls.find((c) => c.url.includes('/lnurl-pay/cb'));
    expect(callbackCall).toBeDefined();
    const composed = new URL(callbackCall!.url);
    expect(composed.searchParams.get('token')).toBe('abc');
    expect(composed.searchParams.get('amount')).toBe('21000');
    // Exactly one '?' — no double-query corruption.
    expect((callbackCall!.url.match(/\?/g) ?? []).length).toBe(1);
  });
});

describe('requestInvoiceFromLnurl — boundary checks', () => {
  it('rejects an invoice whose decoded amount does not match the request', async () => {
    // Provider returns a bolt11 for 21 sats when the user asked for 100.
    installFetch({
      payParams: {
        callback: 'https://example.com/lnurl-pay/cb',
        minSendable: 1000,
        maxSendable: 1_000_000_000,
        metadata: '[]',
        tag: 'payRequest',
      },
      invoiceResponse: { pr: BOLT11_21_SATS },
    });

    await expect(requestInvoiceFromLnurl('alice@example.com', 100)).rejects.toMatchObject({
      name: 'LnurlError',
      code: 'LNURL_INVOICE_AMOUNT_MISMATCH',
    });
  });

  it('rejects an http:// clearnet callback URL', async () => {
    installFetch({
      payParams: {
        callback: 'http://evil.example.com/lnurl-pay/cb',
        minSendable: 1000,
        maxSendable: 1_000_000_000,
        metadata: '[]',
        tag: 'payRequest',
      },
      invoiceResponse: { pr: BOLT11_21_SATS },
    });

    await expect(requestInvoiceFromLnurl('alice@example.com', 21)).rejects.toMatchObject({
      name: 'LnurlError',
      code: 'LNURL_INSECURE_CALLBACK',
    });
  });

  it('accepts an http:// callback when the host is .onion', async () => {
    installFetch({
      payParams: {
        callback: 'http://abcdefghijklmnop.onion/lnurl-pay/cb',
        minSendable: 1000,
        maxSendable: 1_000_000_000,
        metadata: '[]',
        tag: 'payRequest',
      },
      invoiceResponse: { pr: BOLT11_21_SATS },
    });

    const invoice = await requestInvoiceFromLnurl('alice@example.com', 21);
    expect(invoice).toBe(BOLT11_21_SATS);
  });

  it('rejects an amount outside [minSendable, maxSendable]', async () => {
    installFetch({
      payParams: {
        callback: 'https://example.com/lnurl-pay/cb',
        minSendable: 100_000,
        maxSendable: 200_000,
        metadata: '[]',
        tag: 'payRequest',
      },
      invoiceResponse: { pr: BOLT11_21_SATS },
    });

    await expect(requestInvoiceFromLnurl('alice@example.com', 21)).rejects.toMatchObject({
      name: 'LnurlError',
      code: 'LNURL_AMOUNT_OUT_OF_RANGE',
    });
  });

  it('surfaces an HTTP error on the invoice fetch as LNURL_INVOICE_FETCH_FAILED', async () => {
    installFetch({
      payParams: {
        callback: 'https://example.com/lnurl-pay/cb',
        minSendable: 1000,
        maxSendable: 1_000_000_000,
        metadata: '[]',
        tag: 'payRequest',
      },
      invoiceResponse: { httpError: 502 },
    });

    await expect(requestInvoiceFromLnurl('alice@example.com', 21)).rejects.toMatchObject({
      name: 'LnurlError',
      code: 'LNURL_INVOICE_FETCH_FAILED',
    });
  });

  it('surfaces a stalled callback fetch as LNURL_TIMEOUT within timeoutMs', async () => {
    installFetch(
      {
        payParams: {
          callback: 'https://example.com/lnurl-pay/cb',
          minSendable: 1000,
          maxSendable: 1_000_000_000,
          metadata: '[]',
          tag: 'payRequest',
        },
        invoiceResponse: { pr: BOLT11_21_SATS },
      },
      { stallInvoice: true }
    );

    const error = (await requestInvoiceFromLnurl('alice@example.com', 21, {
      timeoutMs: 30,
    }).catch((e) => e)) as LnurlError;
    expect(error).toBeInstanceOf(LnurlError);
    expect(error.code).toBe('LNURL_TIMEOUT');
  });

  it('rejects .onion targets up-front with LNURL_TOR_REQUIRED', async () => {
    // RN/iOS/Android can't resolve .onion at the OS level; surface a
    // distinct code so the wallet can show a Tor-specific message rather
    // than a generic "Network request failed".
    installFetch({
      payParams: {
        callback: 'https://example.com/lnurl-pay/cb',
        minSendable: 1000,
        maxSendable: 1_000_000_000,
        metadata: '[]',
        tag: 'payRequest',
      },
      invoiceResponse: { pr: BOLT11_21_SATS },
    });

    const error = (await requestInvoiceFromLnurl('alice@abc123def456.onion', 21).catch(
      (e) => e
    )) as LnurlError;
    expect(error).toBeInstanceOf(LnurlError);
    expect(error.code).toBe('LNURL_TOR_REQUIRED');
    // Must not have actually fetched anything — Tor isn't reachable.
    expect(fetchCalls).toHaveLength(0);
  });
});

describe('requestInvoiceFromLnurl — extras provider (NIP-57 / LUD-12)', () => {
  const ZAP_PAY_PARAMS = {
    callback: 'https://example.com/lnurl-pay/cb',
    minSendable: 1000,
    maxSendable: 1_000_000_000,
    metadata: '[]',
    tag: 'payRequest',
    commentAllowed: 20,
    allowsNostr: true,
    nostrPubkey: 'ab'.repeat(32),
  };

  it('passes the validated pay-params context and appends nostr + comment', async () => {
    installFetch({ payParams: ZAP_PAY_PARAMS, invoiceResponse: { pr: BOLT11_21_SATS } });
    const seen: unknown[] = [];
    const invoice = await requestInvoiceFromLnurl('alice@example.com', 21, {}, async (ctx) => {
      seen.push(ctx);
      return { nostr: '{"kind":9734}', comment: 'Great post 👍' };
    });
    expect(invoice).toBe(BOLT11_21_SATS);
    expect(seen).toEqual([
      {
        meltTarget: 'alice@example.com',
        amountMsats: 21000,
        allowsNostr: true,
        nostrPubkey: 'ab'.repeat(32),
        commentAllowed: 20,
      },
    ]);
    const callbackCall = fetchCalls.find((c) => c.url.includes('/lnurl-pay/cb'));
    const composed = new URL(callbackCall!.url);
    expect(composed.searchParams.get('amount')).toBe('21000');
    // searchParams handles URL-encoding of the JSON payload.
    expect(composed.searchParams.get('nostr')).toBe('{"kind":9734}');
    // Comment truncated to commentAllowed (20 chars).
    expect(composed.searchParams.get('comment')).toBe('Great post 👍'.slice(0, 20));
  });

  it('omits the comment param when the server does not advertise commentAllowed', async () => {
    const { commentAllowed: _omit, ...noComment } = ZAP_PAY_PARAMS;
    installFetch({ payParams: noComment, invoiceResponse: { pr: BOLT11_21_SATS } });
    await requestInvoiceFromLnurl('alice@example.com', 21, {}, async () => ({
      nostr: '{"kind":9734}',
      comment: 'hello',
    }));
    const composed = new URL(fetchCalls.find((c) => c.url.includes('/lnurl-pay/cb'))!.url);
    expect(composed.searchParams.get('nostr')).toBe('{"kind":9734}');
    expect(composed.searchParams.get('comment')).toBeNull();
  });

  it('leaves the callback untouched when the provider returns null', async () => {
    installFetch({ payParams: ZAP_PAY_PARAMS, invoiceResponse: { pr: BOLT11_21_SATS } });
    const invoice = await requestInvoiceFromLnurl('alice@example.com', 21, {}, async () => null);
    expect(invoice).toBe(BOLT11_21_SATS);
    const composed = new URL(fetchCalls.find((c) => c.url.includes('/lnurl-pay/cb'))!.url);
    expect(composed.searchParams.get('nostr')).toBeNull();
    expect(composed.searchParams.get('comment')).toBeNull();
  });

  it('still returns the invoice when the provider throws (extras are best-effort)', async () => {
    installFetch({ payParams: ZAP_PAY_PARAMS, invoiceResponse: { pr: BOLT11_21_SATS } });
    const invoice = await requestInvoiceFromLnurl('alice@example.com', 21, {}, async () => {
      throw new Error('9734 build failed');
    });
    expect(invoice).toBe(BOLT11_21_SATS);
    const composed = new URL(fetchCalls.find((c) => c.url.includes('/lnurl-pay/cb'))!.url);
    expect(composed.searchParams.get('nostr')).toBeNull();
  });

  it('reports allowsNostr=false for a plain LNURL server', async () => {
    const { allowsNostr: _a, nostrPubkey: _p, ...plain } = ZAP_PAY_PARAMS;
    installFetch({ payParams: plain, invoiceResponse: { pr: BOLT11_21_SATS } });
    const seen: { allowsNostr: boolean; nostrPubkey?: string }[] = [];
    await requestInvoiceFromLnurl('alice@example.com', 21, {}, async (ctx) => {
      seen.push({ allowsNostr: ctx.allowsNostr, nostrPubkey: ctx.nostrPubkey });
      return null;
    });
    expect(seen).toEqual([{ allowsNostr: false, nostrPubkey: undefined }]);
  });
});

describe('decodeUrlOrAddress — transport', () => {
  it.each([
    ['in the path', 'lnurlp://example.com/pay/x.onion', 'https://example.com/pay/x.onion'],
    ['in the query', 'lnurlp://example.com/pay?to=x.onion', 'https://example.com/pay?to=x.onion'],
    ['as a label of a clearnet host', 'lnurlp://x.onion.example.com/pay', 'https://x.onion.example.com/pay'],
  ])('keeps https when .onion is only %s', (_where, target, url) => {
    expect(decodeUrlOrAddress(target)).toBe(url);
  });

  it.each([
    ['lnurlp://abc123def456.onion/pay', 'http://abc123def456.onion/pay'],
    ['lnurlp://abc123def456.onion', 'http://abc123def456.onion'],
    ['lnurlp://abc123def456.onion:8080/pay', 'http://abc123def456.onion:8080/pay'],
    ['LNURLP://ABC123DEF456.ONION/Pay', 'http://abc123def456.onion/Pay'],
    ['alice@ABC123DEF456.ONION', 'http://ABC123DEF456.ONION/.well-known/lnurlp/alice'],
  ])('uses http for the onion host %s', (target, url) => {
    expect(decodeUrlOrAddress(target)).toBe(url);
  });

  it('fetches the pay params of a clearnet host over https', async () => {
    installFetch({
      payParams: {
        callback: 'https://example.com/lnurl-pay/cb',
        minSendable: 1000,
        maxSendable: 1_000_000_000,
        metadata: '[]',
        tag: 'payRequest',
      },
      invoiceResponse: { pr: BOLT11_21_SATS },
    });

    await requestInvoiceFromLnurl('lnurlp://example.com/.well-known/lnurlp/x.onion', 21);
    expect(fetchCalls[0].url).toBe('https://example.com/.well-known/lnurlp/x.onion');
  });
});

// What the scanner offers and what the pay path accepts are one rule: a target
// offered as payable must resolve, and one that resolves must be offered.
describe('detectors agree with the pay path', () => {
  it.each(['a/b@example.com', 'a#b@example.com', 'a?b@example.com'])(
    'does not offer %s as a lightning address',
    (address) => {
      expect(decodeUrlOrAddress(address)).toBeNull();
      expect(defaultDetectors.isLightningAddress(address)).toBe(false);
    },
  );

  it.each(['alice@example.com', 'alice+tips@example.com', 'a.b@sub.example.com'])(
    'offers %s as a lightning address',
    (address) => {
      expect(decodeUrlOrAddress(address)).not.toBeNull();
      expect(defaultDetectors.isLightningAddress(address)).toBe(true);
    },
  );

  it.each(['lnurlp://example.com/x', 'LNURLP://example.com/x', 'LnUrlP://Example.com/x'])(
    'offers %s as an lnurlp target',
    (target) => {
      expect(decodeUrlOrAddress(target)).toBe('https://example.com/x');
      expect(defaultDetectors.isLnurlp(target)).toBe(true);
    },
  );

  it.each([
    'lnurlp://nodots/x',
    'lnurlp://example.com/a b',
    'https://example.com/x',
    // Matches the pattern, but names no URL: a port above 65535, an IPv4
    // address with a part above 255.
    'lnurlp://example.com:99999/x',
    'LNURLP://example.com:99999/x',
    'lnurlp://1.2.3.999/x',
  ])(
    'does not offer %s as an lnurlp target',
    (target) => {
      expect(decodeUrlOrAddress(target)).toBeNull();
      expect(defaultDetectors.isLnurlp(target)).toBe(false);
    },
  );
});

// Suppress the warn we emit on invalid pay params shapes — tests assert
// the rejection path; the console noise is not the contract.
beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
});

// keep PAY_PARAMS_URL referenced for clarity; not used outside the harness
void PAY_PARAMS_URL;
