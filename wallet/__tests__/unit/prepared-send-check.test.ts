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
    proofs: [{ id: "sat-keyset", amount: Amount.from(100), C: "02ab", secret: "fresh" }],
  };
  const calls = {
    prepare: vi.fn(async (_request: unknown) => ({
      id: "send-op",
      mintUrl: MINT,
      unit: "sat",
      inputProofSecrets: ["held"],
      ...prepared,
    })),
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
    history: { getHistoryEntryById: vi.fn(async () => null) },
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

    it("cancels and declines when a selected note is of a keyset the wallet has no record of", async () => {
      const { calls, operations } = standIn({ needsSwap: false }, "unknown-keyset");

      await expect(operations[send]!(REQUEST)).rejects.toMatchObject({
        name: "OfflineSendError",
        reason: "no_exact_match",
      });
      expect(calls.execute).not.toHaveBeenCalled();
      expect(calls.cancel.mock.calls).toEqual([["send-op"]]);
    });
  },
);
