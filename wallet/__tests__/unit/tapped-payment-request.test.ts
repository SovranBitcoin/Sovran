/**
 * A tapped payment request, end to end: the real machine over the real
 * default operations and a stateful stand-in for Coco, counted at the
 * operation boundary. How many tokens Coco was asked to create
 * (`ops.send.execute`, `paymentRequests.execute`), how many were written to
 * the tag, and how many NIP-17 messages were published.
 *
 * A tap is paid as on `main`: one token, written to the tag. Nothing is sent
 * over the request's transport for a tap, and no record of earlier sends is
 * kept or consulted.
 */
import { takeRollbackIntent } from "../../src/operations/rollbackIntent";
import { Amount, decodePaymentRequest, PaymentRequest, PaymentRequestTransportType } from "@cashu/cashu-ts";
import { operationHistoryId, type HistoryEntry, type Manager } from "@cashu/coco-core";
import { nip19 } from "nostr-tools";
import { describe, expect, it, vi } from "vitest";

import { createTestMachine } from "../_harness/createTestMachine";
import {
  heldOperationIdOf,
  SendHeldError,
  NOSTR_TRANSPORT_UNSUPPORTED,
  PAYMENT_REQUEST_UNDELIVERABLE,
  RESERVATION_HELD,
} from "../../src/errors";
import { decodePaymentRequestInfo, paymentRequestDelivery } from "../../src/payment-request";
import { decorateEntry } from "../../src/screen-actions/createManager";
import { createDefaultOperations } from "../../src/operations/defaultOperations";
import { isCancellablePendingEcash } from "../../src/history";
import type { WalletContext } from "../../src/types";

const MINT = "https://mint1.example.com";
const PAYEE = "nprofile1qqs2h2at4w46h2at4w46h2at4w46h2at4w46h2at4w46h2at4w46h2cw843ks";

const nostr = (...nips: string[]) => [
  {
    type: PaymentRequestTransportType.NOSTR,
    target: PAYEE,
    ...(nips.length ? { tags: [["n", ...nips]] } : {}),
  },
];

/** A request as a terminal shows it. */
const request = ({
  amount = 50,
  transports = nostr("17"),
}: {
  amount?: number;
  transports?: ReturnType<typeof nostr>;
} = {}) =>
  new PaymentRequest(transports, "sale-1", amount, "sat", [MINT]).toEncodedRequest();

type SendState = "prepared" | "pending" | "finalized" | "rolled_back";
interface FakeSend {
  id: string;
  state: SendState;
  mintUrl: string;
  amount: Amount;
  unit: string;
  createdAt: number;
  /** The stored proofs it selected, which the wallet reads back before a token is made. */
  inputProofSecrets: string[];
  token?: { mint: string; unit: string; proofs: { id: string; amount: Amount; C: string; secret: string }[] };
}

/**
 * Coco's send operations, as far as these flows use them: state that outlives
 * the operations object and the machine, like the database does a restart.
 */
function fakeCoco() {
  const sends = new Map<string, FakeSend>();
  let reclaimWorks = true;
  let cancelWorks = true;
  let heldPrepare: Promise<void> | null = null;
  let feeReads = 0;
  let heldFeeRead: { nth: number; until: Promise<void> } | null = null;
  const copy = (send: FakeSend | undefined) => (send ? { ...send } : null);
  const reserve = (mintUrl: string, amount: number, unit = "sat") => {
    const id = `op-${sends.size + 1}`;
    sends.set(id, { id, state: "prepared", mintUrl, amount: Amount.from(amount), unit, createdAt: 1, inputProofSecrets: [`held-by-${id}`] });
    return copy(sends.get(id))!;
  };
  /** A token is created here, and nowhere else. */
  const createToken = (id: string) => {
    const operation = sends.get(id)!;
    operation.state = "pending";
    operation.token = {
      mint: operation.mintUrl,
      unit: operation.unit,
      proofs: [{ id: "00aa", amount: operation.amount, C: `02${"b".repeat(64)}`, secret: `secret-of-${id}` }],
    };
    return { operation: copy(operation)!, token: operation.token };
  };
  const send = {
    prepare: vi.fn(async ({ mintUrl, amount, unit }: { mintUrl: string; amount: number; unit?: string }) => {
      // The reservation is saved, then the call takes its time to return.
      const reserved = reserve(mintUrl, amount, unit);
      if (heldPrepare) await heldPrepare;
      return reserved;
    }),
    execute: vi.fn(async (id: string) => createToken(id)),
    get: vi.fn(async (id: string) => copy(sends.get(id))),
    cancel: vi.fn(async (id: string) => {
      if (!cancelWorks) throw new Error("database is locked");
      sends.get(id)!.state = "rolled_back";
    }),
    reclaim: vi.fn(async (id: string) => {
      if (!reclaimWorks) throw new Error("mint unreachable");
      sends.get(id)!.state = "rolled_back";
    }),
  };
  // Coco's payment-request API for a request without a Nostr transport: it
  // creates the token and, with no transport at all, hands it back in-band.
  const paymentRequests = {
    parse: vi.fn(async (encoded: string) => ({
      encoded,
      paymentRequest: PaymentRequest.fromEncodedRequest(encoded),
    })),
    prepare: vi.fn(async (_parsed: unknown, { mintUrl, amount }: { mintUrl: string; amount: { amount: number; unit: string } }) => ({
      sendOperation: reserve(mintUrl, amount.amount, amount.unit),
    })),
    execute: vi.fn(async ({ sendOperation }: { sendOperation: { id: string } }) => ({
      type: "inband" as const,
      ...createToken(sendOperation.id),
    })),
  };
  const manager = {
    proofRepository: {
      getProofsBySecrets: vi.fn(async (_mintUrl: string, secrets: string[]) =>
        [...sends.values()]
          .filter((send) => send.inputProofSecrets.some((held) => secrets.includes(held)))
          .map((send) => ({ id: "00aa", amount: send.amount, unit: send.unit, secret: send.inputProofSecrets[0] })),
      ),
    },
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
    paymentRequests,
  };
  return {
    manager: manager as unknown as Manager,
    sends,
    tokensCreated: () => send.execute.mock.calls.length + paymentRequests.execute.mock.calls.length,
    reservations: () => send.prepare.mock.calls.length + paymentRequests.prepare.mock.calls.length,
    reclaimFails: () => {
      reclaimWorks = false;
    },
    cancelFails: () => {
      cancelWorks = false;
    },
    cancelAttempts: () => send.cancel.mock.calls.length,
    /** Holds the send after its reservation is saved and before it returns. */
    holdSendAfterReserve: () => {
      let open!: () => void;
      heldPrepare = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { open, reached: () => send.prepare.mock.calls.length > 0 };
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
  };
}

function wallet({
  coco = fakeCoco(),
  tagTakesTheWrite = true,
}: {
  coco?: ReturnType<typeof fakeCoco>;
  tagTakesTheWrite?: boolean;
} = {}) {
  const publish = vi.fn(async (_dm: { nprofile: string; message: string }) => {});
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
  const operations = createDefaultOperations({
    getManager: () => coco.manager,
    sendNostrDM: publish,
  });
  const tm = createTestMachine({
    getContext: () => context,
    nfcAdapter: adapter,
    operations,
  });
  const published = () =>
    publish.mock.calls.map(([dm]) => ({
      to: dm.nprofile,
      ...(JSON.parse(dm.message) as { id?: string; proofs: { secret: string }[] }),
    }));
  return { tm, adapter, coco, publish, published, operations };
}

const tap = (w: ReturnType<typeof wallet>, encoded = request()) =>
  w.tm.machine.scan!(encoded, { source: "nfc" });

// A public receiver key with no funds. cashu-ts rc.14 encoded the same
// 8-sat receiver lock in both wire formats. The rc.4 payer cannot honour it.
const unsupportedLocks = [
  "creqAo2FhCGF1Y3NhdGdudXRyb290oWFreEIwMmY5MzA4YTAxOTI1OGMzMTA0OTM0NGY4NWY4OWQ1MjI5YjUzMWM4NDU4MzZmOTliMDg2MDFmMTEzYmNlMDM2Zjk=",
  "CREQB1QGQQSQQQQQQQQQQQPQPSQQGQPVQZGQGQYYP0JVY2QXF93SCSFY6YLP0CN4FZNDF3EPZCXMUEKZRQRUGNHNSRD7GU3UDJE",
];

it.each(unsupportedLocks)("rejects a nutroot request before reserving proofs (%#)", async (paymentRequest) => {
  const w = wallet();
  const payment = { paymentRequest, mintUrl: MINT, amount: 8, unit: "sat" };
  // Stop at the reservation boundary even on a broken implementation.
  vi.mocked(w.coco.manager.ops.send.prepare).mockRejectedValue(new Error("unexpected reservation"));
  vi.mocked(w.coco.manager.paymentRequests.prepare).mockRejectedValue(new Error("unexpected reservation"));

  expect(() => decodePaymentRequest(paymentRequest)).toThrow(/nutroot/i);
  expect(decodePaymentRequestInfo(paymentRequest)).toBeNull();
  await expect(w.operations.executeNfcSend!(payment)).rejects.toThrow(/invalid payment request/i);
  await expect(w.operations.executePaymentRequest!(payment)).rejects.toThrow(/invalid payment request/i);
  expect(w.coco.reservations()).toBe(0);
  expect(w.publish).not.toHaveBeenCalled();
});

it.each([
  ["null", [0xf6]],
  ["empty map", [0xa0]],
  ["unknown kind", [0xa2, 0x61, 0x6b, 0x63, 0x42, 0x41, 0x44, 0x61, 0x64, 0x61, 0x78]],
] as const)("refuses a nutroot request with an unusable NUT-10 alternative (%s)", async (_name, field) => {
  // Add a fourth entry, "nut10", to the rc.14 nutroot-only CBOR fixture.
  const bytes = Buffer.from(unsupportedLocks[0]!.slice(5), "base64url");
  const malformed = Buffer.concat([
    Buffer.from([0xa4]), bytes.subarray(1), Buffer.from([0x65]), Buffer.from("nut10"),
    Buffer.from(field),
  ]);
  const paymentRequest = `creqA${malformed.toString("base64url")}`;
  const w = wallet();
  expect(decodePaymentRequestInfo(paymentRequest)).toBeNull();
  await expect(w.operations.executePaymentRequest!({
    paymentRequest, mintUrl: MINT, amount: 8, unit: "sat",
  })).rejects.toThrow(/invalid payment request/i);
  expect(w.coco.reservations()).toBe(0);
});

it("keeps ordinary requests and the fee-only check payable, and refuses an undecodable request", async () => {
  const { operations } = wallet();
  const check = (paymentRequest?: string) =>
    operations.paymentRequestPayabilityFrom!({ mintUrl: MINT, unit: "sat", paymentRequest });
  expect(await check()).toEqual({ payable: true });
  expect(await check(request())).toEqual({ payable: true });
  expect(await check(unsupportedLocks[0])).toMatchObject({ payable: false });
});

describe("a tapped payment request is paid by writing one token to its tag", () => {
  // Whatever the request says about transports, the tag it was read from is
  // the way back (Numo's unified tab and macadamia both put a nostr request
  // on a tag that takes the write). `["n","4"]` is a transport a scanned
  // request would be refused for; a tap never uses the transport.
  it.each([
    ["a NIP-17 transport", nostr("17")],
    ["a Nostr transport with no `n` tag", nostr()],
    ["a Nostr transport for a NIP this wallet does not send", nostr("4")],
    ["no transport", []],
  ])("with %s", async (_name, transports) => {
    const w = wallet();
    await tap(w, request({ transports }));

    w.tm.assertStep("sendComplete");
    expect(w.coco.tokensCreated()).toBe(1);
    expect(w.coco.reservations()).toBe(1);
    expect(w.adapter.writeToken).toHaveBeenCalledTimes(1);
    expect(w.publish).not.toHaveBeenCalled();
    expect(w.coco.sends.get("op-1")!.state).toBe("pending");
  });

  // minibits' tag is read-only. Paying it by tap is not supported: the
  // refused write is a failed write, and the token is taken back.
  it("takes the token back when the tag refuses the write, and publishes nothing", async () => {
    const w = wallet({ tagTakesTheWrite: false });
    await tap(w);

    w.tm.assertError({ code: "NFC_WRITE_FAILED" });
    expect(w.coco.tokensCreated()).toBe(1);
    expect(w.adapter.writeToken).toHaveBeenCalledTimes(1);
    expect(w.publish).not.toHaveBeenCalled();
    expect(w.coco.sends.get("op-1")!.state).toBe("rolled_back");
  });

  it("publishes nothing when the refused token cannot be taken back either", async () => {
    const coco = fakeCoco();
    coco.reclaimFails();
    const w = wallet({ coco, tagTakesTheWrite: false });
    await tap(w);

    w.tm.assertError({ code: "NFC_WRITE_FAILED" });
    expect(w.publish).not.toHaveBeenCalled();
    expect(coco.sends.get("op-1")!.state).toBe("pending");
  });

  // As on main: nothing records which request a send answered, so a second
  // tap is a second payment. See the PR for what Coco needs before this can
  // be guarded.
  it("pays a second tap of the same request as its own payment", async () => {
    const w = wallet();
    await tap(w);
    await tap(w);
    expect(w.coco.tokensCreated()).toBe(2);
    expect(w.adapter.writeToken).toHaveBeenCalledTimes(2);
  });
});

describe("a tap that is overtaken", () => {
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

  const overtakenWhileReserving = async (w: ReturnType<typeof wallet>) => {
    const held = w.coco.holdSendAfterReserve();
    const first = tap(w);
    await vi.waitFor(() => expect(held.reached()).toBe(true));
    w.tm.machine.reset();
    held.open();
    await first;
  };
  const heldNotices = (w: ReturnType<typeof wallet>) =>
    w.tm.notificationCalls.filter((call) => call.key === "onNfcWriteFailed");

  it("cancels the reservation and says nothing when it is overtaken while reserving", async () => {
    const w = wallet();
    await overtakenWhileReserving(w);

    expect(w.coco.sends.get("op-1")!.state).toBe("rolled_back");
    expect(w.coco.tokensCreated()).toBe(0);
    expect(heldNotices(w)).toEqual([]);
  });

  // The reservation would not cancel: the ecash stays set aside under a
  // `prepared` send, which history lists with its Cancel action. The payer
  // is told, although the tap itself is long gone.
  it("tells the payer when the reservation it left behind will not cancel", async () => {
    const w = wallet();
    w.coco.cancelFails();
    await overtakenWhileReserving(w);

    expect(w.coco.sends.get("op-1")!.state).toBe("prepared");
    expect(w.coco.cancelAttempts()).toBe(3);
    expect(w.coco.tokensCreated()).toBe(0);
    expect(w.adapter.writeToken).not.toHaveBeenCalled();
    expect(heldNotices(w)).toEqual([
      {
        key: "onNfcWriteFailed",
        // It names the send, so the notice can open it wherever it is filed.
        data: {
          message: RESERVATION_HELD,
          authored: true,
          rolledBack: false,
          stage: "prepare",
          operationId: "op-1",
        },
      },
    ]);
    // The history list puts a `prepared` send under Pending and offers its
    // Cancel there (the row's swipe, and "Cancel pending"), which releases it.
    const row = { id: "send:op-1", type: "send", state: "prepared", operationId: "op-1" };
    expect(isCancellablePendingEcash(row as unknown as HistoryEntry)).toBe(true);
  });
});

// macadamia can put a request without an amount on its tag. The tag is let
// go, the payer enters the amount, and Pay then pays like a scanned request.
describe("a tapped payment request without an amount", () => {
  const amountless = (transports: ReturnType<typeof nostr>) =>
    new PaymentRequest(transports, "sale-1", undefined, "sat", [MINT]).toEncodedRequest();

  it("reserves nothing and lets the tag go until the payer has entered an amount and pressed Pay", async () => {
    const w = wallet();
    await tap(w, amountless([]));

    w.tm.assertStep("enterAmount");
    expect(w.adapter.releaseSession).toHaveBeenCalledTimes(1);
    expect(w.coco.reservations()).toBe(0);

    await w.tm.machine.enterAmount({ value: 21, unit: "sat" }, MINT);
    w.tm.assertStep("navigateToPaymentRequest");
    expect(w.coco.reservations()).toBe(0);
    expect(w.adapter.writeToken).not.toHaveBeenCalled();
  });

  it("hands the payer the token when the request names no transport", async () => {
    const w = wallet();
    await tap(w, amountless([]));
    await w.tm.machine.enterAmount({ value: 21, unit: "sat" }, MINT);
    expect(await w.tm.machine.confirmPaymentRequest()).toEqual({ kind: "handOver" });

    w.tm.assertStep("paymentRequestHandOver");
    expect(w.coco.tokensCreated()).toBe(1);
    const shown = JSON.parse((w.tm.handlerCalls.at(-1)!.data as { historyEntry: string }).historyEntry);
    expect(shown.token.proofs[0].secret).toBe("secret-of-op-1");
    // The tag session ended with the amount step: nothing is written to it.
    expect(w.adapter.writeToken).not.toHaveBeenCalled();
    expect(w.publish).not.toHaveBeenCalled();
  });

  it("pays over NIP-17, once, when the request offers it", async () => {
    const w = wallet();
    await tap(w, amountless(nostr("17")));
    await w.tm.machine.enterAmount({ value: 21, unit: "sat" }, MINT);
    expect(await w.tm.machine.confirmPaymentRequest()).toEqual({ kind: "delivered" });

    expect(w.coco.tokensCreated()).toBe(1);
    expect(w.published()).toEqual([
      {
        to: PAYEE,
        id: "sale-1",
        mint: MINT,
        unit: "sat",
        proofs: [expect.objectContaining({ secret: "secret-of-op-1", amount: 21 })],
      },
    ]);
    expect(w.adapter.writeToken).not.toHaveBeenCalled();
  });
});

// NUT-18 lists transports by the payee's preference. Which Nostr transport is
// answered, and whose name is on the screens, is one choice: the first in the
// request's order this wallet can use. An untagged Nostr transport is usable
// (NIP-17, as macadamia writes it); one tagged for other NIPs is skipped.
describe("a scanned request that lists several Nostr transports", () => {
  const inbox = (hex: string) => nip19.nprofileEncode({ pubkey: hex, relays: ["wss://relay.example"] });
  const A = "aa".repeat(32);
  // On the curve, as a real key is: the x of secret key 2.
  const B = "c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
  const transport = (hex: string, ...nips: string[]) => ({
    type: PaymentRequestTransportType.NOSTR,
    target: inbox(hex),
    ...(nips.length ? { tags: [["n", ...nips]] } : {}),
  });
  const scan = async (transports: ReturnType<typeof transport>[]) => {
    const w = wallet();
    const encoded = new PaymentRequest(transports, "sale-1", 50, "sat", [MINT]).toEncodedRequest();
    await w.tm.machine.scan!(encoded, { source: "qr" });
    return w;
  };
  /** Whose name the preview screen was opened with. */
  const shown = (w: ReturnType<typeof wallet>) =>
    (w.tm.handlerCalls.find((call) => call.step === "navigateToPaymentRequest")?.data as
      | { recipientPubkey?: string }
      | undefined)?.recipientPubkey;

  it.each([
    ["an untagged inbox, then one tagged NIP-17", [transport(A), transport(B, "17")], A],
    ["an inbox tagged NIP-04, then one tagged NIP-17", [transport(A, "4"), transport(B, "17")], B],
    ["an inbox tagged NIP-17, then an untagged one", [transport(A, "17"), transport(B)], A],
  ])("%s: shows and pays the same one", async (_name, transports, payee) => {
    const w = await scan(transports);

    w.tm.assertStep("navigateToPaymentRequest");
    expect(shown(w)).toBe(payee);
    expect(w.tm.machine.getContext().recipientPubkey).toBe(payee);

    expect(await w.tm.machine.confirmPaymentRequest()).toEqual({ kind: "delivered" });
    expect(w.published().map(({ to }) => to)).toEqual([inbox(payee)]);
    expect(w.coco.tokensCreated()).toBe(1);
  });

  it("an inbox tagged NIP-04 only: names nobody, and Pay is declined before anything is reserved", async () => {
    const w = await scan([transport(A, "4")]);

    w.tm.assertStep("navigateToPaymentRequest");
    expect(shown(w)).toBeUndefined();

    expect(await w.tm.machine.confirmPaymentRequest()).toEqual({ kind: "failed" });
    expect(w.coco.reservations()).toBe(0);
    expect(w.publish).not.toHaveBeenCalled();
    expect(w.tm.notificationCalls.find((call) => call.key === "onPaymentFailed")?.data).toMatchObject({
      message: NOSTR_TRANSPORT_UNSUPPORTED,
      authored: true,
    });
  });
});

// Where a request's ecash goes is asked once (`paymentRequestDelivery`), by
// the send and by everything that shows or records it. Coco posts to an HTTP
// endpoint wherever the request lists one, so a request that lists both is
// shown, labelled and recorded as that, not as its Nostr inbox.
describe("what a scanned request shows and records is where its ecash goes", () => {
  const A = "aa".repeat(32);
  // On the curve, as a real key is: the x of secret key 2.
  const B = "c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
  const inbox = (hex: string) => nip19.nprofileEncode({ pubkey: hex, relays: ["wss://relay.example"] });
  const viaNostr = (hex: string, ...nips: string[]) => ({
    type: PaymentRequestTransportType.NOSTR,
    target: inbox(hex),
    ...(nips.length ? { tags: [["n", ...nips]] } : {}),
  });
  const post = { type: PaymentRequestTransportType.POST, target: "https://pay.example.com/tokens" };
  type Listed = typeof post | ReturnType<typeof viaNostr>;
  const encode = (transports: Listed[]) =>
    new PaymentRequest(transports, "sale-1", 50, "sat", [MINT]).toEncodedRequest();
  const label = (encoded: string) =>
    decorateEntry({ id: "preview", metadata: { paymentRequest: encoded } }, "en")?.transportLabel;

  it.each<{
    name: string;
    transports: Listed[];
    goesTo: "post" | "nostr" | "handOver";
    payee?: string;
    shownLabel: string;
  }>([
    { name: "[POST, Nostr]", transports: [post, viaNostr(A, "17")], goesTo: "post", shownLabel: "HTTP POST to pay.example.com" },
    { name: "[Nostr, POST]", transports: [viaNostr(A, "17"), post], goesTo: "post", shownLabel: "HTTP POST to pay.example.com" },
    { name: "[untagged A, tagged-17 B]", transports: [viaNostr(A), viaNostr(B, "17")], goesTo: "nostr", payee: A, shownLabel: "Nostr" },
    { name: "[tagged-4 A, tagged-17 B]", transports: [viaNostr(A, "4"), viaNostr(B, "17")], goesTo: "nostr", payee: B, shownLabel: "Nostr" },
    { name: "no transport", transports: [], goesTo: "handOver", shownLabel: "Inband" },
  ])("$name", async ({ transports, goesTo, payee, shownLabel }) => {
    const w = wallet();
    const encoded = encode(transports);
    const delivery = paymentRequestDelivery(decodePaymentRequestInfo(encoded)!);
    expect(delivery.via).toBe(goesTo);
    if (delivery.via === "post") expect(delivery.host).toBe("pay.example.com");

    await w.tm.machine.scan!(encoded, { source: "qr" });
    w.tm.assertStep("navigateToPaymentRequest");
    // Shown: a Nostr payee only when the ecash goes to that inbox.
    expect(w.tm.machine.getContext().recipientPubkey).toBe(payee);
    expect(label(encoded)).toBe(shownLabel);

    // Delivered: where the screens said.
    const outcome = await w.tm.machine.confirmPaymentRequest();
    expect(w.published().map(({ to }) => to)).toEqual(payee ? [inbox(payee)] : []);
    expect(w.coco.manager.paymentRequests.execute).toHaveBeenCalledTimes(payee ? 0 : 1);
    expect(w.coco.tokensCreated()).toBe(1);

    // Recorded: the same.
    const recorded = JSON.parse(
      (await w.operations.executePaymentRequest!({
        mintUrl: MINT,
        paymentRequest: encoded,
        amount: 50,
        unit: "sat",
      })).historyEntry,
    ) as { metadata?: { transportType?: string; nostrSent?: string } };
    // A hand-over is named as one before its indicator is closed, so the
    // close is not read as a cancellation; a delivery names no hand-over.
    const closes = w.tm.notificationCalls
      .map((call) => call.key)
      .filter((key) => key === "onPaymentHandedOver" || key === "onPaymentCancelled");
    expect(closes).toEqual(goesTo === "handOver" ? ["onPaymentHandedOver", "onPaymentCancelled"] : []);
    if (goesTo === "handOver") {
      expect(outcome).toMatchObject({ kind: "handOver" });
      expect(recorded.metadata?.transportType).toBeUndefined();
    } else {
      expect(outcome).toEqual({ kind: "delivered" });
      expect(recorded.metadata?.transportType).toBe(goesTo === "post" ? "http" : "nostr");
      expect(recorded.metadata?.nostrSent).toBe(goesTo === "nostr" ? "true" : undefined);
    }
  });

  it("records a delivered send from its saved row, token and all", async () => {
    const w = wallet();
    const token = { mint: MINT, unit: "sat", proofs: [{ id: "00aa", amount: 50, C: `02${"b".repeat(64)}`, secret: "s" }] };
    const history = vi.mocked(w.coco.manager.history.getHistoryEntryById);
    const savedRow = history.getMockImplementation()!;
    history.mockImplementation(async (historyId) => {
      const row = await savedRow(historyId);
      return row ? ({ ...row, token } as unknown as HistoryEntry) : null;
    });

    const recorded = JSON.parse(
      (await w.operations.executePaymentRequest!({
        mintUrl: MINT,
        paymentRequest: encode([viaNostr(B, "17")]),
        amount: 50,
        unit: "sat",
      })).historyEntry,
    ) as { id?: string; operationId?: string; token?: unknown; metadata?: { phase?: string } };
    expect(recorded.operationId).toBe("op-1");
    expect(recorded.id).toBe(operationHistoryId("send", "op-1"));
    expect(recorded.token).toEqual(token);
    expect(recorded.metadata?.phase).toBe("delivered");
  });

  it("[tagged-4 A] alone: goes nowhere, names nobody, and says so on every surface", async () => {
    const w = wallet();
    const encoded = encode([viaNostr(A, "4")]);
    expect(paymentRequestDelivery(decodePaymentRequestInfo(encoded)!)).toEqual({
      via: "none",
      reason: NOSTR_TRANSPORT_UNSUPPORTED,
    });
    await w.tm.machine.scan!(encoded, { source: "qr" });
    expect(w.tm.machine.getContext().recipientPubkey).toBeUndefined();
    expect(label(encoded)).toBe("Not supported");
    expect(await w.tm.machine.confirmPaymentRequest()).toEqual({ kind: "failed" });
    expect(w.coco.reservations()).toBe(0);
  });

  // A target that is not a hex key, an npub or an nprofile cannot be sent
  // to. It is skipped like a transport for another NIP, so it neither masks a
  // readable one listed after it nor costs a token that has to be taken back.
  const unreadable = { type: PaymentRequestTransportType.NOSTR, target: "nprofile1notakey" };

  it("[unreadable A, valid B]: B is shown and paid", async () => {
    const w = wallet();
    const encoded = encode([unreadable, viaNostr(B, "17")]);
    await w.tm.machine.scan!(encoded, { source: "qr" });
    expect(w.tm.machine.getContext().recipientPubkey).toBe(B);
    expect(label(encoded)).toBe("Nostr");
    expect(await w.tm.machine.confirmPaymentRequest()).toEqual({ kind: "delivered" });
    expect(w.published().map(({ to }) => to)).toEqual([inbox(B)]);
    expect(w.coco.tokensCreated()).toBe(1);
  });

  // A target can decode and still name nobody: an npub that carries one
  // byte, or 32 bytes that are not the x of any point on the curve. A message
  // cannot be encrypted to either, so neither is chosen.
  it.each([
    ["an npub that decodes to a one-byte key", "npub14vcr2qpt"],
    ["64 hex characters that are no public key", "cd".repeat(32)],
  ])("[%s, valid B]: B is shown and paid; alone, it is declined", async (_name, target) => {
    const noKey = { type: PaymentRequestTransportType.NOSTR, target };
    const w = wallet();
    await w.tm.machine.scan!(encode([noKey, viaNostr(B, "17")]), { source: "qr" });
    expect(w.tm.machine.getContext().recipientPubkey).toBe(B);
    expect(await w.tm.machine.confirmPaymentRequest()).toEqual({ kind: "delivered" });
    expect(w.published().map(({ to }) => to)).toEqual([inbox(B)]);

    const alone = wallet();
    await alone.tm.machine.scan!(encode([noKey]), { source: "qr" });
    expect(alone.tm.machine.getContext().recipientPubkey).toBeUndefined();
    expect(await alone.tm.machine.confirmPaymentRequest()).toEqual({ kind: "failed" });
    expect(alone.coco.reservations()).toBe(0);
  });

  // A `nostr:` prefix is spelling, not a different target: the screen names
  // that payee, so the send goes to them (the app's sender reads it the same).
  it("a `nostr:`-prefixed target is named and paid like the bare one", async () => {
    const w = wallet();
    const target = `nostr:${nip19.npubEncode(A)}`;
    const encoded = encode([{ type: PaymentRequestTransportType.NOSTR, target }]);
    await w.tm.machine.scan!(encoded, { source: "qr" });
    expect(w.tm.machine.getContext().recipientPubkey).toBe(A);
    expect(await w.tm.machine.confirmPaymentRequest()).toEqual({ kind: "delivered" });
    expect(w.published().map(({ to }) => to)).toEqual([target]);
  });

  it("[unreadable A] alone: declined before anything is reserved", async () => {
    const w = wallet();
    const encoded = encode([unreadable]);
    expect(paymentRequestDelivery(decodePaymentRequestInfo(encoded)!)).toEqual({
      via: "none",
      reason: PAYMENT_REQUEST_UNDELIVERABLE,
    });
    await w.tm.machine.scan!(encoded, { source: "qr" });
    expect(label(encoded)).toBe("Not supported");
    expect(await w.tm.machine.confirmPaymentRequest()).toEqual({ kind: "failed" });
    expect(w.coco.reservations()).toBe(0);
    expect(w.publish).not.toHaveBeenCalled();
  });

  it("a transport of a kind this wallet does not know is not payable either", () => {
    expect(
      paymentRequestDelivery({ transports: [{ type: "carrier-pigeon", target: "x" }] }),
    ).toEqual({ via: "none", reason: PAYMENT_REQUEST_UNDELIVERABLE });
  });
});

// A send that fails while making its token cancels its reservation. When
// that cancel fails too, the failure still reaches the caller as it was
// thrown, and names the send that is left holding the ecash.
describe("a tapped send that fails and cannot release what it reserved", () => {
  const failingSend = (cancelWorks: boolean) => {
    const w = wallet();
    if (!cancelWorks) w.coco.cancelFails();
    const failure = new Error("mint returned 500");
    vi.mocked(w.coco.manager.ops.send.execute).mockRejectedValueOnce(failure);
    return { w, failure };
  };
  const send = (w: ReturnType<typeof wallet>) =>
    w.operations.executeNfcSend!({ mintUrl: MINT, amount: 50, unit: "sat" }).then(
      () => null,
      (error: unknown) => error,
    );

  it("names the held send on the error it throws", async () => {
    const { w, failure } = failingSend(false);
    const thrown = await send(w);
    expect(thrown).toBe(failure);
    expect(w.coco.cancelAttempts()).toBe(1);
    expect(heldOperationIdOf(thrown)).toBe("op-1");
    expect(w.coco.sends.get("op-1")?.state).toBe("prepared");
  });

  it("names nothing when the reservation was cancelled", async () => {
    const { w, failure } = failingSend(true);
    const thrown = await send(w);
    expect(thrown).toBe(failure);
    expect(heldOperationIdOf(thrown)).toBeUndefined();
    expect(w.coco.sends.get("op-1")?.state).toBe("rolled_back");
  });

  // The notes it selected cannot leave as they are (the store no longer has
  // them), and the refusal's own cancel fails: the same ecash is still held.
  it("names the held send when its selection is refused and will not cancel", async () => {
    const { w } = failingSend(false);
    vi.mocked(
      (w.coco.manager as unknown as { proofRepository: { getProofsBySecrets: () => Promise<unknown[]> } })
        .proofRepository.getProofsBySecrets,
    ).mockResolvedValueOnce([]);
    const thrown = await send(w);
    expect(thrown).toBeInstanceOf(SendHeldError);
    expect(heldOperationIdOf(thrown)).toBe("op-1");
    expect(w.coco.manager.ops.send.execute).not.toHaveBeenCalled();
  });
});

// Coco reports every cancel with the event a failed payment is told from. The
// ones the wallet makes itself are recorded as asked for while they run.
describe("a rollback the wallet makes itself is not told as a failed payment", () => {
  const recordIntent = (w: ReturnType<typeof wallet>, call: "cancel" | "reclaim") => {
    const seen: unknown[] = [];
    const original = vi.mocked(w.coco.manager.ops.send[call]).getMockImplementation()!;
    vi.mocked(w.coco.manager.ops.send[call]).mockImplementation(async (id: string) => {
      seen.push(takeRollbackIntent(id));
      await (original as (id: string) => Promise<void>)(id);
    });
    return seen;
  };

  it("a refused selection", async () => {
    const w = wallet();
    const seen = recordIntent(w, "cancel");
    vi.mocked(
      (w.coco.manager as unknown as { proofRepository: { getProofsBySecrets: () => Promise<unknown[]> } })
        .proofRepository.getProofsBySecrets,
    ).mockResolvedValueOnce([]);
    await expect(
      w.operations.executeNfcSend!({ mintUrl: MINT, amount: 50, unit: "sat" }),
    ).rejects.toThrow();
    expect(seen).toEqual(["internal"]);
  });

  it("a tap overtaken while it was reserving", async () => {
    const w = wallet();
    const seen = recordIntent(w, "cancel");
    let checks = 0;
    await expect(
      w.operations.executeNfcSend!({
        mintUrl: MINT,
        amount: 50,
        unit: "sat",
        paymentRequest: request(),
        isCurrent: () => (checks += 1) === 1,
      }),
    ).rejects.toThrow(/superseded/);
    expect(seen).toEqual(["internal"]);
  });

  it("but the cancel of a send that failed is a failure", async () => {
    const w = wallet();
    const seen = recordIntent(w, "cancel");
    vi.mocked(w.coco.manager.ops.send.execute).mockRejectedValueOnce(new Error("mint returned 500"));
    await expect(
      w.operations.executeNfcSend!({ mintUrl: MINT, amount: 50, unit: "sat" }),
    ).rejects.toThrow("mint returned 500");
    expect(seen).toEqual([undefined]);
  });
});
