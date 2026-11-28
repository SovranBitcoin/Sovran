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

type HistoryPage = Awaited<ReturnType<Manager["history"]["getPaginatedHistory"]>>;
type InFlight = Awaited<ReturnType<Manager["ops"]["receive"]["listInFlight"]>>;
/** The last successful pending-send and in-flight reads, never a failed one. */
type GoodReads = { history: HistoryPage | null; inFlight: InFlight | null };

// Every event re-reads every figure, as before: which figure an event can
// change is not something coco promises. Known gaps (none closed here): a
// receive enters execution without an event, and a mint quote's remote state
// can change a projected history row without `history:updated`.
const EVENTS = [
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

// A failed read is retried after 0.5, 1, 2, 4, 8 s, then left to the next event.
const RETRY_BASE_MS = 500;
const RETRY_LIMIT = 5;

/** Same figures and per-mint amounts: consumers may keep the old object. */
function sameBreakdown(a: WalletBalanceBreakdown, b: WalletBalanceBreakdown): boolean {
  const keys = ["spendable", "reserved", "total", "pending", "redeeming"] as const;
  if (keys.some((key) => a[key] !== b[key])) return false;
  const mints = Object.keys(b.byMint);
  return mints.length === Object.keys(a.byMint).length && mints.every((url) => {
    const [x, y] = [a.byMint[url], b.byMint[url]];
    return !!x && x.spendable.equals(y.spendable) && x.reserved.equals(y.reserved) &&
      x.total.equals(y.total) && Object.keys(x).length === Object.keys(y).length;
  });
}

/**
 * One coco read of every figure the breakdown shows, or `null` when the
 * balance read failed. A failed history or in-flight read falls back to the
 * last good one (or none) and marks the result `partial` so it is retried.
 * Module scope on purpose: the React Compiler cannot lower a `try` whose body
 * contains `??`/ternaries, so leaving this inline is what made the hook
 * uncompilable. Nothing here touches React.
 */
async function readBreakdown(
  mgr: Manager,
  unit: string,
  includeMint: ((mintUrl: string) => boolean) | undefined,
  last: GoodReads,
): Promise<{ good: GoodReads; partial: boolean; breakdown: WalletBalanceBreakdown } | null> {
  try {
    const [perMint, historyRead, inFlightRead] = await Promise.all([
      mgr.wallet.balances.byMint({ units: [unit] }),
      mgr.history.getPaginatedHistory(0, PENDING_PAGE_SIZE).then(
        (page) => page,
        () => null,
      ),
      mgr.ops.receive.listInFlight().then(
        (ops) => ops,
        () => null,
      ),
    ]);
    const good: GoodReads = {
      history: historyRead ?? last.history,
      inFlight: inFlightRead ?? last.inFlight,
    };
    const partial = historyRead === null || inFlightRead === null;
    if (partial) {
      logger.warn("balance.breakdown.partial_read", {
        unit,
        history: historyRead !== null,
        inFlight: inFlightRead !== null,
      });
    }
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
    return { good, partial, breakdown: {
      spendable: amountToNumber(spendable),
      reserved: amountToNumber(reserved),
      total: amountToNumber(total),
      byMint,
      pending: sumReservedSends(
        (good.history ?? []).filter(
          (entry) =>
            (entry.unit ?? "sat") === unit &&
            included((entry as { mintUrl?: unknown }).mintUrl),
        ),
      ),
      redeeming: (good.inFlight ?? [])
        .filter(
          (op) =>
            (op.unit ?? "sat") === unit &&
            included((op as { mintUrl?: unknown }).mintUrl),
        )
        .reduce((sum, op) => sum + amountToNumber(op.amount), 0),
    } };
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
): WalletBalanceBreakdown {
  const manager = useColadaManager();

  const store = balanceStore(manager, unit, includeMint);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

// Predicate keys are weak too: a retired caller's predicate must not stay
// alive for the manager's lifetime. Inactive stores retain only an empty value.
const balances = new WeakMap<Manager, Map<string, {
  all: SharedReadStore<WalletBalanceBreakdown>;
  filtered: WeakMap<(mintUrl: string) => boolean, SharedReadStore<WalletBalanceBreakdown>>;
}>>();

function balanceStore(
  manager: Manager,
  unit: string,
  includeMint?: (mintUrl: string) => boolean,
): SharedReadStore<WalletBalanceBreakdown> {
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
): SharedReadStore<WalletBalanceBreakdown> {
  return createSharedReadStore(emptyBalanceBreakdown, (publish) => {
    // A subscription lifetime owns its reads, their trailing refresh, its
    // retry and the last good reads and value it published.
    let cancelled = false;
    let running = false;
    let requested = false;
    let scheduled = false;
    let retries = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let good: GoodReads = { history: null, inFlight: null };
    let published: WalletBalanceBreakdown | null = null;
    const reload = async () => {
      requested = true;
      if (running) return;
      running = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      let failed = false;
      while (requested && !cancelled) {
        requested = false;
        const next = await readBreakdown(manager, unit, includeMint, good);
        if (cancelled) break;
        failed = !next || next.partial;
        if (next) good = next.good;
        // An event during the read asked for a newer one: run it, whether this
        // read succeeded or failed, and never paint the outdated snapshot.
        if (requested) continue;
        if (!next || (published && sameBreakdown(published, next.breakdown))) continue;
        published = next.breakdown;
        publish(next.breakdown);
        logger.debug("balance.breakdown.reload", {
          unit,
          mintCount: Object.keys(next.breakdown.byMint).length,
        });
      }
      running = false;
      if (cancelled) return;
      if (!failed) retries = 0;
      else if (retries < RETRY_LIMIT) {
        retryTimer = setTimeout(() => void reload(), RETRY_BASE_MS * 2 ** retries);
        retries += 1;
      }
    };
    // Events emitted in the same turn share one read.
    const onChange = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        void reload();
      });
    };
    for (const event of EVENTS) manager.on(event, onChange);
    void reload();
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      for (const event of EVENTS) manager.off(event, onChange);
    };
  });
}
