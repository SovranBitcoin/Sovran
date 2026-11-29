// Which payment each melt preview made, which coco's updates do not say. The
// link lasts until the payment ends; a settled one is then the machine's to tell.
import type { JsonRecord } from "../adapters";
import { isTerminalFailureState } from "../history/states";
import type { CreateMachineConfig, PaymentMachine } from "../machine/types";
import { parseHistoryEntryOnce } from "../operations/historyEntry";
import type { ColadaSubscriptionBus } from "../subscriptions";
import { meltOperationToScreenActionEntry, mergeEntryUpdate, shouldApplyEntryUpdate } from "./createManager";

/** Per bus, the payments still out, by preview id. */
export const preparedMelts = new WeakMap<ColadaSubscriptionBus, Map<string, JsonRecord>>();

/** Links the operation a preview's Pay made, and publishes it as that preview's. */
export function publishPreparedMelt(
  bus: ColadaSubscriptionBus,
  ...[id, operation, paid]: Parameters<NonNullable<CreateMachineConfig["onMeltPrepared"]>>
): void {
  const prepared = meltOperationToScreenActionEntry(operation);
  if (!prepared) return;
  const links = preparedMelts.get(bus) ?? new Map<string, JsonRecord>();
  preparedMelts.set(bus, links);
  let melt = { ...prepared, localPreviewId: id } as JsonRecord;
  let paying = true;
  // By what coco said last: the merge keeps the first failure state it saw.
  const dropIfEnded = (state: unknown) => {
    const unpaid = isTerminalFailureState(String(state)) && state !== "rolling_back";
    // Until its Pay returns the machine cannot tell that it settled.
    if (!unpaid && (melt.state !== "PAID" || paying)) return;
    unsubscribe();
    if (links.get(id) === melt) links.delete(id);
  };
  links.set(id, melt);
  bus.publish({ type: "melt.updated", entry: melt });
  const unsubscribe = bus.subscribe({ type: ["history.updated", "melt.updated"] }, ({ entry }) => {
    if (links.get(id) !== melt) return unsubscribe();
    if (!shouldApplyEntryUpdate(melt, entry)) return;
    melt = mergeEntryUpdate(melt, entry) as JsonRecord;
    links.set(id, melt);
    dropIfEnded(entry.state);
  });
  paid.then(() => {
    paying = false;
    dropIfEnded(melt.state);
  });
}

/** What a melt seed has become since: itself, unless its preview's payment is out. */
export function withPreparedMelt(
  bus: ColadaSubscriptionBus | undefined,
  machine: Pick<PaymentMachine, "settledMelt"> | undefined,
  seed: Record<string, unknown>,
): Record<string, unknown> {
  const id = String(seed.id);
  const settled = machine?.settledMelt?.(id);
  const melt = (bus && preparedMelts.get(bus)?.get(id)) ?? (settled && parseHistoryEntryOnce(settled));
  return melt ? mergeEntryUpdate(seed, melt) : seed;
}
