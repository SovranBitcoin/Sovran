/**
 * The check of what a prepared send selected applies where the selection
 * becomes a token, to every bearer send that hands notes over as they are,
 * and to none that swaps: a swap makes fresh notes at the mint, and what Coco
 * is asked for such a send must not change.
 */
import { Amount } from "@cashu/cashu-ts";
import type { Manager } from "@cashu/coco-core";
import { describe, expect, it, vi } from "vitest";

import { createDefaultOperations } from "../../src/operations/defaultOperations";

const MINT = "https://mint.example";

function standIn(prepared: Record<string, unknown>, keysetOfSelected = "sat-keyset") {
  const token = {
    mint: MINT,
    unit: "sat",
    proofs: [{ id: "009a1f293253e41e", amount: Amount.from(100), C: `02${"11".repeat(32)}`, secret: "fresh" }],
  };
  const calls = {
    prepare: vi.fn(async (request: unknown): Promise<Record<string, unknown>> => {
      if ((request as { forceSwap?: boolean }).forceSwap) throw new Error("mint said no");
      return {
        id: "send-op",
        mintUrl: MINT,
        unit: "sat",
        inputProofSecrets: ["held"],
        ...prepared,
      };
    }),
    execute: vi.fn(async (..._args: unknown[]) => ({
      operation: { id: "send-op", createdAt: 1, mintUrl: MINT, amount: 100, unit: "sat" },
      token,
    })),
    cancel: vi.fn(async (_id: string) => undefined),
    readSelection: vi.fn(async () => [
      { id: keysetOfSelected, amount: Amount.from(100), unit: "sat", secret: "held" },
    ]),
    readKeysets: vi.fn(async () => [{ id: "sat-keyset", unit: "sat", feePpk: 0 }]),
  };
  const manager = {
    proofRepository: { getProofsBySecrets: calls.readSelection },
    mintService: { keysetRepo: { getKeysetsByMintUrl: calls.readKeysets } },
    history: { getHistoryEntryById: vi.fn(async () => ({ id: "send:send-op", type: "send", operationId: "send-op" })) },
    ops: { send: { prepare: calls.prepare, execute: calls.execute, cancel: calls.cancel } },
  } as unknown as Manager;
  return { calls, operations: createDefaultOperations({ getManager: () => manager }) };
}

const REQUEST = { mintUrl: MINT, amount: 100, unit: "sat", memo: "thanks" };

describe("an ordinary send that swaps", () => {
  it("is asked of Coco exactly as before, and its selection is not read", async () => {
    const { calls, operations } = standIn({ needsSwap: true });

    await operations.executeSend!(REQUEST);

    expect(calls.prepare.mock.calls).toEqual([[{ mintUrl: MINT, amount: 100, unit: "sat" }]]);
    expect(calls.execute.mock.calls).toEqual([["send-op", { memo: "thanks" }]]);
    expect(calls.readSelection).not.toHaveBeenCalled();
    expect(calls.cancel).not.toHaveBeenCalled();
  });

  it("is still sent when the notes it swaps away are of a keyset the wallet has no record of", async () => {
    const { calls, operations } = standIn({ needsSwap: true }, "unknown-keyset");

    await operations.executeSend!(REQUEST);

    expect(calls.execute).toHaveBeenCalledTimes(1);
  });
});

describe.each(["executeSend", "executeOfflineSend"] as const)(
  "%s, handing notes over as they are",
  (send) => {
    it("makes the token when the selected notes pass the rule, with the same calls as before", async () => {
      const { calls, operations } = standIn({ needsSwap: false });

      await operations[send]!(REQUEST);

      expect(calls.execute.mock.calls).toEqual([["send-op", { memo: "thanks" }]]);
      expect(calls.cancel).not.toHaveBeenCalled();
    });

    it("cancels a send whose selected note is of a keyset the wallet has no record of", async () => {
      const { calls, operations } = standIn({ needsSwap: false }, "unknown-keyset");

      const sent = operations[send]!(REQUEST);

      if (send === "executeOfflineSend") {
        await expect(sent).rejects.toMatchObject({
          name: "OfflineSendError",
          reason: "no_exact_match",
        });
        expect(calls.execute).not.toHaveBeenCalled();
      } else {
        await expect(sent).rejects.toThrow("mint said no");
      }
      expect(calls.cancel.mock.calls[0]).toEqual(["send-op"]);
    });
  },
);

describe("a send that may ask the mint, when the selected notes may not leave as they are", () => {
  const nfc = { mintUrl: MINT, amount: 100, unit: "sat" };
  it.each([
    ["executeSend", REQUEST],
    ["executeNfcSend", nfc],
  ] as const)("%s swaps them for fresh ones, once the first send is cancelled", async (send, request) => {
    const { calls, operations } = standIn({ needsSwap: false }, "unknown-keyset");
    calls.prepare.mockImplementation(async (asked) => {
      const swap = (asked as { forceSwap?: boolean }).forceSwap === true;
      if (swap) expect(calls.cancel.mock.calls).toEqual([["first"]]);
      return {
        id: swap ? "swap" : "first",
        mintUrl: MINT,
        unit: "sat",
        inputProofSecrets: ["held"],
        needsSwap: swap,
      };
    });

    await operations[send]!(request);

    const asked = { mintUrl: MINT, amount: 100, unit: "sat" };
    expect(calls.prepare.mock.calls).toEqual([[asked], [{ ...asked, forceSwap: true }]]);
    expect(calls.execute.mock.calls.map(([id]) => id)).toEqual(["swap"]);
    expect(calls.cancel).toHaveBeenCalledTimes(1);
  });

  it("is held, and nothing else is prepared, when the first send cannot be cancelled", async () => {
    const { calls, operations } = standIn({ needsSwap: false }, "unknown-keyset");
    calls.cancel.mockRejectedValue(new Error("database is locked"));

    await expect(operations.executeNfcSend!(nfc)).rejects.toMatchObject({ operationId: "send-op" });
    expect(calls.prepare).toHaveBeenCalledTimes(1);
    expect(calls.execute).not.toHaveBeenCalled();
  });
});
