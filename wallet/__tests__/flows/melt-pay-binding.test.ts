// Pay belongs to the payment on screen. A detail screen can stay mounted, or
// be opened from history, while the machine is on another payment's preview;
// its Pay must never confirm that one. Every payment confirmed from its own
// preview goes out as before: first try, retry, re-quote, reopened mint list.

import { describe, expect, it } from 'vitest';

import type { MeltQuotePreview } from '../../src/machine/types';
import { createScreenActionManager } from '../../src/screen-actions/createManager';
import { createDefaultScreenActionHandlers } from '../../src/screen-actions/defaultHandlers';
import type { ScreenActionManager } from '../../src/screen-actions/types';
import { createTestMachine } from '../_harness';
import { INPUTS, MINT1, MINT2 } from '../_harness/fixtures';

type Machine = ReturnType<typeof createTestMachine>['machine'];
type Fields = Record<string, unknown>;

/** The entry the app's preview screen shows for the machine's last preview. */
function shown(tm: ReturnType<typeof createTestMachine>): Fields {
  const data = tm.handlerCalls.filter((c) => c.step === 'navigateToMeltPreview').at(-1)!
    .data as Fields & { meltQuote?: MeltQuotePreview };
  return {
    id: 'melt-preview-1',
    type: 'melt',
    state: 'UNPAID',
    quoteId: '',
    mintUrl: data.mintUrl,
    unit: data.unit,
    amount: data.amount,
    metadata: {
      phase: 'preview',
      meltTarget: data.meltTarget,
      flowAmount: String(data.amount),
      ...(data.meltQuote ? { meltQuoteId: data.meltQuote.quoteId } : {}),
    },
  };
}

/** The screen's actions over `entry`, with the app's own (default) handlers. */
function screen(machine: Machine, entry: Fields) {
  const handlers = createDefaultScreenActionHandlers({
    getMachine: () => machine,
    getOperations: () => ({}),
    notify: () => {},
    navigation: {} as never,
  });
  const manager: ScreenActionManager<'meltQuote'> = createScreenActionManager({
    screenType: 'meltQuote',
    handlers: {},
    defaultHandlers: handlers.meltQuote,
    getContext: () => ({
      entry: manager.getEntry() ?? {},
      manager: null,
      setEntry: () => {},
      paymentMachine: machine,
    }),
  });
  manager.setEntry(entry);
  return {
    offered: () => {
      manager.refresh();
      return manager.inspect().pay.available;
    },
    reason: () => manager.inspect().pay.reasonCode,
    pay: () => manager.execute('pay'),
  };
}

const quoteFor = (overrides: Partial<MeltQuotePreview> = {}): MeltQuotePreview => ({
  quoteId: 'quote-1',
  quoteAmount: 200,
  feeReserve: 2,
  unit: 'sat',
  method: 'bolt11',
  mintUrl: MINT1,
  meltTarget: INPUTS.lightningAddress,
  flowAmount: 200,
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
  ...overrides,
});

async function onPreview(
  operations: NonNullable<Parameters<typeof createTestMachine>[0]>['operations'] = {},
  amount = 200
) {
  const tm = createTestMachine({ operations });
  await tm.machine.execute(INPUTS.lightningAddress, { reset: true });
  await tm.machine.enterAmount({ value: amount, unit: 'sat' }, MINT1);
  tm.assertStep('navigateToMeltPreview');
  const paid = () => tm.operationCalls.filter((c) => c.name === 'executeMelt').length;
  return { tm, paid };
}

const quoted = { quoteMelt: async () => quoteFor() };
const history = (fields: Fields = {}): Fields => ({
  id: 'melt:op-9',
  type: 'melt',
  state: 'UNPAID',
  quoteId: 'quote-9',
  operationId: 'op-9',
  mintUrl: MINT1,
  unit: 'sat',
  amount: 200,
  ...fields,
});

describe('Pay on the payment being confirmed', () => {
  it.each([
    ['with its quote', quoted],
    ['without a quote', {}],
  ])('pays a preview %s', async (_name, operations) => {
    const { tm, paid } = await onPreview(operations);
    const own = screen(tm.machine, shown(tm));
    expect(own.offered()).toBe(true);
    await own.pay();
    expect(paid()).toBe(1);
  });

  it.each([
    ['with its quote', quoted],
    ['without a quote', {}],
  ])('pays again after a failed attempt, %s', async (_name, operations) => {
    let attempts = 0;
    let quotes = 0;
    const { tm } = await onPreview({
      ...('quoteMelt' in operations
        ? { quoteMelt: async () => quoteFor({ quoteId: `quote-${++quotes}` }) }
        : {}),
      executeMelt: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('Route not found');
        return { historyEntry: JSON.stringify({ id: 'melt-1', type: 'melt', state: 'PAID' }) };
      },
    });
    const entry = shown(tm);
    const own = screen(tm.machine, entry);
    await own.pay();
    expect(attempts).toBe(1);
    // coco's failed operation was merged onto the preview meanwhile: it has
    // an id, a quote and a settled amount of its own now.
    const retry = screen(tm.machine, {
      ...entry,
      id: 'op-1',
      localPreviewId: 'melt-preview-1',
      quoteId: (entry.metadata as Fields).meltQuoteId ?? 'quote-late',
      amount: 203,
    });
    expect(retry.offered()).toBe(true);
    await retry.pay();
    if ('quoteMelt' in operations) {
      // A spent quote is replaced and shown first; that preview then pays.
      expect(attempts).toBe(1);
      const requoted = screen(tm.machine, shown(tm));
      expect(requoted.offered()).toBe(true);
      expect(retry.offered()).toBe(false);
      await requoted.pay();
    }
    expect(attempts).toBe(2);
  });

  it('pays after the mint list was opened over it and dismissed', async () => {
    const { tm, paid } = await onPreview(quoted);
    const own = screen(tm.machine, shown(tm));
    await tm.machine.requestMintSelector();
    tm.assertStep('selectMint');
    expect(own.offered()).toBe(true);
    await own.pay();
    expect(paid()).toBe(1);
  });

  it('stays offered while its own payment is in flight, so the button can say so', async () => {
    let finish!: (value: { historyEntry: string }) => void;
    const { tm } = await onPreview({
      ...quoted,
      executeMelt: () => new Promise((resolve) => (finish = resolve)),
    });
    const own = screen(tm.machine, shown(tm));
    const paying = own.pay();
    expect(own.offered()).toBe(true);
    finish({ historyEntry: JSON.stringify({ id: 'melt-1', type: 'melt', state: 'PAID' }) });
    await paying;
  });
});

describe('Pay on another payment than the one being confirmed', () => {
  it.each([
    ['a history entry', quoted, history()],
    ['a history entry, against a preview without a quote', {}, history()],
    ['the same quote id at another mint', quoted, history({ quoteId: 'quote-1', mintUrl: MINT2 })],
    ['a preview whose quote was replaced', quoted, { metadata: { meltTarget: INPUTS.lightningAddress, flowAmount: '200', meltQuoteId: 'quote-0' } }],
    ['a preview of another amount, neither quoted', {}, { metadata: { meltTarget: INPUTS.lightningAddress, flowAmount: '150' } }],
    ['a preview to another target, neither quoted', {}, { metadata: { meltTarget: 'other@example.com', flowAmount: '200' } }],
    ['an entry that names nothing', {}, { quoteId: '', metadata: {} }],
  ])('refuses %s, and does not offer it', async (_name, operations, fields) => {
    const { tm, paid } = await onPreview(operations);
    const other = screen(tm.machine, history({ quoteId: '', ...(fields as Fields) }));
    expect(other.offered()).toBe(false);
    expect(other.reason()).toBe('not-current-payment');
    await other.pay();
    expect(paid()).toBe(0);
    // The preview the machine is on is untouched, and still pays.
    tm.assertStep('navigateToMeltPreview');
    await screen(tm.machine, shown(tm)).pay();
    expect(paid()).toBe(1);
  });

  it('refuses through a mint list opened over the other payment', async () => {
    const { tm, paid } = await onPreview(quoted);
    await tm.machine.requestMintSelector();
    const other = screen(tm.machine, history());
    expect(other.offered()).toBe(false);
    await other.pay();
    expect(paid()).toBe(0);
    tm.assertStep('selectMint');
  });

  it('refuses when no payment is being confirmed', async () => {
    const { tm, paid } = await onPreview(quoted);
    const entry = shown(tm);
    tm.machine.reset();
    expect(screen(tm.machine, entry).offered()).toBe(false);
    await screen(tm.machine, entry).pay();
    expect(paid()).toBe(0);
  });
});
