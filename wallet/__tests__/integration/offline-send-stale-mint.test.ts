/**
 * Offline ecash send against the installed coco-core bundle.
 *
 * An exact-match send needs nothing from the mint: the proofs already in the
 * wallet are the token. `executeOfflineSend` prepares with coco's `offline`
 * option (app/patches/README.coco-offline-send.md, upstream cashubtc/coco#533),
 * which selects from stored proofs with no mint request; the token is then
 * made the same way. Afterwards coco's proof-state watcher, when it runs, may
 * ask the mint for the pending send's state, and the send stands without an
 * answer. The online path is unmodified coco: stale mint data is refreshed,
 * and an unreachable mint fails before anything is reserved.
 */
import type { Manager } from "@cashu/coco-core";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isMintOfflineError } from "../../src/errors";
import { buildProofSuggestions } from "../../src/machine/amountFallback";
import { runConfirmSendEffect } from "../../src/machine/effects";
import { createDefaultOperations } from "../../src/operations/defaultOperations";
import {
  freshSec,
  reservedCount,
  SEEDED_MINT_URL as MINT_URL,
  seedCoco,
  staleSec as STALE_SEC,
} from "./helpers/seededCoco";

async function createSeededManager(
  mintUpdatedAtSec: number,
  amounts: number[] = [64, 32, 4],
): Promise<Manager> {
  const { manager } = await seedCoco({
    mintUpdatedAtSec,
    keysets: { sat: { unit: "sat" } },
    proofs: amounts.map((amount) => ({ amount })),
  });
  return manager;
}

function tokenSecrets(historyEntry: string): string[] {
  const entry = JSON.parse(historyEntry) as {
    token: { proofs: { secret: string }[] };
  };
  return entry.token.proofs.map((p) => p.secret).sort();
}

/**
 * Three sat keysets a wallet can hold proofs of at once: the usual powers of
 * two, and two with denominations that do not divide one another, one of them
 * charging an input fee. A usd keyset sits beside them and must never be
 * drawn on.
 */
const KEYSETS = {
  binary: { unit: "sat", denominations: [1, 2, 4, 8, 16, 32, 64] },
  odd: { unit: "sat", feePpk: 100, denominations: [3, 5, 10, 25, 50] },
  uneven: { unit: "sat", denominations: [6, 7, 9, 12, 20] },
  cents: { unit: "usd", denominations: [1, 2, 4, 8] },
} as const;
const SAT_KEYSETS = ["binary", "odd", "uneven"] as const;

/** A proof of any sat keyset: denominations repeat freely across a draw. */
const anySatProof = fc
  .constantFrom(...SAT_KEYSETS)
  .chain((keyset) =>
    fc
      .constantFrom(...KEYSETS[keyset].denominations)
      .map((amount) => ({ amount, keyset })),
  );

describe("offline exact-match send with a dead network", () => {
  const fetchSpy = vi.fn(async () => {
    // React Native's spelling of a failed fetch in airplane mode.
    throw new TypeError("Network request failed");
  });

  beforeEach(() => {
    fetchSpy.mockClear();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("creates a token from stale stored mint data without contacting the mint", async () => {
    const manager = await createSeededManager(STALE_SEC());
    try {
      const operations = createDefaultOperations({ getManager: () => manager });
      const result = await operations.executeOfflineSend!({ mintUrl: MINT_URL, amount: 36, unit: "sat" });

      expect(tokenSecrets(result.historyEntry)).toEqual(["p-1-32", "p-2-4"]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await manager.dispose();
    }
  });

  it("refuses an amount with no exact match, reserving nothing and contacting no one", async () => {
    const manager = await createSeededManager(STALE_SEC());
    try {
      const operations = createDefaultOperations({ getManager: () => manager });
      // 35 is not a subset sum of 64 + 32 + 4.
      await expect(
        operations.executeOfflineSend!({ mintUrl: MINT_URL, amount: 35, unit: "sat" }),
      ).rejects.toThrow(
        "Offline send requires stored proofs matching the exact amount",
      );
      expect(await reservedCount(manager)).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await manager.dispose();
    }
  });

  it("online, a send to an unreachable mint with stale data is a mint-offline error with nothing reserved", async () => {
    const manager = await createSeededManager(STALE_SEC());
    try {
      const operations = createDefaultOperations({ getManager: () => manager });
      const failure = await operations.executeSend!({ mintUrl: MINT_URL, amount: 35, unit: "sat" }).then(
        () => null,
        (error: unknown) => error,
      );

      expect(fetchSpy).toHaveBeenCalled();
      expect(isMintOfflineError(failure)).toBe(true);
      expect(await reservedCount(manager)).toBe(0);
    } finally {
      await manager.dispose();
    }
  });

  it("selects an exact binary composition even when randomized selection misses it", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const manager = await createSeededManager(STALE_SEC(), [512, 1, 32, 32, 8, 1, 4, 1, 256, 4, 8, 512]);
    try {
      const operations = createDefaultOperations({ getManager: () => manager });
      const result = await operations.executeOfflineSend!({ mintUrl: MINT_URL, amount: 1097, unit: "sat" });
      expect(tokenSecrets(result.historyEntry)).toEqual([
        "p-0-512", "p-1-1", "p-11-512", "p-2-32", "p-3-32", "p-4-8",
      ]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      random.mockRestore();
      await manager.dispose();
    }
  });

  it("refuses 6 from a 4 and two 3s, as the amount screen says it will", async () => {
    // 3 + 3 exists, but selection takes the largest proof that fits first.
    const manager = await createSeededManager(STALE_SEC(), [4, 3, 3]);
    try {
      const operations = createDefaultOperations({ getManager: () => manager });
      expect(buildProofSuggestions([4, 3, 3], 6)).toMatchObject({
        exactMatch: false,
        suggestions: { roundDown: { amount: 4 }, roundUp: { amount: 7 } },
      });
      await expect(
        operations.executeOfflineSend!({ mintUrl: MINT_URL, amount: 6, unit: "sat" }),
      ).rejects.toMatchObject({
        name: "OfflineSendError",
        reason: "no_exact_match",
      });
      expect(await reservedCount(manager)).toBe(0);
      // What the screen offers instead, coco sends.
      await operations.executeOfflineSend!({ mintUrl: MINT_URL, amount: 7, unit: "sat" });
    } finally {
      await manager.dispose();
    }
  });

  it("with the proof-state watcher running, asks the mint nothing until the token exists, and stands without an answer", async () => {
    const { manager } = await seedCoco({
      mintUpdatedAtSec: STALE_SEC(),
      keysets: { sat: { unit: "sat" } },
      proofs: [{ amount: 64 }, { amount: 32 }, { amount: 4 }],
      watchers: "running",
    });
    try {
      const prepared = await manager.ops.send.prepare({
        mintUrl: MINT_URL,
        amount: 36,
        unit: "sat",
        offline: true,
      });
      expect(fetchSpy).not.toHaveBeenCalled();

      const { token } = await manager.ops.send.execute(prepared.id);
      expect(token.proofs).toHaveLength(2);
      // Give the watcher time to try, and to fail, as it does in airplane mode.
      await new Promise((resolve) => setTimeout(resolve, 250));

      const asked = (fetchSpy.mock.calls as unknown[][]).map(([input]) =>
        String((input as { url?: string } | undefined)?.url ?? input),
      );
      // Only ever the pending send's state, never keys, keysets or a swap.
      expect(asked.every((url) => url === `${MINT_URL}/v1/checkstate`)).toBe(true);
      expect((await manager.ops.send.get(prepared.id))?.state).toBe("pending");
    } finally {
      await manager.dispose();
    }
  });

  describe("confirming 6 with a 4 and two 3s", () => {
    const confirm = async (manager: Manager, offline: boolean) =>
      runConfirmSendEffect({
        data: { mintUrl: MINT_URL, amount: 6 },
        operations: createDefaultOperations({ getManager: () => manager }) as Parameters<
          typeof runConfirmSendEffect
        >[0]["operations"],
        context: { unit: "sat", offline },
        proofAmounts: [3, 3, 4],
        getOffline: () => offline,
        getLocale: () => "en",
        isStale: () => false,
      });

    it("online, is the ordinary send, which finds the two 3s", async () => {
      // Fresh stored mint data, so the ordinary send needs no request either.
      const manager = await createSeededManager(freshSec(), [4, 3, 3]);
      try {
        const result = await confirm(manager, false);

        expect(result.isOk() && result.value).toMatchObject({
          kind: "completed",
          path: "online",
        });
        const sent =
          result.isOk() && result.value.kind === "completed"
            ? tokenSecrets(result.value.data.historyEntry)
            : [];
        expect(sent).toEqual(["p-1-3", "p-2-3"]);
      } finally {
        await manager.dispose();
      }
    });

    it("offline, offers the amounts coco can send instead of failing", async () => {
      const manager = await createSeededManager(STALE_SEC(), [4, 3, 3]);
      try {
        const result = await confirm(manager, true);

        expect(result.isOk() && result.value).toMatchObject({
          kind: "chooseProofs",
          data: {
            amount: 6,
            suggestions: { roundDown: { amount: 4 }, roundUp: { amount: 7 } },
          },
        });
        expect(await reservedCount(manager)).toBe(0);
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        await manager.dispose();
      }
    });
  });

  it("agrees with the amount screen about which amounts can be sent offline, for any denominations and keysets", async () => {
    // The screen promises an offline send when buildProofSuggestions calls the
    // amount exact, and offers a round-down and a round-up when it does not.
    // Coco must send exactly what was promised or offered, and nothing else.
    await fc.assert(
      fc.asyncProperty(
        fc.array(anySatProof, { minLength: 1, maxLength: 12 }),
        fc.integer({ min: 1, max: 400 }),
        fc.constantFrom("roundDown" as const, "roundUp" as const),
        async (proofs, target, offer) => {
          const { manager } = await seedCoco({
            mintUpdatedAtSec: STALE_SEC(),
            keysets: KEYSETS,
            proofs: [...proofs, { amount: 8, keyset: "cents" }],
          });
          try {
            const operations = createDefaultOperations({
              getManager: () => manager,
            });
            const send = (amount: number) =>
              operations.executeOfflineSend!({ mintUrl: MINT_URL, amount, unit: "sat" }).then(
                () => true,
                () => false,
              );
            // What the wallet context hands the screen: the unit's proofs.
            const screen = buildProofSuggestions(
              proofs.map((p) => p.amount),
              target,
            );

            expect(await send(target)).toBe(screen.exactMatch);
            if (!screen.exactMatch) {
              // The refusal reserved nothing, so the offer starts from the same proofs.
              expect(await reservedCount(manager)).toBe(0);
              const offered = screen.suggestions[offer];
              if (offered) expect(await send(offered.amount)).toBe(true);
            }
          } finally {
            await manager.dispose();
          }
        },
      ),
      { numRuns: 200 },
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
