import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PaymentRequest,
  PaymentRequestTransportType,
  decodePaymentRequest,
} from "@cashu/cashu-ts";
import { OperationInProgressError, type Manager } from "@cashu/coco-core";
import { nip19 } from "nostr-tools";

import {
  ensureStandingPaymentRequest,
  peekStandingPaymentRequest,
  rotateStandingPaymentRequest,
  standingPaymentRequestKey,
} from "../../src/payment-request-receive";
import type { ReusableQuoteIdentityStore } from "../../src/quotes/reusable";

const MINTS = ["https://mint.example.com"];
const originalCryptoDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "crypto",
);

afterEach(() => {
  if (originalCryptoDescriptor) {
    Object.defineProperty(globalThis, "crypto", originalCryptoDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, "crypto");
  }
});

/** A realistic coco encodedRequest: amount floor 1, nostr transport. */
function encodedFixture(requestId: string, mints: string[] = MINTS): string {
  return new PaymentRequest(
    [
      {
        type: PaymentRequestTransportType.NOSTR,
        target: nip19.nprofileEncode({ pubkey: "ee".repeat(32) }),
        tags: [["n", "17"]],
      },
    ],
    requestId,
    1,
    "sat",
    mints,
    undefined,
    false,
  ).toEncodedRequest();
}

function operation(overrides: Record<string, unknown> = {}) {
  return {
    id: "op-1",
    requestId: "req-1",
    encodedRequest: encodedFixture("req-1"),
    state: "active",
    transport: "nostr",
    unit: "sat",
    mints: MINTS,
    singleUse: false,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function mockManager(
  overrides: { get?: unknown; create?: unknown; cancel?: unknown } = {},
) {
  return {
    paymentRequests: {
      incoming: {
        get: overrides.get ?? vi.fn().mockResolvedValue(null),
        create: overrides.create ?? vi.fn().mockResolvedValue(operation()),
        cancel:
          overrides.cancel ??
          vi.fn().mockResolvedValue(operation({ state: "cancelled" })),
      },
    },
  } as unknown as Manager;
}

function memoryStore(
  initial: Record<string, string> = {},
): ReusableQuoteIdentityStore & { map: Record<string, string> } {
  const map = { ...initial };
  return {
    map,
    get: (key) => map[key],
    set: (key, id) => {
      map[key] = id;
    },
  };
}

const KEY = standingPaymentRequestKey("sat");
const INPUT = { unit: "sat", mints: MINTS };

describe("ensureStandingPaymentRequest", () => {
  it("uses a 128-bit CSPRNG request id", async () => {
    const getRandomValues = vi.fn((values: Uint8Array) => {
      values.fill(0xab);
      return values;
    });
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: { getRandomValues },
    });
    const create = vi.fn().mockResolvedValue(operation());

    await ensureStandingPaymentRequest(
      mockManager({ create }),
      INPUT,
      memoryStore(),
    );

    expect(getRandomValues).toHaveBeenCalledOnce();
    expect(getRandomValues.mock.calls[0]?.[0]).toHaveLength(16);
    expect(create.mock.calls[0]?.[0].requestId).toBe(`sov${"ab".repeat(16)}`);
  });

  it("fails before creating an operation when the CSPRNG is unavailable", async () => {
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: {},
    });
    const create = vi.fn();

    await expect(
      ensureStandingPaymentRequest(
        mockManager({ create }),
        INPUT,
        memoryStore(),
      ),
    ).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
  });

  it("creates a reusable 1-unit-floor op and records it when none is recorded", async () => {
    const create = vi.fn().mockResolvedValue(operation());
    const manager = mockManager({ create });
    const store = memoryStore();

    const standing = await ensureStandingPaymentRequest(manager, INPUT, store);

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 1,
        unit: "sat",
        mints: MINTS,
        singleUse: false,
        transport: "nostr",
        requestId: expect.any(String),
      }),
    );
    expect(store.map[KEY]).toBe("op-1");
    expect(standing.operationId).toBe("op-1");
  });

  it("re-encodes the display request WITHOUT the floor amount", async () => {
    const manager = mockManager({
      get: vi.fn().mockResolvedValue(operation()),
    });
    const store = memoryStore({ [KEY]: "op-1" });

    const standing = await ensureStandingPaymentRequest(manager, INPUT, store);

    const display = decodePaymentRequest(standing.encodedRequest);
    expect(display.amount).toBeUndefined();
    expect(display.id).toBe("req-1");
    expect(display.mints).toEqual(MINTS);
    expect(display.transport?.[0]?.type).toBe("nostr");
    // creqB twin for the BIP-321 `creq` key (NUT-26 integration).
    expect(standing.encodedRequestB.startsWith("CREQB")).toBe(true);
    expect(decodePaymentRequest(standing.encodedRequestB).id).toBe("req-1");
    // The durable coco op keeps its floor — only the DISPLAY drops it.
    // (cashu-ts v4 decodes amounts as Amount value objects.)
    expect(
      Number(decodePaymentRequest(encodedFixture("req-1")).amount?.toString()),
    ).toBe(1);
  });

  it("reuses the recorded active reusable op without creating", async () => {
    const get = vi.fn().mockResolvedValue(operation());
    const create = vi.fn();
    const manager = mockManager({ get, create });
    const store = memoryStore({ [KEY]: "op-1" });

    const standing = await ensureStandingPaymentRequest(manager, INPUT, store);

    expect(get).toHaveBeenCalledWith("op-1");
    expect(create).not.toHaveBeenCalled();
    expect(standing.operationId).toBe("op-1");
  });

  it("re-creates when the recorded op is cancelled, single-use, or missing", async () => {
    for (const recorded of [
      null,
      operation({ state: "cancelled" }),
      operation({ singleUse: true }),
    ]) {
      const create = vi.fn().mockResolvedValue(
        operation({
          id: "op-2",
          requestId: "req-2",
          encodedRequest: encodedFixture("req-2"),
        }),
      );
      const manager = mockManager({
        get: vi.fn().mockResolvedValue(recorded),
        create,
      });
      const store = memoryStore({ [KEY]: "op-1" });

      const standing = await ensureStandingPaymentRequest(
        manager,
        INPUT,
        store,
      );
      expect(create).toHaveBeenCalledOnce();
      expect(standing.operationId).toBe("op-2");
      expect(store.map[KEY]).toBe("op-2");
    }
  });
});

describe("displayMints narrowing", () => {
  const TWO_MINTS = ["https://a.mint.example", "https://b.mint.example"];
  const twoMintOp = () =>
    operation({
      mints: TWO_MINTS,
      encodedRequest: encodedFixture("req-1", TWO_MINTS),
    });

  it("narrows the DISPLAY encoding to displayMints ∩ op mints", async () => {
    const manager = mockManager({
      get: vi.fn().mockResolvedValue(twoMintOp()),
    });
    const store = memoryStore({ [KEY]: "op-1" });

    const standing = await ensureStandingPaymentRequest(
      manager,
      // The stray URL is not in the op — intersection must drop it.
      {
        unit: "sat",
        mints: TWO_MINTS,
        displayMints: [TWO_MINTS[1], "https://stray.mint.example"],
      },
      store,
    );

    expect(decodePaymentRequest(standing.encodedRequest).mints).toEqual([
      TWO_MINTS[1],
    ]);
    // The durable op is untouched — `mints` still reports the full list.
    expect(standing.mints).toEqual(TWO_MINTS);
  });

  it("fails closed when the display allowlist no longer intersects the request", async () => {
    const manager = mockManager({
      get: vi.fn().mockResolvedValue(twoMintOp()),
    });
    await expect(
      ensureStandingPaymentRequest(
        manager,
        {
          unit: "sat",
          mints: TWO_MINTS,
          displayMints: ["https://stray.mint.example"],
        },
        memoryStore({ [KEY]: "op-1" }),
      ),
    ).rejects.toThrow("No accepted mints");
  });

  it("resolves per displayMints selection (cache keyed on the narrowed list)", async () => {
    const manager = mockManager({
      get: vi.fn().mockResolvedValue(twoMintOp()),
    });
    const store = memoryStore({ [KEY]: "op-1" });

    const narrowed = await ensureStandingPaymentRequest(
      manager,
      { unit: "sat", mints: TWO_MINTS, displayMints: [TWO_MINTS[0]] },
      store,
    );
    const full = await ensureStandingPaymentRequest(
      manager,
      { unit: "sat", mints: TWO_MINTS },
      store,
    );

    expect(decodePaymentRequest(narrowed.encodedRequest).mints).toEqual([
      TWO_MINTS[0],
    ]);
    expect(decodePaymentRequest(full.encodedRequest).mints).toEqual(TWO_MINTS);
  });
});

describe("rotateStandingPaymentRequest", () => {
  it("cancels the recorded op and records a fresh one with a new request id", async () => {
    const cancel = vi.fn().mockResolvedValue(operation({ state: "cancelled" }));
    const create = vi.fn().mockResolvedValue(
      operation({
        id: "op-2",
        requestId: "req-2",
        encodedRequest: encodedFixture("req-2"),
      }),
    );
    const manager = mockManager({ cancel, create });
    const store = memoryStore({ [KEY]: "op-1" });

    const standing = await rotateStandingPaymentRequest(manager, INPUT, store);

    expect(cancel).toHaveBeenCalledWith("op-1", "rotated");
    expect(standing.operationId).toBe("op-2");
    expect(store.map[KEY]).toBe("op-2");
  });

  it("survives a cancel failure (already terminal) and still creates", async () => {
    const cancel = vi.fn().mockRejectedValue(new Error("not active"));
    const create = vi.fn().mockResolvedValue(operation({ id: "op-3" }));
    const manager = mockManager({ cancel, create });
    const store = memoryStore({ [KEY]: "op-1" });

    const standing = await rotateStandingPaymentRequest(manager, INPUT, store);
    expect(standing.operationId).toBe("op-3");
    expect(store.map[KEY]).toBe("op-3");
  });
});

describe("rotateStandingPaymentRequest keeps one request claimable", () => {
  it("leaves the recorded request live when the replacement cannot be created", async () => {
    const cancel = vi.fn().mockResolvedValue(operation({ state: "cancelled" }));
    const create = vi.fn().mockRejectedValue(new Error("db error"));
    const store = memoryStore({ [KEY]: "op-1" });

    await expect(
      rotateStandingPaymentRequest(mockManager({ cancel, create }), INPUT, store),
    ).rejects.toThrow("db error");

    expect(cancel).not.toHaveBeenCalled();
    expect(store.map[KEY]).toBe("op-1");
  });

  it("retires the recorded request only after the replacement is recorded", async () => {
    const store = memoryStore({ [KEY]: "op-1" });
    const recordedAtCancel: (string | undefined)[] = [];
    const cancel = vi.fn(async () => {
      recordedAtCancel.push(store.map[KEY]);
      return operation({ state: "cancelled" });
    });
    const create = vi.fn().mockResolvedValue(
      operation({
        id: "op-2",
        requestId: "req-2",
        encodedRequest: encodedFixture("req-2"),
      }),
    );

    await rotateStandingPaymentRequest(
      mockManager({ cancel, create }),
      INPUT,
      store,
    );

    expect(cancel).toHaveBeenCalledWith("op-1", "rotated");
    expect(recordedAtCancel).toEqual(["op-2"]);
  });

  it("refuses a rotation whose request could not be shown before it touches anything", async () => {
    const cancel = vi.fn().mockResolvedValue(operation({ state: "cancelled" }));
    const create = vi.fn().mockResolvedValue(operation({ id: "op-2" }));
    const store = memoryStore({ [KEY]: "op-1" });

    await expect(
      rotateStandingPaymentRequest(
        mockManager({ cancel, create }),
        { ...INPUT, displayMints: [] },
        store,
      ),
    ).rejects.toThrow("No accepted mints");

    expect(create).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    expect(store.map[KEY]).toBe("op-1");
  });
});

describe("rotateStandingPaymentRequest records only a request it can show", () => {
  // Coco normalizes the mint URLs it is given, so what the operation accepts
  // is known only once it exists.
  const SLASHED = [`${MINTS[0]}/`];
  const replacement = () =>
    operation({
      id: "op-2",
      requestId: "req-2",
      encodedRequest: encodedFixture("req-2"),
    });

  it("keeps the recorded request and retires the replacement that cannot be shown", async () => {
    const cancel = vi.fn().mockResolvedValue(operation({ state: "cancelled" }));
    const create = vi.fn().mockResolvedValue(replacement());
    const store = memoryStore({ [KEY]: "op-1" });

    await expect(
      rotateStandingPaymentRequest(
        mockManager({ cancel, create }),
        { unit: "sat", mints: SLASHED, displayMints: SLASHED },
        store,
      ),
    ).rejects.toThrow("No accepted mints");

    expect(store.map[KEY]).toBe("op-1");
    expect(cancel.mock.calls.map(([id]) => id)).toEqual(["op-2"]);
  });

  it("records nothing when the first request cannot be shown", async () => {
    const cancel = vi.fn().mockResolvedValue(operation({ state: "cancelled" }));
    const create = vi.fn().mockResolvedValue(replacement());
    const store = memoryStore();

    await expect(
      ensureStandingPaymentRequest(
        mockManager({ cancel, create }),
        { unit: "sat", mints: SLASHED, displayMints: SLASHED },
        store,
      ),
    ).rejects.toThrow("No accepted mints");

    expect(store.map[KEY]).toBeUndefined();
    expect(cancel.mock.calls.map(([id]) => id)).toEqual(["op-2"]);
  });
});

describe("rotateStandingPaymentRequest while the old request is being paid", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("retires the old request once the claim holding it has finished", async () => {
    vi.useFakeTimers();
    // Coco refuses to cancel an operation a claim is working on.
    const cancel = vi
      .fn()
      .mockRejectedValueOnce(new OperationInProgressError("op-1"))
      .mockRejectedValueOnce(new OperationInProgressError("op-1"))
      .mockResolvedValue(operation({ state: "cancelled" }));
    const create = vi.fn().mockResolvedValue(operation({ id: "op-2" }));
    const store = memoryStore({ [KEY]: "op-1" });

    const standing = await rotateStandingPaymentRequest(
      mockManager({ cancel, create }),
      INPUT,
      store,
    );
    // The new request is not held back by the claim on the old one.
    expect(standing.operationId).toBe("op-2");

    await vi.runAllTimersAsync();
    expect(cancel.mock.calls).toEqual([
      ["op-1", "rotated"],
      ["op-1", "rotated"],
      ["op-1", "rotated"],
    ]);
  });

  it("does not try again to retire a request that is already over", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn().mockRejectedValue(new Error("not active"));
    const create = vi.fn().mockResolvedValue(operation({ id: "op-2" }));

    await rotateStandingPaymentRequest(
      mockManager({ cancel, create }),
      INPUT,
      memoryStore({ [KEY]: "op-1" }),
    );
    await vi.runAllTimersAsync();

    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe("two rotations at once", () => {
  it("make one new request, shown to each caller with its own lock", async () => {
    const ops = new Map([["op-1", operation()]]);
    let made = 1;
    const create = vi.fn(async () => {
      made += 1;
      const op = operation({
        id: `op-${made}`,
        requestId: `req-${made}`,
        encodedRequest: encodedFixture(`req-${made}`),
      });
      ops.set(op.id, op);
      return op;
    });
    const cancel = vi.fn().mockResolvedValue(operation({ state: "cancelled" }));
    const manager = mockManager({
      create,
      cancel,
      get: vi.fn(async (id: string) => ops.get(id) ?? null),
    });
    const store = memoryStore({ [KEY]: "op-1" });
    const lock = "02" + "ab".repeat(32);

    const [first, second] = await Promise.all([
      rotateStandingPaymentRequest(manager, INPUT, store),
      rotateStandingPaymentRequest(
        manager,
        { ...INPUT, lockP2pkPubkey: lock },
        store,
      ),
    ]);

    expect(create).toHaveBeenCalledOnce();
    expect(first.operationId).toBe("op-2");
    expect(second.operationId).toBe("op-2");
    expect(decodePaymentRequest(second.encodedRequest).nut10?.data).toBe(lock);
    expect(cancel.mock.calls).toEqual([["op-1", "rotated"]]);
  });

  it("both fail when the one rotation fails", async () => {
    const create = vi.fn().mockRejectedValue(new Error("db error"));
    const manager = mockManager({ create });
    const store = memoryStore({ [KEY]: "op-1" });

    const results = await Promise.allSettled([
      rotateStandingPaymentRequest(manager, INPUT, store),
      rotateStandingPaymentRequest(manager, INPUT, store),
    ]);

    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(create).toHaveBeenCalledOnce();
  });
});

describe("standing mint preference encodings", () => {
  it("preserves preferred mints in both amountless encodings without changing the operation", async () => {
    const manager = mockManager({
      get: vi.fn().mockResolvedValue(operation()),
    });
    const store = memoryStore({ [standingPaymentRequestKey("sat")]: "op-1" });
    const result = await ensureStandingPaymentRequest(
      manager,
      {
        unit: "sat",
        mints: MINTS,
        mintsPreferred: true,
      },
      store,
    );
    for (const encoded of [result.encodedRequest, result.encodedRequestB]) {
      const decoded = decodePaymentRequest(encoded);
      expect(decoded.mintsPreferred).toBe(true);
      expect(decoded.amount).toBeUndefined();
      expect(decoded.mints).toEqual(MINTS);
      expect(decoded.id).toBe("req-1");
    }
    expect(manager.paymentRequests.incoming.create).not.toHaveBeenCalled();
    const strict = await ensureStandingPaymentRequest(
      manager,
      { unit: "sat", mints: MINTS, mintsPreferred: false },
      store,
    );
    expect(decodePaymentRequest(strict.encodedRequest).mintsPreferred).toBe(
      false,
    );
  });
});

describe("standing request ownership under concurrency", () => {
  it("never shares a request across managers", async () => {
    const a = mockManager({
      create: vi.fn(async () => operation({ id: "a" })),
    });
    const b = mockManager({
      create: vi.fn(async () => operation({ id: "b" })),
    });
    const storeA = memoryStore(),
      storeB = memoryStore();
    const [left, right] = await Promise.all([
      ensureStandingPaymentRequest(a, INPUT, storeA),
      ensureStandingPaymentRequest(b, INPUT, storeB),
    ]);
    expect(left.operationId).toBe("a");
    expect(right.operationId).toBe("b");
    expect(storeA.map[KEY]).toBe("a");
    expect(storeB.map[KEY]).toBe("b");
  });
  it("shares one operation but encodes each caller's lock", async () => {
    const create = vi.fn(async () => operation());
    const manager = mockManager({
      create,
      get: vi.fn(async () => operation()),
    });
    const store = memoryStore();
    const [left, right] = await Promise.all([
      ensureStandingPaymentRequest(
        manager,
        { ...INPUT, lockP2pkPubkey: "02" + "ab".repeat(32) },
        store,
      ),
      ensureStandingPaymentRequest(
        manager,
        { ...INPUT, lockP2pkPubkey: "02" + "cd".repeat(32) },
        store,
      ),
    ]);
    expect(create).toHaveBeenCalledOnce();
    expect(decodePaymentRequest(left.encodedRequest).nut10?.data).toBe(
      "02" + "ab".repeat(32),
    );
    expect(decodePaymentRequest(right.encodedRequest).nut10?.data).toBe(
      "02" + "cd".repeat(32),
    );
  });

  it("reuses a purpose-scoped standing request when mints differ only in order (F142)", async () => {
    const mintsA = ["https://a.mint.example", "https://b.mint.example"];
    const mintsB = ["https://b.mint.example", "https://a.mint.example"];
    const create = vi.fn();
    const manager = mockManager({
      get: vi.fn().mockResolvedValue(
        operation({
          id: "op-nearby-1",
          mints: mintsA,
          encodedRequest: encodedFixture("req-1", mintsA),
        }),
      ),
      create,
    });
    const nearbyKey = standingPaymentRequestKey("sat", "nearby");
    const store = memoryStore({ [nearbyKey]: "op-nearby-1" });

    const first = await ensureStandingPaymentRequest(
      manager,
      { purpose: "nearby", unit: "sat", mints: mintsB },
      store,
    );
    expect(first.operationId).toBe("op-nearby-1");
    expect(create).not.toHaveBeenCalled();

    // Synchronous cache lookup is also order-independent for purpose-scoped requests.
    expect(
      peekStandingPaymentRequest(manager, { purpose: "nearby", unit: "sat", mints: mintsA }),
    ).toEqual(first);
  });
});
