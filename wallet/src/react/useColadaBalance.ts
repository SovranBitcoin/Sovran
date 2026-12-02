import { useSyncExternalStore } from "react";
import { Amount, type Manager } from "@cashu/coco-core";

import { logger } from "../logger";
import { amountToNumber, type AmountValue } from "../amount";
import {
  emptyBalanceBreakdown,
  type WalletBalanceBreakdown,
} from "../balance/breakdown";
import { useColadaManager } from "./ColadaProvider";
import { createSharedReadStore, type SharedReadStore } from "./sharedReadStore";

/** A figure whose read failed keeps its last value (0 when there is none):
 * it is not proof of "nothing", and `retry` reads it again. */
interface UnreadFigures {
  pending: boolean;
  redeeming: boolean;
  retry: () => void;
}

type BalanceRead = WalletBalanceBreakdown & (
  | { status: "loading" }
  | { status: "ready"; unread?: UnreadFigures }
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

type InFlightOp = { unit?: string; mintUrl?: unknown; amount: unknown };

/** A failed read is `null`, logged here: never an empty list. */
async function orNull<T>(figure: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    logger.warn("balance.breakdown.reload_failed", {
      figure,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** Sends holding a reservation (prepared, or handed over and unclaimed) and
 * receives not yet redeemed. Coco reads both by operation state, off an index:
 * a send stays counted however much history piles up above it, and no read
 * grows with the history. */
function readInFlight(manager: Manager) {
  return Promise.all([
    orNull<InFlightOp[]>("pending", async () => {
      const [prepared, inFlight] = await Promise.all([
        manager.ops.send.listPrepared(),
        manager.ops.send.listInFlight(),
      ]);
      return [...prepared, ...inFlight.filter((op) => op.state === "pending")];
    }),
    orNull<InFlightOp[]>("redeeming", () => manager.ops.receive.listInFlight()),
  ]);
}

/** The reads behind one Coco state: each is made once however many units and
 * views ask while it runs. Every Coco event and subscription lifetime gets new
 * ones, so a late subscriber cannot join an invalidated read. */
function newReaders(manager: Manager) {
  const running = new Map<string, Promise<unknown>>();
  // Kept until every read of this state has settled: a view joining while the
  // proofs are still being read shares the in-flight read that already landed.
  let unsettled = 0;
  const once = <T>(key: string, read: () => Promise<T>) => {
    let pending = running.get(key) as Promise<T> | undefined;
    if (!pending) {
      unsettled++;
      pending = read().finally(() => {
        if (--unsettled === 0) running.clear();
      });
      running.set(key, pending);
    }
    return pending;
  };
  return {
    proofs: (unit: string) =>
      once(`proofs:${unit}`, () => orNull(unit, () => manager.wallet.balances.byMint({ units: [unit] }))),
    inFlight: () => once("in-flight", () => readInFlight(manager)),
  };
}

type Readers = ReturnType<typeof newReaders>;

function readerSource(manager: Manager) {
  return createSharedReadStore(() => newReaders(manager), (publish) => {
    const invalidate = () => publish(newReaders(manager));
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
    for (const event of events) manager.on(event, invalidate);
    return () => {
      for (const event of events) manager.off(event, invalidate);
    };
  });
}

/** The proof balance, and the two in-flight figures where their read worked.
 * `null` only when the proof balance itself could not be read. */
async function readBreakdown(
  readers: Readers,
  unit: string,
  includeMint: ((mintUrl: string) => boolean) | undefined,
) {
  const [perMint, [sends, receives]] = await Promise.all([
    readers.proofs(unit),
    readers.inFlight(),
  ]);
  if (!perMint) return null;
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
  const sum = (ops: InFlightOp[] | null) =>
    ops && ops
      .filter((op) => (op.unit ?? "sat") === unit && included(op.mintUrl))
      .reduce((n, op) => n + amountToNumber(op.amount as AmountValue), 0);
  return {
    spendable: amountToNumber(spendable),
    reserved: amountToNumber(reserved),
    total: amountToNumber(total),
    byMint,
    pending: sum(sends),
    redeeming: sum(receives),
  };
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
const balances = new WeakMap<Manager, {
  readers: SharedReadStore<Readers>;
  units: Map<string, {
    all: SharedReadStore<BalanceRead>;
    filtered: WeakMap<(mintUrl: string) => boolean, SharedReadStore<BalanceRead>>;
  }>;
}>();

function balanceStore(
  manager: Manager,
  unit: string,
  includeMint?: (mintUrl: string) => boolean,
): SharedReadStore<BalanceRead> {
  let wallet = balances.get(manager);
  if (!wallet) {
    wallet = { readers: readerSource(manager), units: new Map() };
    balances.set(manager, wallet);
  }
  let scope = wallet.units.get(unit);
  if (!scope) {
    scope = { all: createBalanceStore(wallet.readers, unit), filtered: new WeakMap() };
    wallet.units.set(unit, scope);
  }
  if (!includeMint) return scope.all;
  let store = scope.filtered.get(includeMint);
  if (!store) {
    store = createBalanceStore(wallet.readers, unit, includeMint);
    scope.filtered.set(includeMint, store);
  }
  return store;
}

function createBalanceStore(
  readers: SharedReadStore<Readers>,
  unit: string,
  includeMint?: (mintUrl: string) => boolean,
): SharedReadStore<BalanceRead> {
  const initial = (): BalanceRead => ({ ...emptyBalanceBreakdown(), status: "loading" });
  return createSharedReadStore(initial, (publish) => {
    // A subscription lifetime owns both the read and its trailing refresh.
    let cancelled = false;
    let running = false;
    let requested = false;
    let published: (WalletBalanceBreakdown & { unread?: UnreadFigures }) | null = null;
    const reload = async (event: boolean) => {
      requested = true;
      if (running) return;
      running = true;
      // Events emitted in the same turn share one read; the first is at once.
      if (event) await Promise.resolve();
      while (requested && !cancelled) {
        requested = false;
        const read = await readBreakdown(readers.getSnapshot(), unit, includeMint);
        // Events received during a read invalidate it. Collapse their work
        // into one trailing read, and never paint the outdated snapshot.
        if (requested || cancelled) continue;
        if (read) {
          // The proof balance is the money: it is published whatever became
          // of the in-flight figures, which keep their last value and say so.
          const next = {
            ...read,
            pending: read.pending ?? published?.pending ?? 0,
            redeeming: read.redeeming ?? published?.redeeming ?? 0,
          };
          const unread = read.pending === null || read.redeeming === null
            ? { pending: read.pending === null, redeeming: read.redeeming === null, retry: onChange }
            : undefined;
          if (published && sameBreakdown(published, next) &&
              published.unread?.pending === unread?.pending &&
              published.unread?.redeeming === unread?.redeeming) continue;
          published = { ...next, unread };
          publish({ ...next, status: "ready", ...(unread && { unread }) });
        } else if (!published) {
          publish({ ...emptyBalanceBreakdown(), status: "error", retry: onChange });
        }
      }
      running = false;
    };
    const onChange = () => void reload(true);
    const unsubscribe = readers.subscribe(onChange);
    void reload(false);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  });
}
