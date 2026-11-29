// Which payment each melt preview made, which coco's updates do not say: every
// payment that is out, and the newest of those paid. Paid is final, so a kept
// one is never out of date; one that ended unpaid leaves its preview as it was.
import type { JsonRecord } from "../adapters";
import { isTerminalFailureState } from "../history/states";
import type { CreateMachineConfig } from "../machine/types";
import type { ColadaSubscriptionBus } from "../subscriptions";
import { meltOperationToScreenActionEntry, mergeEntryUpdate, shouldApplyEntryUpdate } from "./createManager";

/** More than the previews a navigation stack can hold. */
export const KEPT_PAID_MELTS = 20;

/** Per bus, by preview id. */
export const preparedMelts = new WeakMap<ColadaSubscriptionBus, Map<string, JsonRecord>>();

/** Links the operation a preview's Pay made, and publishes it as that preview's. */
export function publishPreparedMelt(
  bus: ColadaSubscriptionBus,
  ...[id, operation]: Parameters<NonNullable<CreateMachineConfig["onMeltPrepared"]>>
): void {
  const prepared = meltOperationToScreenActionEntry(operation);
  if (!prepared) return;
  const links = preparedMelts.get(bus) ?? new Map<string, JsonRecord>();
  preparedMelts.set(bus, links);
  let melt = { ...prepared, localPreviewId: id } as JsonRecord;
  links.set(id, melt);
  bus.publish({ type: "melt.updated", entry: melt });
  const unsubscribe = bus.subscribe({ type: ["history.updated", "melt.updated"] }, ({ entry }) => {
    if (links.get(id) !== melt) return unsubscribe();
    if (!shouldApplyEntryUpdate(melt, entry)) return;
    melt = mergeEntryUpdate(melt, entry) as JsonRecord;
    links.delete(id);
    // By what coco said last: the merge keeps the first failure state it saw.
    const { state } = entry;
    if (isTerminalFailureState(String(state)) && state !== "rolling_back") return unsubscribe();
    links.set(id, melt);
    if (melt.state !== "PAID") return;
    unsubscribe();
    const paid = [...links].filter(([, link]) => link.state === "PAID");
    if (paid.length > KEPT_PAID_MELTS) links.delete(paid[0][0]);
  });
}

/** What a melt seed has become since: itself, unless its preview's payment is out or paid. */
export function withPreparedMelt(
  bus: ColadaSubscriptionBus | undefined,
  seed: Record<string, unknown>,
): Record<string, unknown> {
  const melt = bus && preparedMelts.get(bus)?.get(String(seed.id));
  return melt ? mergeEntryUpdate(seed, melt) : seed;
}
