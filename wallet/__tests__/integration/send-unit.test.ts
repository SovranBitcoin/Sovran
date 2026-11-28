/**
 * A send spends the unit the person chose, against the installed coco-core.
 *
 * Coco reads a bare amount as `sat`. The amount screen shows and validates
 * the proofs of the active unit, so an operation that hands Coco the number
 * alone would spend sats for a send the person confirmed in cents.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDefaultOperations } from "../../src/operations/defaultOperations";
import {
  freshSec,
  readyBalance,
  SEEDED_MINT_URL,
  seedCoco,
  staleSec,
} from "./helpers/seededCoco";

interface SentEntry {
  unit: string;
  amount: number | string;
  token: { unit?: string; proofs: { secret: string }[] };
}

/** One 4-sat proof and one 4-cent proof at the same mint. */
async function fourSatsAndFourCents(mintUpdatedAtSec: number) {
  const seeded = await seedCoco({
    mintUpdatedAtSec,
    keysets: { sat: { unit: "sat" }, usd: { unit: "usd" } },
    proofs: [
      { amount: 4, keyset: "sat" },
      { amount: 4, keyset: "usd" },
    ],
  });
  const [satSecret, usdSecret] = seeded.secrets;
  return { ...seeded, satSecret: satSecret!, usdSecret: usdSecret! };
}

describe("a send in a non-sat unit", () => {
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

  it.each([
    {
      path: "offline",
      mintUpdatedAtSec: staleSec,
      send: "executeOfflineSend" as const,
    },
    // Fresh stored mint data: the ordinary send finds the exact proof and
    // needs no request either.
    { path: "online", mintUpdatedAtSec: freshSec, send: "executeSend" as const },
  ])(
    "$path: 4 cents ends as a USD token, the USD proof spent and the sats untouched",
    async ({ mintUpdatedAtSec, send }) => {
      const { manager, satSecret, usdSecret } = await fourSatsAndFourCents(
        mintUpdatedAtSec(),
      );
      try {
        const operations = createDefaultOperations({
          getManager: () => manager,
        });
        const result = await operations[send]!({
          mintUrl: SEEDED_MINT_URL,
          amount: 4,
          unit: "usd",
        });

        const entry = JSON.parse(result.historyEntry) as SentEntry;
        expect(entry.unit).toBe("usd");
        expect(Number(entry.amount)).toBe(4);
        expect(entry.token.unit).toBe("usd");
        expect(entry.token.proofs.map((p) => p.secret)).toEqual([usdSecret]);
        expect(entry.token.proofs.map((p) => p.secret)).not.toContain(
          satSecret,
        );
        expect(await readyBalance(manager, "usd")).toBe(0);
        expect(await readyBalance(manager, "sat")).toBe(4);
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        await manager.dispose();
      }
    },
  );

  it.each(["executeOfflineSend" as const, "executeSend" as const])(
    "%s refuses a send with no unit instead of sending sats",
    async (send) => {
      const { manager } = await fourSatsAndFourCents(freshSec());
      try {
        const operations = createDefaultOperations({
          getManager: () => manager,
        });
        await expect(
          operations[send]!({
            mintUrl: SEEDED_MINT_URL,
            amount: 4,
            unit: "",
          }),
        ).rejects.toThrow("unit");
        expect(await readyBalance(manager, "sat")).toBe(4);
        expect(await readyBalance(manager, "usd")).toBe(4);
      } finally {
        await manager.dispose();
      }
    },
  );
});
