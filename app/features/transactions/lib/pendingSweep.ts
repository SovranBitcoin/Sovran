import type { SendHistoryEntry } from '@cashu/coco-core';
import { cancellableSendsNow } from 'wallet';
import { amountToNumber } from 'wallet/amount';

/**
 * The Pending tab's "cancel all": the sends a press will take back right now
 * and what the button says about them, from one set. Offline that is only the
 * prepared sends (`cancellableSendsNow`), so the count and the spoken amount
 * never promise more than the press does. Null when it would cancel nothing.
 */
export function pendingSweepOf(
  pending: readonly SendHistoryEntry[],
  offline: boolean,
  fallbackUnit: string
): { targets: SendHistoryEntry[]; label: string; accessibilityLabel: string } | null {
  const targets = cancellableSendsNow(pending, offline);
  if (targets.length === 0) return null;
  const amount = targets.reduce((sum, tx) => sum + amountToNumber(tx.amount), 0);
  const label = `Cancel ${targets.length} pending`;
  return {
    targets,
    label,
    // The amount does not fit a pill on a small phone and grows without
    // limit; it is spoken here and shown on the rows above.
    accessibilityLabel: `${label}, ${amount} ${(targets[0].unit || fallbackUnit).toUpperCase()}`,
  };
}
