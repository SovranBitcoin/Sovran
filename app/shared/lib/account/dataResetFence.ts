/**
 * The line Delete All draws under every write that was already on its way.
 *
 * A read that started before the wipe can finish after the storage is cleared
 * and, through a persisted store, write the deleted install's data back. A
 * writer that can outlive an `await` takes `dataResetGeneration()` when it
 * starts and writes only if it is unchanged when it lands; Delete All calls
 * `fenceDataReset()` before it clears storage. Writers that keep their own
 * session state (single-flight maps, generations) clear it in `onDataReset`.
 *
 * Imports nothing, so the profile orchestrator can call it without pulling
 * feature code into its module graph.
 */
let generation = 0;
type ResetListener = () => void | Promise<void>;
const listeners = new Set<ResetListener>();

/** Changes every time Delete All starts clearing storage. */
export function dataResetGeneration(): number {
  return generation;
}

/**
 * Runs `listener` each time Delete All fences; returns its removal. A listener
 * with a write already under way returns a promise for its landing.
 */
export function onDataReset(listener: ResetListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Called by Delete All before it clears storage: every earlier writer is stale
 * on return, and the promise settles when writes already under way have landed.
 */
export function fenceDataReset(): Promise<void> {
  generation += 1;
  const landing = [...listeners].map((listener) => listener());
  return Promise.allSettled(landing).then(() => undefined);
}
