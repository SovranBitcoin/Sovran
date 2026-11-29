/**
 * DO NOT modify tests to make them pass.
 * Tests define expected behavior — they are the specification.
 * If a test fails, fix the implementation, not the test.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * receive-operations.test.ts — receive and mint quote through Coco's records
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * `createExecuteReceive` and `createExecuteMintQuote` hand back the history
 * row Coco saved, report a receive that cannot reach the mint as pending, and
 * never accept a token offline that could not be checked offline.
 */

import { describe, expect, it, vi } from "vitest";
import { Amount, type Proof } from "@cashu/cashu-ts";
import type { Manager } from "@cashu/coco-core";

import {
  createExecuteMintQuote,
  createExecuteReceive,
} from "../../src/operations/receiveOperations";

const MINT_URL = "https://mint.example";
const TOKEN = "invalid-token-for-metadata-only";

function receiveManager(options: { execute?: "fails" | "finalizes" } = {}) {
  const proof: Proof = {
    id: "00",
    amount: Amount.from(1),
    C: `02${"1".repeat(64)}`,
    secret: "offline-proof",
  };
  const prepared = {
    id: "receive-op",
    state: "prepared",
    mintUrl: MINT_URL,
    unit: "sat",
    amount: Amount.from(1),
    inputProofs: [proof],
    fee: Amount.from(0),
    outputData: { keep: [], send: [] },
    createdAt: 1,
    updatedAt: 1,
  };
  const saved = {
    id: "receive:receive-op",
    type: "receive",
    mintUrl: MINT_URL,
    unit: "sat",
    amount: 1,
    operationId: "receive-op",
  };
  const finalizes = options.execute === "finalizes";
  const api = {
    history: {
      getPaginatedHistory: vi.fn().mockResolvedValue([]),
      getHistoryEntryById: vi.fn().mockResolvedValue(finalizes ? saved : null),
    },
    ops: {
      receive: {
        prepare: vi.fn().mockResolvedValue(prepared),
        execute: finalizes
          ? vi.fn().mockResolvedValue({ ...prepared, state: "finalized" })
          : vi.fn().mockRejectedValue(new Error("network unavailable")),
        get: vi.fn().mockResolvedValue({ ...prepared, state: "executing" }),
      },
    },
  };
  return { api, manager: api as unknown as Manager, prepared, saved };
}

function receive(
  manager: Manager,
  verifyOfflineReceive: (manager: Manager, prepared: unknown) => Promise<void>,
  getOffline?: () => boolean,
) {
  return createExecuteReceive({
    getManager: () => manager,
    getOffline,
    verifyOfflineReceive,
    pendingMessage: "Waiting for the mint",
  });
}

describe("createExecuteReceive", () => {
  it("returns the history row Coco saved when the receive finalizes", async () => {
    const { manager, saved } = receiveManager({ execute: "finalizes" });
    const result = await receive(manager, async () => {})({ tokenString: TOKEN, mintUrl: MINT_URL, amount: 1 });

    expect(result).toMatchObject({ status: "finalized" });
    expect(JSON.parse((result as { historyEntry: string }).historyEntry)).toEqual(saved);
  });

  it("tells which operation the receive is before it asks the mint for anything", async () => {
    const { api, manager } = receiveManager({ execute: "finalizes" });
    const told: string[] = [];
    api.ops.receive.execute.mockImplementation(async (prepared: { id: string }) => {
      // By the time the mint is asked, the caller already knows the operation.
      expect(told).toEqual(["receive-op"]);
      return { ...prepared, state: "finalized" };
    });

    await receive(manager, async () => {})({
      tokenString: TOKEN,
      mintUrl: MINT_URL,
      amount: 1,
      onPrepared: (operationId) => told.push(operationId),
    });
    expect(api.ops.receive.execute).toHaveBeenCalledTimes(1);
    expect(told).toEqual(["receive-op"]);
  });

  it("still receives when the caller's operation callback throws", async () => {
    const { manager } = receiveManager({ execute: "finalizes" });
    const result = await receive(manager, async () => {})({
      tokenString: TOKEN,
      mintUrl: MINT_URL,
      amount: 1,
      onPrepared: () => {
        throw new Error("listener broke");
      },
    });
    expect(result).toMatchObject({ status: "finalized" });
  });

  it("still receives, with no unhandled rejection, when the caller's operation callback is async and rejects", async () => {
    const { manager } = receiveManager({ execute: "finalizes" });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const result = await receive(manager, async () => {})({
      tokenString: TOKEN,
      mintUrl: MINT_URL,
      amount: 1,
      // A plain async function, as a caller may pass one.
      onPrepared: (async () => {
        throw new Error("listener broke");
      }) as unknown as (operationId: string) => void,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    process.off("unhandledRejection", unhandled);
    expect(result).toMatchObject({ status: "finalized" });
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("checks the token offline before it asks the mint for anything", async () => {
    const { api, manager, prepared } = receiveManager();
    const verify = vi.fn().mockResolvedValue(undefined);

    await expect(receive(manager, verify)({ tokenString: TOKEN, mintUrl: MINT_URL, amount: 1 })).resolves.toMatchObject({
      status: "pending",
      operationId: "receive-op",
      pendingReason: "network",
      message: "Waiting for the mint",
    });
    expect(verify).toHaveBeenCalledWith(manager, prepared);
    expect(verify.mock.invocationCallOrder[0]).toBeLessThan(
      api.ops.receive.execute.mock.invocationCallOrder[0],
    );
  });

  it("does not report a receive as pending when the token could not be checked offline", async () => {
    const { manager, prepared } = receiveManager();
    const verificationError = new Error("offline verification rejected");
    const verify = vi.fn().mockRejectedValue(verificationError);

    await expect(receive(manager, verify)({ tokenString: TOKEN, mintUrl: MINT_URL, amount: 1 })).rejects.toBe(verificationError);
    expect(verify).toHaveBeenCalledWith(manager, prepared);
  });

  it("refuses before asking the mint when the phone is already offline", async () => {
    const { api, manager } = receiveManager();
    const verificationError = new Error("offline verification rejected");
    const verify = vi.fn().mockRejectedValue(verificationError);

    await expect(receive(manager, verify, () => true)({ tokenString: TOKEN, mintUrl: MINT_URL, amount: 1 })).rejects.toBe(
      verificationError,
    );
    expect(api.ops.receive.execute).not.toHaveBeenCalled();
  });

  it("fails a receive the mint turned down, instead of leaving it pending", async () => {
    const { api, manager } = receiveManager();
    const refused = new Error("Token already spent");
    api.ops.receive.execute.mockRejectedValue(refused);
    api.ops.receive.get.mockResolvedValue({ id: "receive-op", state: "failed", mintUrl: MINT_URL });

    await expect(receive(manager, async () => {})({ tokenString: TOKEN, mintUrl: MINT_URL, amount: 1 })).rejects.toBe(refused);
  });

  it("reads this receive's own row once, by its history id", async () => {
    const { api, manager, saved } = receiveManager({ execute: "finalizes" });

    const result = await receive(manager, async () => {})({
      tokenString: TOKEN,
      mintUrl: MINT_URL,
      amount: 1,
    });

    expect(JSON.parse((result as { historyEntry: string }).historyEntry)).toEqual(saved);
    expect(api.history.getHistoryEntryById.mock.calls).toEqual([[saved.id]]);
    expect(api.history.getPaginatedHistory).not.toHaveBeenCalled();
  });

  it("projects the row from the finalized operation at once when history has none", async () => {
    const { api, manager, saved } = receiveManager({ execute: "finalizes" });
    api.history.getHistoryEntryById.mockResolvedValue(null);

    const result = await receive(manager, async () => {})({
      tokenString: TOKEN,
      mintUrl: MINT_URL,
      amount: 1,
    });

    expect(JSON.parse((result as { historyEntry: string }).historyEntry)).toMatchObject({
      id: saved.id,
      operationId: saved.operationId,
      source: "operation",
      state: "finalized",
    });
    expect(api.history.getHistoryEntryById).toHaveBeenCalledTimes(1);
  });

  it("projects the same history ID from the finalized operation when lookup is unavailable", async () => {
    const { api, manager, saved } = receiveManager({ execute: "finalizes" });
    api.history.getHistoryEntryById.mockRejectedValue(new Error("history unavailable"));

    const result = await receive(manager, async () => {})({
      tokenString: TOKEN,
      mintUrl: MINT_URL,
      amount: 1,
    });

    expect(result).toMatchObject({ status: "finalized" });
    expect(JSON.parse((result as { historyEntry: string }).historyEntry)).toMatchObject({
      id: saved.id,
      operationId: saved.operationId,
      source: "operation",
      state: "finalized",
    });
    expect(api.history.getPaginatedHistory).not.toHaveBeenCalled();
  });

  it("reads the receive's row again after a transient error instead of projecting it", async () => {
    const { api, manager, saved } = receiveManager({ execute: "finalizes" });
    api.history.getHistoryEntryById.mockRejectedValueOnce(new Error("database is locked"));

    const result = await receive(manager, async () => {})({
      tokenString: TOKEN,
      mintUrl: MINT_URL,
      amount: 1,
    });

    expect(JSON.parse((result as { historyEntry: string }).historyEntry)).toEqual(saved);
    expect(api.history.getHistoryEntryById).toHaveBeenCalledTimes(2);
  });

  it("says so when there is no wallet", async () => {
    const execute = createExecuteReceive({
      getManager: () => null,
      verifyOfflineReceive: async () => {},
      pendingMessage: "",
    });
    await expect(execute({ tokenString: TOKEN, mintUrl: MINT_URL, amount: 1 })).rejects.toThrow("Wallet manager is not available");
  });
});

describe("createExecuteMintQuote", () => {
  const prepared = {
    id: "mint-op",
    quoteId: "quote-1",
    createdAt: 10,
    mintUrl: MINT_URL,
    unit: "sat",
    amount: Amount.from(21),
    request: "lnbc1fixture",
  };

  function quoteManager(row: unknown) {
    const api = {
      history: {
        getPaginatedHistory: vi.fn().mockResolvedValue([]),
        getHistoryEntryById: vi.fn().mockResolvedValue(row),
      },
    };
    return { api, manager: api as unknown as Manager };
  }

  const savedRow = {
    id: "mint:mint-op",
    type: "mint",
    mintUrl: MINT_URL,
    unit: "sat",
    quoteId: "quote-1",
    amount: Amount.from(21),
    state: "UNPAID",
    createdAt: 10,
    updatedAt: 10,
  };

  it("asks for the method it was given and returns the row Coco saved for that operation", async () => {
    const { api, manager } = quoteManager(savedRow);
    const prepareMintQuote = vi.fn().mockResolvedValue(prepared);
    const execute = createExecuteMintQuote({ getManager: () => manager, prepareMintQuote });

    const result = await execute({ mintUrl: MINT_URL, amount: 21, unit: "sat", method: "onchain" });

    expect(prepareMintQuote).toHaveBeenCalledWith(manager, "onchain", MINT_URL, 21, "sat");
    expect(JSON.parse(result.historyEntry)).toMatchObject({ id: "mint:mint-op", quoteId: "quote-1" });
    expect(api.history.getHistoryEntryById.mock.calls).toEqual([["mint:mint-op"]]);
    expect(api.history.getPaginatedHistory).not.toHaveBeenCalled();
  });

  it("falls back at once to an entry under Coco's history id when history has no row", async () => {
    const { api, manager } = quoteManager(null);
    const execute = createExecuteMintQuote({
      getManager: () => manager,
      prepareMintQuote: vi.fn().mockResolvedValue(prepared),
    });

    const result = await execute({ mintUrl: MINT_URL, amount: 21, unit: "sat" });

    expect(JSON.parse(result.historyEntry)).toMatchObject({
      id: "mint:mint-op",
      operationId: "mint-op",
      type: "mint",
      quoteId: "quote-1",
      state: "UNPAID",
      amount: 21,
      paymentRequest: "lnbc1fixture",
    });
    expect(api.history.getHistoryEntryById).toHaveBeenCalledTimes(1);
  });

  // The fallback id flows to scan-history linking and location capture
  // (app/features/send/lib/sovranPaymentConfig.ts), which must match the row
  // Coco commits as `mint:<operationId>` (sql-storage HistoryRepository.ts:92).
  it("reads again after a transient error and returns the row Coco saved", async () => {
    const { api, manager } = quoteManager(savedRow);
    api.history.getHistoryEntryById.mockRejectedValueOnce(new Error("database is locked"));
    const execute = createExecuteMintQuote({
      getManager: () => manager,
      prepareMintQuote: vi.fn().mockResolvedValue(prepared),
    });

    const result = await execute({ mintUrl: MINT_URL, amount: 21, unit: "sat" });

    expect(JSON.parse(result.historyEntry)).toMatchObject({ id: "mint:mint-op", state: "UNPAID" });
    expect(api.history.getHistoryEntryById).toHaveBeenCalledTimes(2);
  });

  it("keeps Coco's history id when every bounded read fails", async () => {
    const { api, manager } = quoteManager(savedRow);
    api.history.getHistoryEntryById.mockRejectedValue(new Error("database is locked"));
    const execute = createExecuteMintQuote({
      getManager: () => manager,
      prepareMintQuote: vi.fn().mockResolvedValue(prepared),
    });

    const result = await execute({ mintUrl: MINT_URL, amount: 21, unit: "sat" });

    expect(JSON.parse(result.historyEntry)).toMatchObject({
      id: "mint:mint-op",
      operationId: "mint-op",
      quoteId: "quote-1",
    });
    expect(api.history.getHistoryEntryById).toHaveBeenCalledTimes(3);
    expect(api.history.getHistoryEntryById.mock.calls.every(([id]) => id === "mint:mint-op")).toBe(true);
  });
});
