/**
 * The mint review model's balance is in the unit it is labelled with.
 *
 * It read Coco's balance for the mint with no unit, which Coco answers in
 * sats, and put the selected row's unit beside it: 4 sats and 8 cents at one
 * mint opened the cents row as "4 usd". Runs against the installed manager.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDefaultOperations } from "../../src/operations/defaultOperations";
import type { MintListItem } from "../../src/types";
import { SEEDED_MINT_URL as MINT_URL, freshSec, seedCoco } from "./helpers/seededCoco";

const row = (unit: string, balance: number): MintListItem => ({
  mintUrl: MINT_URL,
  displayName: "Offline Contract Mint",
  balance,
  unit,
  status: "available",
  reason: null,
  isPreferred: false,
});

describe("mint review balance", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Network request failed");
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is the balance of the row's unit, for sats and for cents", async () => {
    const { manager } = await seedCoco({
      mintUpdatedAtSec: freshSec(),
      keysets: { sat: { unit: "sat" }, cents: { unit: "usd" } },
      proofs: [{ amount: 4 }, { amount: 8, keyset: "cents" }],
    });
    try {
      const operations = createDefaultOperations({
        getManager: () => manager,
        fetchMintInfo: async () => null,
      });

      const cents = await operations.buildMintReviewInfo!(MINT_URL, row("usd", 8));
      expect(cents).toMatchObject({ balance: 8, unit: "usd" });

      const sats = await operations.buildMintReviewInfo!(MINT_URL, row("sat", 4));
      expect(sats).toMatchObject({ balance: 4, unit: "sat" });

      // No row: the model says sats, and reads sats.
      const bare = await operations.buildMintReviewInfo!(MINT_URL);
      expect(bare).toMatchObject({ balance: 4, unit: "sat" });
    } finally {
      await manager.dispose();
    }
  });

  it("is zero, not another unit's balance, for a unit the mint holds nothing in", async () => {
    const { manager } = await seedCoco({
      mintUpdatedAtSec: freshSec(),
      keysets: { sat: { unit: "sat" }, cents: { unit: "usd" } },
      proofs: [{ amount: 4 }],
    });
    try {
      const operations = createDefaultOperations({
        getManager: () => manager,
        fetchMintInfo: async () => null,
      });

      const cents = await operations.buildMintReviewInfo!(MINT_URL, row("usd", 0));
      expect(cents).toMatchObject({ balance: 0, unit: "usd" });
    } finally {
      await manager.dispose();
    }
  });
});
