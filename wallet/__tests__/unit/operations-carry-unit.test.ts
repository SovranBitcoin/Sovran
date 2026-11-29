/**
 * Every operation that asks Coco to move value names the unit.
 *
 * Coco reads an amount with no unit as `sat`, so an operation that passed the
 * number alone would move sats for a payment the person confirmed in another
 * unit. Each row below runs one operation in `usd` and reads the unit off the
 * call Coco received; run with no unit, the operation refuses before Coco is
 * asked for anything.
 */
import { Amount } from "@cashu/cashu-ts";
import type { Manager } from "@cashu/coco-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { defaultDetectors } from "../../src/detectors";
import { createDefaultOperations } from "../../src/operations/defaultOperations";
import { createExecuteMintQuote } from "../../src/operations/receiveOperations";

const MINT = "https://mint.example";
const ADDRESS = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const OFFER = "lno1pqps7sjqpgtyzm3qv4uxzmtsd3jjqer9wd3hy6tsw35k7msjz";
// Shape-only bolt11 string: isLightningInvoiceBolt11 prefix-matches lnbc.
const BOLT11 = "lnbc210n1pdqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";

vi.mock("../../src/detectors", () => ({
  defaultDetectors: {
    getPaymentRequestInfo: vi.fn(),
    parseNpub: vi.fn(() => null),
    parseP2pkPubkey: vi.fn(() => null),
    isLightningInvoice: vi.fn(() => false),
    isBolt12Offer: vi.fn((value: string) =>
      value.toLowerCase().startsWith("lno1"),
    ),
    getBolt12Amount: vi.fn(() => null),
    isLightningAddress: vi.fn(() => false),
    isLnurlp: vi.fn(() => false),
    isPaymentRequest: vi.fn(() => false),
    isValidEcashToken: vi.fn(() => false),
    getLightningAmount: vi.fn(() => null),
  },
}));
const paymentRequestInfo = defaultDetectors.getPaymentRequestInfo as ReturnType<
  typeof vi.fn
>;

/** The Coco calls that take an amount or open a quote, each recording its input. */
function cocoSpy() {
  const sendOperation = { id: "send-op", createdAt: 1, mintUrl: MINT };
  const token = {
    mint: MINT,
    proofs: [{ id: "00aa", amount: Amount.from(4), C: `02${"b".repeat(64)}`, secret: "s" }],
  };
  const meltQuote = (method: string) => ({
    mintUrl: MINT,
    method,
    quoteId: `quote-${method}`,
    amount: 4,
    fee_reserve: 0,
    fee_options: [{ fee_index: 0, fee_reserve: 0 }],
  });
  const meltResult = {
    id: "melt-op",
    quoteId: "quote",
    mintUrl: MINT,
    createdAt: 1,
    state: "pending",
    amount: 4,
  };
  const selected: unknown[] = [];
  const calls = {
    // As Coco's prepared send does: it says which proofs it selected.
    sendPrepare: vi.fn(async (input: { amount: number; unit: string }) => {
      selected.splice(0, selected.length, {
        id: `${input.unit}-keyset`,
        amount: Amount.from(input.amount),
        unit: input.unit,
        secret: "selected",
      });
      return {
        id: "send-op",
        mintUrl: MINT,
        unit: input.unit,
        inputProofSecrets: ["selected"],
      };
    }),
    requestPrepare: vi.fn(async (_request: unknown, _options: unknown) => ({
      sendOperation,
    })),
    meltQuote: vi.fn(async (input: { method: string }) =>
      meltQuote(input.method),
    ),
    incomingCreate: vi.fn(async (_input: unknown) => ({
      id: "incoming",
      encodedRequest: "creqA",
      mints: [MINT],
    })),
  };
  const manager = {
    proofRepository: { getProofsBySecrets: vi.fn(async () => selected) },
    mintService: {
      keysetRepo: {
        getKeysetsByMintUrl: vi.fn(async () => [
          { id: "sat-keyset", unit: "sat", feePpk: 0 },
          { id: "usd-keyset", unit: "usd", feePpk: 0 },
        ]),
      },
    },
    history: { getHistoryEntryById: vi.fn(async () => null) },
    mint: { getAllTrustedMints: vi.fn(async () => [{ mintUrl: MINT }]) },
    ops: {
      send: {
        prepare: calls.sendPrepare,
        execute: vi.fn(async () => ({ operation: sendOperation, token })),
        cancel: vi.fn(),
      },
      melt: {
        prepare: vi.fn(async () => ({ id: "melt-op", quoteId: "quote" })),
        execute: vi.fn(async () => meltResult),
        cancel: vi.fn(),
      },
    },
    quotes: { melt: { create: calls.meltQuote } },
    paymentRequests: {
      parse: vi.fn(async () => ({ id: "parsed" })),
      prepare: calls.requestPrepare,
      execute: vi.fn(async () => undefined),
      incoming: { create: calls.incomingCreate },
    },
  };
  return { manager: manager as unknown as Manager, calls };
}

type Coco = ReturnType<typeof cocoSpy>;
type Operations = ReturnType<typeof createDefaultOperations>;

interface Row {
  name: string;
  /** Payment-request transport the detector reports, for the request rows. */
  transport?: "nostr" | "post";
  run: (operations: Operations, unit: string) => Promise<unknown>;
  /** The unit Coco was handed, read off the recorded call. */
  unitCocoSaw: (calls: Coco["calls"]) => unknown;
}

const firstArg = (spy: ReturnType<typeof vi.fn>) =>
  spy.mock.calls[0]?.[0] as { unit?: unknown } | undefined;

const ROWS: Row[] = [
  {
    name: "executeSend",
    run: (ops, unit) => ops.executeSend!({ mintUrl: MINT, amount: 4, unit }),
    unitCocoSaw: (calls) => firstArg(calls.sendPrepare)?.unit,
  },
  {
    name: "executeOfflineSend",
    run: (ops, unit) =>
      ops.executeOfflineSend!({ mintUrl: MINT, amount: 4, unit }),
    unitCocoSaw: (calls) => firstArg(calls.sendPrepare)?.unit,
  },
  {
    name: "executeNfcSend",
    run: (ops, unit) =>
      ops.executeNfcSend!({ mintUrl: MINT, amount: 4, unit }).catch((error) => {
        // The history row is the mock's to lack; the send was prepared by then.
        if (!/history entry not found/i.test(String(error))) throw error;
      }),
    unitCocoSaw: (calls) => firstArg(calls.sendPrepare)?.unit,
  },
  {
    name: "executePaymentRequest over Nostr",
    transport: "nostr",
    run: (ops, unit) =>
      ops.executePaymentRequest!({
        mintUrl: MINT,
        paymentRequest: "creq",
        amount: 4,
        unit,
      }),
    unitCocoSaw: (calls) => firstArg(calls.sendPrepare)?.unit,
  },
  {
    name: "executePaymentRequest over HTTP",
    transport: "post",
    run: (ops, unit) =>
      ops.executePaymentRequest!({
        mintUrl: MINT,
        paymentRequest: "creq",
        amount: 4,
        unit,
      }),
    unitCocoSaw: (calls) =>
      (
        calls.requestPrepare.mock.calls[0]?.[1] as
          | { amount?: { unit?: unknown } }
          | undefined
      )?.amount?.unit,
  },
  {
    name: "quoteMelt to a bolt11 invoice",
    run: (ops, unit) =>
      ops.quoteMelt!({ mintUrl: MINT, meltTarget: BOLT11, amount: 4, unit }),
    unitCocoSaw: (calls) => firstArg(calls.meltQuote)?.unit,
  },
  {
    name: "quoteMelt to a bolt12 offer",
    run: (ops, unit) =>
      ops.quoteMelt!({ mintUrl: MINT, meltTarget: OFFER, amount: 4, unit }),
    unitCocoSaw: (calls) => firstArg(calls.meltQuote)?.unit,
  },
  {
    name: "executeMelt to a bolt11 invoice",
    run: (ops, unit) =>
      ops.executeMelt!({ mintUrl: MINT, meltTarget: BOLT11, amount: 4, unit }),
    unitCocoSaw: (calls) => firstArg(calls.meltQuote)?.unit,
  },
  {
    name: "executeMelt to a bolt12 offer",
    run: (ops, unit) =>
      ops.executeMelt!({ mintUrl: MINT, meltTarget: OFFER, amount: 4, unit }),
    unitCocoSaw: (calls) => firstArg(calls.meltQuote)?.unit,
  },
  {
    name: "executeMelt to an onchain address",
    run: (ops, unit) =>
      ops.executeMelt!({ mintUrl: MINT, meltTarget: ADDRESS, amount: 4, unit }),
    unitCocoSaw: (calls) => firstArg(calls.meltQuote)?.unit,
  },
  {
    name: "createPaymentRequestReceive",
    run: (ops, unit) => ops.createPaymentRequestReceive!({ amount: 4, unit }),
    unitCocoSaw: (calls) => firstArg(calls.incomingCreate)?.unit,
  },
];

function operationsFor(coco: Coco): Operations {
  return createDefaultOperations({
    getManager: () => coco.manager,
    sendNostrDM: vi.fn(async () => undefined),
    // A fiat melt to a bolt12 offer or an address is priced in sats.
    getSatsPerUnitMinor: () => 10,
  });
}

describe("the unit reaches Coco", () => {
  beforeEach(() => {
    paymentRequestInfo.mockReset();
  });

  const arrange = (row: Row, unit: string) => {
    if (row.transport) {
      paymentRequestInfo.mockReturnValue({
        mints: [MINT],
        amount: 4,
        // A request with no unit of its own cannot stand in for the missing one.
        unit: unit || undefined,
        transports: [
          {
            type: row.transport,
            target:
              row.transport === "nostr"
                ? "nprofile1qqs8n0nx0muaewav2ksx99wwsu9swq5mlndjmn3gm9vl9q2mzmup0xqq60rzu"
                : "https://pay.example.com/tokens",
          },
        ],
      });
    }
    const coco = cocoSpy();
    return { coco, operations: operationsFor(coco) };
  };

  it.each(ROWS)("$name passes the unit it was given", async (row) => {
    const { coco, operations } = arrange(row, "usd");

    await row.run(operations, "usd");

    expect(row.unitCocoSaw(coco.calls)).toBe("usd");
  });

  it.each(ROWS)("$name refuses to run with no unit", async (row) => {
    const { coco, operations } = arrange(row, "");

    await expect(row.run(operations, "")).rejects.toThrow();

    for (const call of Object.values(coco.calls)) {
      expect(call).not.toHaveBeenCalled();
    }
  });

  it("executeMintQuote passes the unit to the quote it opens, and refuses with none", async () => {
    const prepareMintQuote = vi.fn(async () => ({
      id: "mint-op",
      quoteId: "quote-1",
      createdAt: 1,
      mintUrl: MINT,
      unit: "usd",
      amount: Amount.from(4),
      request: "lnbc1fixture",
    }));
    // The row Coco saved for the quote, so the operation has nothing to wait for.
    const saved = {
      id: "mint:saved",
      type: "mint",
      mintUrl: MINT,
      unit: "usd",
      quoteId: "quote-1",
      amount: Amount.from(4),
      state: "UNPAID",
      createdAt: 1,
      updatedAt: 1,
    };
    const manager = {
      history: { getPaginatedHistory: vi.fn(async () => [saved]) },
    } as unknown as Manager;
    const execute = createExecuteMintQuote({
      getManager: () => manager,
      prepareMintQuote,
    });

    await execute({ mintUrl: MINT, amount: 4, unit: "usd" });
    expect(prepareMintQuote).toHaveBeenCalledWith(
      manager,
      "bolt11",
      MINT,
      4,
      "usd",
    );

    prepareMintQuote.mockClear();
    await expect(
      execute({ mintUrl: MINT, amount: 4, unit: "" }),
    ).rejects.toThrow("unit is required");
    expect(prepareMintQuote).not.toHaveBeenCalled();
  });
});
