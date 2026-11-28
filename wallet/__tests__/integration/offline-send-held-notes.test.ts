/**
 * The offline send as the app runs it: the installed Coco manager, the real
 * wallet-context tracker reading its notes, and the real confirm effect fed
 * from what the tracker published. No note list is written by hand here; a
 * test that supplies its own cannot see the tracker reading nothing.
 *
 * `fetch` always fails and the stored mint data is stale, so anything that
 * needs the mint fails.
 */
import type { CoreProof, Manager } from "@cashu/coco-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAmountActionManager } from "../../src/amount-actions/createManager";
import {
  createWalletContextTracker,
  type WalletContextTracker,
} from "../../src/core/walletContextTracker";
import { heldNotes } from "../../src/heldNotes";
import { runConfirmSendEffect } from "../../src/machine/effects";
import { createDefaultOperations } from "../../src/operations/defaultOperations";
import {
  SEEDED_MINT_URL as MINT_URL,
  seedCoco,
  staleSec,
} from "./helpers/seededCoco";

/** Resolves when the tracker next publishes a snapshot. */
function published(tracker: WalletContextTracker): Promise<void> {
  return new Promise((resolve) => {
    const off = tracker.subscribe(() => {
      off();
      resolve();
    });
  });
}

async function fundedWallet(amounts: number[]) {
  const { manager } = await seedCoco({
    mintUpdatedAtSec: staleSec(),
    keysets: { sat: { unit: "sat" } },
    proofs: amounts.map((amount) => ({ amount })),
  });
  const tracker = createWalletContextTracker(manager);
  await published(tracker);
  return { manager, tracker };
}

/** Confirm a send offline, with the notes the tracker holds at this moment. */
function confirmOffline(
  manager: Manager,
  tracker: WalletContextTracker,
  amount: number,
) {
  return runConfirmSendEffect({
    data: { mintUrl: MINT_URL, amount },
    operations: createDefaultOperations({
      getManager: () => manager,
      getProofAmounts: () => tracker.getContext().proofAmounts,
    }) as Parameters<typeof runConfirmSendEffect>[0]["operations"],
    context: { unit: "sat", offline: true },
    proofAmounts: tracker.getContext().proofAmounts[MINT_URL] ?? [],
    getOffline: () => true,
    getLocale: () => "en",
    isStale: () => false,
  });
}

function sentSecrets(
  result: Awaited<ReturnType<typeof confirmOffline>>,
): string[] | null {
  if (!result.isOk() || result.value.kind !== "completed") return null;
  const entry = JSON.parse(result.value.data.historyEntry) as {
    token: { proofs: { secret: string }[] };
  };
  return entry.token.proofs.map((proof) => proof.secret).sort();
}

describe("offline send from the notes the tracker reads", () => {
  const fetchSpy = vi.fn(async () => {
    throw new TypeError("Network request failed");
  });

  beforeEach(() => {
    fetchSpy.mockClear();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("publishes the notes a funded wallet holds", async () => {
    const { manager, tracker } = await fundedWallet([4, 2]);
    try {
      const context = tracker.getContext();
      expect(context.mintBalances[MINT_URL]).toBe(6);
      expect(context.proofAmounts[MINT_URL]).toEqual([2, 4]);
      expect(context.notesUnavailable).toEqual([]);
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });

  it("sends 4 of a 4 and a 2 as the 4-sat note, asking the mint nothing", async () => {
    const { manager, tracker } = await fundedWallet([4, 2]);
    try {
      const result = await confirmOffline(manager, tracker, 4);

      expect(result.isOk() && result.value).toMatchObject({
        kind: "completed",
        path: "localFirst",
      });
      expect(sentSecrets(result)).toEqual(["p-0-4"]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });

  it("offers only what a prepared send has not reserved, as Coco's own selection does", async () => {
    const { manager, tracker } = await fundedWallet([4, 2]);
    // What Coco's selection is handed: the read `selectAndReserve` starts from.
    const repository = (
      manager as unknown as {
        proofRepository: {
          getAvailableProofs(
            mintUrl: string,
            filter?: { unit?: string },
          ): Promise<CoreProof[]>;
        };
      }
    ).proofRepository;
    const selectionInput = async () =>
      (await repository.getAvailableProofs(MINT_URL, { unit: "sat" }))
        .map((proof) => Number(proof.amount.toString()))
        .sort((a, b) => a - b);
    try {
      const reserved = published(tracker);
      await manager.ops.send.prepare({
        mintUrl: MINT_URL,
        amount: 4,
        unit: "sat",
        offline: true,
      });
      await reserved;

      // The 4 is still `ready` in the repository, and reserved: not on offer.
      expect(tracker.getContext().proofAmounts[MINT_URL]).toEqual([2]);
      expect(tracker.getContext().proofAmounts[MINT_URL]).toEqual(
        await selectionInput(),
      );

      // Coco agrees: the 4 cannot be sent again, the 2 can.
      const four = await confirmOffline(manager, tracker, 4);
      expect(sentSecrets(four)).toBeNull();
      const two = await confirmOffline(manager, tracker, 2);
      expect(sentSecrets(two)).toEqual(["p-1-2"]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });

  it("gives the amount screen an exact amount and suggestions for a funded wallet", async () => {
    const { manager, tracker } = await fundedWallet([64, 32, 4]);
    try {
      const amounts = createAmountActionManager({
        getMintUrl: () => MINT_URL,
        getProofAmounts: () =>
          tracker.getContext().proofAmounts[MINT_URL] ?? [],
        getBtcPrice: () => 100_000,
        offlineOptimization: true,
        unit: "sat",
        fiatCurrency: "USD",
        fiatSymbol: "$",
      });
      amounts.setInput("36");
      const entry = amounts.inspect();

      expect(entry.canSendOffline).toBe(true);
      expect(entry.suggestions.length).toBeGreaterThan(0);
      expect(
        entry.suggestions.find((suggestion) => suggestion.sendAll)?.amount
          .value,
      ).toBe(100);
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });

  it("keeps a payment's own unit's notes when the active unit changes", async () => {
    const { manager } = await seedCoco({
      mintUpdatedAtSec: staleSec(),
      keysets: { sat: { unit: "sat" }, cents: { unit: "usd" } },
      proofs: [{ amount: 4 }, { amount: 2 }, { amount: 8, keyset: "cents" }],
    });
    let active = "sat";
    const tracker = createWalletContextTracker(manager, {
      getActiveUnit: () => active,
    });
    await published(tracker);
    try {
      active = "usd";
      // The active view is now the cents.
      expect(tracker.getContext().proofAmounts[MINT_URL]).toEqual([8]);
      // A payment in sats still reads the sats.
      expect(heldNotes(tracker.getContext(), MINT_URL, "sat")).toEqual([2, 4]);
      expect(heldNotes(tracker.getContext(), MINT_URL, "usd")).toEqual([8]);
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });
});
