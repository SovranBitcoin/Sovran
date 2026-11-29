import { useCallback, useId } from 'react';
import { useFocusEffect } from 'expo-router';
import type { HistoryEntry } from '@cashu/coco-core';

import { focusTransaction, toastKey } from '@/shared/stores/runtime/paymentStatusStore';

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

/**
 * The toast keys of the one transaction `entry` is: the same identity its
 * toast is keyed by, and nothing wider. Another deposit to the same reusable
 * quote, or another quote minted in the same batch, is another transaction and
 * shares none of them. A preview has no id the wallet issued yet: the toast of
 * a payment started from it is matched by the screen itself instead.
 */
export function transactionToastKeys(entry: HistoryEntry | undefined): string[] {
  if (!entry) return [];
  const record = entry as unknown as Record<string, unknown>;
  const metadata = (record.metadata ?? {}) as Record<string, unknown>;
  const mintUrl = text(record.mintUrl);
  if (!mintUrl) return [];
  const quoteId = text(record.quoteId);
  const operationId = text(record.operationId) ?? text(metadata.operationId);
  switch (entry.type) {
    case 'mint':
      if (!quoteId) return [];
      // A BOLT11 invoice is keyed by its quote; a deposit to a reusable quote
      // by its quote and operation. The entry does not say which it is, and
      // both keys name only this entry's payment.
      return [
        toastKey.mint(mintUrl, quoteId),
        ...(operationId ? [toastKey.deposit(mintUrl, quoteId, operationId)] : []),
      ];
    case 'melt':
      return quoteId ? [toastKey.melt(mintUrl, quoteId)] : [];
    case 'send':
      return operationId ? [toastKey.send(mintUrl, operationId)] : [];
    case 'receive':
      return operationId ? [toastKey.receive(mintUrl, operationId)] : [];
    default:
      return [];
  }
}

/**
 * While this transaction's screen is in front, no toast is shown for that
 * transaction (or for a payment started from the screen): the screen is
 * already showing it. A screen with no entry (a swap group) claims nothing.
 */
export function useFocusedTransaction(entry: HistoryEntry | undefined): void {
  const screen = useId();
  const keys = entry ? transactionToastKeys(entry).join('\n') : null;
  useFocusEffect(
    useCallback(() => {
      if (keys === null) return undefined;
      return focusTransaction(screen, keys ? keys.split('\n') : []);
    }, [keys, screen])
  );
}
