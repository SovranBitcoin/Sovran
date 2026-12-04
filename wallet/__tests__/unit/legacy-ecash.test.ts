import type { MintQuoteBolt11Response } from "@cashu/cashu-ts";
import { describe, expect, it } from "vitest";

import {
  legacyEcashVerdict,
  runLegacyEcashClaim,
  type LegacyClaimPorts,
} from "../../src/legacy-ecash/claim";
import { readLegacyEcash, type LegacyEcashRead } from "../../src/legacy-ecash/reader";
import type { LegacyEcashRecords } from "../../src/legacy-ecash/records";

const MINT = "https://mint.example.com";
const KEYSET = "009a1f293253e41e";
const PROOFS = [
  { id: KEYSET, amount: 64, secret: "secret-a", C: "02a" },
  { id: KEYSET, amount: 32, secret: "secret-b", C: "02b" },
];
const NOW_MS = 1_800_000_000_000;

/** The row as the redux-era reducers wrote it: JSON strings inside JSON. */
function row(profiles: unknown[]): Extract<LegacyEcashRead, { kind: "read" }> {
  const read = readLegacyEcash(
    JSON.stringify({
      cashu: JSON.stringify({ profiles, keysets: { [MINT]: [{ id: KEYSET, unit: "sat" }] } }),
      nostr: JSON.stringify({ profiles: [] }),
    })
  );
  if (read.kind !== "read") throw new Error("fixture row did not read");
  return read;
}
const profile = (proofs: unknown, transactions: unknown[] = []) => ({ proofs, transactions });
const invoice = { quote: "q1", transactionType: "receive", mintUrl: MINT, amount: 21, unit: "sat", paid: false };
/** The mint's own answer about a paid invoice: what the wallet is handed to mint from. */
const PAID = { state: "paid", expirySec: 1, quote: { quote: "q1" } as MintQuoteBolt11Response } as const;
const HOUR_MS = 60 * 60 * 1000;

/** A wallet and mint that do the least possible, with every call recorded. */
function world(
  overrides: { accountIndex?: number; accounts?: number[]; isLive?: () => boolean } = {}
) {
  const records: LegacyEcashRecords = { groups: {}, quotes: {} };
  const calls: string[] = [];
  const state = {
    records,
    calls,
    held: new Set<string>(),
    spent: new Set<string>(),
    quote: { state: "unpaid", expirySec: null } as Awaited<ReturnType<LegacyClaimPorts["mint"]["quoteState"]>>,
    received: [] as string[][],
    /** Quote ids handed to the wallet to mint. */
    handedOver: [] as string[],
  };
  const prepared = new Map<string, string[]>();
  const ports: LegacyClaimPorts = {
    nowMs: NOW_MS,
    accountIndex: overrides.accountIndex ?? 0,
    accounts: overrides.accounts ?? [0, 1],
    targetAccount: (source) =>
      "profileIndex" in source ? source.profileIndex : Math.min(...(overrides.accounts ?? [0, 1])),
    isLive: overrides.isLive ?? (() => true),
    records: {
      read: () => records,
      writeGroup: async (id, record) => {
        calls.push("writeGroup");
        records.groups[id] = record;
      },
      writeQuote: async (id, record) => {
        calls.push("writeQuote");
        records.quotes[id] = record;
      },
    },
    mint: {
      checkStates: async (_mintUrl, proofs) => {
        calls.push("checkStates");
        return proofs.map((proof) => (state.spent.has(proof.secret) ? "SPENT" : "UNSPENT"));
      },
      keysetUnits: async () => new Map([[KEYSET, "sat"]]),
      quoteState: async () => {
        calls.push("quoteState");
        return state.quote;
      },
    },
    wallet: {
      isTrusted: async () => true,
      importPaidQuote: async (_mintUrl, quote) => {
        calls.push("importPaidQuote");
        state.handedOver.push(quote.quote);
      },
      heldSecrets: async (_mintUrl, secrets) => {
        calls.push("heldSecrets");
        return new Set(secrets.filter((secret) => state.held.has(secret)));
      },
      prepareReceive: async (_mintUrl, _unit, proofs) => {
        calls.push("prepareReceive");
        const id = `op-${prepared.size + 1}`;
        prepared.set(id, proofs.map((proof) => proof.secret));
        return id;
      },
      executeReceive: async (id) => {
        calls.push("executeReceive");
        state.received.push(prepared.get(id) ?? []);
      },
      receiveState: async () => "finalized",
      cancelReceive: async () => {},
    },
  };
  return { ...state, ports };
}

describe("legacy ecash: old invoices", () => {
  const read = row([profile({}, [invoice])]);
  const statusAfter = async (quote: ReturnType<typeof world>["quote"]) => {
    const w = world();
    w.quote = quote;
    Object.assign(w.ports.mint, { quoteState: async () => quote });
    await runLegacyEcashClaim(read, w.ports);
    return { status: Object.values(w.records.quotes)[0]?.status, spent: legacyEcashVerdict(read, w.records).rowIsSpent };
  };

  it("treats only a positive answer as nothing to claim", async () => {
    expect(await statusAfter({ state: "issued", expirySec: null })).toEqual({ status: "nothing-to-claim", spent: true });
    expect(await statusAfter({ state: "unknown-quote", expirySec: null })).toEqual({ status: "nothing-to-claim", spent: true });
    expect(await statusAfter({ state: "unpaid", expirySec: NOW_MS / 1000 - 1 })).toEqual({ status: "nothing-to-claim", spent: true });
  });

  it("keeps the row for a paid invoice and for an unpaid one that may still be payable", async () => {
    expect(await statusAfter(PAID)).toEqual({ status: "paid-unclaimed", spent: false });
    expect(await statusAfter({ state: "unpaid", expirySec: null })).toEqual({ status: "open", spent: false });
    expect(await statusAfter({ state: "unpaid", expirySec: NOW_MS / 1000 + 60 })).toEqual({ status: "open", spent: false });
  });

  it("leaves an invoice unresolved after five failed lookups, which keeps the row", async () => {
    const w = world();
    Object.assign(w.ports.mint, {
      quoteState: async () => {
        throw Object.assign(new Error("Payment state is unknown"), { code: 50000 });
      },
    });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await runLegacyEcashClaim(read, { ...w.ports, nowMs: NOW_MS + attempt * 8 * 24 * 60 * 60 * 1000 });
    }
    expect(Object.values(w.records.quotes)).toMatchObject([{ status: "unresolved", attempts: 5 }]);
    expect(legacyEcashVerdict(read, w.records).rowIsSpent).toBe(false);
  });
});

describe("legacy ecash: a paid invoice whose ecash was never minted", () => {
  const read = row([profile({}, [invoice])]);
  const quoteRecord = (w: ReturnType<typeof world>) => Object.values(w.records.quotes)[0];
  /** One pass at `nowMs` in which the mint gives `answer`. */
  const pass = async (w: ReturnType<typeof world>, answer: ReturnType<typeof world>["quote"], nowMs = NOW_MS) => {
    Object.assign(w.ports.mint, {
      quoteState: async () => {
        w.calls.push("quoteState");
        return answer;
      },
    });
    await runLegacyEcashClaim(read, { ...w.ports, nowMs });
  };
  const trust = (w: ReturnType<typeof world>, trusted: boolean) => {
    w.ports.wallet.isTrusted = async () => trusted;
  };
  /** Leaves the record as the build before this one left it: paid, and never handed to the wallet. */
  const recordedPaid = async (w: ReturnType<typeof world>) => {
    trust(w, false);
    await pass(w, PAID);
    trust(w, true);
    w.calls.length = 0;
  };

  it("hands it to the wallet at a trusted mint, and lets the row go once the mint says it has issued", async () => {
    const w = world();
    await pass(w, PAID);
    expect(w.handedOver).toEqual(["q1"]);
    expect(quoteRecord(w)).toMatchObject({ status: "paid-unclaimed", attempts: 1, nextAttemptAt: NOW_MS + HOUR_MS });
    expect(legacyEcashVerdict(read, w.records).rowIsSpent).toBe(false);

    // Inside the wait the mint is not asked again.
    w.calls.length = 0;
    await pass(w, PAID, NOW_MS + HOUR_MS - 1);
    expect(w.calls).toEqual([]);

    await pass(w, { state: "issued", expirySec: 1 }, NOW_MS + HOUR_MS);
    expect(w.handedOver).toEqual(["q1"]);
    expect(quoteRecord(w)).toMatchObject({ status: "nothing-to-claim" });
    expect(legacyEcashVerdict(read, w.records).rowIsSpent).toBe(true);
  });

  it("picks up an invoice an earlier build recorded as paid", async () => {
    const w = world();
    await recordedPaid(w);
    await pass(w, PAID);
    expect(w.handedOver).toEqual(["q1"]);
    expect(quoteRecord(w)).toMatchObject({ status: "paid-unclaimed", attempts: 1 });
  });

  it("hands nothing over, and asks the mint nothing more, while the mint is not trusted", async () => {
    const w = world();
    trust(w, false);
    await pass(w, PAID);
    expect(w.handedOver).toEqual([]);
    expect(quoteRecord(w)).toMatchObject({ status: "paid-unclaimed", attempts: 0, nextAttemptAt: 0 });

    w.calls.length = 0;
    await pass(w, PAID, NOW_MS + 30 * 24 * HOUR_MS);
    expect(w.calls).toEqual([]);

    // The person trusted the mint.
    trust(w, true);
    await pass(w, PAID, NOW_MS + 30 * 24 * HOUR_MS);
    expect(w.handedOver).toEqual(["q1"]);
  });

  it("starts the count again when a lookup that had failed before finds the invoice paid", async () => {
    const w = world();
    trust(w, false);
    await pass(w, { state: "unpaid", expirySec: null });
    await pass(w, { state: "unpaid", expirySec: null }, NOW_MS + HOUR_MS);
    expect(quoteRecord(w)).toMatchObject({ status: "open", attempts: 2 });
    await pass(w, PAID, NOW_MS + 30 * 24 * HOUR_MS);
    expect(quoteRecord(w)).toMatchObject({ status: "paid-unclaimed", attempts: 0, nextAttemptAt: 0 });
  });

  it.each([
    { accountIndex: 1, accounts: [0, 1], handedOver: [] },
    { accountIndex: 0, accounts: [0, 1], handedOver: ["q1"] },
    // No account 0 on this phone: the lowest account takes it.
    { accountIndex: 1, accounts: [1, 2], handedOver: ["q1"] },
    { accountIndex: 2, accounts: [1, 2], handedOver: [] },
  ])("mints it only in the lowest account (open: $accountIndex of $accounts)", async ({ handedOver, ...accounts }) => {
    const w = world(accounts);
    await pass(w, PAID);
    await pass(w, PAID, NOW_MS + 30 * 24 * HOUR_MS);
    expect(w.handedOver).toEqual(handedOver.length ? ["q1", "q1"] : []);
    // Another account's launch asks the mint once, to learn it is paid, and never again.
    expect(w.calls.filter((call) => call === "quoteState")).toHaveLength(handedOver.length ? 2 : 1);
    expect(quoteRecord(w)?.status).toBe("paid-unclaimed");
  });

  it("stops after five attempts on a mint that keeps saying paid, and keeps the row", async () => {
    const w = world();
    await recordedPaid(w);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await pass(w, PAID, NOW_MS + attempt * 8 * 24 * HOUR_MS);
      expect(quoteRecord(w)).toMatchObject({ status: "paid-unclaimed", attempts: attempt + 1 });
    }
    // Handing over a quote the wallet already has changes nothing in the wallet.
    expect(w.handedOver).toHaveLength(5);

    w.calls.length = 0;
    await pass(w, PAID, NOW_MS + 365 * 24 * HOUR_MS);
    expect(w.calls).toEqual([]);
    expect(legacyEcashVerdict(read, w.records).rowIsSpent).toBe(false);
  });

  it.each([
    ["the wallet refuses the quote", PAID, true],
    ["the mint does not answer", null, false],
    // A mint that once called it paid cannot settle it by calling it unpaid.
    ["the mint now calls it unpaid and expired", { state: "unpaid", expirySec: 1 } as const, false],
  ])("counts an attempt and keeps the row when %s", async (_name, answer, refuses) => {
    const w = world();
    await recordedPaid(w);
    if (refuses) {
      w.ports.wallet.importPaidQuote = async () => {
        throw new Error("Mint does not support bolt11 for sat");
      };
    }
    if (answer) await pass(w, answer);
    else {
      Object.assign(w.ports.mint, {
        quoteState: async () => {
          throw new TypeError("Network request failed");
        },
      });
      await runLegacyEcashClaim(read, w.ports);
    }
    expect(quoteRecord(w)).toMatchObject({ status: "paid-unclaimed", attempts: 1, nextAttemptAt: NOW_MS + HOUR_MS });
    expect(legacyEcashVerdict(read, w.records).rowIsSpent).toBe(false);
  });

  it("keeps a previously paid invoice when the mint no longer knows it", async () => {
    const w = world();
    await recordedPaid(w);
    await pass(w, { state: "unknown-quote", expirySec: null });
    expect(w.handedOver).toEqual([]);
    expect(quoteRecord(w)).toMatchObject({ status: "paid-unclaimed", attempts: 1 });
  });

  it("hands nothing to a wallet that closed while the mint was asked", async () => {
    let live = true;
    const w = world({ isLive: () => live });
    Object.assign(w.ports.mint, {
      quoteState: async () => {
        live = false;
        return PAID;
      },
    });
    await runLegacyEcashClaim(read, w.ports);
    expect(w.handedOver).toEqual([]);
    expect(w.records.quotes).toEqual({});
  });
});

describe("legacy ecash: which account receives", () => {
  const read = row([profile({}), profile({ [MINT]: PROOFS })]);
  const groupId = `1|${KEYSET}|${MINT}`;

  it("claims nothing into another account before account 0 was compared", async () => {
    const w = world({ accountIndex: 1 });
    await runLegacyEcashClaim(read, w.ports);
    expect(w.calls).toEqual([]);
  });

  it("does not wait for an account 0 the phone does not have", async () => {
    const w = world({ accountIndex: 1, accounts: [1] });
    await runLegacyEcashClaim(read, w.ports);
    expect(w.received).toEqual([["secret-a", "secret-b"]]);
    expect(w.records.groups[groupId]).toMatchObject({
      status: "settled",
      claimed: 96,
      firstAccountComparison: "no-first-account",
    });
  });

  it("drops a claim marker left by an account that was removed, and asks the mint again", async () => {
    const first = world({ accountIndex: 1, accounts: [1] });
    await runLegacyEcashClaim(read, first.ports);
    const w = world({ accountIndex: 2, accounts: [2] });
    Object.assign(w.ports, { targetAccount: () => 2 });
    w.records.groups[groupId] = {
      ...first.records.groups[groupId]!,
      status: "open",
      done: [],
      claimed: 0,
      claiming: { operationId: "op-gone", accountIndex: 1, proofs: [], amount: 96 },
    };
    w.spent.add("secret-a").add("secret-b");
    await runLegacyEcashClaim(read, w.ports);
    expect(w.received).toEqual([]);
    expect(w.records.groups[groupId]).toMatchObject({
      status: "settled",
      accountIndex: 2,
      spent: 96,
      claiming: null,
    });
  });

  it("finishes with what account 0 holds and claims only the rest into the profile's account", async () => {
    const first = world({ accountIndex: 0 });
    first.held.add("secret-a");
    await runLegacyEcashClaim(read, first.ports);
    expect(first.received).toEqual([]);
    expect(first.records.groups[groupId]).toMatchObject({
      status: "open",
      inWallet: 64,
      firstAccountComparison: "compared",
    });

    const second = world({ accountIndex: 1 });
    Object.assign(second.records, first.records);
    await runLegacyEcashClaim(read, second.ports);
    expect(second.received).toEqual([["secret-b"]]);
    expect(second.records.groups[groupId]).toMatchObject({ status: "settled", inWallet: 64, claimed: 32 });
  });
});

describe("legacy ecash: what does not count as a failed attempt", () => {
  const read = row([profile({ [MINT]: PROOFS })]);
  const groupId = `0|${KEYSET}|${MINT}`;
  const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

  it("never gives up on a group while a receive it sent is still under way", async () => {
    const w = world();
    let receiveState: Awaited<ReturnType<LegacyClaimPorts["wallet"]["receiveState"]>> = "executing";
    Object.assign(w.ports.wallet, {
      executeReceive: async () => {
        throw new TypeError("Network request failed");
      },
      receiveState: async () => receiveState,
    });

    for (let pass = 0; pass < 6; pass += 1) {
      await runLegacyEcashClaim(read, { ...w.ports, nowMs: NOW_MS + pass * 2 * WEEK_MS });
    }
    expect(w.records.groups[groupId]).toMatchObject({
      status: "open",
      attempts: 0,
      failed: 0,
      lastError: "claim-in-flight",
      claiming: { operationId: "op-1", amount: 96 },
    });

    // The wallet's own recovery finished the receive.
    receiveState = "finalized";
    await runLegacyEcashClaim(read, { ...w.ports, nowMs: NOW_MS + 12 * WEEK_MS });
    expect(w.records.groups[groupId]).toMatchObject({ status: "settled", claimed: 96, failed: 0, claiming: null });
    expect(legacyEcashVerdict(read, w.records).rowIsSpent).toBe(true);
  });

  it("ends the pass when a record cannot be saved, and the next pass claims", async () => {
    const w = world();
    const writeGroup = w.ports.records.writeGroup;
    let failures = 1;
    w.ports.records.writeGroup = async (id, record) => {
      if (failures-- > 0) throw new Error("database or disk is full");
      await writeGroup(id, record);
    };

    await runLegacyEcashClaim(read, w.ports);
    // Nothing was asked of the mint after the save failed, and no attempt was recorded.
    expect(w.calls).toEqual(["heldSecrets"]);
    expect(w.records.groups).toEqual({});

    await runLegacyEcashClaim(read, w.ports);
    expect(w.received).toEqual([["secret-a", "secret-b"]]);
    expect(w.records.groups[groupId]).toMatchObject({ status: "settled", claimed: 96, attempts: 0 });
  });

  it("ends the pass when the comparison with account 0 cannot be saved", async () => {
    // Account 0 is open; the proofs belong to account 1, and the row holds an old invoice too.
    const w = world({ accountIndex: 0 });
    w.ports.records.writeGroup = async () => {
      throw new Error("database or disk is full");
    };

    await runLegacyEcashClaim(row([profile({}, [invoice]), profile({ [MINT]: PROOFS })]), w.ports);
    // The invoice was not asked about, or written, after the save failed.
    expect(w.calls).toEqual(["heldSecrets"]);
    expect(w.records).toEqual({ groups: {}, quotes: {} });
  });
});

describe("legacy ecash: a wallet that closes mid-run", () => {
  const read = row([profile({ [MINT]: PROOFS }, [invoice])]);

  it("does nothing when it is closed from the start", async () => {
    const w = world({ isLive: () => false });
    await runLegacyEcashClaim(read, w.ports);
    expect(w.calls).toEqual([]);
  });

  it.each(["heldSecrets", "checkStates", "prepareReceive"])(
    "writes and receives nothing once it closes during %s",
    async (during) => {
      let live = true;
      const w = world({ isLive: () => live });
      const port = during === "checkStates" ? w.ports.mint : w.ports.wallet;
      const original = Reflect.get(port, during) as (...args: unknown[]) => Promise<unknown>;
      Object.assign(port, {
        [during]: async (...args: unknown[]) => {
          const result = await original(...args);
          live = false;
          return result;
        },
      });
      await runLegacyEcashClaim(read, w.ports);
      const after = w.calls.slice(w.calls.lastIndexOf(during) + 1);
      expect(after).toEqual([]);
      expect(w.received).toEqual([]);
    }
  );
});
