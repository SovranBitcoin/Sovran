/**
 * @jest-environment node
 *
 * `usePaymentStatusListener`: what each Coco wallet event reports to the
 * payment toasts, the saved transaction annotations and the standing quotes.
 * The hook runs against the real payment toasts, swap status, mint and
 * annotation stores; only the Coco manager and the two wallet rotation calls
 * are replaced.
 *
 * A toast is read here as what is known about its payment (`paymentToasts`),
 * whether or not it is on screen yet; what is drawn when is the machine's
 * (`paymentToastMachine.test.ts`) and the stack's (`paymentToastBehaviour.test.tsx`).
 */

import { readdirSync, readFileSync } from 'fs';
import { dirname, join } from 'path';

import { act, renderHook } from '@testing-library/react-native';

import { Amount } from '@cashu/coco-core';
import { useManagerContext } from '@cashu/coco-react';
import { decodeAnnotation, rotateReusableMintQuote, rotateStandingPaymentRequest } from 'wallet';
import { withRollbackIntent } from 'wallet/rollbackIntent';

import {
  UNTOLD_FAILURES,
  WALLET_EVENTS,
  foldIntoSwapToast,
  usePaymentStatusListener,
} from '@/shared/hooks/usePaymentStatusListener';
import { accountHolders, registerActiveAccount } from '@/shared/lib/account/accountRegistry';
import {
  paymentToasts,
  toastKey,
  type PaymentToastContent,
} from '@/shared/stores/runtime/paymentStatusStore';
import { useSwapStatusStore } from '@/shared/stores/runtime/swapStatusStore';
import { useMintStore } from '@/shared/stores/profile/mintStore';
import { useSwapTransactionsStore } from '@/shared/stores/profile/swapTransactionsStore';
import { useTransactionAnnotationStore } from '@/shared/stores/profile/transactionAnnotationStore';

jest.mock('@cashu/coco-react', () => ({
  useManagerContext: jest.fn(),
}));

jest.mock('wallet', () => ({
  ...jest.requireActual('wallet'),
  rotateReusableMintQuote: jest.fn(() => Promise.resolve()),
  rotateStandingPaymentRequest: jest.fn(() => Promise.resolve()),
}));

const mockedUseManagerContext = jest.mocked(useManagerContext);
const mockedRotateQuote = jest.mocked(rotateReusableMintQuote);
const mockedRotateCreq = jest.mocked(rotateStandingPaymentRequest);

const MINT = 'https://mint.example';

type Handler = (payload: never) => void;

function createFakeManager() {
  const handlers = new Map<string, Set<Handler>>();
  const mintQuoteGet = jest.fn();
  const meltQuoteGet = jest.fn().mockResolvedValue(null);
  const manager = {
    on: jest.fn((event: string, handler: Handler) => {
      const set = handlers.get(event) ?? new Set<Handler>();
      set.add(handler);
      handlers.set(event, set);
      return () => set.delete(handler);
    }),
    quotes: { mint: { get: mintQuoteGet }, melt: { get: meltQuoteGet } },
    mint: { getAllTrustedMints: jest.fn().mockResolvedValue([{ mintUrl: MINT }]) },
    // The standing request a payment landed on, as Coco holds it.
    paymentRequests: {
      incoming: { get: jest.fn().mockResolvedValue({ id: 'req-standing', mints: [MINT] }) },
    },
    // Coco's recovery sweeps of every kind are running throughout: that a
    // sweep is running says nothing about the payment an event is of.
    ops: {
      send: { recovery: { inProgress: () => true } },
      melt: { recovery: { inProgress: () => true } },
      receive: { recovery: { inProgress: () => true } },
      mint: { recovery: { inProgress: () => true } },
    },
  };
  const emit = (event: string, payload: unknown) => {
    for (const handler of handlers.get(event) ?? []) handler(payload as never);
  };
  const listenerCount = () => [...handlers.values()].reduce((sum, set) => sum + set.size, 0);
  return { manager, emit, listenerCount, mintQuoteGet, meltQuoteGet };
}

let fake: ReturnType<typeof createFakeManager>;

function mount() {
  mockedUseManagerContext.mockReturnValue(
    Object.assign(Object.create(null), { manager: fake.manager })
  );
  return renderHook(() => usePaymentStatusListener());
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
}

/**
 * A toast key as these tests write it, without its mint: every payment here is
 * at `MINT` unless a test says otherwise. `melt:mq-1` is `melt:<MINT>:mq-1`.
 */
const full = (key: string) =>
  key.replace(/^(melt|mint|send|receive):/, (_match, kind: string) => `${kind}:${MINT}:`);
const short = (key: string) => key.replace(`:${MINT}:`, ':');
/** Every payment with a toast, as `key:phase`. */
const toasts = () => paymentToasts.tracked().map((toast) => `${short(toast.key)}:${toast.phase}`);
const toast = (key: string) => paymentToasts.get(full(key));

const payment = (
  variant: 'receive' | 'send' | 'melt' | 'receive-ecash' | 'payment-request',
  amount: number,
  extra: Partial<Extract<PaymentToastContent, { kind: 'payment' }>> = {}
): PaymentToastContent => ({
  kind: 'payment',
  variant,
  mintUrl: MINT,
  amount,
  unit: 'sat',
  ...extra,
});

function annotation(key: string) {
  const record = useTransactionAnnotationStore.getState().annotations[key];
  return record ? decodeAnnotation(record) : undefined;
}

const sendFinalized = (operationId: string, amount = 5, unit = 'sat') =>
  act(() =>
    fake.emit('send:finalized', { mintUrl: MINT, operationId, operation: { amount, unit } })
  );
const meltFinalized = (quoteId: string, operationId: string, amount = 300, unit = 'sat') =>
  act(() =>
    fake.emit('melt-op:finalized', {
      mintUrl: MINT,
      operationId,
      operation: { quoteId, amount, unit, method: 'bolt11' },
    })
  );
const meltRolledBack = (quoteId: string, amount = 300, error = 'Route failed') =>
  act(() =>
    fake.emit('melt-op:rolled-back', {
      mintUrl: MINT,
      operation: { id: `mo-${quoteId}`, quoteId, amount, unit: 'sat', error },
    })
  );

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'debug').mockImplementation(() => undefined);
  jest.spyOn(console, 'info').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  paymentToasts.dismissAll();
  useSwapStatusStore.setState({ active: null });
  useSwapTransactionsStore.setState({ groups: {}, quoteIdToGroup: {} });
  useMintStore.setState({ standingQuotes: {} });
  useTransactionAnnotationStore.setState({ annotations: {} });
  fake = createFakeManager();
});

afterEach(() => {
  // Toasts in flight hold timers: none may outlive its test.
  paymentToasts.dismissAll();
  jest.restoreAllMocks();
});

describe('usePaymentStatusListener', () => {
  it('starts one receive toast for a paid bolt11 quote and ignores other methods', () => {
    const { unmount } = mount();
    const paid = { method: 'bolt11', state: 'PAID', amount: 21, unit: 'sat' };
    const updated = (quoteId: string, quote: Record<string, unknown>) =>
      act(() =>
        fake.emit('mint-quote:updated', { mintUrl: MINT, method: quote.method, quoteId, quote })
      );

    updated('q1', paid);
    updated('q1', paid);
    updated('q2', { ...paid, method: 'bolt12' });
    updated('q3', { ...paid, state: 'UNPAID' });

    expect(toasts()).toEqual(['mint:q1:working']);
    expect(toast('mint:q1')?.content).toEqual(
      payment('receive', 21, { target: { type: 'mint', quoteId: 'q1' } })
    );
    unmount();
  });

  it('shows a pending bolt11 mint only when its quote row is paid and was updated within five minutes', async () => {
    const { unmount } = mount();
    const paidQuote = (updatedAt: number) => ({
      method: 'bolt11',
      amountPaid: Amount.from(50),
      amountIssued: Amount.from(0),
      updatedAt,
    });
    const pending = (operationId: string, quoteId: string, method = 'bolt11') => ({
      mintUrl: MINT,
      operationId,
      operation: { state: 'pending', method, quoteId, unit: 'sat', amount: 50 },
    });

    fake.mintQuoteGet.mockResolvedValueOnce(paidQuote(Date.now() - 6 * 60 * 1000));
    fake.emit('mint-op:pending', pending('op-old', 'q-old'));
    await flush();
    expect(toasts()).toEqual([]);

    fake.emit('mint-op:pending', pending('op-12', 'q-12', 'bolt12'));
    await flush();
    expect(fake.mintQuoteGet).toHaveBeenCalledTimes(1);

    fake.mintQuoteGet.mockResolvedValueOnce(paidQuote(Date.now() - 60 * 1000));
    fake.emit('mint-op:pending', pending('op-new', 'q-new'));
    await flush();
    expect(fake.mintQuoteGet).toHaveBeenLastCalledWith({ mintUrl: MINT, quoteId: 'q-new' });
    expect(toasts()).toEqual(['mint:q-new:working']);
    expect(toast('mint:q-new')?.content).toMatchObject({ variant: 'receive', amount: 50 });
    unmount();
  });

  it('finishes a receive toast when its mint finalizes, and starts none for a bolt11 mint that had none', () => {
    const { unmount } = mount();
    paymentToasts.start(toastKey.mint(MINT, 'q1'), payment('receive', 21));
    const finalized = (quoteId: string) =>
      act(() =>
        fake.emit('mint-op:finalized', {
          mintUrl: MINT,
          operationId: `op-${quoteId}`,
          operation: { quoteId, method: 'bolt11', unit: 'sat', amount: 21 },
        })
      );

    finalized('q1');
    // A bolt11 mint whose paid toast was held back (a stale replay) stays untold.
    finalized('q-untold');

    expect(toasts()).toEqual(['mint:q1:done']);
    unmount();
  });

  it('tells a reusable deposit as received and rotates only the standing onchain quote', () => {
    const { unmount } = mount();
    useMintStore.getState().setStandingQuote(`${MINT}|onchain|sat`, 'q-standing');

    act(() =>
      fake.emit('mint-op:finalized', {
        mintUrl: MINT,
        operationId: 'op-a',
        operation: { quoteId: 'q-other', method: 'onchain', unit: 'sat', amount: 1000 },
      })
    );
    expect(mockedRotateQuote).not.toHaveBeenCalled();
    expect(toasts()).toEqual(['mint:q-other:op-a:done']);
    expect(toast('mint:q-other:op-a')?.content).toEqual(
      payment('receive', 1000, {
        target: { type: 'mint', quoteId: 'q-other', operationId: 'op-a' },
      })
    );

    act(() =>
      fake.emit('mint-op:finalized', {
        mintUrl: MINT,
        operationId: 'op-b',
        operation: { quoteId: 'q-standing', method: 'onchain', unit: 'sat', amount: 2000 },
      })
    );
    expect(mockedRotateQuote).toHaveBeenCalledTimes(1);
    expect(mockedRotateQuote).toHaveBeenCalledWith(
      fake.manager,
      { mintUrl: MINT, method: 'onchain', unit: 'sat' },
      expect.any(Object),
      'deposit_received'
    );
    expect(toasts()).toEqual(['mint:q-other:op-a:done', 'mint:q-standing:op-b:done']);
    unmount();
  });

  it('tells each deposit to one reusable quote as its own payment, with its own amount', () => {
    const { unmount } = mount();
    const deposit = (operationId: string, amount: number, method = 'bolt12') =>
      act(() =>
        fake.emit('mint-op:finalized', {
          mintUrl: MINT,
          operationId,
          operation: { quoteId: 'q-offer', method, unit: 'sat', amount },
        })
      );

    deposit('op-1', 500);
    // The second lands while the first result is still up.
    deposit('op-2', 700);
    expect(toasts()).toEqual(['mint:q-offer:op-1:done', 'mint:q-offer:op-2:done']);
    expect(toast('mint:q-offer:op-1')?.content).toEqual(
      payment('receive', 500, {
        target: { type: 'mint', quoteId: 'q-offer', operationId: 'op-1' },
      })
    );
    expect(toast('mint:q-offer:op-2')?.content).toEqual(
      payment('receive', 700, {
        target: { type: 'mint', quoteId: 'q-offer', operationId: 'op-2' },
      })
    );

    // The same event delivered again is not a third deposit.
    deposit('op-2', 700);
    expect(toasts()).toHaveLength(2);
    unmount();
  });

  it('records a payment-request claim as a payee annotation and rotates only the standing request', async () => {
    const { unmount } = mount();
    useMintStore.getState().setStandingQuote('creq|sat', 'req-standing');
    const claim = (id: string, requestOperationId: string) => ({
      mintUrl: MINT,
      operation: {
        id,
        amount: 7,
        unit: 'sat',
        source: {
          type: 'payment-request',
          requestId: 'r1',
          transport: 'nostr',
          requestOperationId,
        },
      },
    });

    act(() => fake.emit('receive-op:finalized', claim('rop-1', 'req-other')));
    await flush();
    expect(annotation('op:rop-1')?.paymentRequest).toEqual({
      role: 'payee',
      requestId: 'r1',
      transport: 'nostr',
    });
    expect(toasts()).toEqual(['receive:rop-1:done']);
    expect(toast('receive:rop-1')?.content).toEqual(
      payment('receive', 7, { target: { type: 'receive', operationId: 'rop-1' } })
    );
    expect(mockedRotateCreq).not.toHaveBeenCalled();

    act(() => fake.emit('receive-op:finalized', claim('rop-2', 'req-standing')));
    await flush();
    expect(mockedRotateCreq).toHaveBeenCalledTimes(1);
    expect(mockedRotateCreq).toHaveBeenCalledWith(
      fake.manager,
      { unit: 'sat', mints: [MINT] },
      expect.any(Object)
    );
    unmount();
  });

  it('makes the new standing request for the mints the paid one accepted, not the first five trusted', async () => {
    const trusted = [1, 2, 3, 4, 5, 6].map((n) => ({ mintUrl: `https://mint-${n}.example` }));
    fake.manager.mint.getAllTrustedMints.mockResolvedValue(trusted);
    // The receive screen made the paid request for this account's mints:
    // the sixth, and one that is no longer trusted.
    fake.manager.paymentRequests.incoming.get.mockResolvedValue({
      id: 'req-standing',
      mints: ['https://mint-6.example', 'https://gone.example', 'https://mint-2.example'],
    });
    const { unmount } = mount();
    useMintStore.getState().setStandingQuote('creq|sat', 'req-standing');

    act(() =>
      fake.emit('receive-op:finalized', {
        mintUrl: MINT,
        operation: {
          id: 'rop-1',
          amount: 7,
          unit: 'sat',
          source: { type: 'payment-request', requestId: 'r1', requestOperationId: 'req-standing' },
        },
      })
    );
    await flush();

    expect(fake.manager.paymentRequests.incoming.get).toHaveBeenCalledWith('req-standing');
    expect(mockedRotateCreq).toHaveBeenCalledWith(
      fake.manager,
      { unit: 'sat', mints: ['https://mint-6.example', 'https://mint-2.example'] },
      expect.any(Object)
    );
    unmount();
  });

  it('leaves the paid standing request in place when none of its mints is still trusted', async () => {
    fake.manager.paymentRequests.incoming.get.mockResolvedValue({
      id: 'req-standing',
      mints: ['https://gone.example'],
    });
    const { unmount } = mount();
    useMintStore.getState().setStandingQuote('creq|sat', 'req-standing');

    act(() =>
      fake.emit('receive-op:finalized', {
        mintUrl: MINT,
        operation: {
          id: 'rop-1',
          amount: 7,
          unit: 'sat',
          source: { type: 'payment-request', requestId: 'r1', requestOperationId: 'req-standing' },
        },
      })
    );
    await flush();

    // A request with no mint list would tell a payer any mint is accepted.
    expect(mockedRotateCreq).not.toHaveBeenCalled();
    unmount();
  });

  /** A redeem its flow started for `token`, bound to its receive operation as the flow does. */
  const startRedeem = (token: string, operationId: string, amount = 10) => {
    paymentToasts.start(toastKey.redeem(token), payment('receive-ecash', amount));
    paymentToasts.bind(toastKey.redeem(token), toastKey.receive(MINT, operationId));
  };
  const receiveFinalized = (operationId: string, amount = 10) =>
    act(() =>
      fake.emit('receive-op:finalized', {
        mintUrl: MINT,
        operationId,
        operation: { id: operationId, amount, unit: 'sat' },
      })
    );
  const receiveEntry = (operationId: string, amount = 10, mintUrl = MINT) =>
    act(() =>
      fake.emit('history:updated', {
        mintUrl,
        entry: {
          type: 'receive',
          state: 'finalized',
          id: `receive:${operationId}`,
          operationId,
          amount,
        },
      })
    );

  it('finishes a waiting ecash receive in its own toast, with the history entry to open', () => {
    const { unmount } = mount();
    startRedeem('token-1', 'rop-1');
    paymentToasts.report(
      toastKey.redeem('token-1'),
      'slow',
      payment('receive-ecash', 10, { title: 'Ecash ready to redeem', subtitle: 'Later' })
    );

    receiveEntry('rop-1');

    expect(toasts()).toEqual(['receive:rop-1:done']);
    // The wording of the wait is gone; the entry to open is known.
    expect(toast('receive:rop-1')?.content).toEqual(
      payment('receive-ecash', 10, {
        target: { type: 'receive', entryId: 'receive:rop-1', operationId: 'rop-1' },
      })
    );
    unmount();
  });

  it('finishes a working ecash receive in place when the receive finalizes, then learns its entry', () => {
    const { unmount } = mount();
    startRedeem('token-1', 'rop-9');

    receiveFinalized('rop-9');
    expect(toasts()).toEqual(['receive:rop-9:done']);
    expect(toast('receive:rop-9')?.content).toMatchObject({
      target: { type: 'receive', operationId: 'rop-9' },
    });

    receiveEntry('rop-9');
    expect(toasts()).toEqual(['receive:rop-9:done']);
    expect(toast('receive:rop-9')?.content).toMatchObject({
      target: { type: 'receive', entryId: 'receive:rop-9', operationId: 'rop-9' },
    });
    // The redeem's starter still reaches it under the key it started it with.
    expect(toast(toastKey.redeem('token-1'))?.key).toBe(full('receive:rop-9'));
    unmount();
  });

  it('does not take a receive that finishes for a redeem that already failed', () => {
    const { unmount } = mount();
    startRedeem('token-1', 'rop-1');
    paymentToasts.report(
      toastKey.redeem('token-1'),
      'failed',
      payment('receive-ecash', 10, { subtitle: 'Already spent' })
    );

    // Another receive of the same amount from the same mint.
    receiveFinalized('rop-9');
    receiveEntry('rop-9');
    expect(toasts()).toEqual(['receive:rop-1:failed']);
    unmount();
  });

  it('leaves a redeem in flight alone when another receive of the same mint and amount finishes', () => {
    const { unmount } = mount();
    startRedeem('token-1', 'rop-1');

    receiveFinalized('rop-9');
    receiveEntry('rop-9');
    expect(toasts()).toEqual(['receive:rop-1:working']);
    expect(toast('receive:rop-1')?.content).toEqual(payment('receive-ecash', 10));
    unmount();
  });

  it('leaves a redeem that has no operation yet alone: no receipt is taken for it', () => {
    const { unmount } = mount();
    paymentToasts.start(toastKey.redeem('token-1'), payment('receive-ecash', 10));

    receiveFinalized('rop-9');
    receiveEntry('rop-9');
    expect(toasts()).toEqual(['redeem:token-1:working']);
    unmount();
  });

  it('gives a toast its own flow already failed the transaction to open, and leaves its reason', () => {
    const { unmount } = mount();
    paymentToasts.report(
      toastKey.melt(MINT, 'mq-1'),
      'failed',
      payment('melt', 300, { subtitle: 'The flow’s reason' })
    );

    meltRolledBack('mq-1');

    expect(toast('melt:mq-1')?.content).toEqual(
      payment('melt', 300, {
        subtitle: 'The flow’s reason',
        target: { type: 'melt', quoteId: 'mq-1' },
      })
    );
    unmount();
  });

  it('finishes the toast of the send that finished, and no other payment’s', () => {
    const { unmount } = mount();
    paymentToasts.start(toastKey.send(MINT, 'send-1'), payment('send', 5));
    paymentToasts.report(
      toastKey.send(MINT, 'pr-send'),
      'handed-off',
      payment('payment-request', 5)
    );

    sendFinalized('send-1');
    expect(toasts()).toEqual(['send:pr-send:handed-off', 'send:send-1:done']);

    // The delivered payment request is not finished by another send: that
    // send gets a toast of its own.
    sendFinalized('unrelated-send', 99);
    expect(toasts()).toEqual([
      'send:pr-send:handed-off',
      'send:send-1:done',
      'send:unrelated-send:done',
    ]);
    expect(toast('send:unrelated-send')?.content).toEqual(
      payment('send', 99, { target: { type: 'send', operationId: 'unrelated-send' } })
    );
    unmount();
  });

  it('finishes a delivered payment-request toast when its send finishes, still as a payment request', () => {
    const { unmount } = mount();
    paymentToasts.report(
      toastKey.send(MINT, 'pr-send'),
      'handed-off',
      payment('payment-request', 5)
    );

    sendFinalized('pr-send');

    expect(toasts()).toEqual(['send:pr-send:done']);
    expect(toast('send:pr-send')?.content).toEqual(
      payment('payment-request', 5, { target: { type: 'send', operationId: 'pr-send' } })
    );
    unmount();
  });

  it('holds a send that finishes while a payment request has no id yet, and lands it on that toast if it was its own', () => {
    const { unmount } = mount();
    paymentToasts.start(toastKey.pending('pr'), payment('payment-request', 5), {
      unbound: { group: 'send' },
    });

    // Delivered over HTTP: the send finishes before the flow knows its id.
    sendFinalized('unrelated-send');
    sendFinalized('pr-send');
    expect(toasts()).toEqual(['pending:pr:working']);

    // The flow then binds its toast to its send.
    act(() => paymentToasts.bind(toastKey.pending('pr'), toastKey.send(MINT, 'pr-send')));

    // The toast catches up with its own send; the other gets a toast of its own.
    expect(toasts()).toEqual(['send:pr-send:done', 'send:unrelated-send:done']);
    expect(toast('send:pr-send')?.content).toEqual(
      payment('payment-request', 5, { target: { type: 'send', operationId: 'pr-send' } })
    );
    unmount();
  });

  it('lands a melt that finished before its toast knew its quote on that toast', () => {
    const { unmount } = mount();
    paymentToasts.start(toastKey.pending('melt'), payment('melt', 300), {
      unbound: { group: 'melt' },
    });

    meltFinalized('mq-a', 'mo-a');
    expect(toasts()).toEqual(['pending:melt:working']);

    act(() => paymentToasts.bind(toastKey.pending('melt'), toastKey.melt(MINT, 'mq-a')));

    expect(toasts()).toEqual(['melt:mq-a:done']);
    expect(toast('melt:mq-a')?.content).toMatchObject({
      target: { type: 'melt', quoteId: 'mq-a' },
    });
    unmount();
  });

  it('tells a background send as sent, in its unit', () => {
    const { unmount } = mount();
    sendFinalized('send-usd', 500, 'usd');
    expect(toasts()).toEqual(['send:send-usd:done']);
    expect(toast('send:send-usd')?.content).toMatchObject({ variant: 'send', unit: 'usd' });
    unmount();
  });

  it('writes the onchain settlement facts of a finalized melt', async () => {
    const { unmount } = mount();
    fake.meltQuoteGet.mockResolvedValue({ fee_options: [{ fee_index: 1, fee_reserve: 300 }] });

    fake.emit('melt-op:finalized', {
      mintUrl: MINT,
      operationId: 'melt-op-1',
      operation: {
        quoteId: 'mq-1',
        amount: 10_000,
        unit: 'sat',
        method: 'onchain',
        finalizedData: { outpoint: 'ab:0' },
        methodData: { feeIndex: 1, address: 'bc1qexample', amountSats: 10_000 },
        effectiveFee: 250,
      },
    });
    fake.emit('melt-op:finalized', {
      mintUrl: MINT,
      operationId: 'melt-op-2',
      operation: { quoteId: 'mq-2', amount: 10, unit: 'sat', method: 'onchain', methodData: {} },
    });
    await flush();

    expect(fake.meltQuoteGet).toHaveBeenCalledWith({ mintUrl: MINT, quoteId: 'mq-1' });
    expect(annotation('quote:mq-1')?.onchainMelt).toEqual({
      outpoint: 'ab:0',
      outpointSource: 'mint',
      feeIndex: 1,
      feeReserveSats: 300,
      effectiveFeeSats: 250,
      address: 'bc1qexample',
      amountSats: 10_000,
    });
    expect(annotation('quote:mq-2')?.onchainMelt).toEqual({ settledOffchain: true });
    unmount();
  });

  it('does not record a cents amount as sats for an onchain send from a cents balance', async () => {
    const { unmount } = mount();
    fake.meltQuoteGet.mockResolvedValue({ fee_options: [{ fee_index: 1, fee_reserve: 3 }] });

    fake.emit('melt-op:finalized', {
      mintUrl: MINT,
      operationId: 'melt-op-usd',
      operation: {
        quoteId: 'mq-usd',
        amount: 500,
        unit: 'usd',
        method: 'onchain',
        finalizedData: { outpoint: 'cd:1' },
        // Coco's name for the amount in the send's unit: 500 cents here.
        methodData: { feeIndex: 1, address: 'bc1qexample', amountSats: 500 },
        effectiveFee: 2,
      },
    });
    await flush();

    // The transaction is matched by its amount in sats, which this is not.
    expect(annotation('quote:mq-usd')?.onchainMelt).toEqual({
      outpoint: 'cd:1',
      outpointSource: 'mint',
      feeIndex: 1,
      feeReserveSats: 3,
      effectiveFeeSats: 2,
      address: 'bc1qexample',
    });
    unmount();
  });

  it('gives two melts in flight a toast each: neither’s result touches the other', () => {
    const { unmount } = mount();
    paymentToasts.start(toastKey.melt(MINT, 'mq-a'), payment('melt', 300));
    paymentToasts.start(toastKey.melt(MINT, 'mq-b'), payment('melt', 300));

    meltFinalized('mq-b', 'mo-b');
    expect(toasts()).toEqual(['melt:mq-a:working', 'melt:mq-b:done']);

    meltRolledBack('mq-c');
    expect(toasts()).toEqual(['melt:mq-a:working', 'melt:mq-b:done', 'melt:mq-c:failed']);

    meltFinalized('mq-a', 'mo-a');
    expect(toasts()).toEqual(['melt:mq-b:done', 'melt:mq-c:failed', 'melt:mq-a:done']);
    unmount();
  });

  it('tells a result once: the same event delivered again changes nothing', () => {
    jest.useFakeTimers();
    try {
      const { unmount } = mount();
      meltFinalized('mq-b', 'mo-b');
      expect(toasts()).toEqual(['melt:mq-b:done']);
      act(() => void jest.advanceTimersByTime(10_000));
      expect(toasts()).toEqual([]);

      meltFinalized('mq-b', 'mo-b');
      expect(toasts()).toEqual([]);
      unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('fails a melt toast on its rollback, keeps the reason its flow gave, and lets a later success correct it', () => {
    const { unmount } = mount();
    paymentToasts.start(toastKey.melt(MINT, 'mq-1'), payment('melt', 300));

    meltRolledBack('mq-1');
    expect(toasts()).toEqual(['melt:mq-1:failed']);
    expect(toast('melt:mq-1')?.content).toMatchObject({ subtitle: expect.any(String) });

    // The flow failed its own toast first, in its own words: the rollback
    // event that follows does not reword it.
    paymentToasts.start(toastKey.melt(MINT, 'mq-2'), payment('melt', 300));
    paymentToasts.report(
      toastKey.melt(MINT, 'mq-2'),
      'failed',
      payment('melt', 300, { subtitle: 'In the flow’s words' })
    );
    meltRolledBack('mq-2');
    expect(toast('melt:mq-2')?.content).toMatchObject({ subtitle: 'In the flow’s words' });
    paymentToasts.dismiss(toastKey.melt(MINT, 'mq-2'));

    meltFinalized('mq-1', 'mo-1');
    expect(toasts()).toEqual(['melt:mq-1:done']);
    expect(toast('melt:mq-1')?.content).not.toHaveProperty('subtitle');
    unmount();
  });

  it('tells a rollback with no toast of its own as a failed melt', () => {
    const { unmount } = mount();
    meltRolledBack('mq-9', 50);
    expect(toasts()).toEqual(['melt:mq-9:failed']);
    expect(toast('melt:mq-9')?.content).toMatchObject({
      variant: 'melt',
      amount: 50,
      target: { type: 'melt', quoteId: 'mq-9' },
      subtitle: expect.any(String),
    });
    unmount();
  });

  it('keeps the one failed toast, and its reason, when the payment flow told the same rollback first', () => {
    const { unmount } = mount();
    paymentToasts.report(
      toastKey.melt(MINT, 'mq-1'),
      'failed',
      payment('melt', 300, { subtitle: 'Route failed' })
    );

    meltRolledBack('mq-1');

    expect(toasts()).toEqual(['melt:mq-1:failed']);
    expect(toast('melt:mq-1')?.content).toMatchObject({ subtitle: 'Route failed' });
    unmount();
  });

  // Scenario 1: nothing but the quote at its mint says which melt rolled back.
  it('tells two rollbacks of the same amount at the same mint as two failures', () => {
    const { unmount } = mount();
    meltRolledBack('mq-a', 200);
    meltRolledBack('mq-b', 200);

    expect(toasts()).toEqual(['melt:mq-a:failed', 'melt:mq-b:failed']);
    expect(toast('melt:mq-b')?.content).toMatchObject({
      amount: 200,
      target: { type: 'melt', quoteId: 'mq-b' },
    });
    unmount();
  });

  it('does not take the rollback of a quote with the same id at another mint for this melt’s', () => {
    const { unmount } = mount();
    paymentToasts.start(toastKey.melt(MINT, 'mq-1'), payment('melt', 300));
    act(() =>
      fake.emit('melt-op:rolled-back', {
        mintUrl: 'https://other.example',
        operation: { id: 'mo-x', quoteId: 'mq-1', amount: 300, unit: 'sat', error: 'No route' },
      })
    );
    expect(toast('melt:mq-1')?.phase).toBe('working');
    expect(paymentToasts.get(toastKey.melt('https://other.example', 'mq-1'))?.phase).toBe('failed');
    unmount();
  });

  // T9: the rollback arrives before the flow, whose toast does not know its
  // quote yet, has reported the failure itself.
  it('holds a rollback for the flow whose toast is still waiting to learn its quote, and lands it there', () => {
    const { unmount } = mount();
    paymentToasts.start(toastKey.pending('melt'), payment('melt', 300), {
      unbound: { group: 'melt' },
    });

    meltRolledBack('mq-1');
    expect(toasts()).toEqual(['pending:melt:working']);

    // The flow's failure names its quote (`onPaymentFailed`): the toast is that melt's.
    paymentToasts.bind(toastKey.pending('melt'), toastKey.melt(MINT, 'mq-1'));
    expect(toasts()).toEqual(['melt:mq-1:failed']);
    unmount();
  });

  it('gives a held rollback its own toast when the waiting flow turns out to be another melt', () => {
    const { unmount } = mount();
    paymentToasts.start(toastKey.pending('melt'), payment('melt', 300), {
      unbound: { group: 'melt' },
    });

    meltRolledBack('mq-b', 300);
    paymentToasts.bind(toastKey.pending('melt'), toastKey.melt(MINT, 'mq-a'));

    expect(toasts().sort()).toEqual(['melt:mq-a:working', 'melt:mq-b:failed']);
    unmount();
  });

  describe('while a swap is running', () => {
    /** A running swap whose one leg melts `leg-melt-q` and mints `leg-mint-q`, as the rebalance run records it. */
    function startSwapWithLeg() {
      const history = useSwapTransactionsStore.getState();
      const groupId = history.startGroup({ unit: 'sat' });
      const legId = history.addLeg(groupId, {
        fromMintUrl: MINT,
        toMintUrl: 'https://other.example',
        amount: 300,
      });
      history.tagMintQuote(groupId, legId, { quoteId: 'leg-mint-q', operationId: 'leg-mint-op' });
      history.tagMelt(groupId, legId, { quoteId: 'leg-melt-q', operationId: 'leg-melt-op' });
      useSwapStatusStore
        .getState()
        .start({ id: 'swap-1', legs: [{ id: legId }], meta: { unit: 'sat', groupId } });
    }
    /** The leg's ecash is issued at its destination mint. */
    const OTHER = 'https://other.example';
    const paid = (quoteId: string, mintUrl = MINT) =>
      act(() =>
        fake.emit('mint-quote:updated', {
          mintUrl,
          method: 'bolt11',
          quoteId,
          quote: { method: 'bolt11', state: 'PAID', amount: 21, unit: 'sat' },
        })
      );
    const minted = (quoteId: string, operationId: string, method: string, mintUrl = MINT) =>
      act(() =>
        fake.emit('mint-op:finalized', {
          mintUrl,
          operationId,
          operation: { quoteId, method, unit: 'sat', amount: 5 },
        })
      );

    it('shows nothing for the swap’s own legs: the swap toast tells them', async () => {
      const { unmount } = mount();
      startSwapWithLeg();

      paid('leg-mint-q', OTHER);
      minted('leg-mint-q', 'leg-mint-op', 'bolt11', OTHER);
      minted('leg-mint-q', 'leg-mint-op', 'onchain', OTHER);
      meltFinalized('leg-melt-q', 'leg-melt-op');
      meltRolledBack('leg-melt-q');
      fake.mintQuoteGet.mockResolvedValue({
        amountPaid: Amount.from(21),
        amountIssued: Amount.from(0),
        amount: Amount.from(21),
        unit: 'sat',
        method: 'bolt11',
        updatedAt: Date.now(),
      });
      act(() =>
        fake.emit('mint-op:pending', {
          mintUrl: OTHER,
          operationId: 'leg-mint-op',
          operation: {
            state: 'pending',
            method: 'bolt11',
            quoteId: 'leg-mint-q',
            unit: 'sat',
            amount: 21,
          },
        })
      );
      await flush();

      expect(toasts()).toEqual([]);
      unmount();
    });

    // A quote id is the mint's own: the leg's ids at another mint are other payments.
    it('shows a payment that only shares a quote id with a leg, at another mint', () => {
      const { unmount } = mount();
      startSwapWithLeg();

      // The leg mints `leg-mint-q` at OTHER and melts `leg-melt-q` at MINT.
      paid('leg-mint-q', MINT);
      act(() =>
        fake.emit('melt-op:finalized', {
          mintUrl: OTHER,
          operationId: 'x-op',
          operation: { quoteId: 'leg-melt-q', amount: 300, unit: 'sat', method: 'bolt11' },
        })
      );
      minted('leg-mint-q', 'another-deposit-op', 'onchain', OTHER);

      expect(toast('mint:leg-mint-q')?.phase).toBe('working');
      expect(paymentToasts.get(toastKey.melt(OTHER, 'leg-melt-q'))?.phase).toBe('done');
      // Another deposit to the quote the leg used is not the leg's deposit.
      expect(
        paymentToasts.get(toastKey.deposit(OTHER, 'leg-mint-q', 'another-deposit-op'))?.phase
      ).toBe('done');
      unmount();
    });

    it('takes into the swap a leg that already had a toast of its own when it was recorded', () => {
      const { unmount } = mount();
      // Paid before the rebalance run could record the leg: it starts a toast.
      paid('leg-mint-q', OTHER);
      paid('q-unrelated', OTHER);
      expect(toasts().sort()).toEqual(
        [toastKey.mint(OTHER, 'leg-mint-q'), toastKey.mint(OTHER, 'q-unrelated')]
          .map((key) => `${key}:working`)
          .sort()
      );

      startSwapWithLeg();
      const group = Object.values(useSwapTransactionsStore.getState().groups)[0]!;
      foldIntoSwapToast(group.legs[0]!);

      expect(toasts()).toEqual([`${toastKey.mint(OTHER, 'q-unrelated')}:working`]);
      // And its result is the swap's to tell.
      minted('leg-mint-q', 'leg-mint-op', 'bolt11', OTHER);
      expect(toasts()).toEqual([`${toastKey.mint(OTHER, 'q-unrelated')}:working`]);
      unmount();
    });

    it('still shows every payment that is not one of the swap’s legs', async () => {
      const { unmount } = mount();
      startSwapWithLeg();

      // Each is told as it happens (only three toasts fit on screen, so each
      // is read before the next arrives).
      // An invoice someone paid.
      paid('q1');
      expect(toast('mint:q1')?.phase).toBe('working');
      // A deposit to the standing address.
      minted('q2', 'op-1', 'onchain');
      expect(toast('mint:q2:op-1')?.phase).toBe('done');
      // A payment-request claim.
      act(() =>
        fake.emit('receive-op:finalized', {
          mintUrl: MINT,
          operationId: 'r1',
          operation: {
            id: 'r1',
            amount: 1,
            unit: 'sat',
            source: { type: 'payment-request', transport: 'nostr' },
          },
        })
      );
      expect(toast('receive:r1')?.phase).toBe('done');
      // A send that was claimed.
      sendFinalized('s1');
      expect(toast('send:s1')?.phase).toBe('done');
      // A melt of another flow that settled, and one that was rolled back.
      meltFinalized('mq', 'mo');
      expect(toast('melt:mq')?.phase).toBe('done');
      meltRolledBack('mq2');
      expect(toast('melt:mq2')?.phase).toBe('failed');
      await flush();
      // What is saved about a payment is saved whether or not a swap runs.
      expect(annotation('op:r1')).toEqual({
        paymentRequest: { role: 'payee', transport: 'nostr' },
      });
      unmount();
    });

    it('shows the legs of a swap that is no longer running like any payment', () => {
      const { unmount } = mount();
      startSwapWithLeg();
      useSwapStatusStore.getState().settleUnknown('Still settling');

      meltFinalized('leg-melt-q', 'leg-melt-op');
      expect(toasts()).toEqual(['melt:leg-melt-q:done']);
      unmount();
    });
  });

  describe('a profile switch', () => {
    let account = 'account-a';
    beforeEach(() => {
      account = 'account-a';
      registerActiveAccount(() => account);
      paymentToasts.dismissAll();
    });
    afterEach(() => registerActiveAccount(() => undefined));

    it('drops every toast when the account holders are disposed, parked and remembered ones too', async () => {
      const holder = accountHolders.find((entry) => entry.name === 'payment.toasts');
      expect(holder).toBeDefined();
      startRedeem('token-1', 'rop-1');
      paymentToasts.report(toastKey.mint(MINT, 'q1'), 'done', payment('receive', 21));
      expect(holder!.inspect!()).toBe(false);

      await holder!.dispose();
      expect(holder!.inspect!()).toBe(true);
      expect(toasts()).toEqual([]);
    });

    it('does not let a receipt in the next account complete a redeem parked in the one left', () => {
      const { unmount } = mount();
      startRedeem('token-1', 'rop-1');
      paymentToasts.report(toastKey.redeem('token-1'), 'slow', payment('receive-ecash', 10));

      // The in-process switch flips the account; B then receives the same
      // amount at the same mint.
      account = 'account-b';
      receiveFinalized('rop-b');
      receiveEntry('rop-b');
      expect(toasts()).toEqual([]);

      // Even an event carrying A's own operation id finds nothing of A's.
      receiveFinalized('rop-1');
      expect(toasts()).toEqual([]);
      unmount();
    });
  });

  describe('every way Coco ends an operation reaches its toast', () => {
    /** Coco's event names, read from the installed package's own `CoreEvents`. */
    function cocoEventNames(): string[] {
      const dist = dirname(require.resolve('@cashu/coco-core'));
      const declarations = readdirSync(dist)
        .filter((file) => file.endsWith('.d.ts'))
        .map((file) => readFileSync(join(dist, file), 'utf8'))
        .find((text) => text.includes('interface CoreEvents {'));
      if (!declarations) throw new Error('CoreEvents not found in @cashu/coco-core');
      const start = declarations.indexOf('interface CoreEvents {');
      const block = declarations.slice(start, declarations.indexOf('\n}', start));
      // Every member of the interface, however it is named or quoted.
      return [...block.matchAll(/^ {2}(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$]*))\??:/gm)].map(
        (match) => (match[1] ?? match[2] ?? match[3])!
      );
    }
    const classified = Object.entries(WALLET_EVENTS) as [
      string,
      { kind: 'terminal'; by: string } | { kind: 'progress' | 'ignore'; why: string },
    ][];
    const toldHere = classified
      .filter(([, decision]) => decision.kind === 'terminal' && decision.by === 'payment-toast')
      .map(([name]) => name);

    it('reads the installed Coco event map', () => {
      const names = cocoEventNames();
      expect(names.length).toBeGreaterThan(30);
      expect(names).toEqual(expect.arrayContaining(['send:finalized', 'mint-op:failed']));
      expect(new Set(names).size).toBe(names.length);
    });

    // Exhaustive over the whole map, not over names that look terminal: an
    // event a later Coco adds fails here until it is classified, whatever it
    // is called.
    it('classifies every event Coco has, and none it does not have', () => {
      expect(Object.keys(WALLET_EVENTS).sort()).toEqual(cocoEventNames().sort());
    });

    it('gives a reason for every event that is not the end of an operation', () => {
      for (const [, decision] of classified) {
        if (decision.kind !== 'terminal') expect(decision.why.length).toBeGreaterThan(10);
      }
    });

    it('subscribes to every terminal and progress event it acts on, and to nothing it ignores', () => {
      const { unmount } = mount();
      const subscribed = [...new Set(fake.manager.on.mock.calls.map(([event]) => event))].sort();
      const acted = [
        ...toldHere,
        ...classified.filter(([, decision]) => decision.kind === 'progress').map(([name]) => name),
      ].sort();
      expect(subscribed).toEqual(acted);
      unmount();
    });

    const BATCH = {
      id: 'batch-1',
      method: 'bolt11',
      unit: 'sat',
      members: [{ ordinal: 0, quoteId: 'q1', amount: 21 }],
    };
    /**
     * For each terminal event this listener tells: a payment in flight with a
     * toast, the event of that same operation, and how the toast must end.
     * `gone` is a payment the person took back: its toast leaves, with no result.
     */
    const CASES: {
      event: string;
      begin: () => void;
      payload: Record<string, unknown>;
      ends: string[];
    }[] = [
      {
        event: 'send:finalized',
        begin: () => paymentToasts.start(toastKey.send(MINT, 's1'), payment('payment-request', 5)),
        payload: { operationId: 's1', operation: { id: 's1', amount: 5, unit: 'sat' } },
        ends: ['send:s1:done'],
      },
      {
        event: 'send:rolled-back',
        begin: () => paymentToasts.start(toastKey.send(MINT, 's1'), payment('payment-request', 5)),
        payload: {
          operationId: 's1',
          operation: { id: 's1', amount: 5, unit: 'sat', error: 'Swap failed' },
        },
        ends: ['send:s1:failed'],
      },
      {
        event: 'receive-op:finalized',
        begin: () => startRedeem('t1', 'r1'),
        payload: { operationId: 'r1', operation: { id: 'r1', amount: 10, unit: 'sat' } },
        ends: ['receive:r1:done'],
      },
      {
        event: 'receive-op:rolled-back',
        begin: () => startRedeem('t1', 'r1'),
        payload: {
          operationId: 'r1',
          operation: { id: 'r1', amount: 10, unit: 'sat', error: 'Token already spent' },
        },
        ends: ['receive:r1:failed'],
      },
      {
        event: 'melt-op:finalized',
        begin: () => paymentToasts.start(toastKey.melt(MINT, 'mq'), payment('melt', 300)),
        payload: {
          operationId: 'mo',
          operation: { id: 'mo', quoteId: 'mq', amount: 300, unit: 'sat', method: 'bolt11' },
        },
        ends: ['melt:mq:done'],
      },
      {
        event: 'melt-op:rolled-back',
        begin: () => paymentToasts.start(toastKey.melt(MINT, 'mq'), payment('melt', 300)),
        payload: {
          operationId: 'mo',
          operation: { id: 'mo', quoteId: 'mq', amount: 300, unit: 'sat', error: 'No route' },
        },
        ends: ['melt:mq:failed'],
      },
      {
        event: 'mint-op:finalized',
        begin: () => paymentToasts.start(toastKey.mint(MINT, 'q1'), payment('receive', 21)),
        payload: {
          operationId: 'op-1',
          operation: { id: 'op-1', quoteId: 'q1', method: 'bolt11', unit: 'sat', amount: 21 },
        },
        ends: ['mint:q1:done'],
      },
      {
        event: 'mint-op:failed',
        begin: () => paymentToasts.start(toastKey.mint(MINT, 'q1'), payment('receive', 21)),
        payload: {
          operationId: 'op-1',
          operation: {
            id: 'op-1',
            quoteId: 'q1',
            method: 'bolt11',
            unit: 'sat',
            amount: 21,
            terminalFailure: { reason: 'Mint refused the quote', observedAt: 1 },
          },
        },
        ends: ['mint:q1:failed'],
      },
      {
        event: 'batch-mint-op:finalized',
        begin: () => paymentToasts.start(toastKey.mint(MINT, 'q1'), payment('receive', 21)),
        payload: { operationId: 'batch-1', operation: { ...BATCH, state: 'finalized' } },
        ends: ['mint:q1:done'],
      },
      {
        event: 'batch-mint-op:failed',
        begin: () => paymentToasts.start(toastKey.mint(MINT, 'q1'), payment('receive', 21)),
        payload: {
          operationId: 'batch-1',
          operation: {
            ...BATCH,
            state: 'failed',
            terminalFailure: { reason: 'Mint refused the batch', observedAt: 1 },
          },
        },
        // The spinner ends, the payment does not: see "a batch that fails".
        ends: ['mint:q1:slow'],
      },
    ];

    it('has a case for every terminal event it is the one to tell', () => {
      expect(CASES.map((item) => item.event).sort()).toEqual([...toldHere].sort());
    });

    it.each(CASES)('$event ends the toast of that operation', ({ event, begin, payload, ends }) => {
      const { unmount } = mount();
      begin();
      act(() => fake.emit(event, { mintUrl: MINT, ...payload }));
      expect(toasts()).toEqual(ends);
      unmount();
    });

    it.each(CASES)(
      '$event of another operation leaves the toast alone',
      ({ event, begin, payload }) => {
        const { unmount } = mount();
        begin();
        const before = toasts();
        const other = JSON.parse(
          JSON.stringify({ mintUrl: MINT, ...payload }).replace(
            /"(s1|r1|mq|q1)"/g,
            (_match, id: string) => `"other-${id}"`
          )
        );
        act(() => fake.emit(event, other));
        expect(toasts().filter((entry) => before.includes(entry))).toEqual(before);
        unmount();
      }
    );
  });

  describe('a failure that comes after the wait was told', () => {
    it('fails a redeem that recovery rolled back after it was reported pending', () => {
      const { unmount } = mount();
      startRedeem('token-1', 'rop-1');
      paymentToasts.report(
        toastKey.redeem('token-1'),
        'slow',
        payment('receive-ecash', 10, { title: 'Ecash ready to redeem', subtitle: 'Later' })
      );

      act(() =>
        fake.emit('receive-op:rolled-back', {
          mintUrl: MINT,
          operationId: 'rop-1',
          operation: {
            id: 'rop-1',
            amount: 10,
            unit: 'sat',
            error: 'Recovered: input proofs spent without recoverable outputs',
          },
        })
      );
      expect(toasts()).toEqual(['receive:rop-1:failed']);
      const content = toast('receive:rop-1')?.content;
      // The wording of the wait is gone; a reason is given.
      expect(content).toMatchObject({ kind: 'payment', variant: 'receive-ecash', amount: 10 });
      expect(content && 'title' in content ? content.title : undefined).toBeUndefined();
      expect(content && 'subtitle' in content ? content.subtitle : undefined).toEqual(
        expect.any(String)
      );
      unmount();
    });

    it('fails the receive toast of a paid invoice whose mint operation failed', () => {
      const { unmount } = mount();
      paymentToasts.start(toastKey.mint(MINT, 'q1'), payment('receive', 21));
      act(() =>
        fake.emit('mint-op:failed', {
          mintUrl: MINT,
          operationId: 'op-1',
          operation: { id: 'op-1', quoteId: 'q1', method: 'bolt11', unit: 'sat', amount: 21 },
        })
      );
      expect(toasts()).toEqual(['mint:q1:failed']);
      unmount();
    });

    const mintFailed = () =>
      act(() =>
        fake.emit('mint-op:failed', {
          mintUrl: MINT,
          operationId: 'op-1',
          operation: {
            id: 'op-1',
            quoteId: 'q-address',
            method: 'onchain',
            unit: 'sat',
            amount: 21,
            terminalFailure: { reason: 'Mint refused the quote', observedAt: 1 },
          },
        })
      );
    const receiveRolledBack = (error = 'bad token', operationId = 'r1') =>
      act(() =>
        fake.emit('receive-op:rolled-back', {
          mintUrl: MINT,
          operationId,
          operation: { id: operationId, amount: 1, unit: 'sat', error },
        })
      );
    const sendRolledBack = (operationId: string, error?: string) =>
      act(() =>
        fake.emit('send:rolled-back', {
          mintUrl: MINT,
          operationId,
          operation: { id: operationId, amount: 5, unit: 'sat', ...(error ? { error } : {}) },
        })
      );

    // Rule C: a failure while the app runs is always shown.
    it('shows a failed toast of its own for a failure of a payment that never had a toast', () => {
      const { unmount } = mount();
      mintFailed();
      receiveRolledBack();
      sendRolledBack('s-swap-failed', 'Swap failed');
      meltRolledBack('mq-1');

      expect(toasts()).toEqual([
        'mint:q-address:op-1:failed',
        'receive:r1:failed',
        'send:s-swap-failed:failed',
        'melt:mq-1:failed',
      ]);
      // Each says what failed in the existing wording, and opens its transaction.
      expect(toast('mint:q-address:op-1')?.content).toMatchObject({
        variant: 'receive',
        amount: 21,
        target: { type: 'mint', quoteId: 'q-address', operationId: 'op-1' },
        subtitle: expect.any(String),
      });
      expect(toast('receive:r1')?.content).toMatchObject({
        variant: 'receive-ecash',
        target: { type: 'receive', operationId: 'r1' },
      });
      expect(toast('send:s-swap-failed')?.content).toMatchObject({
        variant: 'send',
        target: { type: 'send', operationId: 's-swap-failed' },
      });
      unmount();
    });

    /**
     * Coco's cancel or reclaim of `operationId`, asked for on purpose: its
     * rollback event is published before the call returns.
     */
    const askedFor = (operationId: string, intent: 'user' | 'internal', event: () => void) =>
      withRollbackIntent(operationId, intent, async () => event());

    // The app cancels a send it could not execute or deliver, and Coco emits
    // the same event as for the person's own cancel.
    it('tells a send rolled back as failed, unless this session is asking for that rollback', async () => {
      const { unmount } = mount();
      sendRolledBack('s-app-gave-up');
      expect(toasts()).toEqual(['send:s-app-gave-up:failed']);
      expect(toast('send:s-app-gave-up')?.content).toMatchObject({
        subtitle: 'Payment was rolled back',
      });

      // Coco writes the reason of a cancel into `error`, as it does a failure's.
      await askedFor('s-user-cancelled', 'user', () =>
        sendRolledBack('s-user-cancelled', 'Rolled back by user action')
      );
      expect(toasts()).toEqual(['send:s-app-gave-up:failed']);
      unmount();
    });

    it('takes down, without a result, the toast of a send the person took back', async () => {
      const { unmount } = mount();
      const key = toastKey.send(MINT, 's-took-back');
      paymentToasts.start(key, payment('payment-request', 5));
      paymentToasts.report(key, 'handed-off', payment('payment-request', 5));
      await askedFor('s-took-back', 'user', () => sendRolledBack('s-took-back'));
      expect(toasts()).toEqual([]);
      unmount();
    });

    it('fails the toast still open for a send the app itself gave up', () => {
      const { unmount } = mount();
      paymentToasts.start(toastKey.send(MINT, 's1'), payment('payment-request', 5));
      sendRolledBack('s1');
      expect(toasts()).toEqual(['send:s1:failed']);
      expect(toast('send:s1')?.content).toMatchObject({ variant: 'payment-request' });
      unmount();
    });

    describe('the failures that are not told, each for its reason', () => {
      it('has a reason for each', () => {
        expect(Object.keys(UNTOLD_FAILURES).sort()).toEqual([
          'internal-reclaim',
          'quote-expired',
          'recovery',
          'swap-leg',
          'user-cancel',
        ]);
        for (const reason of Object.values(UNTOLD_FAILURES))
          expect(reason.length).toBeGreaterThan(40);
      });

      // quote-expired: Coco ends no operation for it; the quote row just changes.
      it('shows nothing for an unpaid quote that runs out', () => {
        const { unmount } = mount();
        act(() =>
          fake.emit('mint-quote:updated', {
            mintUrl: MINT,
            method: 'bolt11',
            quoteId: 'q-unpaid',
            quote: { method: 'bolt11', state: 'UNPAID', amount: 21, unit: 'sat', expiry: 1 },
          })
        );
        act(() =>
          fake.emit('melt-quote:updated', {
            mintUrl: MINT,
            method: 'bolt11',
            quoteId: 'mq-unpaid',
            quote: { method: 'bolt11', state: 'UNPAID', amount: 21, unit: 'sat', expiry: 1 },
          })
        );
        expect(toasts()).toEqual([]);
        unmount();
      });

      // user-cancel: Cancel on the melt in front.
      it('shows nothing for a melt the person cancelled, and takes its toast down', async () => {
        const { unmount } = mount();
        paymentToasts.start(toastKey.melt(MINT, 'mq-cancelled'), payment('melt', 300));
        await askedFor('mo-mq-cancelled', 'user', () =>
          meltRolledBack('mq-cancelled', 300, 'User cancelled')
        );
        expect(toasts()).toEqual([]);
        unmount();
      });

      it('tells a later failure of an operation whose cancel Coco refused: the cancel left no record', async () => {
        const { unmount } = mount();
        await askedFor('s-refused', 'user', () => {
          throw new Error(`Cannot cancel operation in state 'executing'. Expected 'prepared'.`);
        }).catch(() => undefined);
        sendRolledBack('s-refused', 'Swap failed');
        expect(toasts()).toEqual(['send:s-refused:failed']);
        unmount();
      });

      it('tells a later failure of an operation whose cancel returned with no event', async () => {
        const { unmount } = mount();
        await askedFor('mo-mq-quiet', 'user', () => undefined);
        meltRolledBack('mq-quiet', 300, 'No route');
        expect(toasts()).toEqual(['melt:mq-quiet:failed']);
        unmount();
      });

      it('excuses one rollback per cancel: a second event of that operation is a failure', async () => {
        const { unmount } = mount();
        await askedFor('s-twice', 'user', () => {
          sendRolledBack('s-twice');
          expect(toasts()).toEqual([]);
          sendRolledBack('s-twice', 'Swap failed');
        });
        expect(toasts()).toEqual(['send:s-twice:failed']);
        unmount();
      });

      // internal-reclaim: a sweep nobody started.
      it('shows nothing for a reclaim or sweep the app ran on its own', async () => {
        const { unmount } = mount();
        await askedFor('s-ai-unredeemed', 'internal', () => sendRolledBack('s-ai-unredeemed'));
        await askedFor('r-restarted', 'internal', () =>
          receiveRolledBack('Old ecash claim restarted', 'r-restarted')
        );
        await askedFor('mo-mq-leg', 'internal', () =>
          meltRolledBack('mq-leg', 300, 'Swap leg given up before it was sent')
        );
        expect(toasts()).toEqual([]);
        unmount();
      });

      // recovery: an operation left over from an earlier session, never shown in this one.
      /** A failure of each kind, of operations Coco created at `createdAt`. */
      const failOneOfEach = (createdAt: number) =>
        act(() => {
          fake.emit('mint-op:failed', {
            mintUrl: MINT,
            operationId: 'op-1',
            operation: {
              id: 'op-1',
              quoteId: 'q-address',
              method: 'onchain',
              unit: 'sat',
              amount: 21,
              createdAt,
            },
          });
          fake.emit('receive-op:rolled-back', {
            mintUrl: MINT,
            operation: { id: 'r1', amount: 1, unit: 'sat', error: 'Mint refused', createdAt },
          });
          fake.emit('send:rolled-back', {
            mintUrl: MINT,
            operationId: 's1',
            operation: { id: 's1', amount: 5, unit: 'sat', error: 'Swap failed', createdAt },
          });
          fake.emit('melt-op:rolled-back', {
            mintUrl: MINT,
            operation: { id: 'mo-1', quoteId: 'mq-1', amount: 300, unit: 'sat', createdAt },
          });
        });

      it('shows nothing for a failure of an operation an earlier session created, which this one never showed', () => {
        const { unmount } = mount();
        failOneOfEach(1);
        expect(toasts()).toEqual([]);
        unmount();
      });

      it('still tells such a failure for a payment this session did show', () => {
        const { unmount } = mount();
        startRedeem('token-1', 'r1');
        paymentToasts.start(toastKey.melt(MINT, 'mq-1'), payment('melt', 300));
        failOneOfEach(1);
        expect(toasts()).toEqual(['receive:r1:failed', 'melt:mq-1:failed']);
        unmount();
      });

      // A payment-request claim the mint refuses while a sweep is running is
      // this session's, and is told like any other.
      it('tells every failure of an operation this session created, though it had no toast and a sweep is running', () => {
        const { unmount } = mount();
        failOneOfEach(Date.now());
        expect(toasts()).toEqual([
          'mint:q-address:op-1:failed',
          'receive:r1:failed',
          'send:s1:failed',
          'melt:mq-1:failed',
        ]);
        unmount();
      });
    });

    // Scenario 7: a failed batch is not the end of a member Coco claims again.
    describe('a batch that fails', () => {
      const batchFailed = (members: { quoteId: string; amount: number }[], method = 'bolt11') =>
        act(() =>
          fake.emit('batch-mint-op:failed', {
            mintUrl: MINT,
            operationId: 'batch-1',
            operation: {
              id: 'batch-1',
              method,
              unit: 'sat',
              state: 'failed',
              members: members.map((member, ordinal) => ({ ordinal, ...member })),
              terminalFailure: { reason: 'Mint refused the batch', observedAt: 1 },
            },
          })
        );
      /** The quote row Coco's own retry reads: claimable while paid ecash is unissued. */
      const standalone = (event: 'mint-op:finalized' | 'mint-op:failed', quoteId: string) =>
        act(() =>
          fake.emit(event, {
            mintUrl: MINT,
            operationId: `retry-${quoteId}`,
            operation: {
              id: `retry-${quoteId}`,
              quoteId,
              method: 'bolt11',
              unit: 'sat',
              amount: 21,
              ...(event === 'mint-op:failed'
                ? { terminalFailure: { reason: 'Quote already issued', observedAt: 2 } }
                : {}),
            },
          })
        );

      it('is never told as a payment’s failure: a member in progress stops spinning, and its own claim decides', () => {
        const { unmount } = mount();
        paymentToasts.start(toastKey.mint(MINT, 'q1'), payment('receive', 21));
        paymentToasts.start(toastKey.mint(MINT, 'q2'), payment('receive', 21));

        batchFailed([
          { quoteId: 'q1', amount: 21 },
          { quoteId: 'q2', amount: 21 },
        ]);
        // Never "failed" for a payment Coco may yet mint, and no guess at whether it will.
        expect(toasts()).toEqual(['mint:q1:slow', 'mint:q2:slow']);
        expect(fake.mintQuoteGet).not.toHaveBeenCalled();

        standalone('mint-op:finalized', 'q1');
        standalone('mint-op:failed', 'q2');
        expect(toasts()).toEqual(['mint:q1:done', 'mint:q2:failed']);
        unmount();
      });

      it('creates no toast for a member that had none: its own claim’s result is what is told', () => {
        const { unmount } = mount();
        batchFailed([
          { quoteId: 'q1', amount: 21 },
          { quoteId: 'q2', amount: 21 },
        ]);
        expect(toasts()).toEqual([]);

        standalone('mint-op:failed', 'q2');
        expect(toasts()).toEqual(['mint:q2:failed']);
        unmount();
      });

      it('tells a reusable quote’s member under its own later claim, which has another operation id', () => {
        const { unmount } = mount();
        batchFailed([{ quoteId: 'q-address', amount: 21 }], 'onchain');
        expect(toasts()).toEqual([]);

        act(() =>
          fake.emit('mint-op:finalized', {
            mintUrl: MINT,
            operationId: 'retry-1',
            operation: { quoteId: 'q-address', method: 'onchain', unit: 'sat', amount: 21 },
          })
        );
        expect(toasts()).toEqual(['mint:q-address:retry-1:done']);
        unmount();
      });
    });

    it('tells each quote of a batch that minted, and each deposit of a reusable quote in it', () => {
      const { unmount } = mount();
      paymentToasts.start(toastKey.mint(MINT, 'q1'), payment('receive', 21));
      act(() =>
        fake.emit('batch-mint-op:finalized', {
          mintUrl: MINT,
          operationId: 'batch-1',
          operation: {
            id: 'batch-1',
            method: 'bolt11',
            unit: 'sat',
            state: 'finalized',
            members: [
              { ordinal: 0, quoteId: 'q1', amount: 21 },
              // Never shown as paid: a batch member with no toast gets none.
              { ordinal: 1, quoteId: 'q-quiet', amount: 9 },
            ],
          },
        })
      );
      expect(toasts()).toEqual(['mint:q1:done']);
      expect(toast('mint:q1')?.content).toMatchObject({
        amount: 21,
        target: { type: 'mint', quoteId: 'q1', operationId: 'batch-1' },
      });

      act(() =>
        fake.emit('batch-mint-op:finalized', {
          mintUrl: MINT,
          operationId: 'batch-2',
          operation: {
            id: 'batch-2',
            method: 'bolt12',
            unit: 'sat',
            state: 'finalized',
            members: [{ ordinal: 0, quoteId: 'q-offer', amount: 400 }],
          },
        })
      );
      expect(toasts()).toEqual(['mint:q1:done', 'mint:q-offer:batch-2:done']);
      unmount();
    });
  });

  it('subscribes to thirteen wallet events and removes every listener on unmount', () => {
    const { unmount } = mount();
    expect(fake.manager.on).toHaveBeenCalledTimes(13);
    expect(fake.listenerCount()).toBe(13);

    unmount();
    expect(fake.listenerCount()).toBe(0);
  });
});
