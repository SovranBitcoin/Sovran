/**
 * DO NOT modify tests to make them pass.
 * Tests define expected behavior — they are the specification.
 * If a test fails, fix the implementation, not the test.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * default-operations.test.ts — executePaymentRequest Nostr transport
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Tests that the built-in executePaymentRequest operation correctly
 * dispatches Nostr DMs when the payment request uses Nostr transport.
 * This was a regression: the Nostr callback was replaced with a no-op
 * during refactoring, causing tokens to never be delivered.
 */

import { describe, it, expect, vi } from "vitest";
import {
  Amount,
  PaymentRequest,
  PaymentRequestTransportType,
  decodePaymentRequest,
  getEncodedToken,
} from "@cashu/cashu-ts";
import type { Manager } from "@cashu/coco-core";
import { createDefaultOperations } from "../../src/operations/defaultOperations";
import { PaymentRequestUndeliveredError } from "../../src/errors";

import { defaultDetectors } from "../../src/detectors";

const MINT1 = "https://mint1.example.com";

interface MockManagerOverrides {
  history?: Record<string, unknown>;
  wallet?: Record<string, unknown>;
  mint?: Record<string, unknown>;
  ops?: {
    send?: Record<string, unknown>;
    mint?: Record<string, unknown>;
  } & Record<string, unknown>;
  paymentRequests?: Record<string, unknown>;
  send?: Record<string, unknown>;
  quotes?: {
    mint?: Record<string, unknown>;
  } & Record<string, unknown>;
}

function createMockManager(overrides: MockManagerOverrides = {}) {
  const mockToken = {
    proofs: [{ id: "proof-1", amount: Amount.from(100), C: "abc", secret: "def" }],
  };

  return {
    mintService: {
      keysetRepo: {
        getKeysetsByMintUrl: vi.fn().mockResolvedValue([
          { id: "sat-keyset", unit: "sat", feePpk: 0 },
          { id: "usd-keyset", unit: "usd", feePpk: 0 },
        ]),
      },
    },
    history: {
      getHistoryEntryById: vi.fn().mockResolvedValue({
        id: "send:op-1",
        type: "send",
        operationId: "op-1",
        mintUrl: MINT1,
        amount: 100,
        state: "pending",
      }),
      getPaginatedHistory: vi.fn().mockResolvedValue([
        {
          id: "op-1",
          type: "send",
          operationId: "op-1",
          mintUrl: MINT1,
          amount: 100,
          state: "pending",
        },
      ]),
      ...overrides?.history,
    },
    wallet: {
      ...overrides?.wallet,
    },
    mint: {
      addMint: vi.fn(),
      isTrustedMint: vi.fn().mockResolvedValue(true),
      getMintInfo: vi.fn().mockResolvedValue({ name: "Mock Mint" }),
      ...overrides?.mint,
    },
    ops: {
      send: {
        prepare: vi.fn().mockResolvedValue({ id: "prepared-send-1" }),
        execute: vi.fn().mockResolvedValue({
          operation: { id: "op-1", createdAt: Date.now() },
          token: mockToken,
        }),
        get: vi.fn(),
        cancel: vi.fn(),
        reclaim: vi.fn(),
        ...overrides?.ops?.send,
      },
      mint: {
        prepare: vi.fn(),
        ...overrides?.ops?.mint,
      },
      ...overrides?.ops,
    },
    paymentRequests: {
      parse: vi.fn().mockResolvedValue({ id: "parsed-creq" }),
      prepare: vi.fn().mockResolvedValue({
        sendOperation: { id: "op-1", createdAt: Date.now() },
      }),
      execute: vi.fn().mockResolvedValue(undefined),
      ...overrides?.paymentRequests,
    },
    send: {
      prepareSend: vi.fn(),
      executePreparedSend: vi.fn(),
      getOperation: vi.fn(),
      checkPendingOperation: vi.fn(),
      rollback: vi.fn(),
      ...overrides?.send,
    },
    quotes: {
      mint: {
        create: vi.fn(),
        ...overrides?.quotes?.mint,
      },
      createMintQuote: vi.fn(),
      ...overrides?.quotes,
    },
    _mockToken: mockToken,
  };
}

// Stub detectors so defaultDetectors.getPaymentRequestInfo works.
// The real detectors are used — we need a valid-ish payment request
// or we mock the module. Since defaultOperations imports defaultDetectors
// internally, we mock the module.
vi.mock("../../src/detectors", () => ({
  defaultDetectors: {
    getPaymentRequestInfo: vi.fn(),
    // parsePaymentInput (used by executeMelt's onchain-target detection)
    // walks the full detector surface; stub the rest as no-matches so raw
    // onchain addresses fall through to the built-in address recognizer.
    parseNpub: vi.fn(() => null),
    parseP2pkPubkey: vi.fn(() => null),
    isLightningInvoice: vi.fn(() => false),
    isBolt12Offer: vi.fn(() => false),
    getBolt12Amount: vi.fn(() => null),
    isLightningAddress: vi.fn(() => false),
    isLnurlp: vi.fn(() => false),
    isPaymentRequest: vi.fn(() => false),
    isValidEcashToken: vi.fn(() => false),
    getLightningAmount: vi.fn(() => null),
  },
}));
const mockGetPRInfo = defaultDetectors.getPaymentRequestInfo as ReturnType<
  typeof vi.fn
>;

// ---------------------------------------------------------------------------
// Nostr transport — sendNostrDM is called with correct payload
// ---------------------------------------------------------------------------

describe("payment request recipient fees", () => {
  it.each(["nfc", "nostr", "post"])(
    "rejects fee-bearing %s payments before preparing or delivering",
    async (transport) => {
      const manager = createMockManager();
      manager.mintService.keysetRepo.getKeysetsByMintUrl.mockResolvedValue([
        { id: "free-active", unit: "sat", feePpk: 0 },
        { id: "old-charged", unit: "sat", feePpk: 100 },
      ]);
      mockGetPRInfo.mockReturnValue({
        mints: [MINT1],
        amount: 100,
        unit: "sat",
        transports: [{ type: transport, target: "https://receiver.example" }],
      });
      const sendNostrDM = vi.fn();
      const ops = createDefaultOperations({
        getManager: () => manager as unknown as Manager,
        sendNostrDM,
      });
      const payment =
        transport === "nfc"
          ? ops.executeNfcSend!({ mintUrl: MINT1, amount: 100, unit: "sat" })
          : ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqFees", amount: 100, unit: "sat" });
      await expect(payment).rejects.toThrow("without ecash redemption fees");
      expect(manager.ops.send.prepare).not.toHaveBeenCalled();
      expect(manager.paymentRequests.prepare).not.toHaveBeenCalled();
      expect(sendNostrDM).not.toHaveBeenCalled();
    },
  );

  it.each([{ keysets: [] }, { keysets: [{ id: "unknown", unit: "sat" }] }])(
    "rejects unverified keyset fees before preparation %#",
    async ({ keysets }) => {
      const manager = createMockManager();
      manager.mintService.keysetRepo.getKeysetsByMintUrl.mockResolvedValue(
        keysets,
      );
      const ops = createDefaultOperations({
        getManager: () => manager as unknown as Manager,
      });
      await expect(ops.executeNfcSend!({ mintUrl: MINT1, amount: 100, unit: "sat" })).rejects.toThrow(
        "without ecash redemption fees",
      );
      expect(manager.ops.send.prepare).not.toHaveBeenCalled();
    },
  );

  it("ignores redemption fees in unrelated units", async () => {
    const manager = createMockManager();
    manager.mintService.keysetRepo.getKeysetsByMintUrl.mockResolvedValue([
      { id: "sat-free", unit: "sat", feePpk: 0 },
      { id: "usd-charged", unit: "usd", feePpk: 100 },
    ]);
    mockGetPRInfo.mockReturnValue({
      mints: [MINT1],
      amount: 100,
      unit: "sat",
      transports: [{ type: "nostr", target: "nprofile1abc" }],
    });
    const ops = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
      sendNostrDM: vi.fn().mockResolvedValue(undefined),
    });
    await ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqFree", amount: 100, unit: "sat" });
    expect(manager.ops.send.prepare).toHaveBeenCalledWith({
      mintUrl: MINT1,
      amount: 100,
      unit: "sat",
    });
  });
});

describe("executePaymentRequest — Nostr transport", () => {
  // NUT-18 (nuts/18.md:132): the transport's `n` tag names the NIPs the payee
  // reads. A NIP-17 message to a payee that reads only NIP-04 is ecash it
  // never sees.
  it.each([
    ["names NIP-04 only", [["n", "4"]]],
    ["names NIP-04 and NIP-44 only", [["n", "4", "44"]]],
  ])("refuses a Nostr transport that %s, before reserving anything", async (_name, tags) => {
    const sendNostrDM = vi.fn().mockResolvedValue(undefined);
    const manager = createMockManager();
    mockGetPRInfo.mockReturnValue({
      mints: [MINT1],
      amount: 100,
      unit: "sat",
      transports: [{ type: "nostr", target: "nprofile1abc", tags }],
    });
    const ops = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
      sendNostrDM,
    });
    await expect(
      ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqNip04", amount: 100, unit: "sat" }),
    ).rejects.toThrow(/Nostr message type this wallet cannot send/);
    expect(manager.ops.send.prepare).not.toHaveBeenCalled();
    expect(manager.paymentRequests.prepare).not.toHaveBeenCalled();
    expect(manager.ops.send.execute).not.toHaveBeenCalled();
    expect(sendNostrDM).not.toHaveBeenCalled();
  });

  it.each([
    ["declares NIP-17 (minibits, cashu.me, cashu-wallet, Numo)", [["n", "17"]]],
    ["declares NIP-17 among others", [["n", "4", "17"]]],
    ["carries no tags at all (macadamia)", undefined],
  ])("pays over a Nostr transport that %s", async (_name, tags) => {
    const sendNostrDM = vi.fn().mockResolvedValue(undefined);
    const manager = createMockManager();
    mockGetPRInfo.mockReturnValue({
      mints: [MINT1],
      amount: 100,
      unit: "sat",
      transports: [{ type: "nostr", target: "nprofile1abc", ...(tags ? { tags } : {}) }],
    });
    const ops = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
      sendNostrDM,
    });
    await ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqNip17", amount: 100, unit: "sat" });
    expect(manager.ops.send.execute).toHaveBeenCalledTimes(1);
    expect(sendNostrDM).toHaveBeenCalledTimes(1);
    expect(sendNostrDM.mock.calls[0][0].nprofile).toBe("nprofile1abc");
  });

  it("sends to the NIP-17 transport when the request also lists one it cannot use", async () => {
    const sendNostrDM = vi.fn().mockResolvedValue(undefined);
    const manager = createMockManager();
    mockGetPRInfo.mockReturnValue({
      mints: [MINT1],
      amount: 100,
      unit: "sat",
      transports: [
        { type: "nostr", target: "nprofile1nip04", tags: [["n", "4"]] },
        { type: "nostr", target: "nprofile1nip17", tags: [["n", "17"]] },
      ],
    });
    const ops = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
      sendNostrDM,
    });
    await ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqBoth", amount: 100, unit: "sat" });
    expect(sendNostrDM.mock.calls.map(([dm]) => dm.nprofile)).toEqual(["nprofile1nip17"]);
  });

  it("prepares fiat proofs in the request unit and omits an absent request id", async () => {
    const sendNostrDM = vi.fn().mockResolvedValue(undefined);
    const manager = createMockManager();
    mockGetPRInfo.mockReturnValue({
      mints: [MINT1],
      amount: 100,
      unit: "usd",
      transports: [{ type: "nostr", target: "nprofile1abc" }],
    });
    const ops = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
      sendNostrDM,
    });
    await ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqUSD", amount: 100, unit: "usd" });
    expect(manager.ops.send.prepare).toHaveBeenCalledWith({
      mintUrl: MINT1,
      amount: 100,
      unit: "usd",
    });
    const payload = JSON.parse(sendNostrDM.mock.calls[0][0].message);
    expect(payload.unit).toBe("usd");
    expect(payload).not.toHaveProperty("id");
  });

  it("sends proof amounts as JSON numbers, not cashu-ts Amount strings", async () => {
    const sendNostrDM = vi.fn().mockResolvedValue(undefined);
    const manager = createMockManager();
    manager._mockToken.proofs = [
      { id: "proof-1", amount: Amount.from(8), C: "abc", secret: "def" },
    ] as never;
    mockGetPRInfo.mockReturnValue({
      mints: [MINT1],
      amount: 8,
      unit: "sat",
      transports: [{ type: "nostr", target: "nprofile1abc" }],
    });
    const ops = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
      sendNostrDM,
    });
    await ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqNUM", amount: 8, unit: "sat" });
    const payload = JSON.parse(sendNostrDM.mock.calls[0][0].message);
    expect(payload.proofs[0].amount).toBe(8);
  });

  it("echoes the request's spelling of the paying mint", async () => {
    const sendNostrDM = vi.fn().mockResolvedValue(undefined);
    const manager = createMockManager();
    mockGetPRInfo.mockReturnValue({
      mints: [`${MINT1.toUpperCase()}/`],
      amount: 100,
      unit: "sat",
      transports: [{ type: "nostr", target: "nprofile1abc" }],
    });
    const ops = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
      sendNostrDM,
    });
    await ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqSpelling", amount: 100, unit: "sat" });
    expect(JSON.parse(sendNostrDM.mock.calls[0][0].message).mint).toBe(`${MINT1.toUpperCase()}/`);
  });

  it("rejects unsupported spending conditions before creating or delivering ecash", async () => {
    const sendNostrDM = vi.fn().mockResolvedValue(undefined);
    const manager = createMockManager();
    mockGetPRInfo.mockReturnValue({
      mints: [MINT1],
      amount: 100,
      unit: "sat",
      hasSpendingCondition: true,
      transports: [{ type: "nostr", target: "nprofile1abc" }],
    });
    const ops = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
      sendNostrDM,
    });
    await expect(
      ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqLocked", amount: 100, unit: "sat" }),
    ).rejects.toThrow("requires locked ecash");
    expect(manager.ops.send.prepare).not.toHaveBeenCalled();
    expect(sendNostrDM).not.toHaveBeenCalled();
  });
  it.each([false, true])("preserves plain P2PK and refuses extra conditions (tags=%s)", async (tagged) => {
    const pubkey = `02${"ab".repeat(32)}`;
    const request = new PaymentRequest(
      [{ type: PaymentRequestTransportType.NOSTR, target: "nprofile1abc" }],
      "locked-request", 100, "sat", [MINT1], undefined, undefined,
      { kind: "P2PK", data: pubkey, tags: tagged ? [["sigflag", "SIG_ALL"]] : [] },
    ).toEncodedRequest();
    mockGetPRInfo.mockReturnValue({
      requestId: "locked-request", mints: [MINT1], amount: 100, unit: "sat",
      hasSpendingCondition: true, lockP2pkPubkey: pubkey,
      transports: [{ type: "nostr", target: "nprofile1abc" }],
    });
    const manager = createMockManager();
    const sendNostrDM = vi.fn().mockResolvedValue(undefined);
    const ops = createDefaultOperations({ getManager: () => manager as unknown as Manager, sendNostrDM });
    if (tagged) {
      await expect(ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: request, amount: 100, unit: "sat" })).rejects.toThrow("unsupported spending conditions");
      expect(manager.ops.send.prepare).not.toHaveBeenCalled();
      expect(sendNostrDM).not.toHaveBeenCalled();
      return;
    }
    await ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: request, amount: 100, unit: "sat" });
    expect(manager.ops.send.prepare).toHaveBeenCalledWith({
      mintUrl: MINT1, amount: 100, unit: "sat", target: { type: "p2pk", pubkey },
    });
    expect(sendNostrDM).toHaveBeenCalledTimes(1);
  });

  it("calls sendNostrDM with the Nostr target and token payload", async () => {
    const sendNostrDM = vi.fn().mockResolvedValue(undefined);
    const mockManager = createMockManager();

    mockGetPRInfo.mockReturnValue({
      requestId: "request-123",
      mints: [MINT1],
      amount: 100,
      unit: "sat",
      transports: [{ type: "nostr", target: "nprofile1abc" }],
    });

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      sendNostrDM,
    });

    const result = await ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqABC", amount: 100, unit: "sat" });

    expect(mockManager.ops.send.prepare).toHaveBeenCalledWith({
      mintUrl: MINT1,
      amount: 100,
      unit: "sat",
    });
    expect(mockManager.ops.send.execute).toHaveBeenCalledWith(
      "prepared-send-1",
    );
    expect(sendNostrDM).toHaveBeenCalledOnce();
    const [{ nprofile: target, message: payloadStr }] = sendNostrDM.mock.calls[0];
    expect(target).toBe("nprofile1abc");

    const payload = JSON.parse(payloadStr);
    expect(payload).toMatchObject({
      id: "request-123",
      mint: MINT1,
      unit: "sat",
    });
    expect(payload.proofs).toEqual([
      { id: "proof-1", amount: 100, C: "abc", secret: "def" },
    ]);

    expect(result.historyEntry).toBeDefined();
    expect(typeof result.historyEntry).toBe("string");
  });

  it("names the operation when delivery fails and the ecash cannot be taken back", async () => {
    const mockManager = createMockManager();
    mockManager.ops.send.get = vi.fn().mockResolvedValue({ id: "op-1", state: "pending" });
    mockManager.ops.send.reclaim = vi.fn().mockRejectedValue(new Error("mint down"));
    mockGetPRInfo.mockReturnValue({
      mints: [MINT1],
      amount: 100,
      unit: "sat",
      transports: [{ type: "nostr", target: "nprofile1abc" }],
    });
    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      sendNostrDM: vi.fn().mockRejectedValue(new Error("relay down")),
    });

    const failure = await ops
      .executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqABC", amount: 100, unit: "sat" })
      .catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(PaymentRequestUndeliveredError);
    expect(failure).toMatchObject({ operationId: "op-1", message: "relay down" });
  });

  it("cancels the prepared send and sends nothing when the token cannot be made", async () => {
    const mockManager = createMockManager();
    mockManager.ops.send.execute = vi
      .fn()
      .mockRejectedValue(new Error("network drop mid-flight"));
    mockGetPRInfo.mockReturnValue({
      mints: [MINT1],
      amount: 100,
      unit: "sat",
      transports: [{ type: "nostr", target: "nprofile1abc" }],
    });
    const sendNostrDM = vi.fn().mockResolvedValue(undefined);
    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      sendNostrDM,
    });

    await expect(
      ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqABC", amount: 100, unit: "sat" }),
    ).rejects.toThrow("network drop mid-flight");

    expect(mockManager.ops.send.cancel).toHaveBeenCalledWith("prepared-send-1");
    expect(mockManager.ops.send.reclaim).not.toHaveBeenCalled();
    expect(sendNostrDM).not.toHaveBeenCalled();
  });

  it("keeps the execute error when the cancel after it fails", async () => {
    const mockManager = createMockManager();
    mockManager.ops.send.execute = vi
      .fn()
      .mockRejectedValue(new Error("network drop mid-flight"));
    mockManager.ops.send.cancel = vi
      .fn()
      .mockRejectedValue(new Error("Cannot cancel operation in state 'executing'"));
    mockGetPRInfo.mockReturnValue({
      mints: [MINT1],
      amount: 100,
      unit: "sat",
      transports: [{ type: "nostr", target: "nprofile1abc" }],
    });
    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      sendNostrDM: vi.fn(),
    });

    await expect(
      ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqABC", amount: 100, unit: "sat" }),
    ).rejects.toThrow("network drop mid-flight");
  });

  it("reports a delivered send as delivered when its history row cannot be read", async () => {
    const mockManager = createMockManager();
    mockManager.history.getHistoryEntryById = vi.fn().mockRejectedValue(new Error("database is locked"));
    mockGetPRInfo.mockReturnValue({
      mints: [MINT1],
      amount: 100,
      unit: "sat",
      transports: [{ type: "nostr", target: "nprofile1abc" }],
    });
    const sendNostrDM = vi.fn().mockResolvedValue(undefined);
    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      sendNostrDM,
    });

    const result = await ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqABC", amount: 100, unit: "sat" });

    expect(sendNostrDM).toHaveBeenCalledOnce();
    expect(JSON.parse(result.historyEntry)).toMatchObject({ type: "send", amount: 100, unit: "sat" });
  });

  it("throws when sendNostrDM is not provided for Nostr transport", async () => {
    const mockManager = createMockManager();

    mockGetPRInfo.mockReturnValue({
      mints: [MINT1],
      amount: 100,
      unit: "sat",
      transports: [{ type: "nostr", target: "nprofile1abc" }],
    });

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      // sendNostrDM intentionally omitted
    });

    await expect(
      ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqABC", amount: 100, unit: "sat" }),
    ).rejects.toThrow("sendNostrDM operation is required");
  });

  it("uses the machine-validated amount, never the raw request amount (BTC-04)", async () => {
    // A crafted/invalid request amount (500.5 — rejected by the machine's
    // sat validator, so the user typed 500) must NOT win over the
    // user-approved amount at execution.
    const sendNostrDM = vi.fn().mockResolvedValue(undefined);
    const mockManager = createMockManager();

    mockGetPRInfo.mockReturnValue({
      mints: [MINT1],
      amount: 500.5,
      unit: "sat",
      transports: [{ type: "nostr", target: "nprofile1abc" }],
    });

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      sendNostrDM,
    });

    await ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqABC", amount: 500, unit: "sat" });

    expect(mockManager.ops.send.prepare).toHaveBeenCalledWith({
      mintUrl: MINT1,
      amount: 500,
      unit: "sat",
    });
  });

  it.each([
    ["a mint the request does not list", { mints: ["https://other.example"] }, 100],
    ["an amount the request did not ask for", { mints: [MINT1] }, 99],
  ])("refuses %s before any ecash is prepared", async (_what, request, amount) => {
    const sendNostrDM = vi.fn().mockResolvedValue(undefined);
    const mockManager = createMockManager();
    mockGetPRInfo.mockReturnValue({
      amount: 100,
      unit: "sat",
      transports: [{ type: "nostr", target: "nprofile1abc" }],
      ...request,
    });
    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      sendNostrDM,
    });

    await expect(
      ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqABC", amount, unit: "sat" }),
    ).rejects.toThrow(/payment request/);
    expect(mockManager.ops.send.prepare).not.toHaveBeenCalled();
    expect(sendNostrDM).not.toHaveBeenCalled();
  });

  it("pays from a mint outside an advisory list, and any mint when the request lists none", async () => {
    for (const request of [
      { mints: ["https://other.example"], mintsPreferred: true },
      { mints: [] },
    ]) {
      const sendNostrDM = vi.fn().mockResolvedValue(undefined);
      const mockManager = createMockManager();
      mockGetPRInfo.mockReturnValue({
        amount: 100,
        unit: "sat",
        transports: [{ type: "nostr", target: "nprofile1abc" }],
        ...request,
      });
      const ops = createDefaultOperations({
        getManager: () => mockManager as unknown as Manager,
        sendNostrDM,
      });
      await ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqABC", amount: 100, unit: "sat" });
      expect(sendNostrDM).toHaveBeenCalledOnce();
    }
  });

  it("throws when the request unit does not match the flow unit (BTC-04)", async () => {
    const sendNostrDM = vi.fn().mockResolvedValue(undefined);
    const mockManager = createMockManager();

    mockGetPRInfo.mockReturnValue({
      mints: [MINT1],
      amount: 500,
      unit: "usd",
      transports: [{ type: "nostr", target: "nprofile1abc" }],
    });

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      sendNostrDM,
    });

    await expect(
      ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqABC", amount: 500, unit: "sat" }),
    ).rejects.toThrow("does not match the wallet unit");
    expect(mockManager.ops.send.prepare).not.toHaveBeenCalled();
    expect(sendNostrDM).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// HTTP transport — does NOT call sendNostrDM
// ---------------------------------------------------------------------------

describe("executePaymentRequest — HTTP transport", () => {
  it("executes through paymentRequests API and does NOT call sendNostrDM", async () => {
    const sendNostrDM = vi.fn().mockResolvedValue(undefined);
    const mockManager = createMockManager();

    mockGetPRInfo.mockReturnValue({
      mints: [MINT1],
      amount: 100,
      unit: "sat",
      transports: [
        { type: "post", target: "https://receiver.example.com/pay" },
      ],
    });

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      sendNostrDM,
    });

    await ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqHTTP", amount: 100, unit: "sat" });

    expect(sendNostrDM).not.toHaveBeenCalled();
    expect(mockManager.paymentRequests.parse).toHaveBeenCalledWith("creqHTTP");
    expect(mockManager.paymentRequests.prepare).toHaveBeenCalledWith(
      { id: "parsed-creq" },
      { mintUrl: MINT1, amount: 100 },
    );
    expect(mockManager.paymentRequests.execute).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// Inband transport (no Nostr, no HTTP) — uses paymentRequests API fallback
// ---------------------------------------------------------------------------

describe("executePaymentRequest — inband fallback", () => {
  it("executes through paymentRequests API when no explicit transport matches", async () => {
    const sendNostrDM = vi.fn().mockResolvedValue(undefined);
    // What Coco's `execute` resolves with for a request without a transport.
    const mockManager = createMockManager({
      paymentRequests: {
        execute: vi.fn().mockResolvedValue({
          type: "inband",
          token: { mint: MINT1, unit: "sat", proofs: [] },
          operation: { id: "op-1", createdAt: 1, mintUrl: MINT1, amount: 100 },
        }),
      },
    });

    mockGetPRInfo.mockReturnValue({
      mints: [MINT1],
      amount: 100,
      unit: "sat",
      transports: [],
    });

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      sendNostrDM,
    });

    await ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqInband", amount: 100, unit: "sat" });

    expect(sendNostrDM).not.toHaveBeenCalled();
    expect(mockManager.paymentRequests.parse).toHaveBeenCalledWith(
      "creqInband",
    );
    expect(mockManager.paymentRequests.prepare).toHaveBeenCalledWith(
      { id: "parsed-creq" },
      { mintUrl: MINT1, amount: 100 },
    );
    expect(mockManager.paymentRequests.execute).toHaveBeenCalledOnce();
  });
});

describe("buildMintReviewInfo — social enrichment", () => {
  it("merges mint contact profile and aggregated reviews from callbacks", async () => {
    const contactPubkey = "a".repeat(64);
    const mockManager = createMockManager({
      mint: {
        getMintInfo: vi.fn().mockResolvedValue({
          name: "Mint One",
          icon_url: "https://mint.example.com/icon.png",
          contact: [{ method: "nostr", info: contactPubkey }],
        }),
      },
      wallet: {
        balances: {
          byMint: vi.fn().mockResolvedValue({ [MINT1]: { total: 12 } }),
        },
      },
    });
    const resolveMintContactProfile = vi.fn().mockResolvedValue({
      pubkey: contactPubkey,
      displayName: "Mint Operator",
      picture: "https://example.com/operator.png",
      followers: 42,
      score: 91.4,
    });
    const fetchMintReviews = vi.fn().mockResolvedValue({
      mintUrl: MINT1,
      score: 4.5,
      recommendations: [
        {
          score: 5,
          comment: "fast",
          pubkey: "b".repeat(64),
          eventId: "c".repeat(64),
          created_at: 1_710_000_000,
          displayName: "Reviewer",
          picture: "https://example.com/reviewer.png",
        },
      ],
      lastUpdated: 1_710_000_000,
      fromCache: true,
    });

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      resolveMintContactProfile,
      fetchMintReviews,
    });

    const info = await ops.buildMintReviewInfo!(MINT1);

    expect(resolveMintContactProfile).toHaveBeenCalledWith(
      contactPubkey,
      MINT1,
    );
    expect(fetchMintReviews).toHaveBeenCalledWith(MINT1);
    expect(info.contactProfile?.displayName).toBe("Mint Operator");
    expect(info.contactFollowers).toBe(42);
    expect(info.contactReputation).toBe(91);
    expect(info.reviews?.recommendations[0]?.displayName).toBe("Reviewer");
    expect(info.kymScore).toBe(4.5);
    expect(info.reviewCount).toBe(1);
  });

  it("reads NUT-06 through the injected fetchMintInfo (cached) instead of the raw manager call", async () => {
    const mockManager = createMockManager({
      mint: { getMintInfo: vi.fn().mockResolvedValue({ name: "Raw Mint" }) },
      wallet: { balances: { byMint: vi.fn().mockResolvedValue({}) } },
    });
    const fetchMintInfo = vi
      .fn()
      .mockResolvedValue({ name: "Cached Mint", icon_url: "https://m/i.png" });
    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      fetchMintInfo,
    });
    const info = await ops.buildMintReviewInfo!(MINT1);
    expect(fetchMintInfo).toHaveBeenCalledWith(MINT1);
    expect(mockManager.mint.getMintInfo).not.toHaveBeenCalled();
    expect(info.displayName).toBe("Cached Mint");
    expect(info.iconUrl).toBe("https://m/i.png");
  });

  it("never fabricates a swap success rate from the ops-based audit score", async () => {
    const mockManager = createMockManager({
      mint: { getMintInfo: vi.fn().mockResolvedValue({ name: "Mint One" }) },
      wallet: { balances: { byMint: vi.fn().mockResolvedValue({}) } },
    });
    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
    });
    const info = await ops.buildMintReviewInfo!(MINT1, {
      mintUrl: MINT1,
      displayName: "Mint One",
      balance: 0,
      unit: "sat",
      status: "available",
      reason: null,
      isPreferred: false,
      auditScore: 3.5,
      auditState: "OK",
      reviewCount: 0,
      contactFollowers: 1,
      contactReputation: 1,
    });
    expect(info.auditScore).toBe(3.5);
    // No rate is made up from the score: the type no longer has one to fill.
    expect(info).not.toHaveProperty("successRate");
  });

  it("skips the redundant review + profile fetches when the row already carries them", async () => {
    const contactPubkey = "a".repeat(64);
    const mockManager = createMockManager({
      mint: {
        getMintInfo: vi.fn().mockResolvedValue({
          name: "Mint One",
          icon_url: "https://mint.example.com/icon.png",
          contact: [{ method: "nostr", info: contactPubkey }],
        }),
      },
      wallet: {
        balances: {
          byMint: vi.fn().mockResolvedValue({ [MINT1]: { total: 12 } }),
        },
      },
    });
    const resolveMintContactProfile = vi.fn().mockResolvedValue(undefined);
    const fetchMintReviews = vi.fn().mockResolvedValue(undefined);

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      resolveMintContactProfile,
      fetchMintReviews,
    });

    // The selector hands the catalog-enriched row straight through, so the
    // operator-profile + reviews fetches must NOT fire — the screen opens from
    // this data instead of waiting on two Nostr round-trips.
    const info = await ops.buildMintReviewInfo!(MINT1, {
      mintUrl: MINT1,
      displayName: "Mint One",
      balance: 12,
      unit: "sat",
      status: "available",
      reason: null,
      isPreferred: false,
      kymScore: 4.2,
      reviewCount: 7,
      auditScore: 3.5,
      auditState: "OK",
      contactFollowers: 99,
      contactReputation: 88,
    });

    expect(resolveMintContactProfile).not.toHaveBeenCalled();
    expect(fetchMintReviews).not.toHaveBeenCalled();
    expect(info.kymScore).toBe(4.2);
    expect(info.reviewCount).toBe(7);
    expect(info.contactFollowers).toBe(99);
    expect(info.contactReputation).toBe(88);
    expect(info.reviews).toBeUndefined();
  });

  it("still fetches reviews when the row has a kym score but no review count", async () => {
    const contactPubkey = "a".repeat(64);
    const mockManager = createMockManager({
      mint: {
        getMintInfo: vi.fn().mockResolvedValue({
          name: "Mint One",
          icon_url: "https://mint.example.com/icon.png",
          contact: [{ method: "nostr", info: contactPubkey }],
        }),
      },
      wallet: {
        balances: {
          byMint: vi.fn().mockResolvedValue({ [MINT1]: { total: 12 } }),
        },
      },
    });
    const resolveMintContactProfile = vi.fn().mockResolvedValue(undefined);
    const fetchMintReviews = vi.fn().mockResolvedValue(undefined);

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      resolveMintContactProfile,
      fetchMintReviews,
    });

    // A kym score WITHOUT a review count is an incomplete review aggregate — the
    // fetch (which fills reviewCount + the list) must still run. Social is
    // complete here, so only the profile fetch is skipped.
    await ops.buildMintReviewInfo!(MINT1, {
      mintUrl: MINT1,
      displayName: "Mint One",
      balance: 12,
      unit: "sat",
      status: "available",
      reason: null,
      isPreferred: false,
      kymScore: 4.2,
      contactFollowers: 99,
      contactReputation: 88,
    });

    expect(fetchMintReviews).toHaveBeenCalledWith(MINT1);
    expect(resolveMintContactProfile).not.toHaveBeenCalled();
  });

  it("still fetches the operator profile when the row has followers but no reputation", async () => {
    const contactPubkey = "a".repeat(64);
    const mockManager = createMockManager({
      mint: {
        getMintInfo: vi.fn().mockResolvedValue({
          name: "Mint One",
          icon_url: "https://mint.example.com/icon.png",
          contact: [{ method: "nostr", info: contactPubkey }],
        }),
      },
      wallet: {
        balances: {
          byMint: vi.fn().mockResolvedValue({ [MINT1]: { total: 12 } }),
        },
      },
    });
    const resolveMintContactProfile = vi.fn().mockResolvedValue(undefined);
    const fetchMintReviews = vi.fn().mockResolvedValue(undefined);

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      resolveMintContactProfile,
      fetchMintReviews,
    });

    // Followers WITHOUT reputation is an incomplete social aggregate — the
    // operator-profile fetch (which yields reputation) must still run. Reviews
    // are complete here, so only the review fetch is skipped.
    await ops.buildMintReviewInfo!(MINT1, {
      mintUrl: MINT1,
      displayName: "Mint One",
      balance: 12,
      unit: "sat",
      status: "available",
      reason: null,
      isPreferred: false,
      reviewCount: 7,
      contactFollowers: 99,
    });

    expect(resolveMintContactProfile).toHaveBeenCalledWith(
      contactPubkey,
      MINT1,
    );
    expect(fetchMintReviews).not.toHaveBeenCalled();
  });

  it("still returns mint info when enrichment callbacks fail", async () => {
    const contactPubkey = "a".repeat(64);
    const mockManager = createMockManager({
      mint: {
        getMintInfo: vi.fn().mockResolvedValue({
          name: "Mint One",
          contact: [{ method: "nostr", info: contactPubkey }],
        }),
      },
      wallet: {
        balances: {
          byMint: vi.fn().mockResolvedValue({ [MINT1]: { total: 0 } }),
        },
      },
    });

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      resolveMintContactProfile: vi
        .fn()
        .mockRejectedValue(new Error("profile offline")),
      fetchMintReviews: vi.fn().mockRejectedValue(new Error("reviews offline")),
    });

    const info = await ops.buildMintReviewInfo!(MINT1);

    expect(info.mintUrl).toBe(MINT1);
    expect(info.displayName).toBe("Mint One");
    expect(info.contactProfile).toBeUndefined();
    expect(info.reviews).toBeUndefined();
  });
});

describe("executeMelt — onchain (coco v2)", () => {
  const ADDRESS = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
  const FEE_OPTIONS = [
    { fee_index: 0, fee_reserve: 900, estimated_blocks: 1 },
    { fee_index: 1, fee_reserve: 300, estimated_blocks: 6 },
  ];

  function onchainMocks() {
    const quote = {
      mintUrl: MINT1,
      method: "onchain",
      quoteId: "omq-1",
      fee_options: FEE_OPTIONS,
    };
    const create = vi.fn().mockResolvedValue(quote);
    const prepare = vi
      .fn()
      .mockResolvedValue({ id: "melt-op-1", quoteId: "omq-1" });
    const execute = vi.fn().mockResolvedValue({
      id: "melt-op-1",
      quoteId: "omq-1",
      mintUrl: MINT1,
      createdAt: 1111,
      state: "pending",
      amount: 500,
    });
    const cancel = vi.fn().mockResolvedValue(undefined);
    return { quote, create, prepare, execute, cancel };
  }

  it("threads the picked feeIndex into ops.melt.prepare", async () => {
    const { quote, create, prepare, execute } = onchainMocks();
    const selectOnchainFeeIndex = vi.fn().mockResolvedValue(1);
    const mockManager = createMockManager({
      quotes: { melt: { create } },
      ops: { melt: { prepare, execute, cancel: vi.fn() } },
    });

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      selectOnchainFeeIndex,
    });

    const result = await ops.executeMelt!({ mintUrl: MINT1, meltTarget: ADDRESS, amount: 500, unit: "sat" });

    expect(create).toHaveBeenCalledWith({
      mintUrl: MINT1,
      method: "onchain",
      methodData: { address: ADDRESS, amountSats: 500 },
      unit: "sat",
    });
    expect(selectOnchainFeeIndex).toHaveBeenCalledWith(FEE_OPTIONS);
    expect(prepare).toHaveBeenCalledWith({ quote, feeIndex: 1 });
    const entry = JSON.parse(result.historyEntry);
    expect(entry).toMatchObject({
      type: "melt",
      state: "PENDING",
      amount: 500,
      metadata: { method: "onchain", onchainAddress: ADDRESS },
    });
  });

  it("cancels before prepare when the fee picker is dismissed", async () => {
    const { create, prepare, execute } = onchainMocks();
    const mockManager = createMockManager({
      quotes: { melt: { create } },
      ops: { melt: { prepare, execute, cancel: vi.fn() } },
    });

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      selectOnchainFeeIndex: vi.fn().mockResolvedValue(null),
    });

    // The named cancel error routes as a quiet user-cancel (no failure toast).
    await expect(
      ops.executeMelt!({ mintUrl: MINT1, meltTarget: ADDRESS, amount: 500, unit: "sat" }),
    ).rejects.toMatchObject({
      name: "MeltUserCancelledError",
    });
    // No proofs were ever reserved: prepare/execute never ran.
    expect(prepare).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("auto-selects a lone fee option without showing the picker", async () => {
    const { create, prepare, execute } = onchainMocks();
    const soleOption = [
      { fee_index: 3, fee_reserve: 450, estimated_blocks: 6 },
    ];
    create.mockResolvedValue({
      mintUrl: MINT1,
      method: "onchain",
      quoteId: "omq-1",
      fee_options: soleOption,
    });
    const selectOnchainFeeIndex = vi.fn().mockResolvedValue(0);
    const mockManager = createMockManager({
      quotes: { melt: { create } },
      ops: { melt: { prepare, execute, cancel: vi.fn() } },
    });

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      selectOnchainFeeIndex,
    });

    await ops.executeMelt!({ mintUrl: MINT1, meltTarget: ADDRESS, amount: 500, unit: "sat" });
    // NUT-30 requires echoing a fee_index, not that the user pick one — a
    // one-button sheet is noise.
    expect(selectOnchainFeeIndex).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledWith({
      quote: expect.objectContaining({ quoteId: "omq-1" }),
      feeIndex: 3,
    });
  });

  it("falls back to the cheapest fee option without a picker", async () => {
    const { quote, create, prepare, execute } = onchainMocks();
    const mockManager = createMockManager({
      quotes: { melt: { create } },
      ops: { melt: { prepare, execute, cancel: vi.fn() } },
    });

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
    });

    await ops.executeMelt!({ mintUrl: MINT1, meltTarget: ADDRESS, amount: 500, unit: "sat" });
    expect(prepare).toHaveBeenCalledWith({ quote, feeIndex: 1 });
  });

  it("cancels a reservation only when execute left the operation prepared", async () => {
    const { create, prepare } = onchainMocks();
    const execute = vi.fn().mockRejectedValue(new Error("mint 500"));
    const cancel = vi.fn().mockResolvedValue(undefined);
    const mockManager = createMockManager({
      quotes: { melt: { create } },
      ops: {
        melt: {
          prepare,
          execute,
          cancel,
          get: vi.fn().mockResolvedValue({ state: "prepared" }),
        },
      },
    });

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      selectOnchainFeeIndex: vi.fn().mockResolvedValue(0),
    });

    await expect(ops.executeMelt!({ mintUrl: MINT1, meltTarget: ADDRESS, amount: 500, unit: "sat" })).rejects.toThrow(
      "mint 500",
    );
    expect(cancel).toHaveBeenCalledWith("melt-op-1", "Execute failed");
  });

  it("converts fiat-unit cents to sats for onchain amountSats", async () => {
    const { create, prepare, execute } = onchainMocks();
    const mockManager = createMockManager({
      quotes: { melt: { create } },
      ops: { melt: { prepare, execute, cancel: vi.fn() } },
    });

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      selectOnchainFeeIndex: vi.fn().mockResolvedValue(0),
      // 1 usd-cent = 10 sats (BTC at $100k)
      getSatsPerUnitMinor: (unit) => (unit === "usd" ? 10 : null),
    });

    await ops.executeMelt!({ mintUrl: MINT1, meltTarget: ADDRESS, amount: 500, unit: "usd" });

    expect(create).toHaveBeenCalledWith({
      mintUrl: MINT1,
      method: "onchain",
      methodData: { address: ADDRESS, amountSats: 5000 },
      unit: "usd",
    });
  });

  it("throws UnitRateUnavailableError instead of booking cents as sats", async () => {
    const { create, prepare, execute } = onchainMocks();
    const mockManager = createMockManager({
      quotes: { melt: { create } },
      ops: { melt: { prepare, execute, cancel: vi.fn() } },
    });

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      selectOnchainFeeIndex: vi.fn().mockResolvedValue(0),
      getSatsPerUnitMinor: () => null,
    });

    await expect(
      ops.executeMelt!({ mintUrl: MINT1, meltTarget: ADDRESS, amount: 500, unit: "usd" }),
    ).rejects.toMatchObject({
      name: "UnitRateUnavailableError",
    });
    expect(create).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// executeMelt — bolt12 (coco v2, NUT-25)
// ---------------------------------------------------------------------------

describe("executeMelt — bolt12 (coco v2)", () => {
  const OFFER = "lno1pqps7sjqpgtyzm3qv4uxzmtsd3jjqer9wd3hy6tsw35k7msjz";

  it("creates a bolt12 melt quote (quote-first, no fee picker) and books the entry", async () => {
    // The offer must classify as bolt12Offer — override the module-level mock.
    (
      defaultDetectors.isBolt12Offer as ReturnType<typeof vi.fn>
    ).mockImplementation((v: string) => v.toLowerCase().startsWith("lno1"));
    const quote = { mintUrl: MINT1, method: "bolt12", quoteId: "b12q-1" };
    const create = vi.fn().mockResolvedValue(quote);
    const prepare = vi
      .fn()
      .mockResolvedValue({ id: "melt-op-b12", quoteId: "b12q-1" });
    const execute = vi.fn().mockResolvedValue({
      id: "melt-op-b12",
      quoteId: "b12q-1",
      mintUrl: MINT1,
      createdAt: 2222,
      state: "pending",
      amount: 400,
    });
    const mockManager = createMockManager({
      quotes: { melt: { create } },
      ops: { melt: { prepare, execute, cancel: vi.fn() } },
    });
    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
    });

    const result = await ops.executeMelt!({ mintUrl: MINT1, meltTarget: OFFER, amount: 400, unit: "sat" });

    // amountSats always supplied (required for amountless, validated for fixed).
    expect(create).toHaveBeenCalledWith({
      mintUrl: MINT1,
      method: "bolt12",
      methodData: { offer: OFFER, amountSats: 400 },
      unit: "sat",
    });
    // Single fee_reserve → no feeIndex, unlike onchain.
    expect(prepare).toHaveBeenCalledWith({ quote });
    const entry = JSON.parse(result.historyEntry);
    expect(entry).toMatchObject({
      type: "melt",
      state: "PENDING",
      amount: 400,
      metadata: { method: "bolt12", meltTarget: OFFER },
    });

    (
      defaultDetectors.isBolt12Offer as ReturnType<typeof vi.fn>
    ).mockReturnValue(false);
  });
});

// ---------------------------------------------------------------------------
// createPaymentRequestReceive — fixed-amount "as Ecash" MUST be single-use
// ---------------------------------------------------------------------------

describe("createPaymentRequestReceive — single-use invariant", () => {
  it("creates the fixed-amount request with singleUse: true", async () => {
    const create = vi.fn().mockResolvedValue({
      id: "pr-op-1",
      encodedRequest: "creqAbc",
      mints: [MINT1],
      unit: "sat",
    });
    const mockManager = createMockManager({
      mint: {
        getAllTrustedMints: vi.fn().mockResolvedValue([{ mintUrl: MINT1 }]),
      },
      paymentRequests: { incoming: { create } },
    });

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
    });

    await ops.createPaymentRequestReceive!({ amount: 100, unit: "sat" });

    // A fixed amount is a one-off — it must never be reusable, unlike the
    // amountless standing QR-Display request (which is created singleUse:false).
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({
      amount: 100,
      unit: "sat",
      singleUse: true,
    });
  });
});

// ---------------------------------------------------------------------------
// quoteMelt + executeMelt pre-created quote reuse (BTC-05)
// ---------------------------------------------------------------------------

describe("quoteMelt / executeMelt quote-first (BTC-05)", () => {
  // Shape-only bolt11 string — isLightningInvoiceBolt11 prefix-matches lnbc.
  const BOLT11_TARGET =
    "lnbc210n1pdqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";

  function createMeltManager() {
    const quote = {
      quoteId: "q-1",
      method: "bolt11",
      amount: 200,
      fee_reserve: 2,
      unit: "sat",
    };
    return {
      quote,
      quotes: { melt: { create: vi.fn().mockResolvedValue(quote) } },
      ops: {
        melt: {
          prepare: vi
            .fn()
            .mockResolvedValue({ id: "melt-op-1", quoteId: "q-1" }),
          execute: vi.fn().mockResolvedValue({
            id: "melt-op-1",
            quoteId: "q-1",
            createdAt: 1700000000000,
            mintUrl: MINT1,
            amount: 200,
            state: "executing",
          }),
          cancel: vi.fn(),
        },
      },
    };
  }

  it("quoteMelt creates the quote up front and returns fee + quoted amount", async () => {
    const mgr = createMeltManager();
    const ops = createDefaultOperations({
      getManager: () => mgr as unknown as Manager,
    });

    const preview = await ops.quoteMelt!({ mintUrl: MINT1, meltTarget: BOLT11_TARGET, amount: 200, unit: "sat" });

    expect(mgr.quotes.melt.create).toHaveBeenCalledTimes(1);
    expect(mgr.quotes.melt.create).toHaveBeenCalledWith({
      mintUrl: MINT1,
      method: "bolt11",
      methodData: { invoice: BOLT11_TARGET },
      unit: "sat",
    });
    expect(preview).toMatchObject({
      quoteId: "q-1",
      quoteAmount: 200,
      feeReserve: 2,
      unit: "sat",
      method: "bolt11",
      mintUrl: MINT1,
      meltTarget: BOLT11_TARGET,
      flowAmount: 200,
    });
  });

  it("executeMelt with the pre-created quoteId executes THAT quote (no second create)", async () => {
    const mgr = createMeltManager();
    const ops = createDefaultOperations({
      getManager: () => mgr as unknown as Manager,
    });

    const preview = await ops.quoteMelt!({ mintUrl: MINT1, meltTarget: BOLT11_TARGET, amount: 200, unit: "sat" });
    await ops.executeMelt!({ mintUrl: MINT1, meltTarget: BOLT11_TARGET, amount: 200, unit: "sat", quoteId: preview.quoteId });

    expect(mgr.quotes.melt.create).toHaveBeenCalledTimes(1);
    expect(mgr.ops.melt.prepare).toHaveBeenCalledWith({ quote: mgr.quote });
    expect(mgr.ops.melt.execute).toHaveBeenCalledWith("melt-op-1");
  });

  it("executeMelt without a quoteId creates a fresh quote (legacy path)", async () => {
    const mgr = createMeltManager();
    const ops = createDefaultOperations({
      getManager: () => mgr as unknown as Manager,
    });

    await ops.executeMelt!({ mintUrl: MINT1, meltTarget: BOLT11_TARGET, amount: 200, unit: "sat" });

    expect(mgr.quotes.melt.create).toHaveBeenCalledTimes(1);
    expect(mgr.ops.melt.prepare).toHaveBeenCalledWith({ quote: mgr.quote });
  });

  it("a consumed pre-created quote is never executed twice", async () => {
    const mgr = createMeltManager();
    const ops = createDefaultOperations({
      getManager: () => mgr as unknown as Manager,
    });

    const preview = await ops.quoteMelt!({ mintUrl: MINT1, meltTarget: BOLT11_TARGET, amount: 200, unit: "sat" });
    await ops.executeMelt!({ mintUrl: MINT1, meltTarget: BOLT11_TARGET, amount: 200, unit: "sat", quoteId: preview.quoteId });
    // Second call with the same quoteId falls back to a fresh quote.
    await ops.executeMelt!({ mintUrl: MINT1, meltTarget: BOLT11_TARGET, amount: 200, unit: "sat", quoteId: preview.quoteId });

    expect(mgr.quotes.melt.create).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// executeSend reservation rescue (BTC-07)
// ---------------------------------------------------------------------------

describe("executeSend — reservation rescue (BTC-07)", () => {
  it("rejects invalid lock terms before reserving proofs", async () => {
    const manager = createMockManager();
    const ops = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
    });

    await expect(ops.executeSend!({ mintUrl: MINT1, amount: 100, p2pkLock: { pubkey: `02${"ab".repeat(32)}`, locktimeSec: 1_800_003_600 } })).rejects.toThrow("Invalid P2PK lock");
    expect(manager.ops.send.prepare).not.toHaveBeenCalled();
    expect(manager.ops.send.execute).not.toHaveBeenCalled();
  });

  it.each([null, { id: "send:other", type: "send", operationId: "other" }])(
    "uses the existing operation-derived fallback when the exact history row is missing or unrelated: %j",
    async (history) => {
      const manager = createMockManager();
      manager.history.getHistoryEntryById.mockResolvedValue(history);
      manager.ops.send.execute = vi.fn().mockResolvedValue({
        operation: {
          id: "op-1",
          mintUrl: MINT1,
          createdAt: 1000,
          amount: 100,
          unit: "usd",
          state: "pending",
        },
        token: manager._mockToken,
      });
      const ops = createDefaultOperations({
        getManager: () => manager as unknown as Manager,
      });
      const result = await ops.executeSend!({ mintUrl: MINT1, amount: 100, memo: "memo retained" });
      expect(JSON.parse(result.historyEntry)).toMatchObject({
        operationId: "op-1",
        mintUrl: MINT1,
        state: "pending",
        amount: 100,
        unit: "usd",
        token: { memo: "memo retained" },
      });
      expect(manager.history.getPaginatedHistory).not.toHaveBeenCalled();
    },
  );

  it.each(["executeSend", "executeOfflineSend"] as const)(
    "%s reads only its operation history entry and preserves authoritative state, unit and token memo",
    async (method) => {
      const manager = createMockManager();
      manager.history.getPaginatedHistory.mockRejectedValue(
        new Error("broad history scan forbidden"),
      );
      manager.history.getHistoryEntryById.mockResolvedValue({
        id: "send:op-1",
        type: "send",
        operationId: "op-1",
        mintUrl: MINT1,
        amount: 100,
        state: "finalized",
        unit: "usd",
        metadata: { annotation: "keep" },
      });
      const ops = createDefaultOperations({
        getManager: () => manager as unknown as Manager,
      });
      const result = await ops[method]!({
        mintUrl: MINT1,
        amount: 100,
        memo: "memo retained",
      });
      expect(manager.history.getHistoryEntryById).toHaveBeenCalledWith(
        "send:op-1",
      );
      expect(manager.history.getPaginatedHistory).not.toHaveBeenCalled();
      expect(JSON.parse(result.historyEntry)).toMatchObject({
        id: "send:op-1",
        state: "finalized",
        unit: "usd",
        amount: 100,
        metadata: { annotation: "keep" },
        token: { memo: "memo retained" },
      });
    },
  );

  it("cancels the prepared operation when execute throws", async () => {
    const mockManager = createMockManager();
    mockManager.ops.send.execute = vi
      .fn()
      .mockRejectedValue(new Error("network drop mid-flight"));

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
    });

    await expect(ops.executeSend!({ mintUrl: MINT1, amount: 100 })).rejects.toThrow(
      "network drop mid-flight",
    );
    // The prepared op's reservation must be released, not abandoned.
    expect(mockManager.ops.send.cancel).toHaveBeenCalledWith("prepared-send-1");
  });

  it("does not create a token when durable delivery binding fails", async () => {
    const mockManager = createMockManager();
    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      captureSendDelivery: () => async () => {
        throw new Error("storage unavailable");
      },
    });
    await expect(ops.executeSend!({ mintUrl: MINT1, amount: 100 })).rejects.toThrow(
      "storage unavailable",
    );
    expect(mockManager.ops.send.execute).not.toHaveBeenCalled();
    expect(mockManager.ops.send.cancel).toHaveBeenCalledWith("prepared-send-1");
  });

  it("keeps the binding error when the cancel after it fails", async () => {
    const mockManager = createMockManager();
    mockManager.ops.send.cancel = vi
      .fn()
      .mockRejectedValue(new Error("mint unreachable"));
    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      captureSendDelivery: () => async () => {
        throw new Error("storage unavailable");
      },
    });
    await expect(ops.executeSend!({ mintUrl: MINT1, amount: 100 })).rejects.toThrow(
      "storage unavailable",
    );
    expect(mockManager.ops.send.execute).not.toHaveBeenCalled();
    expect(mockManager.ops.send.cancel).toHaveBeenCalledWith("prepared-send-1");
  });

  it("does not cancel when execute succeeds", async () => {
    const mockManager = createMockManager();

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
    });

    await ops.executeSend!({ mintUrl: MINT1, amount: 100 });
    expect(mockManager.ops.send.cancel).not.toHaveBeenCalled();
  });

  it("still surfaces the original error when the rescue cancel also fails", async () => {
    const mockManager = createMockManager();
    mockManager.ops.send.execute = vi
      .fn()
      .mockRejectedValue(new Error("network drop mid-flight"));
    mockManager.ops.send.cancel = vi
      .fn()
      .mockRejectedValue(new Error("mint unreachable"));

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
    });

    await expect(ops.executeSend!({ mintUrl: MINT1, amount: 100 })).rejects.toThrow(
      "network drop mid-flight",
    );
    expect(mockManager.ops.send.cancel).toHaveBeenCalledWith("prepared-send-1");
  });

  it("executeOfflineSend rescues the reservation when execute throws", async () => {
    const mockManager = createMockManager();
    mockManager.ops.send.execute = vi
      .fn()
      .mockRejectedValue(new Error("local failure"));

    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
    });

    await expect(ops.executeOfflineSend!({ mintUrl: MINT1, amount: 100 })).rejects.toThrow(
      "local failure",
    );
    expect(mockManager.ops.send.cancel).toHaveBeenCalledWith("prepared-send-1");
  });
});

it.each(["sat", "usd"])(
  "passes the NFC terminal unit %s to Coco token creation",
  async (unit) => {
    const mockManager = createMockManager({
      ops: {
        send: {
          prepare: vi.fn().mockResolvedValue({ id: "prepared-send-1" }),
          execute: vi.fn().mockResolvedValue({
            operation: { id: "op-1", createdAt: Date.now() },
            token: {
              mint: MINT1,
              unit,
              proofs: [
                {
                  id: "009a1f293253e41e",
                  amount: 100,
                  secret: "nfc-test-proof",
                  C: "02" + "11".repeat(32),
                },
              ],
            },
          }),
        },
      },
    });
    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
    });
    await ops.executeNfcSend!({ mintUrl: MINT1, amount: 100, unit });
    expect(mockManager.ops.send.prepare).toHaveBeenCalledWith({
      mintUrl: MINT1,
      amount: 100,
      unit,
    });
  },
);

describe("executePaymentRequest preferred mint adapter", () => {
  it.each([false, true])(
    "adapts only advisory mint lists (mp=%s)",
    async (mintsPreferred) => {
      const manager = createMockManager();
      const request = new PaymentRequest(
        [
          {
            type: PaymentRequestTransportType.POST,
            target: "https://receiver.example/pay",
          },
        ],
        "preferred-request",
        100,
        "sat",
        ["https://preferred.example"],
        "memo",
        true,
        { kind: "P2PK", data: `02${"ab".repeat(32)}`, tags: [] },
        mintsPreferred,
      );
      const encoded = request.toEncodedRequest();
      mockGetPRInfo.mockReturnValue({
        mints: request.mints!,
        mintsPreferred,
        amount: 100,
        unit: "sat",
        transports: request.transport,
      });
      const ops = createDefaultOperations({
        getManager: () => manager as unknown as Manager,
      });
      await ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: encoded, amount: 100, unit: "sat" });
      const input = manager.paymentRequests.parse.mock.calls[0][0];
      const adapted = decodePaymentRequest(input);
      expect(adapted.mints).toEqual(mintsPreferred ? undefined : request.mints);
      expect(adapted.toRawRequest()).toEqual({
        ...request.toRawRequest(),
        m: mintsPreferred ? undefined : request.mints,
      });
      if (!mintsPreferred) expect(input).toBe(encoded);
      expect(manager.paymentRequests.prepare).toHaveBeenCalledWith(
        { id: "parsed-creq" },
        { mintUrl: MINT1, amount: 100 },
      );
    },
  );
});

it("retains receiver preference order and reason after mint-list enrichment", async () => {
  const preferred = "https://preferred.example";
  const manager = createMockManager({
    mint: {
      getAllTrustedMints: vi
        .fn()
        .mockResolvedValue([{ mintUrl: MINT1 }, { mintUrl: preferred }]),
    },
    wallet: {
      balances: {
        byMintAndUnit: vi.fn().mockResolvedValue({
          [MINT1]: { sat: { total: 1000 } },
          [preferred]: { sat: { total: 100 } },
        }),
      },
    },
  });
  mockGetPRInfo.mockReturnValue({
    mints: [preferred],
    mintsPreferred: true,
    amount: 50,
    unit: "sat",
  });
  const ops = createDefaultOperations({
    getManager: () => manager as unknown as Manager,
  });
  const items = await ops.buildMintListItems!({
    unit: "sat",
    destination: "paymentRequest",
    paymentRequest: "preferred",
    amount: 50,
    candidates: [
      { mintUrl: preferred, balance: 100 },
      { mintUrl: MINT1, balance: 1000 },
    ],
  });
  expect(items.map((item) => item.mintUrl)).toEqual([preferred, MINT1]);
  expect(items[1]).toMatchObject({
    status: "available",
    reason: { code: "MINT_NOT_PREFERRED" },
  });
});

describe("buildMintListItems testnut split", () => {
  const TESTNUT = "https://testnut.example";
  const info = {
    name: "mint",
    nuts: { "4": { methods: [{ method: "bolt11", unit: "sat" }] } },
  };
  const build = (data: Record<string, unknown>, testnutAccount: boolean) => {
    const manager = createMockManager({
      mint: {
        getAllTrustedMints: vi.fn().mockResolvedValue([
          { mintUrl: MINT1, mintInfo: info },
          { mintUrl: TESTNUT, mintInfo: info },
        ]),
        getMintInfo: vi.fn().mockResolvedValue(info),
      },
      wallet: {
        balances: {
          byMintAndUnit: vi.fn().mockResolvedValue({
            [MINT1]: { sat: { total: 1000 } },
            [TESTNUT]: { sat: { total: 5000 } },
          }),
        },
      },
    });
    const ops = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
      isTestnutMint: (mintUrl) => mintUrl === TESTNUT,
      isTestnutAccount: () => testnutAccount,
    });
    return ops.buildMintListItems!({
      unit: "sat",
      candidates: [],
      ...data,
    } as never);
  };
  const byUrl = (items: Awaited<ReturnType<typeof build>>) =>
    Object.fromEntries(items.map((item) => [item.mintUrl, item]));

  it("files a testnut mint's units under testnut account units", async () => {
    const items = byUrl(await build({ scope: "selected" }, false));
    expect(items[MINT1].supportedUnits).toEqual(["sat"]);
    expect(items[TESTNUT].supportedUnits).toEqual(["tsat"]);
  });

  it("keeps both sides pickable in the wallet's own mint picker", async () => {
    const items = byUrl(await build({ scope: "selected" }, false));
    expect(items[MINT1].status).toBe("available");
    expect(items[TESTNUT].status).toBe("available");
  });

  // Every trusted mint is listed in every picker, so its unit tab (TSAT, TUSD)
  // exists everywhere. Inside a flow the other side cannot be PICKED: the
  // testnut mint holds 5000 here, more than the send needs, and is still
  // disabled, because test and real funds never meet in one payment.
  it("lists the other side of the split in a flow picker, but never pickable", async () => {
    const outside = { status: "disabled", reason: { code: "MINT_OUTSIDE_ACCOUNT" } };

    const real = byUrl(await build({ destination: "sendEcash", amount: 100 }, false));
    expect(real[MINT1].status).toBe("available");
    expect(real[TESTNUT]).toMatchObject(outside);
    expect(real[TESTNUT].supportedUnits).toEqual(["tsat"]);

    const test = byUrl(await build({ scope: "onchain" }, true));
    expect(test[TESTNUT].status).toBe("available");
    expect(test[MINT1]).toMatchObject(outside);
  });
});

describe("legacy nearby receive history ownership", () => {
  it("returns the canonical child receive id without scanning concurrent history", async () => {
    const token = getEncodedToken({
      mint: MINT1,
      unit: "sat",
      proofs: [
        {
          id: "00".repeat(8),
          amount: Amount.from(1),
          C: "02" + "ab".repeat(32),
          secret: "synthetic",
        },
      ],
    });
    const manager = createMockManager({
      ops: {
        receive: {
          prepare: vi.fn(async () => ({ id: "receive-a" })),
          execute: vi.fn(async () => ({ id: "receive-a" })),
        },
      },
      history: {
        getPaginatedHistory: vi.fn(() => {
          throw new Error("broad history scan forbidden");
        }),
        getHistoryEntryById: vi.fn(async () => ({
          id: "receive:receive-a",
          type: "receive",
          amount: 1,
        })),
      },
    });
    const operations = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
    });
    const result = await operations.executeAutoRedeem!({ tokenString: token, mintUrl: MINT1 });
    expect(result.historyEntryId).toBe("receive:receive-a");
    expect(JSON.parse(result.historyEntry!)).toEqual({
      id: "receive:receive-a",
      type: "receive",
      amount: 1,
    });
    expect(manager.history.getPaginatedHistory).not.toHaveBeenCalled();
  });
});

describe("synthetic history entries keep the operation's unit", () => {
  it("builds a usd payment-request entry when the history row is missing", async () => {
    const manager = createMockManager({
      history: { getHistoryEntryById: vi.fn().mockResolvedValue(null) },
    });
    mockGetPRInfo.mockReturnValue({
      mints: [MINT1],
      amount: 100,
      unit: "usd",
      transports: [{ type: "nostr", target: "nprofile1abc" }],
    });
    const ops = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
      sendNostrDM: vi.fn().mockResolvedValue(undefined),
    });

    const result = await ops.executePaymentRequest!({
      mintUrl: MINT1,
      paymentRequest: "creqUSD",
      amount: 100,
      unit: "usd",
    });

    expect(JSON.parse(result.historyEntry)).toMatchObject({
      id: "op-1",
      amount: 100,
      unit: "usd",
    });
  });
});

// ---------------------------------------------------------------------------
// rollbackSend — says what it did, so "could not tell" is never "rolled back"
// ---------------------------------------------------------------------------

describe("rollbackSend", () => {
  function rollback(get: () => Promise<unknown>, withManager = true) {
    const manager = createMockManager();
    manager.ops.send.get = vi.fn(get);
    const ops = createDefaultOperations({
      getManager: () => (withManager ? (manager as unknown as Manager) : null),
    });
    return { result: ops.rollbackSend!("op-1"), manager };
  }

  it.each(["executing", "pending"])("reclaims a %s send", async (state) => {
    const { result, manager } = rollback(async () => ({ id: "op-1", state }));
    await expect(result).resolves.toEqual({ kind: "reclaimed" });
    expect(manager.ops.send.reclaim).toHaveBeenCalledWith("op-1");
  });

  it("reports a send already taken back as reclaimed", async () => {
    const { result, manager } = rollback(async () => ({ id: "op-1", state: "rolled_back" }));
    await expect(result).resolves.toEqual({ kind: "reclaimed" });
    expect(manager.ops.send.reclaim).not.toHaveBeenCalled();
  });

  it.each(["prepared", "init"])("reports a %s send as never executed", async (state) => {
    const { result } = rollback(async () => ({ id: "op-1", state }));
    await expect(result).resolves.toEqual({ kind: "neverExecuted" });
  });

  it("cancels a prepared send", async () => {
    const { result, manager } = rollback(async () => ({ id: "op-1", state: "prepared" }));
    await result;
    expect(manager.ops.send.cancel).toHaveBeenCalledWith("op-1");
  });

  it.each([
    { name: "it could not be looked up", get: async () => Promise.reject(new Error("db")) },
    { name: "it was not found", get: async () => null },
    { name: "it was redeemed", get: async () => ({ id: "op-1", state: "finalized" }) },
    { name: "it is being taken back", get: async () => ({ id: "op-1", state: "rolling_back" }) },
  ])("cannot tell when $name", async ({ get }) => {
    const { result, manager } = rollback(get);
    await expect(result).resolves.toMatchObject({ kind: "unknown" });
    expect(manager.ops.send.reclaim).not.toHaveBeenCalled();
    expect(manager.ops.send.cancel).not.toHaveBeenCalled();
  });

  it("cannot tell without a wallet", async () => {
    const { result } = rollback(async () => ({ id: "op-1", state: "pending" }), false);
    await expect(result).resolves.toMatchObject({ kind: "unknown" });
  });

  it("reports unknown when Coco resolves reclaim without invalidating send proofs (e.g. fees consume amount, F238)", async () => {
    const listeners = new Set<(event: { mintUrl: string; secrets: string[]; state: string }) => void>();
    const manager = createMockManager() as ReturnType<typeof createMockManager> & {
      on: (event: string, cb: (payload: { mintUrl: string; secrets: string[]; state: string }) => void) => () => void;
    };
    manager.on = (_event, cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    };
    manager.ops.send.get = vi.fn(async () => ({
      id: "op-1",
      state: "pending",
      mintUrl: MINT1,
    }));
    // Coco resolves reclaim without emitting proofs:state-changed(state: "spent")
    manager.ops.send.reclaim = vi.fn(async () => undefined);
    const ops = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
    });
    await expect(ops.rollbackSend!("op-1")).resolves.toEqual({
      kind: "unknown",
      reason: "notInvalidated",
    });
    expect(listeners.size).toBe(0);
  });

  it("reports reclaimed when Coco saves reclaimed proofs and marks send proofs spent (F238)", async () => {
    const stateListeners = new Set<(event: { mintUrl: string; secrets: string[]; state: string }) => void>();
    const savedListeners = new Set<(event: { mintUrl: string; proofs: unknown[] }) => void>();
    const manager = createMockManager() as ReturnType<typeof createMockManager> & {
      on: (event: string, cb: (payload: never) => void) => () => void;
    };
    manager.on = (event, cb) => {
      if (event === "proofs:state-changed") {
        stateListeners.add(cb as (event: { mintUrl: string; secrets: string[]; state: string }) => void);
        return () => stateListeners.delete(cb as (event: { mintUrl: string; secrets: string[]; state: string }) => void);
      }
      if (event === "proofs:saved") {
        savedListeners.add(cb as (event: { mintUrl: string; proofs: unknown[] }) => void);
        return () => savedListeners.delete(cb as (event: { mintUrl: string; proofs: unknown[] }) => void);
      }
      return () => undefined;
    };
    manager.ops.send.get = vi.fn(async () => ({
      id: "op-1",
      state: "pending",
      mintUrl: MINT1,
      needsSwap: false,
      inputProofSecrets: ["s1"],
    }));
    manager.ops.send.reclaim = vi.fn(async () => {
      for (const cb of savedListeners) {
        cb({ mintUrl: MINT1, proofs: [{ secret: "reclaimed-1", amount: 99 }] });
      }
      for (const cb of stateListeners) {
        cb({ mintUrl: MINT1, secrets: ["s1"], state: "spent" });
      }
    });
    const ops = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
    });
    await expect(ops.rollbackSend!("op-1")).resolves.toEqual({ kind: "reclaimed" });
    expect(stateListeners.size).toBe(0);
    expect(savedListeners.size).toBe(0);
  });

  it("reports unknown if only spent fires (recipient redemption or unrelated spend, no proofs:saved, F238)", async () => {
    const stateListeners = new Set<(event: { mintUrl: string; secrets: string[]; state: string }) => void>();
    const manager = createMockManager() as ReturnType<typeof createMockManager> & {
      on: (event: string, cb: (payload: never) => void) => () => void;
    };
    manager.on = (event, cb) => {
      if (event === "proofs:state-changed") {
        stateListeners.add(cb as (event: { mintUrl: string; secrets: string[]; state: string }) => void);
        return () => stateListeners.delete(cb as (event: { mintUrl: string; secrets: string[]; state: string }) => void);
      }
      return () => undefined;
    };
    manager.ops.send.get = vi.fn(async () => ({
      id: "op-1",
      state: "pending",
      mintUrl: MINT1,
      needsSwap: false,
      inputProofSecrets: ["s1"],
    }));
    manager.ops.send.reclaim = vi.fn(async () => {
      for (const cb of stateListeners) {
        cb({ mintUrl: MINT1, secrets: ["s1"], state: "spent" });
      }
    });
    const ops = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
    });
    await expect(ops.rollbackSend!("op-1")).resolves.toEqual({
      kind: "unknown",
      reason: "notInvalidated",
    });
    expect(stateListeners.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// No transport — the token exists only in the payer's wallet
// ---------------------------------------------------------------------------

describe("executePaymentRequest — request without a transport", () => {
  // nutshell `cashu request` and cocod emit these: the payee expects the
  // token handed over in person (cashubtc/nutshell cashu/wallet/cli/cli.py,
  // coco PaymentRequestService.execute `inband`).
  it("returns the created token for the payer to hand over", async () => {
    const sendNostrDM = vi.fn();
    const token = {
      mint: MINT1,
      unit: "sat",
      proofs: [{ id: "proof-1", amount: Amount.from(100), C: "abc", secret: "def" }],
    };
    const operation = { id: "op-1", createdAt: 1, mintUrl: MINT1, amount: 100 };
    const execute = vi.fn().mockResolvedValue({ type: "inband", token, operation });
    const mockManager = createMockManager({ paymentRequests: { execute } });
    mockGetPRInfo.mockReturnValue({ mints: [MINT1], amount: 100, unit: "sat" });
    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
      sendNostrDM,
    });

    const result = await ops.executePaymentRequest!({
      mintUrl: MINT1,
      paymentRequest: "creqInband",
      amount: 100,
      unit: "sat",
    });

    expect(execute).toHaveBeenCalledOnce();
    expect(sendNostrDM).not.toHaveBeenCalled();
    expect(result.handOver).toBe(true);
    const entry = JSON.parse(result.historyEntry);
    expect(entry.type).toBe("send");
    expect(entry.token.proofs).toHaveLength(1);
    // Not reported as delivered over a transport it never used.
    expect(entry.metadata?.transportType).toBeUndefined();
    expect(entry.metadata?.phase).toBeUndefined();
  });

  it("keeps reporting an HTTP request as delivered, with no token to hand over", async () => {
    const mockManager = createMockManager({
      paymentRequests: { execute: vi.fn().mockResolvedValue({ type: "http" }) },
    });
    mockGetPRInfo.mockReturnValue({
      mints: [MINT1],
      amount: 100,
      unit: "sat",
      transports: [{ type: "post", target: "https://receiver.example.com/pay" }],
    });
    const ops = createDefaultOperations({
      getManager: () => mockManager as unknown as Manager,
    });
    const result = await ops.executePaymentRequest!({
      mintUrl: MINT1,
      paymentRequest: "creqHTTP",
      amount: 100,
      unit: "sat",
    });
    expect(result.handOver).toBeUndefined();
    expect(JSON.parse(result.historyEntry).metadata.transportType).toBe("http");
  });
});

// ---------------------------------------------------------------------------
// NFC write-back for a request that locks the ecash: refused, as on main
// ---------------------------------------------------------------------------

describe("executeNfcSend — request with a NUT-10 lock", () => {
  const key = `02${"a".repeat(64)}`;
  const token = {
    mint: MINT1,
    unit: "sat",
    proofs: [{ id: "00aa", amount: Amount.from(100), C: `02${"b".repeat(64)}`, secret: "s" }],
  };
  const operation = { id: "op-1", createdAt: 1, mintUrl: MINT1, amount: 100 };

  // The swap for a locked token makes ecash only the payee can spend, and
  // Coco does not take back an executed P2PK send
  // (coco packages/core/operations/send/SendOperationService.ts:633). A tag
  // write that then fails would strand it, so nothing is reserved.
  it.each([
    ["a P2PK lock", { hasSpendingCondition: true, lockP2pkPubkey: key }],
    ["a condition that is not P2PK", { hasSpendingCondition: true }],
    ["a P2PK lock on a request with a Nostr transport", {
      hasSpendingCondition: true,
      lockP2pkPubkey: key,
      transports: [{ type: "nostr", target: "nprofile1abc", tags: [["n", "17"]] }],
    }],
  ])("refuses %s before reserving any ecash", async (_name, lock) => {
    const manager = createMockManager();
    mockGetPRInfo.mockReturnValue({ mints: [MINT1], amount: 100, unit: "sat", ...lock });
    const ops = createDefaultOperations({ getManager: () => manager as unknown as Manager });
    await expect(
      ops.executeNfcSend!({ mintUrl: MINT1, amount: 100, unit: "sat", paymentRequest: "creqLocked" }),
    ).rejects.toThrow("This request requires locked ecash, which NFC payments do not support yet.");
    expect(manager.paymentRequests.prepare).not.toHaveBeenCalled();
    expect(manager.ops.send.prepare).not.toHaveBeenCalled();
    expect(manager.ops.send.execute).not.toHaveBeenCalled();
  });

  it("keeps the plain send for a request without a lock", async () => {
    const manager = createMockManager({
      ops: {
        send: {
          prepare: vi.fn().mockResolvedValue({ id: "prepared-send-1" }),
          execute: vi.fn().mockResolvedValue({ operation, token }),
        },
      },
    });
    mockGetPRInfo.mockReturnValue({ mints: [MINT1], amount: 100, unit: "sat" });
    const ops = createDefaultOperations({ getManager: () => manager as unknown as Manager });
    await ops.executeNfcSend!({ mintUrl: MINT1, amount: 100, unit: "sat" });
    expect(manager.ops.send.prepare).toHaveBeenCalledWith({ mintUrl: MINT1, amount: 100, unit: "sat" });
    expect(manager.paymentRequests.parse).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The same token over NIP-17, and one unresolved send per request
// ---------------------------------------------------------------------------

/** Coco's send operations with `get` answering as the test says. */
const sendOpsWith = (get: ReturnType<typeof vi.fn>) => ({
  prepare: vi.fn().mockResolvedValue({ id: "prepared-send-1" }),
  execute: vi.fn().mockResolvedValue({
    operation: { id: "op-1", createdAt: 1, mintUrl: MINT1, amount: 100 },
    token: {
      mint: MINT1,
      unit: "sat",
      proofs: [{ id: "00aa", amount: Amount.from(100), C: `02${"b".repeat(64)}`, secret: "new" }],
    },
  }),
  get,
  cancel: vi.fn(),
  reclaim: vi.fn(),
});

describe("deliverSendOverNostr — an existing send's token, never a new one", () => {
  const token = {
    mint: MINT1,
    unit: "sat",
    proofs: [{ id: "00aa", amount: Amount.from(100), C: `02${"b".repeat(64)}`, secret: "the-secret" }],
  };
  const pending = { id: "op-1", state: "pending", mintUrl: MINT1, unit: "sat", amount: Amount.from(100), token };
  const nip17 = {
    requestId: "sale-1",
    mints: [`${MINT1}/`],
    requestedMints: [`${MINT1}/`],
    amount: 100,
    unit: "sat",
    transports: [{ type: "nostr", target: "nprofile1payee", tags: [["n", "17"]] }],
  };
  const setup = (operation: unknown, config: Record<string, unknown> = {}) => {
    const sendNostrDM = vi.fn().mockResolvedValue(undefined);
    const manager = createMockManager({
      ops: { send: sendOpsWith(vi.fn().mockResolvedValue(operation)) },
    });
    mockGetPRInfo.mockReturnValue(nip17);
    const ops = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
      sendNostrDM,
      ...config,
    });
    return { ops, manager, sendNostrDM };
  };

  it("publishes the NUT-18 payload of the token the send already holds", async () => {
    const { ops, manager, sendNostrDM } = setup(pending);
    await ops.deliverSendOverNostr!({ operationId: "op-1", paymentRequest: "creqTapped" });

    expect(sendNostrDM).toHaveBeenCalledTimes(1);
    expect(sendNostrDM.mock.calls[0][0].nprofile).toBe("nprofile1payee");
    // The same payload shape a scanned request is paid with.
    expect(JSON.parse(sendNostrDM.mock.calls[0][0].message)).toEqual({
      id: "sale-1",
      mint: `${MINT1}/`,
      unit: "sat",
      proofs: [{ id: "00aa", amount: 100, C: `02${"b".repeat(64)}`, secret: "the-secret" }],
    });
    // No ecash is made or reserved to do it.
    expect(manager.ops.send.prepare).not.toHaveBeenCalled();
    expect(manager.ops.send.execute).not.toHaveBeenCalled();
    expect(manager.paymentRequests.prepare).not.toHaveBeenCalled();
  });

  it.each([
    ["is gone", null],
    ["was taken back", { ...pending, state: "rolled_back" }],
    ["has no token yet", { ...pending, state: "executing", token: undefined }],
  ])("publishes nothing when the send %s", async (_name, operation) => {
    const { ops, sendNostrDM } = setup(operation);
    await expect(
      ops.deliverSendOverNostr!({ operationId: "op-1", paymentRequest: "creqTapped" }),
    ).rejects.toThrow("no token to deliver");
    expect(sendNostrDM).not.toHaveBeenCalled();
  });

  it("publishes nothing once the tap that asked no longer owns the flow", async () => {
    const { ops, sendNostrDM } = setup(pending);
    await expect(
      ops.deliverSendOverNostr!({ operationId: "op-1", paymentRequest: "creqTapped", isCurrent: () => false }),
    ).rejects.toThrow(/superseded/);
    expect(sendNostrDM).not.toHaveBeenCalled();
  });

  it("publishes nothing to a transport that does not mean NIP-17", async () => {
    const { ops, sendNostrDM } = setup(pending);
    mockGetPRInfo.mockReturnValue({
      ...nip17,
      transports: [{ type: "nostr", target: "nprofile1payee", tags: [["n", "4"]] }],
    });
    await expect(
      ops.deliverSendOverNostr!({ operationId: "op-1", paymentRequest: "creqTapped" }),
    ).rejects.toThrow(/Nostr message type this wallet cannot send/);
    expect(sendNostrDM).not.toHaveBeenCalled();
  });

  it("hands the payload to the durable delivery when the host has one", async () => {
    const deliver = vi.fn().mockResolvedValue(undefined);
    const isCurrent = () => true;
    const { ops, sendNostrDM } = setup(pending, {
      paymentRequestSends: { list: vi.fn().mockResolvedValue([]), bind: vi.fn(), deliver },
    });
    await ops.deliverSendOverNostr!({ operationId: "op-1", paymentRequest: "creqTapped", isCurrent });
    expect(deliver).toHaveBeenCalledWith(
      "op-1",
      { nprofile: "nprofile1payee", message: expect.stringContaining("the-secret") },
      isCurrent,
    );
    expect(sendNostrDM).not.toHaveBeenCalled();
  });
});

describe("one unresolved send per payment request", () => {
  const info = { requestId: "sale-1", mints: [MINT1], amount: 100, unit: "sat" };
  const token = {
    mint: MINT1,
    unit: "sat",
    proofs: [{ id: "00aa", amount: Amount.from(100), C: `02${"b".repeat(64)}`, secret: "s" }],
  };
  const earlier = (state: string) => ({
    id: "op-earlier",
    state,
    mintUrl: MINT1,
    unit: "sat",
    amount: Amount.from(100),
    createdAt: 1,
    ...(state === "pending" ? { token } : {}),
  });
  const setup = (state: string | null, getThrows = false) => {
    const get = getThrows
      ? vi.fn().mockRejectedValue(new Error("database is locked"))
      : vi.fn().mockResolvedValue(state ? earlier(state) : null);
    const manager = createMockManager({ ops: { send: sendOpsWith(get) } });
    mockGetPRInfo.mockReturnValue(info);
    const paymentRequestSends = {
      list: vi.fn().mockResolvedValue([{ operationId: "op-earlier", paymentRequest: "creqStored" }]),
      bind: vi.fn().mockResolvedValue(undefined),
    };
    const ops = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
      paymentRequestSends,
    });
    const pay = () => ops.executeNfcSend!({ mintUrl: MINT1, amount: 100, unit: "sat", paymentRequest: "creqTapped" });
    return { manager, paymentRequestSends, pay };
  };

  it("makes nothing and hands back the earlier send's token while that send is pending", async () => {
    const { manager, pay } = setup("pending");
    const error = await pay().catch((e: unknown) => e);
    expect(error).toMatchObject({ name: "PaymentRequestAlreadySentError", operationId: "op-earlier", authored: true });
    expect(JSON.parse((error as { historyEntry: string }).historyEntry).token.proofs).toHaveLength(1);
    expect(manager.ops.send.prepare).not.toHaveBeenCalled();
  });

  it.each(["executing", "rolling_back"])(
    "makes nothing while the earlier send is %s, with no token to show yet",
    async (state) => {
      const { manager, pay } = setup(state);
      await expect(pay()).rejects.toMatchObject({
        name: "PaymentRequestAlreadySentError",
        historyEntry: null,
        message: expect.stringMatching(/still being worked out/),
      });
      expect(manager.ops.send.prepare).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["taken back", "rolled_back"],
    ["claimed by the payee", "finalized"],
    ["no longer known", null],
  ])("pays when the earlier send is %s", async (_name, state) => {
    const { manager, paymentRequestSends, pay } = setup(state);
    await pay();
    expect(manager.ops.send.execute).toHaveBeenCalledTimes(1);
    expect(paymentRequestSends.bind).toHaveBeenCalledWith("prepared-send-1", "creqTapped");
  });

  // Reserved by a send that never ran: nothing left the wallet, so it is
  // released and does not stand in the way.
  it("releases an earlier send that was only ever reserved, then pays", async () => {
    const { manager, pay } = setup("prepared");
    await pay();
    expect(manager.ops.send.cancel).toHaveBeenCalledWith("op-earlier");
    expect(manager.ops.send.execute).toHaveBeenCalledTimes(1);
  });

  it("makes nothing when the earlier send cannot be read", async () => {
    const { manager, pay } = setup(null, true);
    await expect(pay()).rejects.toThrow(/Couldn't check for an earlier payment/);
    expect(manager.ops.send.prepare).not.toHaveBeenCalled();
  });

  it("makes nothing for a request a send is being made for right now", async () => {
    const { manager, pay } = setup(null);
    let reserved!: (value: { id: string }) => void;
    const prepare = manager.ops.send.prepare as ReturnType<typeof vi.fn>;
    prepare.mockReturnValueOnce(
      new Promise((resolve) => {
        reserved = resolve;
      }),
    );
    const first = pay();
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
    await expect(pay()).rejects.toMatchObject({ name: "PaymentRequestAlreadySentError" });
    reserved({ id: "prepared-send-1" });
    await first;
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(manager.ops.send.execute).toHaveBeenCalledTimes(1);
  });

  // Review finding 1: a tap that no longer owns the flow reserves nothing.
  it("reserves nothing for a tap that is no longer the machine's own", async () => {
    const { manager, pay: _pay } = setup(null);
    const ops = createDefaultOperations({ getManager: () => manager as unknown as Manager });
    await expect(
      ops.executeNfcSend!({
        mintUrl: MINT1, amount: 100, unit: "sat", paymentRequest: "creqTapped", isCurrent: () => false,
      }),
    ).rejects.toThrow(/superseded/);
    expect(manager.ops.send.prepare).not.toHaveBeenCalled();
    expect(manager.ops.send.execute).not.toHaveBeenCalled();
  });

  it("cancels the reservation of a tap overtaken while it was being recorded", async () => {
    let current = true;
    const get = vi.fn().mockResolvedValue({ id: "prepared-send-1", state: "prepared" });
    const manager = createMockManager({ ops: { send: sendOpsWith(get) } });
    mockGetPRInfo.mockReturnValue(info);
    const ops = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
      paymentRequestSends: {
        list: vi.fn().mockResolvedValue([]),
        bind: vi.fn(async () => {
          current = false;
        }),
      },
    });
    await expect(
      ops.executeNfcSend!({
        mintUrl: MINT1, amount: 100, unit: "sat", paymentRequest: "creqTapped", isCurrent: () => current,
      }),
    ).rejects.toThrow(/superseded/);
    expect(manager.ops.send.cancel).toHaveBeenCalledWith("prepared-send-1");
    expect(manager.ops.send.execute).not.toHaveBeenCalled();
  });

  it("guards a scanned request paid with Pay the same way", async () => {
    const { manager } = setup("pending");
    const sendNostrDM = vi.fn();
    mockGetPRInfo.mockReturnValue({
      ...info,
      transports: [{ type: "nostr", target: "nprofile1abc", tags: [["n", "17"]] }],
    });
    const ops = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
      sendNostrDM,
      paymentRequestSends: {
        list: vi.fn().mockResolvedValue([{ operationId: "op-earlier", paymentRequest: "creqStored" }]),
        bind: vi.fn(),
      },
    });
    await expect(
      ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqScanned", amount: 100, unit: "sat" }),
    ).rejects.toMatchObject({ name: "PaymentRequestAlreadySentError", operationId: "op-earlier" });
    expect(manager.ops.send.prepare).not.toHaveBeenCalled();
    expect(manager.paymentRequests.prepare).not.toHaveBeenCalled();
    expect(sendNostrDM).not.toHaveBeenCalled();
  });

  it.each([
    ["over Nostr", [{ type: "nostr", target: "nprofile1abc", tags: [["n", "17"]] }], "prepared-send-1"],
    ["over HTTP or by hand-over", [], "op-1"],
  ])("records a scanned request's send %s before its token exists", async (_name, transports, operationId) => {
    const manager = createMockManager({
      paymentRequests: {
        execute: vi.fn().mockResolvedValue({
          type: "inband",
          token,
          operation: { id: "op-1", createdAt: 1, mintUrl: MINT1, amount: 100 },
        }),
      },
    });
    mockGetPRInfo.mockReturnValue({ ...info, transports });
    const bind = vi.fn().mockResolvedValue(undefined);
    const ops = createDefaultOperations({
      getManager: () => manager as unknown as Manager,
      sendNostrDM: vi.fn().mockResolvedValue(undefined),
      paymentRequestSends: { list: vi.fn().mockResolvedValue([]), bind },
    });
    await ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqScanned", amount: 100, unit: "sat" });

    expect(bind).toHaveBeenCalledWith(operationId, "creqScanned");
    const created = (
      transports.length ? manager.ops.send.execute : manager.paymentRequests.execute
    ) as ReturnType<typeof vi.fn>;
    expect(bind.mock.invocationCallOrder[0]).toBeLessThan(created.mock.invocationCallOrder[0]);
  });

  it("reserves nothing for a scanned request once Pay no longer owns the flow", async () => {
    const manager = createMockManager();
    mockGetPRInfo.mockReturnValue({
      ...info,
      transports: [{ type: "nostr", target: "nprofile1abc", tags: [["n", "17"]] }],
    });
    const sendNostrDM = vi.fn();
    const ops = createDefaultOperations({ getManager: () => manager as unknown as Manager, sendNostrDM });
    await expect(
      ops.executePaymentRequest!({
        mintUrl: MINT1, paymentRequest: "creqScanned", amount: 100, unit: "sat", isCurrent: () => false,
      }),
    ).rejects.toThrow(/superseded/);
    expect(manager.ops.send.prepare).not.toHaveBeenCalled();
    expect(sendNostrDM).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// After the token exists, a history read must never lose the send
// ---------------------------------------------------------------------------

describe("executeNfcSend — the send is never lost once its token exists", () => {
  const token = {
    mint: MINT1,
    unit: "sat",
    proofs: [{ id: "00aa", amount: Amount.from(100), C: `02${"b".repeat(64)}`, secret: "s" }],
  };
  const operation = { id: "op-nfc", createdAt: 1, mintUrl: MINT1, amount: 100, unit: "sat" };
  const send = () => ({
    prepare: vi.fn().mockResolvedValue({ id: "op-nfc" }),
    execute: vi.fn().mockResolvedValue({ operation, token }),
  });

  it.each([
    ["finds no row", () => vi.fn().mockResolvedValue(null)],
    ["throws", () => vi.fn().mockRejectedValue(new Error("database is locked"))],
  ])("still returns the token and its operation id when the history read %s", async (_name, read) => {
    const getHistoryEntryById = read();
    const manager = createMockManager({ ops: { send: send() }, history: { getHistoryEntryById } });
    const ops = createDefaultOperations({ getManager: () => manager as unknown as Manager });

    const result = await ops.executeNfcSend!({ mintUrl: MINT1, amount: 100, unit: "sat" });

    // The caller can still take the token back, or say which send it was.
    expect(result.operationId).toBe("op-nfc");
    expect(result.token).toBe(getEncodedToken(token as never));
    const entry = JSON.parse(result.historyEntry);
    expect(entry).toMatchObject({ type: "send", operationId: "op-nfc", state: "pending" });
    // The id the real row will have, read by the canonical operation history id.
    expect(getHistoryEntryById).toHaveBeenCalledWith(entry.id);
    // Bounded: tried again, not forever.
    expect(getHistoryEntryById.mock.calls.length).toBeGreaterThan(1);
    expect(getHistoryEntryById.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("uses the row once a retried read finds it", async () => {
    const row = { id: "send:op-nfc", type: "send", operationId: "op-nfc", state: "pending" };
    const getHistoryEntryById = vi
      .fn()
      .mockRejectedValueOnce(new Error("database is locked"))
      .mockResolvedValue(row);
    const manager = createMockManager({ ops: { send: send() }, history: { getHistoryEntryById } });
    const ops = createDefaultOperations({ getManager: () => manager as unknown as Manager });

    const result = await ops.executeNfcSend!({ mintUrl: MINT1, amount: 100, unit: "sat" });

    expect(getHistoryEntryById).toHaveBeenCalledTimes(2);
    expect(JSON.parse(result.historyEntry)).toMatchObject({ id: "send:op-nfc", operationId: "op-nfc" });
    expect(JSON.parse(result.historyEntry).token.proofs).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// NUT-18 supported methods (`sm`): honoured, or refused before any ecash moves
// ---------------------------------------------------------------------------

describe("payment request supported methods", () => {
  // cashubtc/nuts tests/18-tests.md: Preferred Mint List with Supported Methods.
  const SM_REQUEST =
    "creqApmFpdXByZWZlcnJlZF9mZWVfbWV0aG9kc2FhGGRhdWNzYXRhbYF4GGh0dHBzOi8vbWludC5leGFtcGxlLmNvbWJtcPVic22CoWJtbmZib2x0MTGiYm1uZmJvbHQxMmJtZgU=";
  const info = (mints: string[]) => ({
    requestId: "preferred_fee_methods",
    mints,
    mintsPreferred: true,
    amount: 100,
    unit: "sat",
    supportedMethods: [
      { method: "bolt11", fee: 0 },
      { method: "bolt12", fee: 5 },
    ],
  });
  const melts = (...methods: string[]) => ({
    getMintInfo: vi.fn().mockResolvedValue({
      nuts: { "5": { methods: methods.map((method) => ({ method, unit: "sat" })) } },
    }),
  });
  const inband = {
    execute: vi.fn().mockResolvedValue({
      type: "inband",
      token: { mint: MINT1, unit: "sat", proofs: [] },
      operation: { id: "op-1", createdAt: 1, mintUrl: MINT1, amount: 100 },
    }),
  };

  it("pays from a listed mint that melts by a listed method, giving Coco the request without `sm`", async () => {
    const manager = createMockManager({ mint: melts("bolt11"), paymentRequests: inband });
    mockGetPRInfo.mockReturnValue(info([MINT1]));
    const ops = createDefaultOperations({ getManager: () => manager as unknown as Manager });

    await ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: SM_REQUEST, amount: 100, unit: "sat" });

    const given = manager.paymentRequests.parse.mock.calls[0][0] as string;
    expect(given).not.toBe(SM_REQUEST);
    // The patched SDK decodes it: the methods are gone, the rest is intact.
    expect(decodePaymentRequest(given).id).toBe("preferred_fee_methods");
    expect(decodePaymentRequest(given).amount?.toNumber()).toBe(100);
  });

  it.each([
    ["cannot melt by any listed method", [MINT1], ["onchain"], /pay out by bolt11 or bolt12/],
    ["is outside the list and owes a method fee", ["https://other.example"], ["bolt12"], /extra fee/],
  ] as const)(
    "refuses a mint that %s before preparing or delivering",
    async (_name, mints, methods, message) => {
      const sendNostrDM = vi.fn();
      const manager = createMockManager({ mint: melts(...methods) });
      mockGetPRInfo.mockReturnValue({
        ...info([...mints]),
        transports: [{ type: "nostr", target: "nprofile1abc" }],
      });
      const ops = createDefaultOperations({ getManager: () => manager as unknown as Manager, sendNostrDM });

      await expect(
        ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: SM_REQUEST, amount: 100, unit: "sat" }),
      ).rejects.toThrow(message);
      expect(manager.ops.send.prepare).not.toHaveBeenCalled();
      expect(manager.paymentRequests.prepare).not.toHaveBeenCalled();
      expect(sendNostrDM).not.toHaveBeenCalled();
      // The NFC paths apply the same rule.
      expect(
        await ops.paymentRequestPayabilityFrom!({ mintUrl: MINT1, unit: "sat", paymentRequest: SM_REQUEST }),
      ).toEqual({ payable: false, reason: expect.stringMatching(message) });
      await expect(
        ops.executeNfcSend!({ mintUrl: MINT1, amount: 100, unit: "sat", paymentRequest: SM_REQUEST }),
      ).rejects.toThrow(message);
      expect(manager.ops.send.prepare).not.toHaveBeenCalled();
    },
  );

  // NUT-05 limits: the payee has to melt what it is paid by a listed method.
  it("refuses a mint whose limits for the listed method exclude the amount", async () => {
    const manager = createMockManager({
      mint: {
        getMintInfo: vi.fn().mockResolvedValue({
          nuts: { "5": { methods: [{ method: "bolt11", unit: "sat", max_amount: 50 }] } },
        }),
      },
    });
    mockGetPRInfo.mockReturnValue(info([MINT1]));
    const ops = createDefaultOperations({ getManager: () => manager as unknown as Manager });

    await expect(
      ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: SM_REQUEST, amount: 100, unit: "sat" }),
    ).rejects.toThrow(/cannot pay out this amount/);
    expect(
      await ops.paymentRequestPayabilityFrom!({
        mintUrl: MINT1, unit: "sat", paymentRequest: SM_REQUEST, amount: 100,
      }),
    ).toEqual({ payable: false, reason: expect.stringMatching(/cannot pay out this amount/) });
    // Inside the limit the same mint pays.
    expect(
      await ops.paymentRequestPayabilityFrom!({
        mintUrl: MINT1, unit: "sat", paymentRequest: SM_REQUEST, amount: 50,
      }),
    ).toEqual({ payable: true });
    expect(manager.ops.send.prepare).not.toHaveBeenCalled();
    expect(manager.paymentRequests.prepare).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty list", { supportedMethods: [], supportedMethodsInvalid: "This request accepts no payout method, so no mint can pay it." }],
    ["a list that cannot be enforced", { supportedMethodsInvalid: "This request names payout methods without a unit, so it cannot be paid safely." }],
  ])("refuses %s before asking the mint or reserving anything", async (_name, malformed) => {
    const manager = createMockManager({ mint: melts("bolt11", "bolt12"), paymentRequests: inband });
    mockGetPRInfo.mockReturnValue({ ...info([MINT1]), ...malformed });
    const ops = createDefaultOperations({ getManager: () => manager as unknown as Manager });

    await expect(
      ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: SM_REQUEST, amount: 100, unit: "sat" }),
    ).rejects.toThrow(malformed.supportedMethodsInvalid);
    await expect(
      ops.executeNfcSend!({ mintUrl: MINT1, amount: 100, unit: "sat", paymentRequest: SM_REQUEST }),
    ).rejects.toThrow(malformed.supportedMethodsInvalid);
    expect(manager.mint.getMintInfo).not.toHaveBeenCalled();
    expect(manager.ops.send.prepare).not.toHaveBeenCalled();
    expect(manager.paymentRequests.prepare).not.toHaveBeenCalled();
  });

  it("refuses when the mint's methods cannot be read", async () => {
    const manager = createMockManager({
      mint: { getMintInfo: vi.fn().mockRejectedValue(new Error("offline")) },
    });
    mockGetPRInfo.mockReturnValue(info([MINT1]));
    const ops = createDefaultOperations({ getManager: () => manager as unknown as Manager });
    await expect(
      ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: SM_REQUEST, amount: 100, unit: "sat" }),
    ).rejects.toThrow(/pay out by/);
    expect(manager.paymentRequests.prepare).not.toHaveBeenCalled();
  });

  it("asks nothing of the mint for a request without supported methods", async () => {
    const manager = createMockManager({ paymentRequests: inband });
    mockGetPRInfo.mockReturnValue({ mints: [MINT1], amount: 100, unit: "sat" });
    const ops = createDefaultOperations({ getManager: () => manager as unknown as Manager });
    await ops.executePaymentRequest!({ mintUrl: MINT1, paymentRequest: "creqInband", amount: 100, unit: "sat" });
    expect(manager.mint.getMintInfo).not.toHaveBeenCalled();
    expect(manager.paymentRequests.parse).toHaveBeenCalledWith("creqInband");
  });
});
