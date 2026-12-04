import { describe, expect, it } from 'vitest';

import type { HistoryEntry, ReceiveOperation } from '@cashu/coco-core';
import {
  bucketTransaction,
  inFlightReceiveToHistoryEntry,
  isCancellablePendingEcash,
  isReservedPendingEcash,
  isMeltQuotePaid,
  isMeltQuoteReadyToPay,
  isMintExpired,
  isMintQuotePaymentObserved,
  isPendingTransaction,
  isReceiveTokenPending,
  isReceiveTokenRedeemed,
  isSendTokenCancelled,
  isSendTokenComplete,
  isOnchainHistoryEntry,
  isSettledReceiveHistoryEntry,
  isSettledSpendHistoryEntry,
  matchesTransactionPaymentType,
} from '../../src/history';

describe('history state filters', () => {
  it('detects observed mint quote payment states', () => {
    expect(isMintQuotePaymentObserved({ state: 'executing' })).toBe(true);
    expect(isMintQuotePaymentObserved({ state: 'finalized' })).toBe(true);
    expect(isMintQuotePaymentObserved({ state: 'PAID' })).toBe(true);
    expect(isMintQuotePaymentObserved({ state: 'pending', remoteState: 'PAID' })).toBe(true);
    expect(isMintQuotePaymentObserved({ state: 'pending', remoteState: 'ISSUED' })).toBe(true);
    expect(isMintQuotePaymentObserved({ state: 'ISSUED' })).toBe(true);

    expect(isMintQuotePaymentObserved({ state: 'pending' })).toBe(false);
    expect(isMintQuotePaymentObserved({ state: 'failed' })).toBe(false);
    expect(isMintQuotePaymentObserved(null)).toBe(false);
  });

  it('classifies melt quote detail states', () => {
    expect(isMeltQuotePaid({ state: 'finalized' })).toBe(true);
    expect(isMeltQuotePaid({ state: 'PAID' })).toBe(true);
    expect(isMeltQuoteReadyToPay({ state: 'prepared' })).toBe(true);
    expect(isMeltQuoteReadyToPay({ state: 'UNPAID' })).toBe(true);

    expect(isMeltQuotePaid({ state: 'pending' })).toBe(false);
    expect(isMeltQuoteReadyToPay({ state: 'pending' })).toBe(false);
  });

  it('classifies token detail terminal states', () => {
    expect(isReceiveTokenRedeemed({ state: 'finalized' })).toBe(true);
    expect(isReceiveTokenPending({ state: 'executing' })).toBe(true);
    expect(isSendTokenComplete({ state: 'finalized' })).toBe(true);
    expect(isSendTokenCancelled({ state: 'rolledBack' })).toBe(true);
    expect(isSendTokenCancelled({ state: 'rolled_back' })).toBe(true);

    expect(isReceiveTokenRedeemed({ state: 'pending' })).toBe(false);
    expect(isReceiveTokenPending({ state: 'finalized' })).toBe(false);
    expect(isSendTokenComplete({ state: 'pending' })).toBe(false);
    expect(isSendTokenCancelled({ state: 'pending' })).toBe(false);
  });

  it('classifies chart and balance state predicates', () => {
    expect(isCancellablePendingEcash({ type: 'send', state: 'prepared' } as never)).toBe(true);
    expect(isCancellablePendingEcash({ type: 'send', state: 'finalized' } as never)).toBe(false);

    expect(isSettledSpendHistoryEntry({ type: 'send', state: 'finalized' } as never)).toBe(true);
    expect(isSettledSpendHistoryEntry({ type: 'melt', state: 'PAID' } as never)).toBe(true);
    expect(isSettledSpendHistoryEntry({ type: 'melt', state: 'UNPAID' } as never)).toBe(false);

    expect(isSettledReceiveHistoryEntry({ type: 'receive', state: 'finalized' } as never)).toBe(
      true,
    );
    // BTC-11: only redeemed receives count as received money — an
    // executing (unredeemed) or rolled-back (failed/already-spent) token
    // never arrived in spendable balance and must not inflate the stats.
    expect(isSettledReceiveHistoryEntry({ type: 'receive', state: 'executing' } as never)).toBe(
      false,
    );
    expect(isSettledReceiveHistoryEntry({ type: 'receive', state: 'rolled_back' } as never)).toBe(
      false,
    );
    expect(isSettledReceiveHistoryEntry({ type: 'receive', state: 'rolledBack' } as never)).toBe(
      false,
    );
    expect(isSettledReceiveHistoryEntry({ type: 'mint', state: 'PAID' } as never)).toBe(true);
    expect(isSettledReceiveHistoryEntry({ type: 'mint', state: 'UNPAID' } as never)).toBe(false);
    // A fully-credited deposit settles to ISSUED (v2 finalized), NOT PAID — it
    // must still count as received. Regression: "Received this month" dropped
    // every completed Lightning/bolt12/onchain deposit.
    expect(isSettledReceiveHistoryEntry({ type: 'mint', state: 'ISSUED' } as never)).toBe(true);
    expect(isSettledReceiveHistoryEntry({ type: 'mint', state: 'finalized' } as never)).toBe(true);
    expect(isSettledReceiveHistoryEntry({ type: 'mint', state: 'executing' } as never)).toBe(true);
  });
});

describe('transaction bucketing', () => {
  it('treats a receive in executing state as pending', () => {
    expect(isPendingTransaction({ type: 'receive', state: 'executing' } as never)).toBe(true);
    expect(isPendingTransaction({ type: 'receive', state: 'finalized' } as never)).toBe(false);
    // sends still bucket via cancellable states
    expect(isPendingTransaction({ type: 'send', state: 'pending' } as never)).toBe(true);
    expect(isPendingTransaction({ type: 'send', state: 'finalized' } as never)).toBe(false);
  });

  it('guards isMintExpired to unpaid mint entries (no false positives)', () => {
    expect(isMintExpired({ type: 'send', state: 'UNPAID' } as never)).toBe(false);
    expect(isMintExpired({ type: 'mint', state: 'PAID' } as never)).toBe(false);
    // UNPAID mint without a payment request cannot be decoded -> not expired
    expect(isMintExpired({ type: 'mint', state: 'UNPAID' } as never)).toBe(false);
  });

  it('treats an in-flight melt as pending (legacy and raw v2 vocabularies)', () => {
    expect(isPendingTransaction({ type: 'melt', state: 'UNPAID' } as never)).toBe(true);
    expect(isPendingTransaction({ type: 'melt', state: 'PENDING' } as never)).toBe(true);
    expect(isPendingTransaction({ type: 'melt', state: 'prepared' } as never)).toBe(true);
    expect(isPendingTransaction({ type: 'melt', state: 'executing' } as never)).toBe(true);

    expect(isPendingTransaction({ type: 'melt', state: 'PAID' } as never)).toBe(false);
    expect(isPendingTransaction({ type: 'melt', state: 'finalized' } as never)).toBe(false);
    expect(isPendingTransaction({ type: 'melt', state: 'rolledBack' } as never)).toBe(false);
  });

  it('buckets entries into pending / confirmed / expired', () => {
    expect(bucketTransaction({ type: 'receive', state: 'executing' } as never)).toBe('pending');
    expect(bucketTransaction({ type: 'send', state: 'pending' } as never)).toBe('pending');
    expect(bucketTransaction({ type: 'melt', state: 'PENDING' } as never)).toBe('pending');
    expect(bucketTransaction({ type: 'receive', state: 'finalized' } as never)).toBe('confirmed');
    expect(bucketTransaction({ type: 'send', state: 'finalized' } as never)).toBe('confirmed');
    expect(bucketTransaction({ type: 'melt', state: 'PAID' } as never)).toBe('confirmed');
    // collapsing-ghost override keeps a settled send pinned in pending
    expect(
      bucketTransaction({ type: 'send', state: 'rolled_back' } as never, {
        isCollapsingGhost: true,
      }),
    ).toBe('pending');
  });
});

describe('payment-type filter — onchain melt detection', () => {
  // Fresh/synthetic melt entries mark onchain-ness in metadata directly.
  const freshOnchainMelt = {
    type: 'melt',
    state: 'PENDING',
    metadata: { method: 'onchain', onchainAddress: 'bc1qdestination' },
  } as never;
  // Persisted coco melt rows carry no metadata; the merged onchainMelt
  // annotation (flat keys) is the durable signal.
  const annotatedOnchainMelt = {
    type: 'melt',
    state: 'PAID',
    metadata: { onchainOutpoint: `${'ab'.repeat(32)}:0`, onchainFeeReserveSats: '2000' },
  } as never;
  const lightningMelt = { type: 'melt', state: 'PAID' } as never;

  it('detects onchain melts via metadata method and via merged annotation', () => {
    expect(isOnchainHistoryEntry(freshOnchainMelt)).toBe(true);
    expect(isOnchainHistoryEntry(annotatedOnchainMelt)).toBe(true);
    expect(isOnchainHistoryEntry(lightningMelt)).toBe(false);
  });

  it("matches onchain melts under 'onchain' and excludes them from 'lightning'", () => {
    expect(matchesTransactionPaymentType(freshOnchainMelt, 'onchain')).toBe(true);
    expect(matchesTransactionPaymentType(annotatedOnchainMelt, 'onchain')).toBe(true);
    expect(matchesTransactionPaymentType(freshOnchainMelt, 'lightning')).toBe(false);
    expect(matchesTransactionPaymentType(annotatedOnchainMelt, 'lightning')).toBe(false);

    expect(matchesTransactionPaymentType(lightningMelt, 'lightning')).toBe(true);
    expect(matchesTransactionPaymentType(lightningMelt, 'onchain')).toBe(false);
  });

  it("keeps ecash sends/receives out of both 'lightning' and 'onchain'", () => {
    const send = { type: 'send', state: 'finalized' } as never;
    expect(matchesTransactionPaymentType(send, 'ecash')).toBe(true);
    expect(matchesTransactionPaymentType(send, 'lightning')).toBe(false);
    expect(matchesTransactionPaymentType(send, 'onchain')).toBe(false);
  });
});

describe('inFlightReceiveToHistoryEntry', () => {
  const op = {
    id: 'op-1',
    state: 'executing',
    mintUrl: 'https://mint.example',
    unit: 'sat',
    amount: 2100,
    inputProofs: [],
    createdAt: 1700000000000,
    updatedAt: 1700000005000,
  } as unknown as ReceiveOperation;

  it('maps an executing receive op into a pending receive entry', () => {
    const entry = inFlightReceiveToHistoryEntry(op);
    expect(entry).toMatchObject({
      id: 'receive-op-1',
      type: 'receive',
      operationId: 'op-1',
      amount: 2100,
      state: 'executing',
    });
  });

  it('produces an entry that buckets as pending', () => {
    expect(bucketTransaction(inFlightReceiveToHistoryEntry(op) as HistoryEntry)).toBe('pending');
  });

  it('defaults a missing unit to sat', () => {
    const entry = inFlightReceiveToHistoryEntry({
      ...op,
      unit: undefined,
    } as unknown as ReceiveOperation);
    expect(entry.unit).toBe('sat');
  });
});

describe("reserved vs cancellable pending sends", () => {
  const pendingSend = { type: "send", state: "pending" } as never;

  it("counts a pending send as reserved", () => {
    // Its funds have left the spendable balance whether or not it can be
    // cancelled — a locked send is money that is gone, not money you have.
    expect(isReservedPendingEcash(pendingSend)).toBe(true);
  });

  it("keeps the two questions separable", () => {
    // They answer the same today for unlocked sends; the balance must not
    // start tracking whichever one the cancel button happens to use.
    expect(isCancellablePendingEcash(pendingSend)).toBe(
      isReservedPendingEcash(pendingSend),
    );
  });

  // Locked to the recipient's key with no refund path: only they can spend it.
  const lockedSecret = JSON.stringify([
    "P2PK",
    { nonce: "ab".repeat(16), data: `02${"11".repeat(32)}`, tags: [] },
  ]);
  const lockedSend = (state: string) =>
    ({
      type: "send",
      state,
      operationId: "op-locked",
      token: { proofs: [{ secret: lockedSecret }] },
    }) as never;

  it("does not offer to cancel a locked send that has left, and still counts it", () => {
    // Coco refuses to take it back, so a swipe or "Cancel pending" would be
    // offering a failure. Its money is still gone and it is still pending.
    expect(isCancellablePendingEcash(lockedSend("pending"))).toBe(false);
    expect(isReservedPendingEcash(lockedSend("pending"))).toBe(true);
    expect(bucketTransaction(lockedSend("pending"))).toBe("pending");
  });

  it("does not offer to cancel a locked send whose refund date has passed", () => {
    // Its token says our key may spend it now, but Coco takes no locked send
    // back (`canReclaim = false`), which the reclaim gate says for every lock.
    const refundable = JSON.stringify([
      "P2PK",
      {
        nonce: "ab".repeat(16),
        data: `02${"11".repeat(32)}`,
        tags: [
          ["locktime", "1700000000"],
          ["refund", `02${"22".repeat(32)}`],
        ],
      },
    ]);
    const send = {
      type: "send",
      state: "pending",
      operationId: "op-refundable",
      token: { proofs: [{ secret: refundable }] },
    } as never;
    expect(isCancellablePendingEcash(send, 1800000000000)).toBe(false);
  });

  it("still cancels a locked send that never left", () => {
    // Nothing was swapped: the cancel is local and works whatever the lock says.
    expect(isCancellablePendingEcash(lockedSend("prepared"))).toBe(true);
  });
});
