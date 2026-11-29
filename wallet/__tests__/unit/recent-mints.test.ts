import { describe, expect, it } from "vitest";

import { pickMintForUnit } from "../../src/mint-capabilities";
import { pickPreferredCandidate, preselectMintForSend } from "../../src/mint-selection";

const A = "https://a.mint";
const B = "https://b.mint";
const C = "https://c.mint";
const info = (...units: string[]) => ({
  nuts: { "4": { methods: units.map((unit) => ({ method: "bolt11", unit })) } },
});

describe("the mint picked last, among those that fit", () => {
  const mints = [
    { mintUrl: A, mintInfo: info("sat") },
    { mintUrl: B, mintInfo: info("sat", "usd") },
    { mintUrl: C, mintInfo: info("usd") },
  ];
  const balances = { [A]: 1, [B]: 5, [C]: 50 };

  it("goes down the picks until one supports the unit", () => {
    expect(pickMintForUnit(mints, "usd", balances, [A, B, C])).toBe(B);
    expect(pickMintForUnit(mints, "sat", balances, [C, A, B])).toBe(A);
  });

  it("falls back to the highest balance when no pick fits", () => {
    expect(pickMintForUnit(mints, "usd", balances, [A, "https://gone.mint"])).toBe(C);
    expect(pickMintForUnit(mints, "usd", balances, [])).toBe(C);
  });

  it("orders a payment's candidates the same way, the current mint first", () => {
    const candidates = [
      { mintUrl: A, balance: 1 },
      { mintUrl: B, balance: 5 },
      { mintUrl: C, balance: 50 },
    ];
    expect(pickPreferredCandidate(candidates, C, [B])?.mintUrl).toBe(C);
    expect(pickPreferredCandidate(candidates, "https://gone.mint", [B, A])?.mintUrl).toBe(B);
    expect(pickPreferredCandidate(candidates, undefined, [])?.mintUrl).toBe(C);
  });

  it("opens a send on the last picked mint that holds funds", () => {
    const ctx = {
      trustedMintUrls: [A, B, C],
      mintBalances: { [A]: 0, [B]: 5, [C]: 50 },
      proofAmounts: {},
      preferredMintUrl: A,
    };
    expect(preselectMintForSend(undefined, { ...ctx, recentMintUrls: [A, B] })).toBe(B);
    expect(preselectMintForSend(undefined, ctx)).toBe(C);
  });
});
