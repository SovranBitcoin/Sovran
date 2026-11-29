/**
 * Every effect that runs one operation ends the same four ways: its result,
 * its failure, and `stale` for either once the machine has left the turn. The
 * machine is asked about the operation by name, and about its failure as
 * `<name>.catch`.
 */
import { expect, describe, it, vi } from 'vitest';

import * as effects from '../../src/machine/effects';

const MINT = 'https://mint.example';
const entry = JSON.stringify({ id: 'tx-1', type: 'send', operationId: 'op-1' });
const context = { unit: 'sat' } as never;
const preview = { mintUrl: MINT, amount: 21, unit: 'sat' };
type Run = (operation: () => Promise<unknown>, isStale: (op: string) => boolean) => any;

const CASES: { op: string; result: unknown; run: Run; kind: string }[] = [
  {
    op: 'executeMintQuote',
    result: { historyEntry: entry },
    kind: 'completed',
    run: (executeMintQuote, isStale) =>
      effects.runMintQuoteEffect({
        data: preview as never,
        operations: { executeMintQuote } as never,
        context,
        getOffline: () => false,
        getLocale: () => 'en',
        isStale,
      }),
  },
  {
    op: 'createPaymentRequestReceive',
    result: { operationId: 'op-1', encodedRequest: 'creqA', amount: 21, unit: 'sat', mints: [] },
    kind: 'completed',
    run: (createPaymentRequestReceive, isStale) =>
      effects.runPaymentRequestReceiveEffect({
        data: { amount: 21, unit: 'sat' } as never,
        operations: { createPaymentRequestReceive } as never,
        isStale,
      }),
  },
  {
    op: 'executeMelt',
    result: { historyEntry: entry },
    kind: 'completed',
    run: (operation, isStale) =>
      effects.runConfirmMeltEffect({
        data: { ...preview, meltTarget: 'lnbc1' } as never,
        operation: operation as never,
        context,
        isStale,
      }),
  },
  {
    op: 'quoteMelt',
    result: { quoteId: 'q-1', unit: 'sat' },
    kind: 'completed',
    run: (operation, isStale) =>
      effects.runMeltQuotePreviewEffect({
        data: { ...preview, meltTarget: 'lnbc1' } as never,
        operation: operation as never,
        isStale,
      }),
  },
  {
    op: 'executePaymentRequest',
    result: { historyEntry: entry },
    kind: 'completed',
    run: (operation, isStale) =>
      effects.runConfirmPaymentRequestEffect({
        data: { ...preview, paymentRequest: 'creqA' } as never,
        operation: operation as never,
        context,
        isStale,
      }),
  },
  {
    op: 'buildMintReviewInfo',
    result: { mintUrl: MINT },
    kind: 'completed',
    run: (operation, isStale) =>
      effects.runMintReviewInfoEffect({
        step: 'openMint',
        data: { url: MINT } as never,
        operation: operation as never,
        getLocale: () => 'en',
        isStale,
      }),
  },
  {
    op: 'buildMintListItems',
    result: [],
    kind: 'completed',
    run: (operation, isStale) =>
      effects.runMintListEnrichmentEffect({
        data: { candidates: [], unit: 'sat' } as never,
        operation: operation as never,
        isStale,
      }),
  },
  {
    op: 'resolveRecipientPubkey',
    result: 'a'.repeat(64),
    kind: 'resolved',
    run: (operation, isStale) =>
      effects.runRecipientPubkeyEffect({
        target: 'a@b.example',
        operation: operation as never,
        isStale,
      }),
  },
  {
    op: 'resolveRecipientProfile',
    result: { displayName: 'A' },
    kind: 'resolved',
    run: (operation, isStale) =>
      effects.runRecipientProfileEffect({
        pubkey: 'a'.repeat(64),
        operation: operation as never,
        isStale,
      }),
  },
];

describe.each(CASES)('$op', ({ op, result, run, kind }) => {
  const asked = (stale: boolean) => vi.fn((_op: string) => stale);

  it('ends with its result, asking about the turn once', async () => {
    const isStale = asked(false);
    const ended = await run(async () => result, isStale);
    expect(ended.isOk() && ended.value.kind).toBe(kind);
    expect(isStale.mock.calls).toEqual([[op]]);
  });

  it('ends stale when it finishes after the machine left the turn', async () => {
    const isStale = asked(true);
    const ended = await run(async () => result, isStale);
    expect(ended.isOk() && ended.value.kind).toBe('stale');
    expect(isStale.mock.calls).toEqual([[op]]);
  });

  it('fails with the cause', async () => {
    const cause = new Error('mint said no');
    const isStale = asked(false);
    const ended = await run(async () => {
      throw cause;
    }, isStale);
    expect(ended.isErr() && ended.error).toMatchObject({ kind: 'failed', cause });
    expect(isStale.mock.calls).toEqual([[`${op}.catch`]]);
  });

  it('ends stale when it fails after the machine left the turn', async () => {
    const isStale = asked(true);
    const ended = await run(() => {
      throw new Error('mint said no');
    }, isStale);
    expect(ended.isOk() && ended.value.kind).toBe('stale');
    expect(isStale.mock.calls).toEqual([[`${op}.catch`]]);
  });
});

it('a melt is executed against the approved quote and says when it is prepared', async () => {
  const operation = vi.fn().mockResolvedValue({ historyEntry: entry });
  const onPrepared = vi.fn();
  await effects.runConfirmMeltEffect({
    data: { ...preview, meltTarget: 'lnbc1', meltQuote: { quoteId: 'q-1' } } as never,
    operation,
    onPrepared,
    context,
    isStale: () => false,
  });
  expect(operation).toHaveBeenCalledWith({
    ...preview,
    meltTarget: 'lnbc1',
    quoteId: 'q-1',
    onPrepared,
  });
});
