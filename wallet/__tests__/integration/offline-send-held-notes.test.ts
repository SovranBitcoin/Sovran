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
import { createColada } from "../../src/core/createColada";
import {
  createWalletContextTracker,
  type WalletContextTracker,
} from "../../src/core/walletContextTracker";
import { heldNotes } from "../../src/heldNotes";
import { composeSatoshis } from "../../src/offline";
import { runConfirmSendEffect } from "../../src/machine/effects";
import { createDefaultOperations } from "../../src/operations/defaultOperations";
import {
  freshSec,
  reservedCount,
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

/**
 * The screen's notes can be behind Coco's: a note is reserved or spent between
 * the amount being typed and Send being pressed. Coco then refuses the local
 * send, and nothing is reserved by the refusal. The person is told the amount
 * is the problem, with the amounts that can be sent now, whichever way Coco
 * worded its refusal and whatever the online fallback then ran into.
 */
describe("a local send Coco refuses because the screen's notes were stale", () => {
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

  type Operations = Parameters<typeof runConfirmSendEffect>[0]["operations"];

  /** A wallet whose `reserve` note is taken after the screen read its notes. */
  async function staleScreen(amounts: number[], reserve: number) {
    const { manager, tracker } = await fundedWallet(amounts);
    const screenNotes = [...(tracker.getContext().proofAmounts[MINT_URL] ?? [])];
    await manager.ops.send.prepare({
      mintUrl: MINT_URL,
      amount: reserve,
      unit: "sat",
      offline: true,
    });
    const operations = createDefaultOperations({
      getManager: () => manager,
    }) as Operations;
    const confirm = (amount: number, offline: boolean, ops: Operations = operations) =>
      runConfirmSendEffect({
        data: { mintUrl: MINT_URL, amount },
        operations: ops,
        context: { unit: "sat", offline },
        proofAmounts: screenNotes,
        getOffline: () => offline,
        getLocale: () => "en",
        isStale: () => false,
      });
    return { manager, tracker, operations, confirm };
  }

  it("offline, with fewer notes than the screen held, offers what can be sent now", async () => {
    // The screen holds [2, 4]; the 4 is reserved, so Coco holds 2 and stops at
    // "Not enough proofs" before its offline selection is reached.
    const { manager, tracker, confirm } = await staleScreen([4, 2], 4);
    try {
      const result = await confirm(4, true);

      expect(result.isOk() && result.value).toMatchObject({
        kind: "chooseProofs",
        data: {
          amount: 4,
          proofAmounts: [2],
          suggestions: { roundDown: { amount: 2 }, roundUp: null },
        },
      });
      // Only the earlier prepared send holds a note.
      expect(await reservedCount(manager)).toBe(1);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });

  it("offline, with no notes left, says the amount cannot be sent offline", async () => {
    const { manager, tracker, confirm } = await staleScreen([4], 4);
    try {
      const result = await confirm(4, true);

      expect(result.isErr() && result.error.data).toMatchObject({
        code: "SEND_FAILED",
        message: expect.stringContaining("don't add up to this amount"),
        data: {
          offlineSendRefusal: "no_exact_match",
          title: "Can't send this amount offline",
        },
      });
      expect(await reservedCount(manager)).toBe(1);
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });

  it("online with the mint unreachable, offers what can be sent now, not only \"Mint unreachable\"", async () => {
    // The screen holds [2, 4, 8] and calls 6 exact; the 2 is reserved, so Coco
    // holds [4, 8] and refuses with no_exact_match. The ordinary send that
    // follows cannot reach the mint.
    const { manager, tracker, confirm } = await staleScreen([8, 4, 2], 2);
    try {
      const result = await confirm(6, false);

      expect(fetchSpy).toHaveBeenCalled();
      expect(result.isOk() && result.value).toMatchObject({
        kind: "chooseProofs",
        data: {
          amount: 6,
          proofAmounts: [4, 8],
          suggestions: { roundDown: { amount: 4 }, roundUp: { amount: 8 } },
        },
        context: { mintUnreachableConfirmed: true },
      });
      expect(await reservedCount(manager)).toBe(1);
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });

  it("keeps the refusal as the message when the fallback is unreachable and no fresh notes can be read", async () => {
    const { manager, tracker, operations, confirm } = await staleScreen([8, 4, 2], 2);
    try {
      // A host that provides no fresh note read.
      const result = await confirm(6, false, {
        executeSend: operations.executeSend,
        executeOfflineSend: operations.executeOfflineSend,
      });

      expect(result.isErr() && result.error.data).toMatchObject({
        code: "SEND_FAILED",
        message: expect.stringContaining("don't add up to this amount"),
        data: {
          mintUnreachable: true,
          offlineSendRefusal: "no_exact_match",
          title: "Can't send this amount offline",
        },
      });
      expect(await reservedCount(manager)).toBe(1);
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });

  it("reads the notes Coco's selection would be handed", async () => {
    const { manager, tracker, operations } = await staleScreen([8, 4, 2], 2);
    try {
      expect(
        await operations.readHeldNotes!({ mintUrl: MINT_URL, unit: "sat" }),
      ).toEqual([4, 8]);
      expect(
        await operations.readHeldNotes!({ mintUrl: MINT_URL, unit: "usd" }),
      ).toEqual([]);
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });

  it("reloads the published note view when a send asks for the notes again", async () => {
    const { manager } = await seedCoco({
      mintUpdatedAtSec: staleSec(),
      keysets: { sat: { unit: "sat" } },
      proofs: [{ amount: 4 }, { amount: 2 }],
    });
    const instance = createColada({ manager });
    await published(instance.tracker);
    const refresh = vi.spyOn(instance.tracker, "refresh");
    try {
      expect(
        await instance.operations.readHeldNotes!({ mintUrl: MINT_URL, unit: "sat" }),
      ).toEqual([2, 4]);
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      instance.dispose();
      await manager.dispose();
    }
  });
});

/**
 * A 1-sat note of a keyset charging 100 ppk costs 1 sat to redeem. Coco will
 * send it offline; the recipient's wallet rejects it. The wallet does not
 * offer that amount, or send it locally.
 */
describe("a note the redemption fee would consume", () => {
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

  async function feeWallet(proofs: { amount: number; keyset?: string }[]) {
    const { manager } = await seedCoco({
      mintUpdatedAtSec: staleSec(),
      keysets: {
        paid: { unit: "sat", feePpk: 100 },
        free: { unit: "sat" },
      },
      proofs,
    });
    const tracker = createWalletContextTracker(manager);
    await published(tracker);
    const notes = () => heldNotes(tracker.getContext(), MINT_URL, "sat");
    const confirm = (amount: number) =>
      runConfirmSendEffect({
        data: { mintUrl: MINT_URL, amount },
        operations: createDefaultOperations({
          getManager: () => manager,
        }) as Parameters<typeof runConfirmSendEffect>[0]["operations"],
        context: { unit: "sat", offline: true },
        proofAmounts: notes(),
        getOffline: () => true,
        getLocale: () => "en",
        isStale: () => false,
      });
    const screen = (input: string) => {
      const amounts = createAmountActionManager({
        getMintUrl: () => MINT_URL,
        getProofAmounts: notes,
        getBtcPrice: () => 100_000,
        offlineOptimization: true,
        unit: "sat",
      });
      amounts.setInput(input);
      return amounts.inspect();
    };
    return { manager, tracker, notes, confirm, screen };
  }

  it("is not called sendable on the amount screen, and is not sent locally", async () => {
    const { manager, tracker, notes, confirm, screen } = await feeWallet([
      { amount: 1 },
    ]);
    try {
      expect([...notes()]).toEqual([1]);
      expect(notes().feesPpk).toEqual([100]);
      expect(screen("1").canSendOffline).toBe(false);

      const result = await confirm(1);
      expect(result.isErr() && result.error.data).toMatchObject({
        code: "SEND_FAILED",
      });
      expect(await reservedCount(manager)).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });

  it("is still sent as part of an amount the fee leaves something of", async () => {
    const { manager, tracker, confirm, screen } = await feeWallet([
      { amount: 1 },
      { amount: 4, keyset: "free" },
    ]);
    try {
      expect(screen("1").canSendOffline).toBe(false);
      expect(screen("5").canSendOffline).toBe(true);

      const one = await confirm(1);
      expect(one.isOk() && one.value).toMatchObject({
        kind: "chooseProofs",
        data: { suggestions: { roundDown: null, roundUp: { amount: 4 } } },
      });
      const five = await confirm(5);
      expect(sentSecrets(five)).toEqual(["p-0-1", "p-1-4"]);
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });

  it("differs from Coco only there: Coco itself would send the lone note", async () => {
    const { manager, tracker } = await feeWallet([{ amount: 1 }]);
    try {
      const prepared = await manager.ops.send.prepare({
        mintUrl: MINT_URL,
        amount: 1,
        unit: "sat",
        offline: true,
      });
      expect(prepared.state).toBe("prepared");
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });
});

/**
 * The amount screen approves an amount from a snapshot of the notes; Coco
 * selects, at Send, from what is free at that moment, by face value only. In
 * between another send can take the note the snapshot counted on. What Coco
 * then selects is checked by the screen's own rule before any token exists.
 */
describe("a local send whose notes changed between the amount screen and Send", () => {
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

  it("makes no token when a competing send left only a note the fee would consume", async () => {
    const { manager } = await seedCoco({
      mintUpdatedAtSec: staleSec(),
      keysets: { free: { unit: "sat" }, paid: { unit: "sat", feePpk: 100 } },
      proofs: [{ amount: 1 }, { amount: 1, keyset: "paid" }],
    });
    const tracker = createWalletContextTracker(manager);
    await published(tracker);
    try {
      // The screen's snapshot: two 1-sat notes, and 1 sat is the free one.
      const screenNotes = heldNotes(tracker.getContext(), MINT_URL, "sat");
      expect(composeSatoshis(screenNotes, 1).exactMatch).toBe(true);

      // Another send takes the free note.
      const other = await manager.ops.send.prepare({
        mintUrl: MINT_URL,
        amount: 1,
        unit: "sat",
        offline: true,
      });
      expect(other.inputProofSecrets).toEqual(["p-0-1"]);

      const operations = createDefaultOperations({
        getManager: () => manager,
      }) as Parameters<typeof runConfirmSendEffect>[0]["operations"];
      const result = await runConfirmSendEffect({
        data: { mintUrl: MINT_URL, amount: 1 },
        operations,
        context: { unit: "sat", offline: true },
        proofAmounts: screenNotes,
        getOffline: () => true,
        getLocale: () => "en",
        isStale: () => false,
      });

      // Coco selected the 100 ppk note: 1 sat that costs 1 sat to redeem.
      expect(sentSecrets(result)).toBeNull();
      expect(result.isErr() && result.error.data).toMatchObject({
        code: "SEND_FAILED",
        data: {
          offlineSendRefusal: "no_exact_match",
          title: "Can't send this amount offline",
        },
      });
      // The note is released: only the other send holds one, and no send of
      // this wallet is left prepared or pending besides it.
      expect(await reservedCount(manager)).toBe(1);
      expect(await operations.readHeldNotes!({ mintUrl: MINT_URL, unit: "sat" })).toEqual([1]);
      expect((await manager.ops.send.listPrepared()).map((op) => op.id)).toEqual([other.id]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });

  it.each([
    ["has expired", { unit: "sat", finalExpiry: 1_000 } as const],
    ["is not stored", { unit: "sat", stored: false } as const],
  ])("makes no token from a note whose keyset %s, and does not offer it", async (_name, keyset) => {
    const { manager } = await seedCoco({
      mintUpdatedAtSec: staleSec(),
      keysets: { sound: { unit: "sat" }, other: keyset },
      proofs: [{ amount: 2 }, { amount: 4, keyset: "other" }],
    });
    const tracker = createWalletContextTracker(manager);
    await published(tracker);
    try {
      // The amount screen offers the sound note and nothing that needs the other.
      const notes = heldNotes(tracker.getContext(), MINT_URL, "sat");
      expect([...notes]).toEqual([2, 4]);
      expect(notes.withheld).toEqual([false, true]);
      expect(composeSatoshis(notes, 2).exactMatch).toBe(true);
      expect(composeSatoshis(notes, 4).exactMatch).toBe(false);
      expect(composeSatoshis(notes, 6).exactMatch).toBe(false);

      // A screen that did not know (a plain list) lets 4 through to Coco,
      // which selects the note. It is stopped before a token exists.
      const operations = createDefaultOperations({
        getManager: () => manager,
      }) as Parameters<typeof runConfirmSendEffect>[0]["operations"];
      const result = await runConfirmSendEffect({
        data: { mintUrl: MINT_URL, amount: 4 },
        operations,
        context: { unit: "sat", offline: true },
        proofAmounts: [2, 4],
        getOffline: () => true,
        getLocale: () => "en",
        isStale: () => false,
      });

      expect(sentSecrets(result)).toBeNull();
      expect(result.isOk() && result.value).toMatchObject({
        kind: "chooseProofs",
        data: { amount: 4, suggestions: { roundDown: { amount: 2 }, roundUp: null } },
      });
      expect(await reservedCount(manager)).toBe(0);
      expect(await manager.ops.send.listPrepared()).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });

  /** A free 1-sat note and one at 100 ppk, with another send holding the free one. */
  async function freeNoteTaken(mintUpdatedAtSec: number) {
    const { manager } = await seedCoco({
      mintUpdatedAtSec,
      keysets: { free: { unit: "sat" }, paid: { unit: "sat", feePpk: 100 } },
      proofs: [{ amount: 1 }, { amount: 1, keyset: "paid" }],
    });
    const tracker = createWalletContextTracker(manager);
    await published(tracker);
    const screenNotes = heldNotes(tracker.getContext(), MINT_URL, "sat");
    const other = await manager.ops.send.prepare({
      mintUrl: MINT_URL,
      amount: 1,
      unit: "sat",
      offline: true,
    });
    const operations = createDefaultOperations({
      getManager: () => manager,
    }) as Parameters<typeof runConfirmSendEffect>[0]["operations"];
    const confirm = (offline: boolean) =>
      runConfirmSendEffect({
        data: { mintUrl: MINT_URL, amount: 1 },
        operations,
        context: { unit: "sat", offline },
        proofAmounts: screenNotes,
        getOffline: () => offline,
        getLocale: () => "en",
        isStale: () => false,
      });
    return { manager, tracker, other, operations, confirm };
  }

  it("makes no token by the online fallback either, when the mint can be asked", async () => {
    // Fresh stored mint data: the ordinary send prepares without a request,
    // and Coco's online selection also finds the 100 ppk note an exact match.
    const { manager, tracker, other, operations, confirm } = await freeNoteTaken(freshSec());
    const executed = vi.spyOn(manager.ops.send, "execute");
    try {
      const result = await confirm(false);

      // Neither the local send nor the fallback made a token of that note.
      expect(sentSecrets(result)).toBeNull();
      expect(executed).not.toHaveBeenCalled();
      // The swap that was tried instead cannot cover its fee from 1 sat. The
      // person is not told to try again once the mint can be reached: it was.
      expect(result.isErr() && result.error.data).toMatchObject({
        code: "SEND_FAILED",
        message: expect.stringMatching(/./),
      });
      expect(result.isErr() && result.error.data.data?.offlineSendRefusal).toBeUndefined();
      expect(await reservedCount(manager)).toBe(1);
      expect((await manager.ops.send.listPrepared()).map((op) => op.id)).toEqual([other.id]);
      expect(await operations.readHeldNotes!({ mintUrl: MINT_URL, unit: "sat" })).toEqual([1]);
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });

  it.each([
    // One 2, so that Coco's randomized online selection must take the 4.
    ["online, beside one sound 2", false, [2]],
    ["offline, beside two sound 2s", true, [2, 2]],
  ] as const)("%s: an expired 4 is not sent, and the 2 is offered", async (_name, offline, sound) => {
    const { manager } = await seedCoco({
      mintUpdatedAtSec: freshSec(),
      keysets: { sound: { unit: "sat" }, expired: { unit: "sat", finalExpiry: 1_000 } },
      proofs: [{ amount: 4, keyset: "expired" }, ...sound.map((amount) => ({ amount }))],
    });
    const tracker = createWalletContextTracker(manager);
    await published(tracker);
    const asked = vi.spyOn(manager.ops.send, "prepare");
    try {
      const screenNotes = heldNotes(tracker.getContext(), MINT_URL, "sat");
      // Coco would take the expired 4, so 4 is not called exact.
      expect(composeSatoshis(screenNotes, 4)).toMatchObject({
        exactMatch: false,
        nearestLower: 2,
      });
      const result = await runConfirmSendEffect({
        data: { mintUrl: MINT_URL, amount: 4 },
        operations: createDefaultOperations({
          getManager: () => manager,
        }) as Parameters<typeof runConfirmSendEffect>[0]["operations"],
        context: { unit: "sat", offline },
        proofAmounts: screenNotes,
        getOffline: () => offline,
        getLocale: () => "en",
        isStale: () => false,
      });

      // Online the swap is asked of the mint (unreachable here); either way
      // no token of the expired note exists and the 2 is offered.
      expect(sentSecrets(result)).toBeNull();
      expect(result.isOk() && result.value).toMatchObject({
        kind: "chooseProofs",
        data: { amount: 4, suggestions: { roundDown: { amount: 2 } } },
      });
      expect(asked.mock.calls.some(([input]) => input.forceSwap === true)).toBe(!offline);
      // A swap whose answer never came is Coco's to recover, as for any send.
      if (offline) expect(await reservedCount(manager)).toBe(0);
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });

  it("says the ecash is held, and by which send, when the refused send cannot be cancelled", async () => {
    const { manager, tracker, other, operations, confirm } = await freeNoteTaken(staleSec());
    const cancel = manager.ops.send.cancel.bind(manager.ops.send);
    vi.spyOn(manager.ops.send, "cancel").mockRejectedValueOnce(new Error("database is locked"));
    try {
      const result = await confirm(true);

      expect(sentSecrets(result)).toBeNull();
      const stuck = (await manager.ops.send.listPrepared()).find((op) => op.id !== other.id);
      expect(stuck).toBeDefined();
      expect(result.isErr() && result.error.data).toMatchObject({
        code: "SEND_FAILED",
        message:
          "This amount could not be sent. Your ecash is held until you cancel the pending send in History.",
        data: {
          authored: true,
          heldOperationId: stuck!.id,
          title: "Can't send this amount",
        },
      });
      // Both notes are held: one by the other send, one by the stuck one.
      expect(await operations.readHeldNotes!({ mintUrl: MINT_URL, unit: "sat" })).toEqual([]);

      // Cancelling that send, as History offers, releases its note.
      await cancel(stuck!.id);
      expect(await operations.readHeldNotes!({ mintUrl: MINT_URL, unit: "sat" })).toEqual([1]);
      expect((await manager.ops.send.listPrepared()).map((op) => op.id)).toEqual([other.id]);
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });
});
