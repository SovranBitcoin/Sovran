/**
 * Rollbacks this session asked Coco for on purpose, by the operation id that
 * was handed to Coco's own cancel or reclaim call.
 *
 * Coco reports every rollback with the same event, whoever asked and why: the
 * person pressing Cancel, the app giving up an operation it could not finish,
 * or a sweep nobody is watching. Whoever tells the person about a rollback
 * reads this to know which of those it was. An operation that is not recorded
 * here was not rolled back on purpose.
 *
 * Kept for the session only, and never saved.
 */

/** `user`: the person asked for it. `internal`: the app did, unprompted. */
type RollbackIntent = "user" | "internal";

const MAX_RECORDED = 200;
const intents = new Map<string, RollbackIntent>();

/**
 * Record, before asking Coco, that `operationId` is about to be rolled back
 * on purpose. Returns a function that withdraws the record, for when Coco
 * refused and nothing was rolled back.
 */
export function recordRollbackIntent(
  operationId: string,
  intent: RollbackIntent,
): () => void {
  intents.delete(operationId);
  intents.set(operationId, intent);
  for (const stale of [...intents.keys()].slice(0, -MAX_RECORDED)) {
    intents.delete(stale);
  }
  return () => {
    if (intents.get(operationId) === intent) intents.delete(operationId);
  };
}

/** Why this session rolled `operationId` back, if it did so on purpose. */
export function rollbackIntentOf(
  operationId: string,
): RollbackIntent | undefined {
  return intents.get(operationId);
}
