// Pay belongs to the payment on screen. A detail screen can stay mounted, or
// be opened from history, while the machine is on another payment's preview;
// its Pay must never confirm that one. Every payment confirmed from its own
// preview goes out as before: first try, retry, re-quote, reopened mint list.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { deriveMintMethodCapabilityMapFromTrustedMints } from '../../src/mint-capabilities';
import { buildTimelineModel } from '../../src/history/timeline';
import { meltQuotePayAvailability, REQUOTE_REASON_CODE } from '../../src/screen-actions/availability';
import { MeltOutcomeUnknownError } from '../../src/errors';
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
    id: data.localPreviewId,
    type: 'melt',
    state: 'UNPAID',
    quoteId: '',
    mintUrl: data.mintUrl,
    unit: data.unit,
    amount: data.amount,
    metadata: {
      phase: 'preview',
      meltTarget: data.meltTarget,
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
    pay: (params?: Fields) => manager.execute('pay', params),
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

const MELTS_ONCHAIN = {
  mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints([
    {
      mintUrl: MINT1,
      mintInfo: {
        nuts: {
          '4': { methods: [{ method: 'bolt11', unit: 'sat' }] },
          '5': {
            methods: [
              { method: 'bolt11', unit: 'sat' },
              { method: 'onchain', unit: 'sat' },
            ],
          },
        },
      },
    },
  ]),
};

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
      localPreviewId: entry.id,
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

  it('pays again after a failed attempt made over a dismissed mint list', async () => {
    let attempts = 0;
    const { tm } = await onPreview({
      executeMelt: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('Route not found');
        return { historyEntry: JSON.stringify({ id: 'melt-1', type: 'melt', state: 'PAID' }) };
      },
    });
    const own = screen(tm.machine, shown(tm));
    await tm.machine.requestMintSelector();
    await own.pay();
    expect(attempts).toBe(1);
    expect(own.offered()).toBe(true);
    await own.pay();
    expect(attempts).toBe(2);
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

describe('Pay once its payment went out', () => {
  const paidEntry = { historyEntry: JSON.stringify({ id: 'melt-1', type: 'melt', state: 'PAID' }) };

  it('is not offered on another screen of that preview while it is being sent', async () => {
    let finish!: (value: { historyEntry: string }) => void;
    const { tm, paid } = await onPreview({
      executeMelt: () => new Promise((resolve) => (finish = resolve)),
    });
    const paying = screen(tm.machine, shown(tm)).pay();
    expect(screen(tm.machine, shown(tm)).offered()).toBe(false);
    finish(paidEntry);
    await paying;
    expect(paid()).toBe(1);
  });

  it.each([
    ['settled', async () => paidEntry],
    ['unconfirmed', async () => { throw new MeltOutcomeUnknownError('op-1', new Error('lost')); }],
  ])('is not offered when it is %s', async (_name, executeMelt) => {
    const { tm, paid } = await onPreview({ executeMelt });
    const entry = shown(tm);
    await screen(tm.machine, entry).pay();
    tm.assertStep('navigateToMeltPreview');
    const again = screen(tm.machine, entry);
    expect(again.offered()).toBe(false);
    await again.pay();
    expect(paid()).toBe(1);
  });
});

describe('Pay on another payment than the one being confirmed', () => {
  it.each([
    ['a history entry', quoted, history()],
    ['a history entry, against a preview without a quote', {}, history()],
    ['the same quote id at another mint', quoted, history({ quoteId: 'quote-1', mintUrl: MINT2 })],
    ['a preview whose quote was replaced', quoted, { id: 'melt-preview-0', metadata: { meltTarget: INPUTS.lightningAddress, meltQuoteId: 'quote-0' } }],
    ['another preview of the same terms and quote', quoted, { id: 'melt-preview-0', metadata: { meltTarget: INPUTS.lightningAddress, meltQuoteId: 'quote-1' } }],
    ['another preview of the same terms, neither quoted', {}, { id: 'melt-preview-0', metadata: { meltTarget: INPUTS.lightningAddress } }],
    ['a history entry without a preview, of the same terms', {}, { metadata: { meltTarget: INPUTS.lightningAddress } }],
    ['an entry that names nothing', {}, { quoteId: '', metadata: {} }],
  ])('refuses %s, and does not offer it', async (_name, operations, fields) => {
    const { tm, paid } = await onPreview(operations);
    const other = screen(tm.machine, history({ quoteId: '', ...(fields as Fields) }));
    expect(other.offered()).toBe(false);
    expect(other.reason()).toBe('not-current-payment');
    const refusals = () => tm.notificationCalls.filter((c) => c.key === 'onPaymentNotCurrent').length;
    await other.pay();
    expect(paid()).toBe(0);
    // Never silently: the tap is told why nothing happened.
    expect(refusals()).toBe(1);
    // The preview the machine is on is untouched, and still pays.
    tm.assertStep('navigateToMeltPreview');
    await screen(tm.machine, shown(tm)).pay();
    expect(paid()).toBe(1);
    expect(refusals()).toBe(1);
  });

  // The screen's own preview, and yet the quote it shows is not the one that
  // would be paid: what the user reads on screen is what they approve.
  it('refuses a screen that shows another quote than the preview pays', async () => {
    const { tm, paid } = await onPreview(quoted);
    const entry = shown(tm);
    const other = screen(tm.machine, {
      ...entry,
      id: 'op-9',
      localPreviewId: entry.id,
      quoteId: 'quote-9',
    });
    expect(other.offered()).toBe(false);
    await other.pay();
    expect(paid()).toBe(0);
    // Its own operation, on the approved quote, is the same payment.
    const own = screen(tm.machine, {
      ...entry,
      id: 'op-1',
      localPreviewId: entry.id,
      quoteId: 'quote-1',
    });
    expect(own.offered()).toBe(true);
    await own.pay();
    expect(paid()).toBe(1);
  });

  it('says so while another payment is being sent, and once it was', async () => {
    let finish!: (value: { historyEntry: string }) => void;
    const { tm } = await onPreview({
      executeMelt: () => new Promise((resolve) => (finish = resolve)),
    });
    const refusals = () => tm.notificationCalls.filter((c) => c.key === 'onPaymentNotCurrent').length;
    const own = screen(tm.machine, shown(tm));
    const other = screen(tm.machine, history({ id: 'melt-preview-0', quoteId: '' }));
    const paying = own.pay();
    await other.pay();
    expect(refusals()).toBe(1);
    // A second tap on the payment being sent is not a stale one.
    await screen(tm.machine, shown(tm)).pay();
    expect(refusals()).toBe(1);
    finish({ historyEntry: JSON.stringify({ id: 'melt-1', type: 'melt', state: 'PAID' }) });
    await paying;
    await other.pay();
    expect(refusals()).toBe(2);
    await screen(tm.machine, shown(tm)).pay();
    expect(refusals()).toBe(2);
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

// A preview without a quote (an onchain send, or a Lightning quote that could
// not be created) can be left mounted while the same payment is started again:
// same mint, destination, amount and unit, and still another payment.
describe('Pay on a stale preview of identical terms', () => {
  it.each([
    ['onchain', INPUTS.onchainAddress, {}],
    ['Lightning, when quoting fails', INPUTS.lightningAddress, {
      quoteMelt: async () => { throw new Error('mint down'); },
    }],
    ['Lightning, when the mint gives one quote to both', INPUTS.lightningAddress, quoted],
  ])('%s: only the preview the machine is on pays', async (_name, input, operations) => {
    const tm = createTestMachine({ operations, wallet: MELTS_ONCHAIN });
    const paid = () => tm.operationCalls.filter((c) => c.name === 'executeMelt').length;
    const start = async () => {
      await tm.machine.execute(input, { reset: true });
      tm.assertStep('enterAmount');
      await tm.machine.enterAmount({ value: 200, unit: 'sat' }, MINT1);
      tm.assertStep('navigateToMeltPreview');
      return shown(tm);
    };
    const stale = await start();
    const current = await start();
    expect(stale.metadata).toEqual(current.metadata);
    expect(stale.id).not.toBe(current.id);

    for (const entry of [
      stale,
      // Once coco's operation was merged onto it.
      { ...stale, id: 'op-1', localPreviewId: stale.id, quoteId: 'quote-1' },
    ]) {
      const other = screen(tm.machine, entry);
      expect(other.offered()).toBe(false);
      await other.pay();
    }
    // Nor through the mint list opened over the current one.
    await tm.machine.requestMintSelector();
    await screen(tm.machine, stale).pay();
    expect(paid()).toBe(0);

    await screen(tm.machine, current).pay();
    expect(paid()).toBe(1);
  });

  it('a re-quote is a preview of its own', async () => {
    let quotes = 0;
    const { tm, paid } = await onPreview({
      // The same quote id again: the ids alone tell the two previews apart.
      quoteMelt: async () => quoteFor({ expiresAt: ++quotes === 1 ? 1 : 9_999_999_999 }),
    });
    const first = shown(tm);
    await screen(tm.machine, first).pay();
    const second = shown(tm);
    expect(second.id).not.toBe(first.id);
    await screen(tm.machine, first).pay();
    expect(paid()).toBe(0);
    await screen(tm.machine, second).pay();
    expect(paid()).toBe(1);
  });

  it('a confirm with no identity is refused', async () => {
    const { tm, paid } = await onPreview();
    await tm.machine.confirmMelt({ localPreviewId: '', mintUrl: MINT1, quoteIds: [] });
    // @ts-expect-error the payment is required
    await tm.machine.confirmMelt().catch(() => {});
    expect(paid()).toBe(0);
  });
});

// The label says what the tap does: timeline, label and machine, one instant.
describe("Pay at the quote's expiry", () => {
  const EXPIRY = 1_900_000_000;
  afterEach(() => vi.useRealTimers());

  it.each([
    ['a second before', EXPIRY * 1000 - 1000, 'pays'],
    ['the last millisecond', EXPIRY * 1000 - 1, 'pays'],
    ['the expiry itself', EXPIRY * 1000, 're-quotes'],
    ['a second later', EXPIRY * 1000 + 1000, 're-quotes'],
  ])('%s', async (_name, now, tap) => {
    vi.useFakeTimers({ toFake: ['Date'], now: EXPIRY * 1000 - 60_000 });
    let quotes = 0;
    const { tm, paid } = await onPreview({
      quoteMelt: async () =>
        quoteFor({ quoteId: `quote-${++quotes}`, expiresAt: EXPIRY * quotes }),
    });
    const entry = shown(tm);
    vi.setSystemTime(now);

    const model = buildTimelineModel({
      historyEntry: entry as never,
      meltQuote: { expiry: EXPIRY } as never,
      currentTime: now,
    });
    const own = screen(tm.machine, entry);
    expect(own.offered()).toBe(true);
    const pay = meltQuotePayAvailability({ available: true }, model, { canRequote: true });
    expect(pay.reasonCode === REQUOTE_REASON_CODE ? 're-quotes' : 'pays').toBe(tap);

    await own.pay();
    expect(paid()).toBe(tap === 'pays' ? 1 : 0);
    expect(quotes).toBe(tap === 'pays' ? 1 : 2);
  });
});

describe('a tap that asked for a new quote', () => {
  it('never pays, however good the quote still is', async () => {
    let quotes = 0;
    const { tm, paid } = await onPreview({
      quoteMelt: async () => quoteFor({ quoteId: `quote-${++quotes}` }),
    });
    await screen(tm.machine, shown(tm)).pay({ requote: true });
    expect({ quotes, paid: paid() }).toEqual({ quotes: 2, paid: 0 });
    await screen(tm.machine, shown(tm)).pay();
    expect({ quotes, paid: paid() }).toEqual({ quotes: 2, paid: 1 });
  });

  it('pays nothing where no quote can be fetched', async () => {
    const { tm, paid } = await onPreview();
    await screen(tm.machine, shown(tm)).pay({ requote: true });
    expect(paid()).toBe(0);
    expect(tm.machine.inspect().isExecuting).toBe(false);
    await screen(tm.machine, shown(tm)).pay();
    expect(paid()).toBe(1);
  });
});
