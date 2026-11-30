/**
 * The wallet reads two things Coco keeps `private`: a mint's stored keysets
 * and the notes a send can use. This runs both reads against the INSTALLED
 * manager, so a Coco upgrade that renames or drops either fails here, by name,
 * instead of the wallet quietly reading "no notes" (which is how offline sends
 * stopped working once already).
 */
import type { Manager } from "@cashu/coco-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CocoInternalsError,
  getAvailableProofs,
  getMintKeysets,
  getProofsBySecrets,
} from "../../src/core/cocoInternals";
import { preparedSendIsSendable } from "../../src/heldNotes";
import { createDefaultOperations } from "../../src/operations/defaultOperations";
import {
  createWalletContextTracker,
  type WalletContextTracker,
} from "../../src/core/walletContextTracker";
import { setLogger } from "../../src/logger";
import { SEEDED_MINT_URL as MINT_URL, seedCoco, staleSec } from "./helpers/seededCoco";

function published(tracker: WalletContextTracker): Promise<void> {
  return new Promise((resolve) => {
    const off = tracker.subscribe(() => {
      off();
      resolve();
    });
  });
}

const seeded = () =>
  seedCoco({
    mintUpdatedAtSec: staleSec(),
    keysets: { sat: { unit: "sat" }, cents: { unit: "usd" } },
    proofs: [{ amount: 4 }, { amount: 2 }, { amount: 8, keyset: "cents" }],
  });

describe("Coco internals the wallet reads", () => {
  afterEach(() => {
    setLogger(null);
  });

  it("reads the installed manager's available notes, by unit", async () => {
    const { manager } = await seeded();
    try {
      const amounts = async (filter?: { unit: string }) =>
        (await getAvailableProofs(manager, MINT_URL, filter))
          .map((proof) => Number(proof.amount.toString()))
          .sort((a, b) => a - b);

      expect(await amounts()).toEqual([2, 4, 8]);
      expect(await amounts({ unit: "sat" })).toEqual([2, 4]);
      expect(await amounts({ unit: "usd" })).toEqual([8]);
    } finally {
      await manager.dispose();
    }
  });

  it("reads the installed manager's stored keysets", async () => {
    const { manager, keysetIds } = await seeded();
    try {
      const keysets = await getMintKeysets(manager, MINT_URL);
      expect(keysets.map((keyset) => keyset.id).sort()).toEqual(
        Object.values(keysetIds).sort(),
      );
    } finally {
      await manager.dispose();
    }
  });

  it("offers payment methods only for units backed by the mint's stored keys", async () => {
    const { manager } = await seedCoco({
      mintUpdatedAtSec: staleSec(),
      keysets: { bitcoin: { unit: "sat" } },
      proofs: [],
    });
    const mints = await manager.mint.getAllTrustedMints();
    const advertised = {
      methods: ["sat", "usd"].map((unit) => ({
        method: "bolt11", unit, method_name: null, min_amount: null, max_amount: null,
      })),
      disabled: false,
    };
    vi.spyOn(manager.mint, "getAllTrustedMints").mockResolvedValue(
      mints.map((mint) => ({
        ...mint,
        mintInfo: { ...mint.mintInfo, nuts: { "4": advertised, "5": advertised } },
      })),
    );
    let unit = "usd";
    const tracker = createWalletContextTracker(manager, { getActiveUnit: () => unit });
    try {
      await published(tracker);
      const capability = () => tracker.getContext().mintMethodCapabilities?.[MINT_URL];
      expect(capability()).toMatchObject({
        mint: { bolt11: { supported: false } },
        melt: { bolt11: { supported: false } },
      });
      unit = "sat";
      expect(capability()).toMatchObject({
        mint: { bolt11: { supported: true } },
        melt: { bolt11: { supported: true } },
      });
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });

  it("a prepared offline send says which proofs it selected, and they can be read back", async () => {
    // The check made before a token exists (`preparedSendIsSendable`) depends
    // on both. An operation that stopped listing its inputs would go unchecked.
    const { manager } = await seeded();
    try {
      const prepared = await manager.ops.send.prepare({
        mintUrl: MINT_URL,
        amount: 4,
        unit: "sat",
        offline: true,
      });

      expect(prepared.inputProofSecrets).toEqual(["p-0-4"]);
      expect(prepared).toMatchObject({ mintUrl: MINT_URL, unit: "sat" });
      const selected = await getProofsBySecrets(manager, MINT_URL, prepared.inputProofSecrets);
      expect(selected.map((proof) => Number(proof.amount.toString()))).toEqual([4]);
      expect(await preparedSendIsSendable(manager, prepared)).toBe(true);
      // Whether it swaps is said too: only a send that does not is checked.
      expect(prepared.needsSwap).toBe(false);
      // A selection that is not listed cannot be checked, so it does not pass.
      expect(
        await preparedSendIsSendable(manager, { ...prepared, inputProofSecrets: undefined }),
      ).toBe(false);
      await expect(getProofsBySecrets({} as Manager, MINT_URL, [])).rejects.toThrow(
        "proofRepository.getProofsBySecrets",
      );
    } finally {
      await manager.dispose();
    }
  });

  it("a prepared send that does not list its selection is cancelled, not sent unchecked", async () => {
    const { manager } = await seeded();
    const error = vi.fn();
    setLogger({ debug() {}, info() {}, warn() {}, error });
    // As if an upgrade dropped the field.
    const prepare = manager.ops.send.prepare.bind(manager.ops.send);
    vi.spyOn(manager.ops.send, "prepare").mockImplementation(async (request) => {
      const { inputProofSecrets: _dropped, ...unlisted } = await prepare(request);
      return unlisted as Awaited<ReturnType<typeof prepare>>;
    });
    try {
      const operations = createDefaultOperations({ getManager: () => manager });

      await expect(
        operations.executeOfflineSend!({ mintUrl: MINT_URL, amount: 4, unit: "sat" }),
      ).rejects.toMatchObject({ name: "OfflineSendError", reason: "no_exact_match" });
      // Nothing left the wallet, and nothing is held for it.
      expect(await manager.ops.send.listPrepared()).toEqual([]);
      expect(
        (await getAvailableProofs(manager, MINT_URL, { unit: "sat" })).length,
      ).toBe(2);
    } finally {
      await manager.dispose();
    }
  });

  it("names the missing internal when Coco no longer has it", async () => {
    const stripped = {} as Manager;

    await expect(getAvailableProofs(stripped, MINT_URL)).rejects.toThrow(
      CocoInternalsError,
    );
    await expect(getAvailableProofs(stripped, MINT_URL)).rejects.toThrow(
      "proofRepository.getAvailableProofs",
    );
    await expect(getMintKeysets(stripped, MINT_URL)).rejects.toThrow(
      "mintService.keysetRepo.getKeysetsByMintUrl",
    );
  });

  it("does not fall back to the service older Coco had: that shape is unavailable too", async () => {
    // `proofService.getReadyProofs` listed reserved proofs as well. A manager
    // offering only that is one this wallet cannot read notes from.
    const legacyRead = vi.fn(async () => [{ amount: 4, unit: "sat" }]);
    const legacy = {
      proofService: { getReadyProofs: legacyRead },
      mint: { getAllTrustedMints: async () => [{ mintUrl: MINT_URL }] },
      wallet: { balances: { byMintAndUnit: async () => ({}) } },
      on: () => () => {},
    } as unknown as Manager;
    const error = vi.fn();
    setLogger({ debug() {}, info() {}, warn() {}, error });

    await expect(getAvailableProofs(legacy, MINT_URL)).rejects.toThrow(
      "proofRepository.getAvailableProofs",
    );
    const tracker = createWalletContextTracker(legacy);
    try {
      await published(tracker);
      expect(tracker.getContext().notesUnavailable).toEqual([MINT_URL]);
      expect(MINT_URL in tracker.getContext().proofAmounts).toBe(false);
      expect(legacyRead).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(
        "walletContextTracker.notes.unavailable",
        expect.objectContaining({
          error: expect.stringContaining("proofRepository.getAvailableProofs"),
        }),
      );
    } finally {
      tracker.dispose();
    }
  });

  it("reports notes it cannot read as unavailable, at error level, never as none", async () => {
    const { manager } = await seeded();
    const error = vi.fn();
    setLogger({ debug() {}, info() {}, warn() {}, error });
    const repository = (
      manager as unknown as {
        proofRepository: { getAvailableProofs: () => Promise<unknown> };
      }
    ).proofRepository;
    vi.spyOn(repository, "getAvailableProofs").mockRejectedValue(
      new Error("database is locked"),
    );
    const tracker = createWalletContextTracker(manager);
    try {
      await published(tracker);
      const context = tracker.getContext();

      expect(context.notesUnavailable).toEqual([MINT_URL]);
      // No entry at all: an empty list would read as "holds no notes".
      expect(MINT_URL in context.proofAmounts).toBe(false);
      // The balance still stands: only the notes are unknown.
      expect(context.mintBalances[MINT_URL]).toBe(6);
      expect(error).toHaveBeenCalledWith(
        "walletContextTracker.notes.unavailable",
        expect.objectContaining({
          error: expect.stringContaining("database is locked"),
        }),
      );
    } finally {
      tracker.dispose();
      await manager.dispose();
    }
  });
});
