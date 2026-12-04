/**
 * Rollbacks this session is asking Coco for on purpose, by the operation id
 * handed to Coco's own cancel or reclaim call.
 *
 * Coco reports every rollback with the same event, whoever asked and why: the
 * person pressing Cancel, the app giving up an operation it could not finish,
 * or a sweep nobody is watching. The event does not say which: a rollback that
 * was asked for carries its reason in `error`, as a failed one carries its
 * failure (coco packages/core/operations/send/SendTransitions.ts:569). Whoever
 * tells the person about a rollback reads this record instead.
 *
 * A record lasts only as long as the call it was made for. Coco publishes the
 * rollback's event before that call returns (coco
 * packages/core/operations/send/SendOperationService.ts:720, and the melt and
 * receive services likewise), so the event finds the record. Once the call has
 * returned, been refused or thrown, no record is left to make a later failure
 * of the same operation look asked for. Never saved.
 */

/** `user`: the person asked for it. `internal`: the app did, unprompted. */
type RollbackIntent = "user" | "internal";

// A list: two calls for one operation can overlap (the app taking a send back
// when the person presses Cancel on it). Coco runs one and refuses the other
// at once, and the refused call must not take the running one's record away.
const intents = new Map<string, { intent: RollbackIntent }[]>();

/**
 * Run `rollback`, this session's cancel or reclaim of `operationId`, recorded
 * as asked for on purpose for as long as it runs.
 */
export async function withRollbackIntent<T>(
  operationId: string,
  intent: RollbackIntent,
  rollback: () => Promise<T>,
): Promise<T> {
  const record = { intent };
  intents.set(operationId, [...(intents.get(operationId) ?? []), record]);
  try {
    return await rollback();
  } finally {
    // Only this call's record, if no event used it up.
    const others = (intents.get(operationId) ?? []).filter((r) => r !== record);
    if (others.length > 0) intents.set(operationId, others);
    else intents.delete(operationId);
  }
}

/**
 * Why this session is rolling `operationId` back, if it is doing so on
 * purpose. The first event of the operation to ask uses the record up.
 */
export function takeRollbackIntent(
  operationId: string,
): RollbackIntent | undefined {
  const intent = intents.get(operationId)?.[0]?.intent;
  intents.delete(operationId);
  return intent;
}
