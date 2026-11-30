import { useSyncExternalStore } from "react";
import { Amount, type Manager } from "@cashu/coco-core";

import { logger } from "../logger";
import { amountToNumber } from "../amount";
import {
  emptyBalanceBreakdown,
  sumReservedSends,
  type WalletBalanceBreakdown,
} from "../balance/breakdown";
import { useColadaManager } from "./ColadaProvider";
import { createSharedReadStore, type SharedReadStore } from "./sharedReadStore";

// Pending sends are recent; the first history page is enough to total them
// (matches how the app previously filtered usePaginatedHistory()).
const PENDING_PAGE_SIZE = 100;

type BalanceRead = WalletBalanceBreakdown & (
  | { status: "loading" | "ready" }
  | { status: "error"; retry: () => void }
);

/** Same figures and per-mint amounts: consumers may keep the old object. */
function sameBreakdown(
  a: WalletBalanceBreakdown,
  b: WalletBalanceBreakdown,
): boolean {
  const keys = ["spendable", "reserved", "total", "pending", "redeeming"] as const;
  if (keys.some((key) => a[key] !== b[key])) return false;
  const mints = Object.keys(b.byMint);
  return mints.length === Object.keys(a.byMint).length && mints.every((url) => {
    const [x, y] = [a.byMint[url], b.byMint[url]];
    return !!x && x.unit === y.unit && x.spendable.equals(y.spendable) &&
      x.reserved.equals(y.reserved) && x.total.equals(y.total);
  });
}

/**
 * One coco read of every figure the breakdown shows, or `null` when the read
 * failed. Module scope on purpose: the React Compiler cannot lower a `try`
 * whose body contains `??`/ternaries, so leaving this inline is what made the
 * hook uncompilable. Nothing here touches React.
 */
async function readBreakdown(
  mgr: Manager,
  unit: string,
  includeMint: ((mintUrl: string) => boolean) | undefined,
): Promise<WalletBalanceBreakdown | null> {
  try {
    const [perMint, historyPage, inFlight] = await Promise.all([
      mgr.wallet.balances.byMint({ units: [unit] }),
      mgr.history.getPaginatedHistory(0, PENDING_PAGE_SIZE).catch(() => []),
      mgr.ops.receive.listInFlight().catch(() => []),
    ]);
    // Coco's total() reads byMint() again. Aggregate this one snapshot with
    // Amount arithmetic, matching Coco without a second scan of ready proofs.
    let spendable = Amount.zero();
    let reserved = Amount.zero();
    let total = Amount.zero();
    const included = (mintUrl: unknown) =>
      !includeMint || typeof mintUrl !== "string" || includeMint(mintUrl);
    // Coco owns the object it returned; the narrowed view is a copy.
    const byMint: typeof perMint = {};
    for (const [mintUrl, balance] of Object.entries(perMint)) {
      if (!included(mintUrl)) continue;
      byMint[mintUrl] = balance;
      spendable = spendable.add(balance.spendable);
      reserved = reserved.add(balance.reserved);
      total = total.add(balance.total);
    }
    return {
      spendable: amountToNumber(spendable),
      reserved: amountToNumber(reserved),
      total: amountToNumber(total),
      byMint,
      pending: sumReservedSends(
        (historyPage ?? []).filter(
          (entry) =>
            (entry.unit ?? "sat") === unit &&
            included((entry as { mintUrl?: unknown }).mintUrl),
        ),
      ),
      redeeming: inFlight
        .filter(
          (op) =>
            (op.unit ?? "sat") === unit &&
            included((op as { mintUrl?: unknown }).mintUrl),
        )
        .reduce((sum, op) => sum + amountToNumber(op.amount), 0),
    };
  } catch (err) {
    logger.warn("balance.breakdown.reload_failed", {
      unit,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * The wallet balance breakdown: spendable / reserved / total from coco's
 * balance API, plus pending (cancellable ecash sends) and redeeming
 * (received-but-unredeemed ecash). React binding over the framework-agnostic
 * helpers in `balance/breakdown`, reaching coco via the `useColadaManager` seam.
 *
 * All figures are scoped to `unit` (coco v2 multi-unit; defaults to sat so
 * existing callers keep today's behavior). `includeMint` narrows them to one
 * side of the testnut split (see units/accounts) — pass a referentially stable
 * predicate, it re-scopes the read.
 */
export function useColadaBalance(
  unit = "sat",
  includeMint?: (mintUrl: string) => boolean,
): BalanceRead {
  const manager = useColadaManager();

  const store = balanceStore(manager, unit, includeMint);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

// Predicate keys are weak too: a retired caller's predicate must not stay
// alive for the manager's lifetime. Inactive stores retain only an empty value.
const balances = new WeakMap<Manager, Map<string, {
  all: SharedReadStore<BalanceRead>;
  filtered: WeakMap<(mintUrl: string) => boolean, SharedReadStore<BalanceRead>>;
}>>();

function balanceStore(
  manager: Manager,
  unit: string,
  includeMint?: (mintUrl: string) => boolean,
): SharedReadStore<BalanceRead> {
  let units = balances.get(manager);
  if (!units) {
    units = new Map();
    balances.set(manager, units);
  }
  let scope = units.get(unit);
  if (!scope) {
    scope = { all: createBalanceStore(manager, unit), filtered: new WeakMap() };
    units.set(unit, scope);
  }
  if (!includeMint) return scope.all;
  let store = scope.filtered.get(includeMint);
  if (!store) {
    store = createBalanceStore(manager, unit, includeMint);
    scope.filtered.set(includeMint, store);
  }
  return store;
}

function createBalanceStore(
  manager: Manager,
  unit: string,
  includeMint?: (mintUrl: string) => boolean,
): SharedReadStore<BalanceRead> {
  const initial = (): BalanceRead => ({ ...emptyBalanceBreakdown(), status: "loading" });
  return createSharedReadStore(initial, (publish) => {
    // A subscription lifetime owns both the read and its trailing refresh.
    let cancelled = false;
    let running = false;
    let requested = false;
    let published: WalletBalanceBreakdown | null = null;
    const reload = async (event: boolean) => {
      requested = true;
      if (running) return;
      running = true;
      // Events emitted in the same turn share one read; the first is at once.
      if (event) await Promise.resolve();
      while (requested && !cancelled) {
        requested = false;
        const next = await readBreakdown(manager, unit, includeMint);
        // Events received during a read invalidate it. Collapse their work
        // into one trailing read, and never paint the outdated snapshot.
        if (requested || cancelled) continue;
        if (next) {
          if (published && sameBreakdown(published, next)) continue;
          published = next;
          publish({ ...next, status: "ready" });
        } else if (!published) {
          publish({ ...emptyBalanceBreakdown(), status: "error", retry: onChange });
        }
      }
      running = false;
    };
    const onChange = () => void reload(true);
    const events = [
      "proofs:saved",
      "proofs:state-changed",
      "proofs:reserved",
      "proofs:released",
      "mint:updated",
      "history:updated",
      "receive-op:prepared",
      "receive-op:finalized",
      "receive-op:rolled-back",
    ] as const;
    for (const event of events) manager.on(event, onChange);
    void reload(false);
    return () => {
      cancelled = true;
      for (const event of events) manager.off(event, onChange);
    };
  });
}
