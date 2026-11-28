/**
 * One payment request, at most one token, delivered at most once.
 *
 * These tests run the real machine over the real default operations and a
 * stateful stand-in for Coco, and count at the operation boundary: how many
 * tokens Coco was asked to create (`ops.send.execute`), and how many times a
 * token left the wallet (a tag write, a NIP-17 publish). A second token for
 * the same request would show up here whichever layer asked for it.
 *
 * Review findings 1 and 3 on PR #318.
 */
import { Amount, PaymentRequest, PaymentRequestTransportType } from "@cashu/cashu-ts";
import { operationHistoryId, type Manager } from "@cashu/coco-core";
import { describe, expect, it, vi } from "vitest";

import { createTestMachine } from "../_harness/createTestMachine";
import {
  createDefaultOperations,
  type PaymentRequestSendLedger,
} from "../../src/operations/defaultOperations";
import { paymentRequestIdentity } from "../../src/payment-request";
import type { WalletContext } from "../../src/types";

const MINT = "https://mint1.example.com";
const PAYEE = "nprofile1payee";

/** A request as a terminal shows it: an id, an amount, and a NIP-17 transport. */
const request = (id: string | undefined = "sale-1") =>
  new PaymentRequest(
    [{ type: PaymentRequestTransportType.NOSTR, target: PAYEE, tags: [["n", "17"]] }],
    id,
    50,
    "sat",
    [MINT],
  ).toEncodedRequest();

type SendState = "prepared" | "pending" | "finalized" | "rolled_back";
interface FakeSend {
  id: string;
  state: SendState;
  mintUrl: string;
  amount: Amount;
  unit: string;
  createdAt: number;
  token?: { mint: string; unit: string; proofs: { id: string; amount: Amount; C: string; secret: string }[] };
}

/**
 * Coco's send operations, as far as these flows use them: state that outlives
 * the operations object and the machine, like the database does a restart.
 */
function fakeCoco() {
  const sends = new Map<string, FakeSend>();
  let reclaimWorks = true;
  let feeReads = 0;
  let heldFeeRead: { nth: number; until: Promise<void> } | null = null;
  const copy = (send: FakeSend | undefined) => (send ? { ...send } : null);
  const send = {
    prepare: vi.fn(async ({ mintUrl, amount, unit }: { mintUrl: string; amount: number; unit?: string }) => {
      const id = `op-${sends.size + 1}`;
      sends.set(id, {
        id,
        state: "prepared",
        mintUrl,
        amount: Amount.from(amount),
        unit: unit ?? "sat",
        createdAt: 1,
      });
      return copy(sends.get(id))!;
    }),
    /** A token is created here, and nowhere else. */
    execute: vi.fn(async (id: string) => {
      const operation = sends.get(id)!;
      operation.state = "pending";
      operation.token = {
        mint: operation.mintUrl,
        unit: operation.unit,
        proofs: [{ id: "00aa", amount: operation.amount, C: `02${"b".repeat(64)}`, secret: `secret-of-${id}` }],
      };
      return { operation: copy(operation)!, token: operation.token };
    }),
    get: vi.fn(async (id: string) => copy(sends.get(id))),
    cancel: vi.fn(async (id: string) => {
      sends.get(id)!.state = "rolled_back";
    }),
    reclaim: vi.fn(async (id: string) => {
      if (!reclaimWorks) throw new Error("mint unreachable");
      sends.get(id)!.state = "rolled_back";
    }),
  };
  const manager = {
    mintService: {
      keysetRepo: {
        getKeysetsByMintUrl: vi.fn(async () => {
          feeReads += 1;
          if (heldFeeRead && feeReads === heldFeeRead.nth) await heldFeeRead.until;
          return [{ id: "00aa", unit: "sat", feePpk: 0 }];
        }),
      },
    },
    mint: { getMintInfo: vi.fn(async () => ({ name: "Mint" })) },
    history: {
      getHistoryEntryById: vi.fn(async (historyId: string) => {
        const operation = [...sends.values()].find(
          (candidate) => operationHistoryId("send", candidate.id) === historyId,
        );
        return operation
          ? {
              id: historyId,
              type: "send",
              operationId: operation.id,
              mintUrl: operation.mintUrl,
              amount: 50,
              unit: operation.unit,
              state: operation.state,
            }
          : null;
      }),
    },
    ops: { send },
  };
  return {
    manager: manager as unknown as Manager,
    sends,
    tokensCreated: () => send.execute.mock.calls.length,
    reservations: () => send.prepare.mock.calls.length,
    reclaimFails: () => {
      reclaimWorks = false;
    },
    /**
     * Holds the send inside the operation, on the last read it makes before
     * it reserves anything. A tap reads the keysets twice: once for the
     * machine's own gate, then in the send.
     */
    holdSendBeforeReserve: () => {
      let open!: () => void;
      const until = new Promise<void>((resolve) => {
        open = resolve;
      });
      heldFeeRead = { nth: feeReads + 2, until };
      return { open, reached: () => feeReads >= heldFeeRead!.nth };
    },
    payeeClaims: (id: string) => {
      sends.get(id)!.state = "finalized";
    },
  };
}

/** The durable record of which send answers which request. */
function fakeLedger() {
  const records: { operationId: string; paymentRequest: string }[] = [];
  const ledger: PaymentRequestSendLedger = {
    list: vi.fn(async () => records.map((record) => ({ ...record }))),
    bind: vi.fn(async (operationId, paymentRequest) => {
      records.push({ operationId, paymentRequest });
    }),
  };
  return { ledger, records };
}

function wallet({
  coco = fakeCoco(),
  ledger = fakeLedger(),
  publish = vi.fn(async (_dm: { nprofile: string; message: string }) => {}),
  tagTakesTheWrite = true,
}: {
  coco?: ReturnType<typeof fakeCoco>;
  ledger?: ReturnType<typeof fakeLedger> | null;
  publish?: ReturnType<typeof vi.fn<(dm: { nprofile: string; message: string }) => Promise<void>>>;
  tagTakesTheWrite?: boolean;
} = {}) {
  const context: WalletContext = {
    trustedMintUrls: [MINT],
    mintBalances: { [MINT]: 500 },
    unitBalances: { sat: { [MINT]: 500 } },
    proofAmounts: {},
  };
  const adapter = {
    readPaymentRequest: vi.fn(async () => request()),
    writeToken: vi.fn(async (_token: string) => {
      if (!tagTakesTheWrite) throw new Error("Tag is read-only");
    }),
    releaseSession: vi.fn(async () => {}),
    isAvailable: vi.fn(async () => true),
  };
  const tm = createTestMachine({
    getContext: () => context,
    nfcAdapter: adapter,
    operations: createDefaultOperations({
      getManager: () => coco.manager,
      sendNostrDM: publish,
      ...(ledger ? { paymentRequestSends: ledger.ledger } : {}),
    }),
  });
  const published = () =>
    publish.mock.calls.map(([dm]) => ({
      to: dm.nprofile,
      ...(JSON.parse(dm.message) as { id?: string; proofs: { secret: string }[] }),
    }));
  return { tm, adapter, coco, ledger, publish, published };
}

const tap = (w: ReturnType<typeof wallet>, encoded = request()) =>
  w.tm.machine.scan!(encoded, { source: "nfc" });

describe("a tapped payment request is paid with one token", () => {
  it("writes the one token to the tag, and publishes nothing", async () => {
    const w = wallet();
    await tap(w);

    w.tm.assertStep("sendComplete");
    expect(w.coco.tokensCreated()).toBe(1);
    expect(w.adapter.writeToken).toHaveBeenCalledTimes(1);
    expect(w.publish).not.toHaveBeenCalled();
    // The send was recorded against its request before its token existed.
    expect(w.ledger!.records).toHaveLength(1);
    expect(w.ledger!.records[0].operationId).toBe("op-1");
    expect(paymentRequestIdentity(w.ledger!.records[0].paymentRequest)).toBe(
      paymentRequestIdentity(request()),
    );
    expect(vi.mocked(w.ledger!.ledger.bind).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(w.coco.manager.ops.send.execute).mock.invocationCallOrder[0],
    );
  });

  it("sends that same token over NIP-17 when the tag refuses the write", async () => {
    const w = wallet({ tagTakesTheWrite: false });
    await tap(w);

    w.tm.assertStep("navigateToPaymentRequest");
    expect(w.coco.tokensCreated()).toBe(1);
    expect(w.coco.reservations()).toBe(1);
    // The NUT-18 payload carries the proofs of the token the tap made, for
    // the request it read, to the request's own target.
    expect(w.published()).toEqual([
      { to: PAYEE, id: "sale-1", mint: MINT, unit: "sat", proofs: [expect.objectContaining({ secret: "secret-of-op-1", amount: 50 })] },
    ]);
    // Delivered: nothing was taken back.
    expect(w.coco.sends.get("op-1")!.state).toBe("pending");
  });

  it("takes the one token back when neither the tag nor NIP-17 takes it", async () => {
    const publish = vi.fn(async () => {
      throw new Error("no relay accepted");
    });
    const w = wallet({ tagTakesTheWrite: false, publish });
    await tap(w);

    w.tm.assertError({ code: "NFC_WRITE_FAILED" });
    expect(w.coco.tokensCreated()).toBe(1);
    expect(w.coco.sends.get("op-1")!.state).toBe("rolled_back");
  });
});

// Review finding 1. Every wait between deciding to pay and the token leaving
// is followed by a check that this tap still owns the flow.
describe("a tap that is overtaken", () => {
  it("creates one token and publishes nothing when a reset and a second tap arrive while the tag session closes", async () => {
    const w = wallet({ tagTakesTheWrite: false });
    let closed!: () => void;
    w.adapter.releaseSession.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          closed = resolve;
        }),
    );

    const first = tap(w);
    await vi.waitFor(() => expect(w.adapter.releaseSession).toHaveBeenCalledTimes(1));
    // The first tap holds a token the tag refused, and waits on the session.
    expect(w.coco.tokensCreated()).toBe(1);

    w.tm.machine.reset();
    await tap(w);
    closed();
    await first;

    // The second tap made nothing: it found the first tap's send.
    expect(w.coco.tokensCreated()).toBe(1);
    expect(w.coco.reservations()).toBe(1);
    // The first tap, overtaken, published nothing once the session closed.
    expect(w.publish).not.toHaveBeenCalled();
    expect(w.adapter.writeToken).toHaveBeenCalledTimes(1);
    w.tm.assertStep("sendComplete");
    expect(JSON.parse((w.tm.handlerCalls.at(-1)!.data as { historyEntry: string }).historyEntry)).toMatchObject({
      operationId: "op-1",
    });
  });

  it("reserves nothing when it is overtaken before its send reserves", async () => {
    const w = wallet();
    const held = w.coco.holdSendBeforeReserve();

    const first = tap(w);
    await vi.waitFor(() => expect(held.reached()).toBe(true));
    w.tm.machine.reset();
    held.open();
    await first;

    expect(w.coco.reservations()).toBe(0);
    expect(w.coco.tokensCreated()).toBe(0);
    expect(w.adapter.writeToken).not.toHaveBeenCalled();
    expect(w.publish).not.toHaveBeenCalled();
  });

  it("creates one token when a second tap of the same request pays while the first is still held", async () => {
    const w = wallet();
    const held = w.coco.holdSendBeforeReserve();

    const first = tap(w);
    await vi.waitFor(() => expect(held.reached()).toBe(true));
    w.tm.machine.reset();
    await tap(w);
    held.open();
    await first;

    expect(w.coco.tokensCreated()).toBe(1);
    expect(w.coco.reservations()).toBe(1);
    expect(w.adapter.writeToken).toHaveBeenCalledTimes(1);
    expect(w.publish).not.toHaveBeenCalled();
  });
});

// Review finding 3. A send whose outcome is unknown (the tag write may have
// landed, a relay may have taken it, and it could not be taken back) answers
// its request until it is claimed or taken back: no second token is made for
// that request, by a retap or after a restart.
describe("a request whose first send may still be out", () => {
  /** Tag refuses the write, no relay confirms, and the take-back fails. */
  const uncertainTap = async () => {
    const coco = fakeCoco();
    coco.reclaimFails();
    const ledger = fakeLedger();
    const publish = vi.fn(async (_dm: { nprofile: string; message: string }) => {
      throw new Error("publish timed out");
    });
    const w = wallet({ coco, ledger, publish, tagTakesTheWrite: false });
    await tap(w);
    w.tm.assertError({ code: "NFC_WRITE_FAILED" });
    expect(coco.sends.get("op-1")!.state).toBe("pending");
    return { coco, ledger, publish, w };
  };

  it("is not paid again by a retap: the payer is shown the first send", async () => {
    const { coco, publish, w } = await uncertainTap();
    await tap(w);

    expect(coco.tokensCreated()).toBe(1);
    expect(coco.reservations()).toBe(1);
    // Nothing more was written or published by the retap.
    expect(w.adapter.writeToken).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
    w.tm.assertStep("sendComplete");
    const shown = JSON.parse((w.tm.handlerCalls.at(-1)!.data as { historyEntry: string }).historyEntry);
    expect(shown).toMatchObject({ operationId: "op-1" });
    expect(shown.token.proofs[0].secret).toBe("secret-of-op-1");
    expect(w.tm.notificationCalls).toContainEqual({
      key: "onNfcWriteFailed",
      data: expect.objectContaining({
        stage: "prepare",
        message: expect.stringMatching(/already made ecash for this request/),
      }),
    });
  });

  it("is not paid again after a restart", async () => {
    const { coco, ledger, publish } = await uncertainTap();
    // A new app session: new operations and machine, the same stored state.
    const restarted = wallet({ coco, ledger, publish, tagTakesTheWrite: true });
    await tap(restarted);

    expect(coco.tokensCreated()).toBe(1);
    expect(coco.reservations()).toBe(1);
    expect(restarted.adapter.writeToken).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledTimes(1);
    restarted.tm.assertStep("sendComplete");
  });

  it("is not paid again when the same request is scanned and Pay is pressed, before or after a restart", async () => {
    const { coco, ledger, publish } = await uncertainTap();
    for (const session of [0, 1]) {
      const w = wallet({ coco, ledger, publish });
      await w.tm.machine.scan!(request(), { source: "qr" });
      w.tm.assertStep("navigateToPaymentRequest");
      expect(await w.tm.machine.confirmPaymentRequest()).toEqual({ kind: "alreadySent" });

      expect(coco.tokensCreated(), `session ${session}`).toBe(1);
      expect(publish).toHaveBeenCalledTimes(1);
      w.tm.assertStep("sendComplete");
      // No other rail is offered for a request that may already be paid.
      expect(w.tm.handlerCalls.map((call) => call.step)).not.toContain("chooseFallbackOption");
    }
  });

  it("recognises the request by its id, however it is spelled or encoded", async () => {
    const { coco, ledger, publish } = await uncertainTap();
    // The same sale with another description: other bytes, the same `id`.
    const respelled = new PaymentRequest(
      [{ type: PaymentRequestTransportType.NOSTR, target: PAYEE, tags: [["n", "17"]] }],
      "sale-1",
      50,
      "sat",
      [MINT],
      "Table 4",
    ).toEncodedRequest();
    expect(respelled).not.toBe(request());
    expect(paymentRequestIdentity(respelled)).toBe(paymentRequestIdentity(request()));
    expect(paymentRequestIdentity(request())).toBe("id:sale-1");

    const w = wallet({ coco, ledger, publish });
    await tap(w, respelled);
    expect(coco.tokensCreated()).toBe(1);
  });

  it("recognises a request without an id by its canonical spelling", async () => {
    const coco = fakeCoco();
    coco.reclaimFails();
    const ledger = fakeLedger();
    const publish = vi.fn(async (_dm: { nprofile: string; message: string }) => {
      throw new Error("publish timed out");
    });
    const noId = request("");
    expect(paymentRequestIdentity(noId)).toMatch(/^sha256:[0-9a-f]{64}$/);
    // Padding and alphabet are spelling, not identity.
    const unpadded = noId.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
    expect(paymentRequestIdentity(unpadded)).toBe(paymentRequestIdentity(noId));

    const first = wallet({ coco, ledger, publish, tagTakesTheWrite: false });
    await tap(first, noId);
    expect(coco.tokensCreated()).toBe(1);
    await tap(wallet({ coco, ledger, publish }), unpadded);
    expect(coco.tokensCreated()).toBe(1);
  });

  it("leaves a different request payable", async () => {
    const { coco, ledger } = await uncertainTap();
    const w = wallet({ coco, ledger });
    await tap(w, request("sale-2"));
    expect(coco.tokensCreated()).toBe(2);
    w.tm.assertStep("sendComplete");
  });

  it.each([
    ["taken back", (coco: ReturnType<typeof fakeCoco>) => coco.sends.get("op-1")!.state = "rolled_back"],
    ["claimed by the payee", (coco: ReturnType<typeof fakeCoco>) => coco.payeeClaims("op-1")],
  ])("is payable again once the first send is %s", async (_name, resolve) => {
    const { coco, ledger } = await uncertainTap();
    resolve(coco);
    const w = wallet({ coco, ledger });
    await tap(w);
    expect(coco.tokensCreated()).toBe(2);
    w.tm.assertStep("sendComplete");
  });

  // What the durable record is for: without it the guard ends with the session.
  it("is only guarded within the session when nothing durable records the send", async () => {
    const coco = fakeCoco();
    coco.reclaimFails();
    const publish = vi.fn(async (_dm: { nprofile: string; message: string }) => {
      throw new Error("publish timed out");
    });
    const first = wallet({ coco, ledger: null, publish, tagTakesTheWrite: false });
    await tap(first);
    await tap(first);
    expect(coco.tokensCreated()).toBe(1);

    const restarted = wallet({ coco, ledger: null, publish });
    await tap(restarted);
    expect(coco.tokensCreated()).toBe(2);
  });

  it("refuses to pay, reserving nothing, when the record of earlier sends cannot be read", async () => {
    const coco = fakeCoco();
    const ledger = fakeLedger();
    vi.mocked(ledger.ledger.list).mockRejectedValue(new Error("storage is corrupt"));
    const w = wallet({ coco, ledger });
    await tap(w);
    expect(coco.reservations()).toBe(0);
    w.tm.assertError({ code: "NFC_WRITE_FAILED" });
  });

  it("cancels the reservation, creating nothing, when the send cannot be recorded", async () => {
    const coco = fakeCoco();
    const ledger = fakeLedger();
    vi.mocked(ledger.ledger.bind).mockRejectedValue(new Error("storage is full"));
    const w = wallet({ coco, ledger });
    await tap(w);
    expect(coco.reservations()).toBe(1);
    expect(coco.tokensCreated()).toBe(0);
    expect(coco.sends.get("op-1")!.state).toBe("rolled_back");
    expect(w.adapter.writeToken).not.toHaveBeenCalled();
  });
});

// A scanned request paid with Pay is one token too.
describe("a scanned payment request whose NIP-17 delivery is uncertain", () => {
  it("is not paid again by scanning it again and pressing Pay", async () => {
    const coco = fakeCoco();
    coco.reclaimFails();
    const ledger = fakeLedger();
    const publish = vi.fn(async (_dm: { nprofile: string; message: string }) => {
      throw new Error("publish timed out");
    });
    const w = wallet({ coco, ledger, publish });

    await w.tm.machine.scan!(request(), { source: "qr" });
    expect(await w.tm.machine.confirmPaymentRequest()).toEqual({ kind: "undelivered", operationId: "op-1" });
    expect(coco.tokensCreated()).toBe(1);

    for (const session of [w, wallet({ coco, ledger, publish })]) {
      await session.tm.machine.scan!(request(), { source: "qr" });
      expect(await session.tm.machine.confirmPaymentRequest()).toEqual({ kind: "alreadySent" });
      expect(coco.tokensCreated()).toBe(1);
      expect(publish).toHaveBeenCalledTimes(1);
      session.tm.assertStep("sendComplete");
    }
  });
});
