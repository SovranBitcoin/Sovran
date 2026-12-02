import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createRequire } from "node:module";
import {
  act,
  createContext,
  createElement,
  useContext,
  type ReactElement,
} from "react";

// Use the app's already-declared renderer for these wallet hook tests. No
// renderer is shipped or added to the wallet package's dependencies.
interface TestRoot {
  update: (element: ReactElement) => void;
  unmount: () => void;
}
const { create }: { create: (element: ReactElement) => TestRoot } =
  createRequire(new URL("../../../app/package.json", import.meta.url))(
    "react-test-renderer",
  );
import { Amount, Manager, MemoryRepositories, type HistoryEntry } from "@cashu/coco-core";
import type { AnnotationStoreAdapter } from "../../src/annotations";
import { emitPaymentRequestCreated } from "../../src/paymentRequestEvents";
import { createInMemoryAnnotationStore } from "../../src/annotations/store";
import { useColadaBalance } from "../../src/react/useColadaBalance";
import { useColadaTransactions } from "../../src/react/useColadaTransactions";

vi.mock("../../src/react/ColadaProvider", () => ({
  useColadaManager: () => useContext(managerContext) ?? activeManager,
  useAnnotationStore: () => useContext(annotationContext) ?? annotations,
}));

function managerFixture() {
  const listeners = new Map<string, Set<(payload?: object) => void>>();
  const off = vi.fn((event: string, listener: () => void) => {
    listeners.get(event)?.delete(listener);
  });
  const manager = {
    wallet: {
      balances: {
        byMint: vi.fn(async (_scope: { units: string[] }) => ({
          "https://one.example": balance(100, 20),
          "https://two.example": balance(200, 30),
        })),
      },
    },
    history: {
      getPaginatedHistory: vi.fn(
        async (_offset: number, _limit: number): Promise<HistoryEntry[]> => [
          mint("first"),
        ],
      ),
      getHistoryEntryById: vi.fn(async (_id: string): Promise<HistoryEntry | null> => null),
    },
    ops: {
      send: {
        listPrepared: vi.fn(async (): Promise<object[]> => []),
        listInFlight: vi.fn(async (): Promise<object[]> => []),
      },
      receive: { listInFlight: vi.fn(async (): Promise<object[]> => []) },
    },
    paymentRequests: { incoming: { list: vi.fn(async () => []) } },
    on: vi.fn((event: string, listener: () => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
      return () => off(event, listener);
    }),
    off,
  };
  return {
    manager,
    emit: (event: string, payload?: object) => {
      for (const listener of listeners.get(event) ?? []) listener(payload);
    },
    listenerCount: () =>
      [...listeners.values()].reduce((n, set) => n + set.size, 0),
  };
}

function balance(spendable: number, reserved = 0) {
  return {
    spendable: Amount.from(spendable),
    reserved: Amount.from(reserved),
    total: Amount.from(spendable + reserved),
    unit: "sat",
  };
}

function mint(id: string): HistoryEntry {
  return {
    id,
    type: "mint",
    state: "pending",
    remoteState: "UNPAID",
    createdAt: 1000,
    mintUrl: "https://one.example",
    amount: Amount.from(1),
    unit: "sat",
    source: "operation",
    operationId: id,
    quoteId: id,
    paymentRequest: "",
    updatedAt: 1000,
  } as HistoryEntry;
}

const managerContext = createContext<Manager | null>(null);
const annotationContext = createContext<AnnotationStoreAdapter | null>(null);
let fixture = managerFixture();
let activeManager: Manager = fixture.manager as unknown as Manager;
let annotations = createInMemoryAnnotationStore();
const roots: TestRoot[] = [];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture = managerFixture();
  activeManager = fixture.manager as unknown as Manager;
  annotations = createInMemoryAnnotationStore();
});
afterEach(async () => {
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
  vi.unstubAllGlobals();
});

async function mount<T>(
  read: () => T,
  count = 1,
  manager?: Manager,
  store?: AnnotationStoreAdapter,
) {
  const values: T[] = [];
  function Consumer({ index }: { index: number }) {
    values[index] = read();
    return null;
  }
  let root: TestRoot;
  const tree = (n: number) =>
    createElement(
      managerContext.Provider,
      { value: manager ?? null },
      createElement(
        annotationContext.Provider,
        { value: store ?? null },
        Array.from({ length: n }, (_, index) =>
          createElement(Consumer, { key: index, index }),
        ),
      ),
    );
  await act(async () => {
    root = create(tree(count));
    roots.push(root);
  });
  return {
    values,
    update: async (n = count) => {
      await act(async () => root.update(tree(n)));
    },
    unmount: async () => {
      await act(async () => root.unmount());
    },
  };
}

test("balance retains totals, predicate scoping and the last successful value on error", async () => {
  const include = (url: string) => url === "https://one.example";
  const mounted = await mount(() => useColadaBalance("sat", include));
  expect(mounted.values[0]).toMatchObject({
    spendable: 100,
    reserved: 20,
    total: 120,
    pending: 0,
    redeeming: 0,
  });
  expect(Object.keys(mounted.values[0].byMint)).toEqual([
    "https://one.example",
  ]);
  fixture.manager.wallet.balances.byMint.mockRejectedValueOnce(
    new Error("busy"),
  );
  await act(async () => fixture.emit("proofs:saved"));
  expect(mounted.values[0].total).toBe(120);
});

test("history preserves pagination, refresh and annotated list identity", async () => {
  const mounted = await mount(() => useColadaTransactions(1));
  expect(mounted.values[0]).toMatchObject({ hasMore: true, isFetching: false });
  expect(mounted.values[0].history.map((e) => e.id)).toEqual(["first"]);
  fixture.manager.history.getPaginatedHistory.mockResolvedValueOnce([
    mint("second"),
  ]);
  await act(async () => {
    await mounted.values[0].loadMore();
  });
  expect(mounted.values[0].history.map((e) => e.id)).toEqual([
    "first",
    "second",
  ]);
  const original = mounted.values[0].history;
  await act(async () =>
    annotations.set("id:unrelated", { distributionSource: "copy" }),
  );
  expect(mounted.values[0].history).toBe(original);
  await act(async () =>
    annotations.set("id:first", { distributionSource: "copy" }),
  );
  expect(
    mounted.values[0].history.find((e) => e.id === "first")?.metadata,
  ).toMatchObject({ distributionSource: "copy" });
  await act(async () => {
    await mounted.values[0].refresh();
  });
  expect(mounted.values[0].history.map((e) => e.id)).toEqual([
    "first",
    "second",
  ]);
});

test("seven balance consumers share initial and event reads", async () => {
  const mounted = await mount(() => useColadaBalance(), 7);
  expect(mounted.values.map((value) => value.total)).toEqual([
    350, 350, 350, 350, 350, 350, 350,
  ]);
  expect(fixture.manager.wallet.balances.byMint).toHaveBeenCalledTimes(1);
  expect(fixture.manager.ops.send.listInFlight).toHaveBeenCalledTimes(1);
  expect(fixture.manager.ops.receive.listInFlight).toHaveBeenCalledTimes(1);
  await act(async () => fixture.emit("history:updated"));
  expect(fixture.manager.ops.send.listInFlight).toHaveBeenCalledTimes(2);
  expect(fixture.manager.ops.receive.listInFlight).toHaveBeenCalledTimes(2);
});

test("seven history consumers share initial and event reads", async () => {
  const mounted = await mount(() => useColadaTransactions(), 7);
  expect(mounted.values.map((value) => value.history.map((e) => e.id))).toEqual(
    Array.from({ length: 7 }, () => ["first"]),
  );
  expect(fixture.manager.history.getPaginatedHistory).toHaveBeenCalledTimes(1);
  expect(fixture.manager.ops.receive.listInFlight).toHaveBeenCalledTimes(1);
  await act(async () => fixture.emit("history:updated"));
  expect(fixture.manager.history.getPaginatedHistory).toHaveBeenCalledTimes(2);
  expect(fixture.manager.ops.receive.listInFlight).toHaveBeenCalledTimes(2);
});

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("different units and predicate identities never share balance snapshots", async () => {
  fixture.manager.wallet.balances.byMint.mockImplementation(
    async ({ units }) => ({
      "https://one.example": balance(units[0] === "sat" ? 100 : 500),
      "https://two.example": balance(units[0] === "sat" ? 200 : 600),
    }),
  );
  const first = (url: string) => url === "https://one.example";
  const otherIdentity = (url: string) => url === "https://one.example";
  const second = (url: string) => url === "https://two.example";
  const sat = await mount(() => useColadaBalance("sat", first), 2);
  const usd = await mount(() => useColadaBalance("usd", first), 2);
  const sameMeaning = await mount(() => useColadaBalance("sat", otherIdentity));
  const different = await mount(() => useColadaBalance("sat", second));
  expect(sat.values[0].total).toBe(100);
  expect(usd.values[0].total).toBe(500);
  expect(sameMeaning.values[0].total).toBe(100);
  expect(different.values[0].total).toBe(200);
  expect(fixture.manager.wallet.balances.byMint).toHaveBeenCalledTimes(4);
});

test("different managers do not share either read model", async () => {
  const other = managerFixture();
  other.manager.wallet.balances.byMint.mockResolvedValue({
    "https://one.example": balance(800),
    "https://two.example": balance(900),
  });
  other.manager.history.getPaginatedHistory.mockResolvedValue([
    mint("other-account"),
  ]);
  const firstBalance = await mount(() => useColadaBalance(), 2, activeManager);
  const firstHistory = await mount(
    () => useColadaTransactions(),
    2,
    activeManager,
  );
  const manager = other.manager as unknown as Manager;
  const otherBalance = await mount(() => useColadaBalance(), 2, manager);
  const otherHistory = await mount(() => useColadaTransactions(), 2, manager);
  expect(firstBalance.values[0].total).toBe(350);
  expect(otherBalance.values[0].total).toBe(1700);
  expect(firstHistory.values[0].history.map((e) => e.id)).toEqual(["first"]);
  expect(otherHistory.values[0].history.map((e) => e.id)).toEqual([
    "other-account",
  ]);
  for (const { manager } of [fixture, other]) {
    expect(manager.wallet.balances.byMint).toHaveBeenCalledTimes(1);
    // The balance reads no history: the list's own page is the only read.
    expect(manager.history.getPaginatedHistory).toHaveBeenCalledTimes(1);
    expect(manager.ops.send.listInFlight).toHaveBeenCalledTimes(1);
    expect(manager.ops.receive.listInFlight).toHaveBeenCalledTimes(2);
  }
});

test("page sizes have independent pagination windows", async () => {
  const small = await mount(() => useColadaTransactions(1), 2);
  const large = await mount(() => useColadaTransactions(2), 2);
  expect(small.values[0].hasMore).toBe(true);
  expect(large.values[0].hasMore).toBe(false);
  expect(fixture.manager.history.getPaginatedHistory.mock.calls).toEqual([
    [0, 1],
    [0, 2],
  ]);
});

/** The read only that model makes: the balance's sends, the list's page. */
const ownRead = (kind: string) =>
  (kind === "balance"
    ? fixture.manager.ops.send.listInFlight
    : fixture.manager.history.getPaginatedHistory) as ReturnType<typeof vi.fn>;

test.each(["balance", "history"])(
  "%s listeners live until the last consumer and remount reads fresh",
  async (kind) => {
    const read = () =>
      kind === "balance"
        ? useColadaBalance().total
        : useColadaTransactions().history.map((e) => e.id);
    const mounted = await mount(read, 7);
    const listeners = kind === "balance" ? 9 : 5;
    expect(fixture.manager.on).toHaveBeenCalledTimes(listeners);
    await mounted.update(1);
    expect(fixture.manager.off).toHaveBeenCalledTimes(0);
    expect(fixture.listenerCount()).toBe(listeners);
    await mounted.unmount();
    expect(fixture.manager.off).toHaveBeenCalledTimes(listeners);
    expect(fixture.listenerCount()).toBe(0);
    fixture.manager.wallet.balances.byMint.mockResolvedValue({
      "https://one.example": balance(10),
      "https://two.example": balance(20),
    });
    fixture.manager.history.getPaginatedHistory.mockResolvedValue([
      mint("fresh"),
    ]);
    const remount = await mount(read);
    expect(remount.values[0]).toEqual(kind === "balance" ? 30 : ["fresh"]);
    expect(ownRead(kind)).toHaveBeenCalledTimes(2);
    expect(fixture.manager.ops.receive.listInFlight).toHaveBeenCalledTimes(2);
    await remount.unmount();
    expect(fixture.manager.on).toHaveBeenCalledTimes(listeners * 2);
    expect(fixture.manager.off).toHaveBeenCalledTimes(listeners * 2);
    expect(fixture.listenerCount()).toBe(0);
  },
);

test.each(["balance", "history"])(
  "late %s reads cannot publish or replay queued work after last unsubscribe",
  async (kind) => {
    const pending = deferred<HistoryEntry[]>();
    ownRead(kind).mockReturnValueOnce(pending.promise);
    const read = () =>
      kind === "balance"
        ? useColadaBalance().total
        : useColadaTransactions().history.map((e) => e.id);
    const mounted = await mount(read, 3);
    await act(async () => fixture.emit("history:updated"));
    await mounted.unmount();
    fixture.manager.wallet.balances.byMint.mockResolvedValue({
      "https://one.example": balance(10),
      "https://two.example": balance(20),
    });
    const fresh = await mount(read);
    expect(fresh.values[0]).toEqual(kind === "balance" ? 30 : ["first"]);
    await act(async () => pending.resolve([mint("late")]));
    expect(fresh.values[0]).toEqual(kind === "balance" ? 30 : ["first"]);
    expect(ownRead(kind)).toHaveBeenCalledTimes(2);
  },
);

test("shared balance bursts discard invalidated results and run exactly one trailing read", async () => {
  const older =
    deferred<
      Awaited<ReturnType<typeof fixture.manager.wallet.balances.byMint>>
    >();
  const newer =
    deferred<
      Awaited<ReturnType<typeof fixture.manager.wallet.balances.byMint>>
    >();
  fixture.manager.wallet.balances.byMint
    .mockReturnValueOnce(older.promise)
    .mockReturnValueOnce(newer.promise);
  const mounted = await mount(() => useColadaBalance(), 7);
  await act(async () => {
    for (let i = 0; i < 20; i++) fixture.emit("proofs:saved");
  });
  expect(fixture.manager.wallet.balances.byMint).toHaveBeenCalledTimes(1);
  await act(async () =>
    older.resolve({
      "https://one.example": balance(10),
      "https://two.example": balance(20),
    }),
  );
  expect(mounted.values.map((v) => v.total)).toEqual([0, 0, 0, 0, 0, 0, 0]);
  expect(fixture.manager.wallet.balances.byMint).toHaveBeenCalledTimes(2);
  await act(async () =>
    newer.resolve({
      "https://one.example": balance(100),
      "https://two.example": balance(200),
    }),
  );
  expect(mounted.values.map((v) => v.total)).toEqual([
    300, 300, 300, 300, 300, 300, 300,
  ]);
  expect(fixture.manager.ops.send.listInFlight).toHaveBeenCalledTimes(2);
  expect(fixture.manager.ops.receive.listInFlight).toHaveBeenCalledTimes(2);
});

/**
 * The fixture on the pinned Coco's own EventBus (it awaits each listener) with
 * its HistoryService attached, so a finalized operation really nests
 * `history:updated`. `publish` awaits each emit, as Coco's operations do.
 */
async function onCocoBus(readMs: number | null) {
  const LocalManager = Manager as unknown as new (config: object) => {
    eventBus: { emit: (event: string, payload: object) => Promise<void> };
    on: Manager["on"];
    off: Manager["off"];
    dispose: () => Promise<void>;
  };
  const coco = new LocalManager({
    repo: new MemoryRepositories(),
    seedGetter: async () => new Uint8Array(64),
  });
  fixture.manager.on = vi.fn((event, listener) => coco.on(event as "proofs:saved", listener)) as never;
  fixture.manager.off = vi.fn((event, listener) => coco.off(event as "proofs:saved", listener)) as never;
  if (readMs !== null) {
    // SQLite reads take real time; a mock that answers in a microtask does not.
    const slow = (spy: { getMockImplementation: () => unknown; mockImplementation: (f: never) => unknown }) => {
      const answer = spy.getMockImplementation() as (...args: unknown[]) => Promise<unknown>;
      spy.mockImplementation((async (...args: unknown[]) => {
        await new Promise((resolve) => setTimeout(resolve, readMs));
        return answer(...args);
      }) as never);
    };
    slow(fixture.manager.wallet.balances.byMint as never);
    slow(fixture.manager.ops.send.listPrepared as never);
    slow(fixture.manager.ops.send.listInFlight as never);
    slow(fixture.manager.ops.receive.listInFlight as never);
  }
  return {
    settle: () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 60))),
    publish: (...events: [string, object?][]) =>
      act(async () => {
        for (const [event, payload] of events) await coco.eventBus.emit(event, payload ?? {});
        await new Promise<void>((resolve) => setTimeout(resolve, 60));
      }),
    /** Emits without awaiting in between: one synchronous turn. */
    publishTogether: (...events: string[]) =>
      act(async () => {
        await Promise.all(events.map((event) => coco.eventBus.emit(event, {})));
        await new Promise<void>((resolve) => setTimeout(resolve, 60));
      }),
    dispose: () => coco.dispose(),
  };
}

const receiveFinalized: [string, object] = [
  "receive-op:finalized",
  {
    mintUrl: "https://one.example",
    operationId: "op",
    operation: {
      id: "op",
      state: "finalized",
      mintUrl: "https://one.example",
      unit: "sat",
      amount: Amount.from(1),
      fee: Amount.zero(),
      inputProofs: [],
      outputData: { keep: [], send: [] },
      createdAt: 1,
      updatedAt: 1,
    },
  },
];

const balanceReads = () => [
  fixture.manager.wallet.balances.byMint.mock.calls.length,
  fixture.manager.ops.send.listInFlight.mock.calls.length,
  fixture.manager.ops.receive.listInFlight.mock.calls.length,
];

test("profile sync and the filtered wallet home read the same Coco change once", async () => {
  const coco = await onCocoBus(5);
  const inAccount = (url: string) => url === "https://one.example";
  const mounted = await mount(() => [useColadaBalance(), useColadaBalance("sat", inAccount)]);
  try {
    await coco.settle();
    const initialReads = balanceReads();
    expect(fixture.manager.on).toHaveBeenCalledTimes(9);
    expect(mounted.values[0].map((view) => view.total)).toEqual([350, 120]);
    fixture.manager.wallet.balances.byMint.mockResolvedValue({
      "https://one.example": balance(10),
      "https://two.example": balance(20),
    });
    await coco.publish(["proofs:reserved"]);
    expect(mounted.values[0].map((view) => view.total)).toEqual([30, 10]);
    expect([initialReads, balanceReads()]).toEqual([[1, 1, 1], [2, 2, 2]]);
  } finally {
    await coco.dispose();
  }
});

test("a filtered subscriber joining after invalidation cannot reuse the older read", async () => {
  const byMint = fixture.manager.wallet.balances.byMint;
  type ByMint = Awaited<ReturnType<typeof byMint>>;
  const older = deferred<ByMint>();
  const fresh = deferred<ByMint>();
  byMint.mockReturnValueOnce(older.promise).mockReturnValueOnce(fresh.promise);
  const profile = await mount(() => useColadaBalance());
  await act(async () => fixture.emit("proofs:saved"));
  const inAccount = (url: string) => url === "https://one.example";
  const home = await mount(() => useColadaBalance("sat", inAccount));
  expect(balanceReads()).toEqual([2, 2, 2]);
  await act(async () => older.resolve({
    "https://one.example": balance(900),
    "https://two.example": balance(900),
  }));
  expect([profile.values[0].status, home.values[0].status]).toEqual(["loading", "loading"]);
  expect(balanceReads()).toEqual([2, 2, 2]);
  await act(async () => fresh.resolve({
    "https://one.example": balance(10),
    "https://two.example": balance(20),
  }));
  expect([profile.values[0].total, home.values[0].total]).toEqual([30, 10]);
});

test("remount after the final unsubscribe starts a fresh read even without a Coco event", async () => {
  const byMint = fixture.manager.wallet.balances.byMint;
  const retired = deferred<Awaited<ReturnType<typeof byMint>>>();
  byMint.mockReturnValueOnce(retired.promise);
  const inAccount = (url: string) => url === "https://one.example";
  const old = await mount(() => [useColadaBalance(), useColadaBalance("sat", inAccount)]);
  expect(balanceReads()).toEqual([1, 1, 1]);
  await old.unmount();
  expect(fixture.listenerCount()).toBe(0);
  const fresh = await mount(() => useColadaBalance("sat", inAccount));
  expect(fresh.values[0]).toMatchObject({ status: "ready", total: 120 });
  await act(async () => retired.resolve({
    "https://one.example": balance(900),
    "https://two.example": balance(900),
  }));
  expect(fresh.values[0].total).toBe(120);
  expect(balanceReads()).toEqual([2, 2, 2]);
});

test("retrying one view after a shared failure reads fresh and preserves the other view", async () => {
  fixture.manager.wallet.balances.byMint.mockRejectedValueOnce(new Error("busy"));
  const inAccount = (url: string) => url === "https://one.example";
  const mounted = await mount(() => [useColadaBalance(), useColadaBalance("sat", inAccount)]);
  const [profile, home] = mounted.values[0];
  expect(profile.status).toBe("error");
  if (home.status !== "error") throw new Error("expected home retry");
  await act(async () => home.retry());
  expect(mounted.values[0][0]).toBe(profile);
  expect(mounted.values[0][1]).toMatchObject({ status: "ready", total: 120 });
  expect(balanceReads()).toEqual([2, 2, 2]);
});

test("a coco receive on coco's own bus re-reads every figure, with one trailing read, and publishes only a change", async () => {
  const coco = await onCocoBus(5);
  const mounted = await mount(() => useColadaBalance(), 3);
  await coco.settle();
  const first = mounted.values[0];
  expect(first.total).toBe(350);
  expect(balanceReads()).toEqual([1, 1, 1]);
  await coco.publish(["proofs:saved"], receiveFinalized);
  // proofs:saved starts a read; history:updated (nested) and
  // receive-op:finalized land during it and share one trailing read.
  expect(balanceReads()).toEqual([3, 3, 3]);
  expect(mounted.values.every((value) => value === first)).toBe(true);
  fixture.manager.wallet.balances.byMint.mockResolvedValueOnce({
    "https://one.example": balance(150, 20),
    "https://two.example": balance(200, 30),
  });
  await coco.publish(["proofs:reserved"]);
  expect(mounted.values[0].total).toBe(400);
  expect(mounted.values[1]).toBe(mounted.values[0]);
  await coco.dispose();
});

test("events coco's bus emits in one synchronous turn share a single balance read", async () => {
  const coco = await onCocoBus(5);
  const mounted = await mount(() => useColadaBalance());
  await coco.settle();
  await coco.publishTogether("proofs:saved", "proofs:state-changed", "proofs:reserved");
  expect(balanceReads()).toEqual([2, 2, 2]);
  expect(mounted.values[0].total).toBe(350);
  await coco.dispose();
});

test("a move between mints publishes even though every total is the same", async () => {
  const coco = await onCocoBus(5);
  const mounted = await mount(() => useColadaBalance());
  await coco.settle();
  const first = mounted.values[0];
  fixture.manager.wallet.balances.byMint.mockResolvedValue({
    "https://one.example": balance(150, 20),
    "https://two.example": balance(150, 30),
  });
  await coco.publish(["proofs:state-changed"]);
  expect(mounted.values[0]).not.toBe(first);
  expect(mounted.values[0].total).toBe(350);
  expect(mounted.values[0].byMint["https://one.example"].total.toNumber()).toBe(170);
  await coco.dispose();
});

test("shared pagination keeps one trailing history refresh and preserves loaded pages", async () => {
  const mounted = await mount(() => useColadaTransactions(1), 7);
  const pending = deferred<HistoryEntry[]>();
  fixture.manager.history.getPaginatedHistory.mockReturnValueOnce(
    pending.promise,
  );
  let loading = Promise.resolve();
  await act(async () => {
    loading = mounted.values[0].loadMore();
  });
  await act(async () => {
    for (let i = 0; i < 20; i++) fixture.emit("history:updated");
  });
  expect(fixture.manager.history.getPaginatedHistory).toHaveBeenCalledTimes(2);
  await act(async () => {
    pending.resolve([mint("second")]);
    await loading;
  });
  expect(fixture.manager.history.getPaginatedHistory.mock.calls).toEqual([
    [0, 1],
    [1, 1],
    [0, 1],
  ]);
  expect(mounted.values.map((v) => v.history.map((e) => e.id))).toEqual(
    Array.from({ length: 7 }, () => ["first", "second"]),
  );
});

test.each(["manager", "unit", "predicate"])(
  "a balance %s switch hides old values on every render before the fresh read",
  async (scope) => {
    let unit = "sat";
    let include: (url: string) => boolean = (url) =>
      url === "https://one.example";
    const rendered: string[] = [];
    const mounted = await mount(() => {
      const value = useColadaBalance(unit, include);
      rendered.push(value.status);
      return value;
    });
    expect(mounted.values[0].total).toBe(120);
    const pending =
      deferred<
        Awaited<ReturnType<typeof fixture.manager.wallet.balances.byMint>>
      >();
    if (scope === "manager") {
      const next = managerFixture();
      next.manager.wallet.balances.byMint.mockReturnValueOnce(pending.promise);
      activeManager = next.manager as unknown as Manager;
    } else {
      fixture.manager.wallet.balances.byMint.mockReturnValueOnce(
        pending.promise,
      );
      if (scope === "unit") unit = "usd";
      else include = (url: string) => url === "https://two.example";
    }
    rendered.length = 0;
    await mounted.update();
    expect(rendered).not.toEqual([]);
    expect(rendered.every((status) => status === "loading")).toBe(true);
    await act(async () =>
      pending.resolve({
        "https://one.example": balance(10),
        "https://two.example": balance(20),
      }),
    );
    expect(mounted.values[0].total).toBe(scope === "predicate" ? 20 : 10);
  },
);

test.each(["manager", "pageSize"])(
  "a history %s switch cannot render the old scope before its fresh read",
  async (scope) => {
    let pageSize = 100;
    const rendered: string[][] = [];
    const mounted = await mount(() => {
      const value = useColadaTransactions(pageSize);
      rendered.push(value.history.map((e) => e.id));
      return value;
    });
    expect(mounted.values[0].history.map((e) => e.id)).toEqual(["first"]);
    const pending = deferred<HistoryEntry[]>();
    if (scope === "manager") {
      const next = managerFixture();
      next.manager.history.getPaginatedHistory.mockReturnValueOnce(
        pending.promise,
      );
      activeManager = next.manager as unknown as Manager;
    } else {
      fixture.manager.history.getPaginatedHistory.mockReturnValueOnce(
        pending.promise,
      );
      pageSize = 2;
    }
    rendered.length = 0;
    await mounted.update();
    expect(rendered).not.toEqual([]);
    expect(rendered.every((value) => value.length === 0)).toBe(true);
    await act(async () => pending.resolve([mint("new-scope")]));
    expect(mounted.values[0].history.map((e) => e.id)).toEqual(["new-scope"]);
  },
);

test("separate annotation adapters share Coco reads and retain their own metadata", async () => {
  const otherAnnotations = createInMemoryAnnotationStore();
  otherAnnotations.set("id:first", { distributionSource: "copy" });
  const first = await mount(
    () => useColadaTransactions(),
    2,
    activeManager,
    annotations,
  );
  const other = await mount(
    () => useColadaTransactions(),
    2,
    activeManager,
    otherAnnotations,
  );
  expect(
    first.values[0].history[0].metadata?.distributionSource,
  ).toBeUndefined();
  expect(other.values[0].history[0].metadata).toMatchObject({
    distributionSource: "copy",
  });
  expect(fixture.manager.history.getPaginatedHistory).toHaveBeenCalledTimes(1);
  expect(fixture.manager.ops.receive.listInFlight).toHaveBeenCalledTimes(1);
  await first.unmount();
  expect(fixture.manager.off).toHaveBeenCalledTimes(0);
  await act(async () =>
    otherAnnotations.set("id:first", { distributionSource: "displayed" }),
  );
  expect(other.values[0].history[0].metadata).toMatchObject({
    distributionSource: "displayed",
  });
  await other.unmount();
  expect(fixture.manager.off).toHaveBeenCalledTimes(5);
});

test("receive bursts share independent supplements and retire the payment-request signal", async () => {
  const first = deferred<never[]>();
  const trailing = deferred<never[]>();
  fixture.manager.ops.receive.listInFlight
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(trailing.promise);
  const mounted = await mount(() => useColadaTransactions(), 7);
  await act(async () => {
    for (let i = 0; i < 20; i++) fixture.emit("receive-op:finalized");
  });
  expect(fixture.manager.ops.receive.listInFlight).toHaveBeenCalledTimes(1);
  await act(async () => first.resolve([]));
  expect(fixture.manager.ops.receive.listInFlight).toHaveBeenCalledTimes(2);
  expect(mounted.values.map((v) => v.isFetching)).toEqual([
    true,
    true,
    true,
    true,
    true,
    true,
    true,
  ]);
  await act(async () => trailing.resolve([]));
  expect(mounted.values.map((v) => v.isFetching)).toEqual([
    false,
    false,
    false,
    false,
    false,
    false,
    false,
  ]);
  expect(mounted.values[0].history.map((e) => e.id)).toEqual(["first"]);
  await act(async () => emitPaymentRequestCreated());
  expect(fixture.manager.paymentRequests.incoming.list).toHaveBeenCalledTimes(
    3,
  );
  expect(fixture.manager.history.getPaginatedHistory).toHaveBeenCalledTimes(1);
  await mounted.unmount();
  await act(async () => emitPaymentRequestCreated());
  expect(fixture.manager.ops.receive.listInFlight).toHaveBeenCalledTimes(3);
});

test("history diagnostics are not built when the host drops info logs", async () => {
  const { setLogger } = await import("../../src/logger");
  const info = vi.fn();
  const toISOString = vi.spyOn(Date.prototype, "toISOString");
  setLogger({
    debug: vi.fn(),
    info,
    warn: vi.fn(),
    error: vi.fn(),
    isLevelEnabled: () => false,
  });
  try {
    await mount(() => useColadaTransactions().history.length);
    expect(info).not.toHaveBeenCalled();
    expect(toISOString).not.toHaveBeenCalled();
  } finally {
    setLogger(null);
    toISOString.mockRestore();
  }
});

function sendOp(id: string, state: string, amount: number, extra: object = {}) {
  return { id, state, amount: Amount.from(amount), unit: "sat", mintUrl: "https://one.example", ...extra };
}

// Coco reads sends by state off an index, so the total costs the same however
// long the history is, and a send behind any number of newer entries counts.
test("pending totals the prepared and unclaimed sends without reading history", async () => {
  fixture.manager.ops.send.listPrepared.mockResolvedValue([sendOp("prepared", "prepared", 4)]);
  fixture.manager.ops.send.listInFlight.mockResolvedValue([
    sendOp("old", "pending", 21),
    sendOp("locked", "pending", 8, { methodData: { pubkey: "02ab" } }),
    sendOp("other-mint", "pending", 100, { mintUrl: "https://two.example" }),
    sendOp("other-unit", "pending", 1000, { unit: "usd" }),
    // Neither holds a claimable token: not yet handed over, or being taken back.
    sendOp("executing", "executing", 10_000),
    sendOp("rolling-back", "rolling_back", 10_000),
  ]);
  const inAccount = (url: string) => url === "https://one.example";
  const mounted = await mount(() => [
    useColadaBalance(),
    useColadaBalance("sat", inAccount),
    useColadaBalance("usd"),
  ]);
  expect(mounted.values[0].map((view) => view.pending)).toEqual([133, 33, 1000]);
  await act(async () => fixture.emit("history:updated"));
  expect(fixture.manager.history.getPaginatedHistory).not.toHaveBeenCalled();
  // One read of the sends and of the receives per Coco state, shared by every
  // unit and view; only the proofs are read per unit.
  expect(balanceReads()).toEqual([4, 2, 2]);
  expect(fixture.manager.ops.send.listPrepared).toHaveBeenCalledTimes(2);
});

const failInFlight = {
  pending: () => fixture.manager.ops.send.listInFlight.mockRejectedValueOnce(new Error("busy")),
  redeeming: () => fixture.manager.ops.receive.listInFlight.mockRejectedValueOnce(new Error("busy")),
};

// The proof balance is the money. A failed pending or redeeming read is said
// beside it with a retry: it neither hides the balance nor reads as 0.
test.each(["pending", "redeeming"] as const)(
  "a failed %s read is reported beside the balance it could not hide",
  async (figure) => {
    failInFlight[figure]();
    const mounted = await mount(() => useColadaBalance());
    const first = mounted.values[0];
    if (first.status !== "ready") throw new Error("the proof balance was read");
    expect(first.total).toBe(350);
    expect(first.unread).toMatchObject({
      pending: figure === "pending",
      redeeming: figure === "redeeming",
    });
    fixture.manager.ops.send.listInFlight.mockResolvedValue([sendOp("s", "pending", 21)]);
    fixture.manager.ops.receive.listInFlight.mockResolvedValue([sendOp("r", "executing", 9)]);
    await act(async () => first.unread!.retry());
    expect(mounted.values[0]).toMatchObject({ status: "ready", pending: 21, redeeming: 9 });
    expect(mounted.values[0]).not.toHaveProperty("unread");
  },
);

test.each(["pending", "redeeming"] as const)(
  "a payment's new total is published while the %s read fails, with the last figure kept",
  async (figure) => {
    fixture.manager.ops.send.listInFlight.mockResolvedValue([sendOp("s", "pending", 21)]);
    fixture.manager.ops.receive.listInFlight.mockResolvedValue([sendOp("r", "executing", 9)]);
    const mounted = await mount(() => useColadaBalance());
    expect(mounted.values[0]).toMatchObject({ total: 350, pending: 21, redeeming: 9 });
    fixture.manager.wallet.balances.byMint.mockResolvedValue({
      "https://one.example": balance(40),
      "https://two.example": balance(0),
    });
    failInFlight[figure]();
    await act(async () => fixture.emit("proofs:state-changed"));
    expect(mounted.values[0]).toMatchObject({
      status: "ready",
      total: 40,
      pending: 21,
      redeeming: 9,
      unread: { pending: figure === "pending", redeeming: figure === "redeeming" },
    });
    // The next Coco change reads again: nothing waits on a tap.
    await act(async () => fixture.emit("proofs:state-changed"));
    expect(mounted.values[0]).not.toHaveProperty("unread");
  },
);

// A failed first page is a failed read, not an empty history; a later good
// read clears it, and a failed refresh keeps the rows already shown.
test("history reports a failed first page until a read succeeds", async () => {
  fixture.manager.history.getPaginatedHistory.mockRejectedValueOnce(new Error("busy"));
  const mounted = await mount(() => useColadaTransactions(10));
  expect(mounted.values[0].history).toEqual([]);
  expect(mounted.values[0].loadFailed).toBe(true);
  await act(async () => mounted.values[0].refresh());
  expect(mounted.values[0].loadFailed).toBe(false);
  expect(mounted.values[0].history.map((entry) => entry.id)).toEqual(["first"]);
  fixture.manager.history.getPaginatedHistory.mockRejectedValueOnce(new Error("busy"));
  await act(async () => mounted.values[0].refresh());
  expect(mounted.values[0].loadFailed).toBe(false);
  expect(mounted.values[0].history.map((entry) => entry.id)).toEqual(["first"]);
});

function paged(entries: HistoryEntry[]) {
  fixture.manager.history.getPaginatedHistory.mockImplementation(
    async (offset: number, limit: number) => entries.slice(offset, offset + limit),
  );
}

// Coco's event names the entry that changed. A refresh re-reads only the
// first page, so a loaded row older than that is read again on its own.
test("a loaded row beyond the first page follows the change Coco announces", async () => {
  const send = { ...mint("old-send"), type: "send", state: "pending" } as unknown as HistoryEntry;
  paged([mint("a"), mint("b"), mint("c"), send]);
  const mounted = await mount(() => useColadaTransactions(2));
  await act(async () => mounted.values[0].loadMore());
  const state = () =>
    (mounted.values[0].history.find((entry) => entry.id === "old-send") as { state?: string }).state;
  expect(state()).toBe("pending");
  const finalized = { ...send, state: "finalized" } as HistoryEntry;
  fixture.manager.history.getHistoryEntryById.mockResolvedValue(finalized);
  await act(async () => fixture.emit("history:updated", { entry: finalized }));
  expect(state()).toBe("finalized");
  expect(fixture.manager.history.getHistoryEntryById.mock.calls).toEqual([["old-send"]]);
  // A first-page row is covered by the refresh: no second read for it.
  await act(async () => fixture.emit("history:updated", { entry: mint("a") }));
  expect(fixture.manager.history.getHistoryEntryById).toHaveBeenCalledTimes(1);
});

// What a reader needs to say "everything back to here is loaded" or "it is
// not, and the read failed": the oldest Coco entry held and a failed next page.
test("history says how far back it is loaded and when the next page failed", async () => {
  const at = (id: string, createdAt: number) => ({ ...mint(id), createdAt }) as HistoryEntry;
  paged([at("a", 400), at("b", 300), at("c", 200), at("d", 100)]);
  const mounted = await mount(() => useColadaTransactions(2));
  expect(mounted.values[0]).toMatchObject({ loadedBackTo: 300, moreFailed: false, hasMore: true });
  fixture.manager.history.getPaginatedHistory.mockRejectedValueOnce(new Error("busy"));
  await act(async () => mounted.values[0].loadMore());
  expect(mounted.values[0]).toMatchObject({ loadedBackTo: 300, moreFailed: true, hasMore: true });
  await act(async () => mounted.values[0].loadMore());
  expect(mounted.values[0]).toMatchObject({ loadedBackTo: 100, moreFailed: false });
});
