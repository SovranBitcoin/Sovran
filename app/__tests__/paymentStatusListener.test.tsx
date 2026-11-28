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

import {
  TERMINAL_WALLET_EVENTS,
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

/** Every payment with a toast, as `key:phase`. */
const toasts = () => paymentToasts.tracked().map((toast) => `${toast.key}:${toast.phase}`);
const toast = (key: string) => paymentToasts.get(key);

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
    paymentToasts.start(toastKey.mint('q1'), payment('receive', 21));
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

  /** A redeem its flow started for `token`, bound to its receive operation as the flow does. */
  const startRedeem = (token: string, operationId: string, amount = 10) => {
    paymentToasts.start(toastKey.redeem(token), payment('receive-ecash', amount));
    paymentToasts.bind(toastKey.redeem(token), toastKey.receive(operationId), [operationId]);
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
    expect(toast(toastKey.redeem('token-1'))?.key).toBe('receive:rop-9');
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

  it('finishes the toast of the send that finished, and no other payment’s', () => {
    const { unmount } = mount();
    paymentToasts.start(toastKey.send('send-1'), payment('send', 5));
    paymentToasts.report(toastKey.send('pr-send'), 'handed-off', payment('payment-request', 5));

    sendFinalized('send-1');
    expect(toasts()).toEqual(['send:send-1:done', 'send:pr-send:handed-off']);

    // The delivered payment request is not finished by another send: that
    // send gets a toast of its own.
    sendFinalized('unrelated-send', 99);
    expect(toasts()).toEqual([
      'send:send-1:done',
      'send:pr-send:handed-off',
      'send:unrelated-send:done',
    ]);
    expect(toast('send:unrelated-send')?.content).toEqual(
      payment('send', 99, { target: { type: 'send', operationId: 'unrelated-send' } })
    );
    unmount();
  });

  it('finishes a delivered payment-request toast when its send finishes, still as a payment request', () => {
    const { unmount } = mount();
    paymentToasts.report(toastKey.send('pr-send'), 'handed-off', payment('payment-request', 5));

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
    act(() => paymentToasts.bind(toastKey.pending('pr'), toastKey.send('pr-send'), ['pr-send']));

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

    act(() => paymentToasts.bind(toastKey.pending('melt'), toastKey.melt('mq-a'), ['mq-a']));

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

  it('gives two melts in flight a toast each: neither’s result touches the other', () => {
    const { unmount } = mount();
    paymentToasts.start(toastKey.melt('mq-a'), payment('melt', 300));
    paymentToasts.start(toastKey.melt('mq-b'), payment('melt', 300));

    meltFinalized('mq-b', 'mo-b');
    expect(toasts()).toEqual(['melt:mq-a:working', 'melt:mq-b:done']);

    meltRolledBack('mq-c');
    expect(toasts()).toEqual(['melt:mq-a:working', 'melt:mq-b:done', 'melt:mq-c:failed']);

    meltFinalized('mq-a', 'mo-a');
    expect(toasts()).toEqual(['melt:mq-a:done', 'melt:mq-b:done', 'melt:mq-c:failed']);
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
    paymentToasts.start(toastKey.melt('mq-1'), payment('melt', 300));

    meltRolledBack('mq-1');
    expect(toasts()).toEqual(['melt:mq-1:failed']);
    expect(toast('melt:mq-1')?.content).toMatchObject({ subtitle: expect.any(String) });

    // The flow failed its own toast first, in its own words: the rollback
    // event that follows does not reword it.
    paymentToasts.start(toastKey.melt('mq-2'), payment('melt', 300));
    paymentToasts.report(
      toastKey.melt('mq-2'),
      'failed',
      payment('melt', 300, { subtitle: 'In the flow’s words' })
    );
    meltRolledBack('mq-2');
    expect(toast('melt:mq-2')?.content).toMatchObject({ subtitle: 'In the flow’s words' });
    paymentToasts.dismiss(toastKey.melt('mq-2'));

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

  it('does not stack a failed toast on one the payment flow already failed for the same rollback', () => {
    const { unmount } = mount();
    paymentToasts.report(
      toastKey.pending('melt-failed'),
      'failed',
      payment('melt', 300, { subtitle: 'Route failed' })
    );

    meltRolledBack('mq-1');

    expect(toasts()).toEqual(['pending:melt-failed:failed']);
    unmount();
  });

  // T9: the rollback arrives before the flow has failed its own toast.
  it('leaves a rollback to the flow whose toast is still waiting to learn its quote', () => {
    const { unmount } = mount();
    paymentToasts.start(toastKey.pending('melt'), payment('melt', 300), {
      unbound: { group: 'melt' },
    });

    meltRolledBack('mq-1');

    expect(toasts()).toEqual(['pending:melt:working']);
    unmount();
  });

  it('does not take another melt’s rollback of a different amount for the waiting flow’s', () => {
    const { unmount } = mount();
    paymentToasts.start(toastKey.pending('melt'), payment('melt', 300), {
      unbound: { group: 'melt' },
    });

    meltRolledBack('mq-b', 999);

    expect(toasts()).toEqual(['pending:melt:working', 'melt:mq-b:failed']);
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
    const paid = (quoteId: string) =>
      act(() =>
        fake.emit('mint-quote:updated', {
          mintUrl: MINT,
          method: 'bolt11',
          quoteId,
          quote: { method: 'bolt11', state: 'PAID', amount: 21, unit: 'sat' },
        })
      );
    const minted = (quoteId: string, operationId: string, method: string) =>
      act(() =>
        fake.emit('mint-op:finalized', {
          mintUrl: MINT,
          operationId,
          operation: { quoteId, method, unit: 'sat', amount: 5 },
        })
      );

    it('shows nothing for the swap’s own legs: the swap toast tells them', async () => {
      const { unmount } = mount();
      startSwapWithLeg();

      paid('leg-mint-q');
      minted('leg-mint-q', 'leg-mint-op', 'bolt11');
      minted('leg-mint-q', 'leg-mint-op', 'onchain');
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
          mintUrl: MINT,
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
      paymentToasts.report(toastKey.mint('q1'), 'done', payment('receive', 21));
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
      return [...block.matchAll(/^ {2}'([a-z0-9:-]+)'\??:/gm)].map((match) => match[1]!);
    }
    /** An event that says an operation is over, by Coco's own naming. */
    const endsAnOperation = (name: string) =>
      /:(finalized|failed|rolled-back|expired|cancelled|canceled|completed|rejected|aborted)$/.test(
        name
      );

    it('reads the installed Coco event map', () => {
      const names = cocoEventNames();
      expect(names.length).toBeGreaterThan(30);
      expect(names).toEqual(expect.arrayContaining(['send:finalized', 'mint-op:failed']));
    });

    it('has a decision for every terminal event Coco emits, and none for an event Coco no longer has', () => {
      const names = cocoEventNames();
      expect(names.filter(endsAnOperation).sort()).toEqual(
        Object.keys(TERMINAL_WALLET_EVENTS)
          .filter((name) => endsAnOperation(name))
          .sort()
      );
      for (const name of Object.keys(TERMINAL_WALLET_EVENTS)) expect(names).toContain(name);
    });

    it('subscribes to every terminal event it is the one to tell', () => {
      const { unmount } = mount();
      const subscribed = fake.manager.on.mock.calls.map(([event]) => event);
      for (const [name, teller] of Object.entries(TERMINAL_WALLET_EVENTS)) {
        if (teller === 'payment-toast') expect(subscribed).toContain(name);
      }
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
        begin: () => paymentToasts.start(toastKey.send('s1'), payment('payment-request', 5)),
        payload: { operationId: 's1', operation: { id: 's1', amount: 5, unit: 'sat' } },
        ends: ['send:s1:done'],
      },
      {
        event: 'send:rolled-back',
        begin: () => paymentToasts.start(toastKey.send('s1'), payment('payment-request', 5)),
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
        begin: () => paymentToasts.start(toastKey.melt('mq'), payment('melt', 300)),
        payload: {
          operationId: 'mo',
          operation: { id: 'mo', quoteId: 'mq', amount: 300, unit: 'sat', method: 'bolt11' },
        },
        ends: ['melt:mq:done'],
      },
      {
        event: 'melt-op:rolled-back',
        begin: () => paymentToasts.start(toastKey.melt('mq'), payment('melt', 300)),
        payload: {
          operationId: 'mo',
          operation: { id: 'mo', quoteId: 'mq', amount: 300, unit: 'sat', error: 'No route' },
        },
        ends: ['melt:mq:failed'],
      },
      {
        event: 'mint-op:finalized',
        begin: () => paymentToasts.start(toastKey.mint('q1'), payment('receive', 21)),
        payload: {
          operationId: 'op-1',
          operation: { id: 'op-1', quoteId: 'q1', method: 'bolt11', unit: 'sat', amount: 21 },
        },
        ends: ['mint:q1:done'],
      },
      {
        event: 'mint-op:failed',
        begin: () => paymentToasts.start(toastKey.mint('q1'), payment('receive', 21)),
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
        begin: () => paymentToasts.start(toastKey.mint('q1'), payment('receive', 21)),
        payload: { operationId: 'batch-1', operation: { ...BATCH, state: 'finalized' } },
        ends: ['mint:q1:done'],
      },
      {
        event: 'batch-mint-op:failed',
        begin: () => paymentToasts.start(toastKey.mint('q1'), payment('receive', 21)),
        payload: {
          operationId: 'batch-1',
          operation: {
            ...BATCH,
            state: 'failed',
            terminalFailure: { reason: 'Mint refused the batch', observedAt: 1 },
          },
        },
        ends: ['mint:q1:failed'],
      },
    ];

    it('has a case for every terminal event it is the one to tell', () => {
      expect(CASES.map((item) => item.event).sort()).toEqual(
        Object.entries(TERMINAL_WALLET_EVENTS)
          .filter(([, teller]) => teller === 'payment-toast')
          .map(([name]) => name)
          .sort()
      );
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
      paymentToasts.start(toastKey.mint('q1'), payment('receive', 21));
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

    it('shows no failure for an operation that never had a toast', () => {
      const { unmount } = mount();
      act(() =>
        fake.emit('mint-op:failed', {
          mintUrl: MINT,
          operationId: 'op-1',
          operation: { id: 'op-1', quoteId: 'q-unpaid', method: 'bolt11', unit: 'sat', amount: 21 },
        })
      );
      act(() =>
        fake.emit('receive-op:rolled-back', {
          mintUrl: MINT,
          operationId: 'r-unsolicited',
          operation: {
            id: 'r-unsolicited',
            amount: 1,
            unit: 'sat',
            error: 'bad token',
            source: { type: 'payment-request' },
          },
        })
      );
      act(() =>
        fake.emit('send:rolled-back', {
          mintUrl: MINT,
          operationId: 's-cancelled',
          operation: { id: 's-cancelled', amount: 5, unit: 'sat' },
        })
      );
      expect(toasts()).toEqual([]);
      unmount();
    });

    it('takes down, without a result, the toast of a send the person took back', () => {
      const { unmount } = mount();
      paymentToasts.start(toastKey.send('s1'), payment('payment-request', 5));
      paymentToasts.report(toastKey.send('s1'), 'handed-off', payment('payment-request', 5));
      act(() =>
        fake.emit('send:rolled-back', {
          mintUrl: MINT,
          operationId: 's1',
          operation: { id: 's1', amount: 5, unit: 'sat' },
        })
      );
      expect(toasts()).toEqual([]);
      unmount();
    });

    it('tells each quote of a batch that minted, and each deposit of a reusable quote in it', () => {
      const { unmount } = mount();
      paymentToasts.start(toastKey.mint('q1'), payment('receive', 21));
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
