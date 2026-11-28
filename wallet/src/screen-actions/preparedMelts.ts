// ---------------------------------------------------------------------------
// The payment each melt preview made
//
// A preview without a quote (BTC-05) can be known only by its own id, and
// coco's updates do not carry it. The link is made here when Pay prepares the
// operation, and kept up to date for as long as the bus lives: a screen opened
// again from the preview it was first given finds the payment it became.
// ---------------------------------------------------------------------------

import type { JsonRecord } from "../adapters";
import type { ColadaSubscriptionBus } from "../subscriptions";
import {
  type MeltOperationLike,
  meltOperationToScreenActionEntry,
  mergeEntryUpdate,
  shouldApplyEntryUpdate,
} from "./createManager";

const preparedByBus = new WeakMap<ColadaSubscriptionBus, Map<string, JsonRecord>>();

function preparedOn(bus: ColadaSubscriptionBus): Map<string, JsonRecord> {
  const held = preparedByBus.get(bus);
  if (held) return held;
  const prepared = new Map<string, JsonRecord>();
  preparedByBus.set(bus, prepared);
  bus.subscribe({ type: ["history.updated", "melt.updated"] }, ({ entry }) => {
    for (const [previewId, melt] of prepared) {
      if (!shouldApplyEntryUpdate(melt, entry)) continue;
      prepared.set(previewId, mergeEntryUpdate(melt, entry) as JsonRecord);
    }
  });
  return prepared;
}

/** The operation a preview's Pay made, published under that preview's id. */
export function publishPreparedMelt(
  bus: ColadaSubscriptionBus,
  localPreviewId: string,
  operation: MeltOperationLike,
): void {
  const melt = meltOperationToScreenActionEntry(operation);
  if (!melt) return;
  const entry = { ...melt, localPreviewId } as JsonRecord;
  preparedOn(bus).set(localPreviewId, entry);
  bus.publish({ type: "melt.updated", entry });
}

/** What a melt seed has become since: itself, until its preview's Pay prepared one. */
export function withPreparedMelt(
  bus: ColadaSubscriptionBus | undefined,
  seed: Record<string, unknown>,
): Record<string, unknown> {
  const melt = bus && preparedByBus.get(bus)?.get(String(seed.id));
  return melt ? mergeEntryUpdate(seed, melt) : seed;
}
