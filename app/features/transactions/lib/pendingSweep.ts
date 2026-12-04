import type { Manager, SendHistoryEntry } from '@cashu/coco-core';
import { cancellableSendsNow } from 'wallet';
import { amountToNumber } from 'wallet/amount';
import { attemptRollback } from '@/shared/lib/cashu/utils';
import { useRollbackStore } from '@/shared/stores/runtime/rollbackStore';

/**
 * Takes one pending send back and says whether it is back. Null, doing
 * nothing, when a take-back of it is already running: a row's own cancel and
 * "cancel all" can both reach one send, and the second would report a
 * failure, and stop the row's spinner, for a send that is being returned.
 * One the other already took back is back, and Coco is not asked again.
 */
export async function reclaimPendingSend(
  manager: Manager,
  operationId: string
): Promise<boolean | null> {
  const { start, succeed, fail } = useRollbackStore.getState();
  if (!start(operationId)) return null;
  const ok = await attemptRollback(manager, operationId);
  if (ok) succeed(operationId);
  else fail(operationId);
  return ok;
}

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
