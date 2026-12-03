/**
 * DO NOT modify tests to make them pass.
 * Tests define expected behavior — they are the specification.
 * If a test fails, fix the implementation, not the test.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * availability.test.ts — paymentRequestAvailability unit tests
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Tests the pure availability logic that determines which actions are
 * available on each screen. Focused on paymentRequestAvailability because
 * the "Confirm" button must disappear once the payment request has been
 * delivered (i.e. operationId is present or phase is 'delivered').
 */

import { afterEach, describe, it, expect, vi } from "vitest";

// These describe a lock that can be taken back. The wallet ships with that
// switched off (`reclaimGate.ts`), so it is switched on here to keep the
// behaviour specified for the day it returns. `reclaim-gate.test.ts` covers
// what ships.
vi.mock("../../src/p2pk/reclaimGate", () => ({ P2PK_RECLAIM_ENABLED: true }));
import { getAvailableActions } from "../../src/screen-actions/availability";
import { decodePaymentRequestEntryPhase } from "../../src/screen-actions/paymentRequestPhase";
import { deriveMintMethodCapabilityMapFromTrustedMints } from "../../src/mint-capabilities";
import { setLogger } from "../../src/logger";
import { INPUTS, MINT1, MINT2 } from "../_harness/fixtures";

describe("screen action availability — back", () => {
  const screens = [
    "sendToken",
    "receiveToken",
    "mintQuote",
    "meltQuote",
    "paymentRequest",
    "receiveHub",
    "receive",
    "mintInfo",
    "amountEntry",
    "mintSelector",
  ] as const;

  it.each(screens)("%s always exposes back as available", (screen) => {
    const actions = getAvailableActions(screen, {});

    expect(actions.back.available).toBe(true);
  });
});

describe("sendTokenAvailability — copy variants", () => {
  it("surfaces emoji copy as a copy variant, not a sibling action", () => {
    const actions = getAvailableActions("sendToken", {
      token: { token: [] },
      state: "pending",
      operationId: "op-1",
    });

    expect(actions.copy.variants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "text", available: true }),
        expect.objectContaining({ id: "emoji", available: true }),
      ]),
    );
    expect("copyAsEmoji" in actions).toBe(false);
  });
});

describe("sendTokenAvailability — a send being or already taken back", () => {
  it.each(["rolling_back", "rolled_back", "rolledBack"])(
    "offers no cancel, copy or share once %s",
    (state) => {
      const actions = getAvailableActions("sendToken", {
        token: { token: [] },
        state,
        operationId: "op-1",
      });
      expect({
        cancel: actions.cancel.available,
        copy: actions.copy.available,
        share: actions.share.available,
      }).toEqual({ cancel: false, copy: false, share: false });
    },
  );
});

describe("receiveTokenAvailability — redeem", () => {
  it("redeem is available for a scanned/pasted entry carrying metadata.rawToken", () => {
    const actions = getAvailableActions("receiveToken", {
      id: "receive-1700000000-1",
      type: "receive",
      amount: 21,
      metadata: { rawToken: "cashuBexampletoken" },
    });

    expect(actions.redeem.available).toBe(true);
  });

  it("redeem is available when the decoded token is on entry.token", () => {
    const actions = getAvailableActions("receiveToken", {
      id: "receive-1700000000-2",
      type: "receive",
      amount: 21,
      token: { mint: "https://mint1.example.com", proofs: [] },
    });

    expect(actions.redeem.available).toBe(true);
  });

  it("redeem is unavailable for a placeholder entry with no token at all", () => {
    const actions = getAvailableActions("receiveToken", {
      id: "receive-1700000000-3",
      type: "receive",
      amount: 21,
      metadata: {},
    });

    expect(actions.redeem.available).toBe(false);
  });

  it("redeem is unavailable for a finalized (already redeemed) entry", () => {
    const actions = getAvailableActions("receiveToken", {
      id: "op-finalized-123",
      type: "receive",
      amount: 21,
      metadata: { rawToken: "cashuBexampletoken" },
    });

    expect(actions.redeem.available).toBe(false);
  });

  it("redeem is unavailable for a pending recovery entry", () => {
    const actions = getAvailableActions("receiveToken", {
      id: "receive-op-123",
      type: "receive",
      amount: 21,
      state: "executing",
      metadata: { rawToken: "cashuBexampletoken", operationId: "op-123" },
    });

    expect(actions.redeem.available).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// paymentRequest — Confirm availability
// ---------------------------------------------------------------------------

describe("meltQuoteAvailability — cancel", () => {
  // Coco cancels only a `prepared` melt (`MeltOpsApi.cancel`, coco
  // packages/core/api/MeltOpsApi.ts:143-152). A PENDING melt is a payment in
  // flight: it cannot be called back, and Coco's settlement processor already
  // releases the inputs itself if the mint reports the quote UNPAID.
  it("offers Cancel for a prepared, unpaid quote", () => {
    const actions = getAvailableActions("meltQuote", { quoteId: "q", state: "UNPAID" });
    expect(actions.cancel.available).toBe(true);
    expect(actions.pay.available).toBe(true);
  });

  it("offers no Cancel while the payment is pending", () => {
    const actions = getAvailableActions("meltQuote", { quoteId: "q", state: "PENDING" });
    expect(actions.cancel.available).toBe(false);
    expect(actions.pay.available).toBe(false);
  });

  it("offers no Cancel once paid, nor for a preview without a quote", () => {
    expect(getAvailableActions("meltQuote", { quoteId: "q", state: "PAID" }).cancel.available).toBe(false);
    expect(getAvailableActions("meltQuote", { state: "UNPAID" }).cancel.available).toBe(false);
  });
});

describe("paymentRequestAvailability — confirm", () => {
  it("confirm is available for a preview entry (no operationId, no phase)", () => {
    const entry = {
      id: "pr-preview-123",
      type: "send",
      mintUrl: "https://mint1.example.com",
      amount: 100,
      metadata: {},
    };
    const actions = getAvailableActions("paymentRequest", entry);
    expect(actions.confirm.available).toBe(true);
  });

  it('confirm is available when phase is "preview"', () => {
    const entry = {
      id: "pr-preview-123",
      type: "send",
      mintUrl: "https://mint1.example.com",
      amount: 100,
      metadata: { phase: "preview" },
    };
    const actions = getAvailableActions("paymentRequest", entry);
    expect(actions.confirm.available).toBe(true);
  });

  it('confirm is NOT available when phase is "delivered"', () => {
    const entry = {
      id: "op-1",
      type: "send",
      mintUrl: "https://mint1.example.com",
      amount: 100,
      operationId: "op-1",
      metadata: { phase: "delivered" },
    };
    const actions = getAvailableActions("paymentRequest", entry);
    expect(actions.confirm.available).toBe(false);
  });

  it("confirm is NOT available when operationId is present (even if phase is stale)", () => {
    const entry = {
      id: "op-1",
      type: "send",
      mintUrl: "https://mint1.example.com",
      amount: 100,
      operationId: "op-1",
      metadata: { phase: "preview" },
    };
    const actions = getAvailableActions("paymentRequest", entry);
    expect(actions.confirm.available).toBe(false);
  });

  it("confirm is NOT available when metadata.operationId is present", () => {
    const entry = {
      id: "op-1",
      type: "send",
      mintUrl: "https://mint1.example.com",
      amount: 100,
      metadata: { operationId: "op-1", phase: "preview" },
    };
    const actions = getAvailableActions("paymentRequest", entry);
    expect(actions.confirm.available).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// paymentRequest — Cancel availability
// ---------------------------------------------------------------------------

describe("paymentRequestAvailability — cancel", () => {
  it("cancel is available for a preview entry", () => {
    const entry = {
      id: "pr-preview-123",
      type: "send",
      mintUrl: "https://mint1.example.com",
      amount: 100,
      metadata: { phase: "preview" },
    };
    const actions = getAvailableActions("paymentRequest", entry);
    expect(actions.cancel.available).toBe(true);
  });

  it("cancel is NOT available once delivered", () => {
    const entry = {
      id: "op-1",
      type: "send",
      mintUrl: "https://mint1.example.com",
      amount: 100,
      operationId: "op-1",
      metadata: { phase: "delivered" },
    };
    const actions = getAvailableActions("paymentRequest", entry);
    expect(actions.cancel.available).toBe(false);
  });

  it("cancel is NOT available when operationId is present", () => {
    const entry = {
      id: "op-1",
      type: "send",
      mintUrl: "https://mint1.example.com",
      amount: 100,
      operationId: "op-1",
      metadata: {},
    };
    const actions = getAvailableActions("paymentRequest", entry);
    expect(actions.cancel.available).toBe(false);
  });
});

// Every phase the confirm handler writes, and the values no writer produces,
// with the Pay and Cancel each one leaves on screen.
describe("paymentRequestAvailability — each phase the entry can carry", () => {
  const base = {
    id: "pr-preview-123",
    type: "send",
    mintUrl: "https://mint1.example.com",
    amount: 100,
  };

  it("offers neither Pay nor Cancel once the ecash left and was not taken back", () => {
    const actions = getAvailableActions("paymentRequest", {
      ...base,
      state: "pending",
      operationId: "op-9",
      metadata: {
        operationId: "op-9",
        phase: "undelivered",
        tokenCreated: "true",
      },
    });
    expect(actions.confirm.available).toBe(false);
    expect(actions.cancel.available).toBe(false);
  });

  it("offers Cancel but no Pay once the ecash was taken back", () => {
    const actions = getAvailableActions("paymentRequest", {
      ...base,
      state: "rolledBack",
      operationId: "pr-preview-123",
      metadata: {
        operationId: "pr-preview-123",
        phase: "rolledBack",
        tokenCreated: "true",
      },
    });
    expect(actions.confirm.available).toBe(false);
    // Nothing went out: a rolled-back entry is not delivered.
    expect(actions.cancel.available).toBe(true);
  });

  it("offers Pay and Cancel when the only operation id is the preview's own", () => {
    const actions = getAvailableActions("paymentRequest", {
      ...base,
      operationId: "pr-preview-123",
      metadata: { operationId: "pr-preview-123", phase: "preview" },
    });
    expect(actions.confirm.available).toBe(true);
    expect(actions.cancel.available).toBe(true);
  });

  it("offers neither Pay nor Cancel for a delivered entry that kept the preview id", () => {
    const actions = getAvailableActions("paymentRequest", {
      ...base,
      state: "pending",
      operationId: "pr-preview-123",
      metadata: {
        operationId: "pr-preview-123",
        phase: "delivered",
        tokenCreated: "true",
        nostrSent: "true",
      },
    });
    expect(actions.confirm.available).toBe(false);
    expect(actions.cancel.available).toBe(false);
  });

  it("offers neither Pay nor Cancel when the phase says delivered without an operation id", () => {
    const actions = getAvailableActions("paymentRequest", {
      ...base,
      metadata: { phase: "delivered" },
    });
    expect(actions.confirm.available).toBe(false);
    expect(actions.cancel.available).toBe(false);
  });

  it("offers Cancel but no Pay for a phase no writer produces", () => {
    const actions = getAvailableActions("paymentRequest", {
      ...base,
      metadata: { phase: "sending" },
    });
    expect(actions.confirm.available).toBe(false);
    expect(actions.cancel.available).toBe(true);
  });

  it("offers neither Pay nor Cancel for an unknown phase with an operation id", () => {
    const actions = getAvailableActions("paymentRequest", {
      ...base,
      operationId: "op-1",
      metadata: { phase: "sending" },
    });
    expect(actions.confirm.available).toBe(false);
    expect(actions.cancel.available).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// decodePaymentRequestEntryPhase — is the entry still a preview?
// ---------------------------------------------------------------------------

describe("decodePaymentRequestEntryPhase — preview", () => {
  const isPaymentRequestPreview = (entry: Record<string, unknown>) =>
    decodePaymentRequestEntryPhase(entry).kind === "preview";

  it('returns true for preview entry (phase "preview", no operationId)', () => {
    const entry = {
      id: "pr-preview-123",
      type: "send",
      metadata: { phase: "preview" },
    };
    expect(isPaymentRequestPreview(entry)).toBe(true);
  });

  it("returns true when no phase and no operationId", () => {
    const entry = {
      id: "pr-preview-123",
      type: "send",
      metadata: {},
    };
    expect(isPaymentRequestPreview(entry)).toBe(true);
  });

  it("returns false when operationId is present (even with stale phase)", () => {
    const entry = {
      id: "real-id",
      type: "send",
      operationId: "op-1",
      metadata: { phase: "preview" },
    };
    expect(isPaymentRequestPreview(entry)).toBe(false);
  });

  it("returns false when metadata.operationId is present", () => {
    const entry = {
      id: "real-id",
      type: "send",
      metadata: { operationId: "op-1", phase: "preview" },
    };
    expect(isPaymentRequestPreview(entry)).toBe(false);
  });

  it('returns false when phase is "delivered"', () => {
    const entry = {
      id: "real-id",
      type: "send",
      operationId: "op-1",
      metadata: { phase: "delivered" },
    };
    expect(isPaymentRequestPreview(entry)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// amountEntry — Next gate
//
// `next.available` and the per-variant ecash/lightning availability must
// gate on the effective sat amount, not on raw numeric input. Otherwise a
// fiat-mode user typing "$0.00001" sees an enabled Next that the handler
// silently no-ops because the handler reads effectiveSatAmount.
// ---------------------------------------------------------------------------

describe("amountEntryAvailability — next gate (sat-rounded fiat input)", () => {
  it("disables next when effectiveSatAmount is 0 even if numericValue > 0", () => {
    const entry = {
      destination: "sendEcash",
      numericValue: 1e-5, // dollars in fiat mode
      effectiveAmount: { value: 0, unit: "sat" },
    };
    const actions = getAvailableActions("amountEntry", entry);
    expect(actions.next.available).toBe(false);
    const ecash = actions.next.variants?.find((v) => v.id === "ecash");
    expect(ecash?.available).toBe(false);
  });

  it("enables next when effectiveSatAmount is at least 1 sat", () => {
    const entry = {
      destination: "sendEcash",
      numericValue: 1, // sat mode
      effectiveAmount: { value: 1, unit: "sat" },
    };
    const actions = getAvailableActions("amountEntry", entry);
    expect(actions.next.available).toBe(true);
  });

  it("enables next at 1 minor unit on a fiat account (1 cent)", () => {
    const entry = {
      destination: "sendEcash",
      numericValue: 0.01,
      unit: "usd",
      effectiveAmount: { value: 1, unit: "usd" },
    };
    const actions = getAvailableActions("amountEntry", entry);
    expect(actions.next.available).toBe(true);
  });

  it("always exposes cancel as available", () => {
    const actions = getAvailableActions("amountEntry", {
      destination: "sendEcash",
      effectiveAmount: { value: 0, unit: "sat" },
    });

    expect(actions.cancel.available).toBe(true);
  });

  it("exposes paste and scan on send-side amount entries only", () => {
    expect(
      getAvailableActions("amountEntry", {
        destination: "sendEcash",
      }).paste.available,
    ).toBe(true);
    expect(
      getAvailableActions("amountEntry", {
        destination: "sendEcash",
      }).scanQr.available,
    ).toBe(true);

    expect(
      getAvailableActions("amountEntry", {
        destination: "meltQuote",
      }).paste.available,
    ).toBe(true);
    expect(
      getAvailableActions("amountEntry", {
        destination: "meltQuote",
      }).scanQr.available,
    ).toBe(true);

    expect(
      getAvailableActions("amountEntry", {
        destination: "mintQuote",
      }).paste.available,
    ).toBe(false);
    expect(
      getAvailableActions("amountEntry", {
        destination: "mintQuote",
      }).scanQr.available,
    ).toBe(false);
  });

  it("hides paste and scan once a detected destination is fixed on the entry", () => {
    const entry = {
      destination: "meltQuote",
      meltTarget: "lnbc1detecteddestination",
    };
    expect(getAvailableActions("amountEntry", entry).paste.available).toBe(
      false,
    );
    expect(getAvailableActions("amountEntry", entry).scanQr.available).toBe(
      false,
    );
  });

  it("hides onchain receive when no trusted mint advertises NUT-04 onchain", () => {
    const entry = {
      destination: "mintQuote",
      effectiveAmount: { value: 100, unit: "sat" },
      unit: "sat",
      methodContext: {
        trustedMintUrls: [MINT1],
        mintBalances: { [MINT1]: 0 },
        mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints([
          {
            mintUrl: MINT1,
            mintInfo: {
              nuts: { "4": { methods: [{ method: "bolt11", unit: "sat" }] } },
            },
          },
        ]),
      },
    };

    const actions = getAvailableActions("amountEntry", entry);

    expect(
      actions.next.variants?.some((variant) => variant.id === "onchain"),
    ).toBe(false);
  });

  it("shows onchain receive when a trusted mint advertises NUT-04 onchain (coco v2)", () => {
    const entry = {
      destination: "mintQuote",
      effectiveAmount: { value: 100, unit: "sat" },
      unit: "sat",
      methodContext: {
        trustedMintUrls: [MINT1, MINT2],
        mintBalances: { [MINT1]: 0, [MINT2]: 0 },
        mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints([
          {
            mintUrl: MINT1,
            mintInfo: {
              nuts: { "4": { methods: [{ method: "bolt11", unit: "sat" }] } },
            },
          },
          {
            mintUrl: MINT2,
            mintInfo: {
              nuts: { "4": { methods: [{ method: "onchain", unit: "sat" }] } },
            },
          },
        ]),
      },
    };

    const actions = getAvailableActions("amountEntry", entry);

    expect(
      actions.next.variants?.some((variant) => variant.id === "onchain"),
    ).toBe(true);
  });

  // ── Onchain SEND (NUT-30 melt) — a scanned bitcoin address ──────────────
  const BC1 = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080";
  const meltCtx = (
    methods: {
      method: string;
      unit: string;
      min_amount?: number;
      max_amount?: number;
    }[],
  ) => ({
    trustedMintUrls: [MINT1],
    mintBalances: { [MINT1]: 1_000_000 },
    mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints([
      { mintUrl: MINT1, mintInfo: { nuts: { "5": { methods } } } },
    ]),
  });

  it("offers onchain send and NOT Lightning for a scanned bitcoin address", () => {
    const actions = getAvailableActions("amountEntry", {
      destination: "meltQuote",
      meltTarget: BC1,
      effectiveAmount: { value: 5_000, unit: "sat" },
      unit: "sat",
      methodContext: meltCtx([{ method: "onchain", unit: "sat" }]),
    });
    const onchain = actions.next.variants?.find((v) => v.id === "onchain");
    const lightning = actions.next.variants?.find((v) => v.id === "lightning");
    expect(onchain?.available).toBe(true);
    expect(onchain?.reason).toBeUndefined();
    // Bug: a bc1 address must never be "Pay <bc1…> over Lightning".
    expect(lightning?.available).toBe(false);
    expect(lightning?.description ?? "").not.toMatch(/over Lightning/i);
  });

  it('shows "No trusted mint supports onchain sending" ONLY when no mint can melt onchain', () => {
    const actions = getAvailableActions("amountEntry", {
      destination: "meltQuote",
      meltTarget: BC1,
      effectiveAmount: { value: 5_000, unit: "sat" },
      unit: "sat",
      methodContext: meltCtx([{ method: "bolt11", unit: "sat" }]), // no onchain melt
    });
    const onchain = actions.next.variants?.find((v) => v.id === "onchain");
    expect(onchain?.available).toBe(false);
    expect(onchain?.reason).toBe("No trusted mint supports onchain sending");
  });

  it("flags a below-minimum onchain amount as a SOFT reason (neutral hint, not red)", () => {
    const actions = getAvailableActions("amountEntry", {
      destination: "meltQuote",
      meltTarget: BC1,
      effectiveAmount: { value: 500, unit: "sat" }, // below the 1,000-sat floor
      unit: "sat",
      methodContext: meltCtx([
        { method: "onchain", unit: "sat", min_amount: 1000 },
      ]),
    });
    // Next is gated, but the reason is the soft below-min code so the UI renders
    // "Minimum 1000 sat" as a neutral hint rather than a red problem.
    expect(actions.next.available).toBe(false);
    expect(actions.next.reasonCode).toBe("AMOUNT_BELOW_MINT_MIN");
  });

  it("offers Lightning (not onchain) for a bolt11 invoice target", () => {
    const actions = getAvailableActions("amountEntry", {
      destination: "meltQuote",
      meltTarget: INPUTS.bolt11WithAmount,
      effectiveAmount: { value: 250_000, unit: "sat" },
      unit: "sat",
      methodContext: meltCtx([
        { method: "bolt11", unit: "sat" },
        { method: "onchain", unit: "sat" },
      ]),
    });
    const lightning = actions.next.variants?.find((v) => v.id === "lightning");
    const onchain = actions.next.variants?.find((v) => v.id === "onchain");
    expect(lightning?.available).toBe(true);
    // A bolt11 invoice is not an onchain-send target — no onchain variant.
    expect(onchain).toBeUndefined();
  });

  it("disables Lightning receive when no trusted mint advertises NUT-04 bolt11", () => {
    const entry = {
      destination: "mintQuote",
      effectiveAmount: { value: 100, unit: "sat" },
      unit: "sat",
      methodContext: {
        trustedMintUrls: [MINT1],
        mintBalances: { [MINT1]: 0 },
        mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints([
          {
            mintUrl: MINT1,
            mintInfo: {
              nuts: { "4": { methods: [{ method: "onchain", unit: "sat" }] } },
            },
          },
        ]),
      },
    };

    const actions = getAvailableActions("amountEntry", entry);
    const lightning = actions.next.variants?.find(
      (variant) => variant.id === "lightning",
    );

    expect(lightning).toMatchObject({
      available: false,
      reason: "No trusted mint supports Lightning receive",
    });
  });

  it("disables Lightning receive with the mint minimum when the amount is below every mint's min", () => {
    const entry = {
      destination: "mintQuote",
      selectedMintUrl: MINT1,
      effectiveAmount: { value: 500, unit: "sat" },
      unit: "sat",
      methodContext: {
        trustedMintUrls: [MINT1],
        mintBalances: { [MINT1]: 0 },
        mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints([
          {
            mintUrl: MINT1,
            mintInfo: {
              nuts: {
                "4": {
                  methods: [
                    { method: "bolt11", unit: "sat", min_amount: 1_000 },
                  ],
                },
              },
            },
          },
        ]),
      },
    };

    const actions = getAvailableActions("amountEntry", entry);
    const lightning = actions.next.variants?.find(
      (variant) => variant.id === "lightning",
    );

    // 500 sat is below the only mint's advertised bolt11 minimum (1 000):
    // the rail grays out citing the bound instead of a generic reason.
    expect(lightning).toMatchObject({
      available: false,
      reason: "Minimum 1,000 sat",
    });
  });

  it("keeps next available when a lower-min alternate can receive the selected below-min amount", () => {
    const entry = {
      destination: "mintQuote",
      selectedMintUrl: MINT1,
      effectiveAmount: { value: 500, unit: "sat" },
      unit: "sat",
      methodContext: {
        trustedMintUrls: [MINT1, MINT2],
        mintBalances: { [MINT1]: 0, [MINT2]: 0 },
        mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints([
          {
            mintUrl: MINT1,
            mintInfo: {
              nuts: {
                "4": {
                  methods: [
                    { method: "bolt11", unit: "sat", min_amount: 1_000 },
                  ],
                },
              },
            },
          },
          {
            mintUrl: MINT2,
            mintInfo: {
              nuts: {
                "4": {
                  methods: [{ method: "bolt11", unit: "sat", min_amount: 100 }],
                },
              },
            },
          },
        ]),
      },
    };

    const actions = getAvailableActions("amountEntry", entry);
    const lightning = actions.next.variants?.find(
      (variant) => variant.id === "lightning",
    );

    expect(actions.next.available).toBe(true);
    expect(actions.next.reason).toBeUndefined();
    expect(lightning).toMatchObject({ available: true });
  });

  it("shows onchain receive regardless of advertised NUT-04 min amount (coco v2)", () => {
    const entry = {
      destination: "mintQuote",
      selectedMintUrl: MINT1,
      effectiveAmount: { value: 500, unit: "sat" },
      unit: "sat",
      methodContext: {
        trustedMintUrls: [MINT1],
        mintBalances: { [MINT1]: 0 },
        mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints([
          {
            mintUrl: MINT1,
            mintInfo: {
              nuts: {
                "4": {
                  methods: [
                    { method: "onchain", unit: "sat", min_amount: 1_000 },
                  ],
                },
              },
            },
          },
        ]),
      },
    };

    const actions = getAvailableActions("amountEntry", entry);

    expect(
      actions.next.variants?.some((variant) => variant.id === "onchain"),
    ).toBe(true);
  });

  it("keeps Lightning receive available alongside advertised onchain receive (coco v2)", () => {
    const entry = {
      destination: "mintQuote",
      selectedMintUrl: MINT1,
      effectiveAmount: { value: 500, unit: "sat" },
      unit: "sat",
      methodContext: {
        trustedMintUrls: [MINT1],
        mintBalances: { [MINT1]: 0 },
        mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints([
          {
            mintUrl: MINT1,
            mintInfo: {
              nuts: {
                "4": {
                  methods: [
                    {
                      method: "bolt11",
                      unit: "sat",
                      min_amount: 1,
                      max_amount: 500_000,
                    },
                    {
                      method: "onchain",
                      unit: "sat",
                      min_amount: 1_000,
                      max_amount: 500_000,
                    },
                  ],
                },
              },
            },
          },
        ]),
      },
    };

    const actions = getAvailableActions("amountEntry", entry);
    const lightning = actions.next.variants?.find(
      (variant) => variant.id === "lightning",
    );
    const onchain = actions.next.variants?.find(
      (variant) => variant.id === "onchain",
    );

    // 500 sat clears the bolt11 bounds (1..500 000) but not the onchain
    // minimum (1 000): Lightning stays the recommended live rail while
    // onchain remains visible, grayed with its minimum as the reason.
    expect(actions.next.available).toBe(true);
    expect(lightning).toMatchObject({ available: true });
    expect(onchain).toMatchObject({
      available: false,
      reason: "Minimum 1,000 sat",
    });
  });

  it("reads an onchain minimum in every AmountLike form the mint info can carry", () => {
    // cashu-ts types NUT-04 bounds as AmountLike; a bound read as "numbers
    // only" is silently dropped and onchain is offered below the minimum.
    for (const min_amount of [
      1_000,
      "1000",
      1_000n,
      { toNumber: () => 1_000 },
    ]) {
      const actions = getAvailableActions("amountEntry", {
        destination: "mintQuote",
        effectiveAmount: { value: 100, unit: "sat" },
        unit: "sat",
        methodContext: {
          trustedMintUrls: [MINT1],
          mintBalances: { [MINT1]: 0 },
          mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints(
            [
              {
                mintUrl: MINT1,
                mintInfo: {
                  nuts: {
                    "4": {
                      methods: [
                        { method: "bolt11", unit: "sat" },
                        { method: "onchain", unit: "sat", min_amount },
                      ],
                    },
                  },
                },
              },
            ],
          ),
        },
      });
      expect(
        actions.next.variants?.find((variant) => variant.id === "onchain"),
      ).toMatchObject({ available: false, reason: "Minimum 1,000 sat" });
    }
  });

  it("does not offer onchain when its bound is not a whole number of minor units, and keeps Lightning", () => {
    // NUT-04 bounds are untrusted mint input. `Number` alone reads "0x3e8" as
    // 1000 and "1000.5" as a fractional sat; neither is a count of minor units.
    // A bound the wallet cannot read is not "no bound": a deposit below the
    // mint's real minimum may never be credited, so the rail is not offered,
    // as paying out already does: it is left off the rail menu, like a method
    // the mint does not list. A minimum past every payable amount admits
    // nothing either.
    const onchainFor = (bound: Record<string, unknown>) => {
      const actions = getAvailableActions("amountEntry", {
        destination: "mintQuote",
        effectiveAmount: { value: 100, unit: "sat" },
        unit: "sat",
        methodContext: {
          trustedMintUrls: [MINT1],
          mintBalances: { [MINT1]: 0 },
          mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints(
            [
              {
                mintUrl: MINT1,
                mintInfo: {
                  nuts: {
                    "4": {
                      methods: [
                        { method: "bolt11", unit: "sat" },
                        { method: "onchain", unit: "sat", ...bound },
                      ],
                    },
                  },
                },
              },
            ],
          ),
        },
      });
      expect(actions.next.available).toBe(true);
      expect(
        actions.next.variants?.find((variant) => variant.id === "lightning"),
      ).toMatchObject({ available: true });
      return actions.next.variants?.find((variant) => variant.id === "onchain");
    };

    for (const limit of [
      "0x3e8",
      "1000.5",
      " 1e3",
      "1,000",
      Number.MAX_SAFE_INTEGER + 2,
    ]) {
      expect(onchainFor({ min_amount: limit })).toBeUndefined();
    }
    for (const limit of ["0x3e8", "1000.5", " 1e3", "1,000"]) {
      expect(onchainFor({ max_amount: limit })).toBeUndefined();
    }
    // A maximum that large limits nothing, and a readable bound still gates by amount.
    expect(onchainFor({ max_amount: Number.MAX_SAFE_INTEGER + 2 })).toMatchObject({ available: true });
    expect(onchainFor({})).toMatchObject({ available: true });
  });

  it("does not answer a sat question with a usd capability", () => {
    // The capability map is derived for ONE unit and the wallet re-derives it
    // when the active unit changes. In the window between, a `usd` map was
    // being used to answer `sat`: the menu offered a rail whose bounds and
    // support belonged to the other unit, and the picker it opened then found
    // no mint. A mismatch must read as "not known for this unit".
    const usdMap = deriveMintMethodCapabilityMapFromTrustedMints(
      [
        {
          mintUrl: MINT1,
          mintInfo: {
            nuts: {
              "4": {
                methods: [
                  { method: "bolt11", unit: "usd" },
                  { method: "onchain", unit: "usd" },
                ],
              },
            },
          },
        },
      ],
      "usd",
    );
    const actions = getAvailableActions("amountEntry", {
      destination: "mintQuote",
      effectiveAmount: { value: 100, unit: "sat" },
      unit: "sat",
      methodContext: {
        trustedMintUrls: [MINT1],
        mintBalances: { [MINT1]: 0 },
        mintMethodCapabilities: usdMap,
      },
    });
    const onchain = actions.next.variants?.find(
      (variant) => variant.id === "onchain",
    );
    expect(onchain?.available ?? false).toBe(false);
  });

  it("never offers onchain receive through a mint across the testnut split", () => {
    // MINT2 is a testnut with no onchain minimum; the real account's only
    // onchain mint (MINT1) wants 1 000 sat. 100 sat must stay unavailable.
    const onchainInfo = (min_amount?: number) => ({
      nuts: {
        "4": {
          methods: [
            { method: "bolt11", unit: "sat" },
            {
              method: "onchain",
              unit: "sat",
              ...(min_amount ? { min_amount } : {}),
            },
          ],
        },
      },
    });
    const actions = getAvailableActions("amountEntry", {
      destination: "mintQuote",
      effectiveAmount: { value: 100, unit: "sat" },
      unit: "sat",
      methodContext: {
        trustedMintUrls: [MINT1, MINT2],
        mintBalances: { [MINT1]: 0, [MINT2]: 0 },
        mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints([
          { mintUrl: MINT1, mintInfo: onchainInfo(1_000) },
          { mintUrl: MINT2, mintInfo: onchainInfo(), outsideAccount: true },
        ]),
      },
    });
    expect(
      actions.next.variants?.find((variant) => variant.id === "onchain"),
    ).toMatchObject({ available: false, reason: "Minimum 1,000 sat" });
  });

  it("disables Lightning send when no trusted mint advertises NUT-05 bolt11", () => {
    const entry = {
      destination: "meltQuote",
      meltTarget: "alice@example.com",
      effectiveAmount: { value: 100, unit: "sat" },
      unit: "sat",
      methodContext: {
        trustedMintUrls: [MINT1],
        mintBalances: { [MINT1]: 1000 },
        mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints([
          {
            mintUrl: MINT1,
            mintInfo: {
              nuts: { "5": { methods: [{ method: "onchain", unit: "sat" }] } },
            },
          },
        ]),
      },
    };

    const actions = getAvailableActions("amountEntry", entry);
    const lightning = actions.next.variants?.find(
      (variant) => variant.id === "lightning",
    );

    expect(lightning).toMatchObject({
      available: false,
      reason: "No trusted mint can pay over Lightning",
    });
    expect(actions.next.available).toBe(false);
  });

  describe("npub.cash provenance", () => {
    // Only a target the app synthesized for a recipient with no published
    // Lightning address is the "npub.cash" fallback. An @npub.cash /
    // @npubx.cash address the person published themselves is a normal
    // Lightning target with no caution.
    const entryFor = (
      meltTarget: string,
      meltTargetIsNpcFallback?: boolean,
    ) => ({
      destination: "meltQuote",
      meltTarget,
      ...(meltTargetIsNpcFallback ? { meltTargetIsNpcFallback } : {}),
      effectiveAmount: { value: 100, unit: "sat" },
      unit: "sat",
      methodContext: {
        trustedMintUrls: [MINT1],
        mintBalances: { [MINT1]: 1000 },
        mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints([
          {
            mintUrl: MINT1,
            mintInfo: {
              nuts: { "5": { methods: [{ method: "bolt11", unit: "sat" }] } },
            },
          },
        ]),
      },
    });

    const lightningFor = (meltTarget: string, fallback?: boolean) =>
      getAvailableActions(
        "amountEntry",
        entryFor(meltTarget, fallback),
      ).next.variants?.find((variant) => variant.id === "lightning");

    it("labels a synthesized fallback as npub.cash with the caution", () => {
      for (const target of [
        "npub1example@npubx.cash",
        "npub1example@npub.cash",
      ]) {
        const lightning = lightningFor(target, true);
        expect(lightning?.label).toBe("as Lightning (npub.cash)");
        expect(lightning?.isCaution).toBe(true);
        expect(lightning?.description).toContain(
          "They haven't published a Lightning address",
        );
      }
    });

    it("keeps a published npub.cash address as plain Lightning with no caution", () => {
      for (const target of ["alice@npub.cash", "npub1example@npubx.cash"]) {
        const lightning = lightningFor(target);
        expect(lightning?.label).toBe("as Lightning");
        expect(lightning?.isCaution).toBeUndefined();
        expect(lightning?.description).not.toContain("haven't published");
      }
    });

    it("keeps a regular published address generic", () => {
      expect(lightningFor("alice@example.com")?.label).toBe("as Lightning");
    });
  });
});

// ---------------------------------------------------------------------------
// amountEntry — exceedsBalance
//
// `next.exceedsBalance` flags a spend whose amount is larger than the spendable
// balance, independently of `next.available`. An ecash send rounds the amount
// down to the balance and so stays available, hiding the shortfall; this signal
// lets the UI surface it anyway. The ceiling is the RICHEST single mint (a
// payment draws from one mint, and the wallet can pick the fullest), never the
// currently selected mint. Receive flows have no ceiling.
// ---------------------------------------------------------------------------

describe("amountEntryAvailability — receive as Ecash (NUT-18 payment request)", () => {
  const mintQuoteEntry = (trustedMintUrls: string[]) => ({
    destination: "mintQuote",
    effectiveAmount: { value: 100, unit: "sat" },
    unit: "sat",
    methodContext: {
      trustedMintUrls,
      mintBalances: {},
      mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints(
        trustedMintUrls.map((mintUrl) => ({
          mintUrl,
          mintInfo: {
            nuts: { "4": { methods: [{ method: "bolt11", unit: "sat" }] } },
          },
        })),
      ),
    },
  });

  it("enables the ecash variant on receive when any trusted mint exists", () => {
    // Mints never advertise NUT-18 (wallet-to-wallet), so ANY trusted mint
    // qualifies — no capability gate.
    const actions = getAvailableActions("amountEntry", mintQuoteEntry([MINT1]));
    const ecash = actions.next.variants?.find(
      (variant) => variant.id === "ecash",
    );
    expect(ecash?.available).toBe(true);
  });

  it("disables the ecash variant when every trusted mint is across the testnut split", () => {
    // A real `sat` request must not be served by a testnut mint: both speak
    // the real unit `sat`, so only the account scope keeps them apart.
    const entry = mintQuoteEntry([MINT1]);
    entry.methodContext.mintMethodCapabilities =
      deriveMintMethodCapabilityMapFromTrustedMints([
        { mintUrl: MINT1, outsideAccount: true },
      ]);
    const actions = getAvailableActions("amountEntry", entry);
    const ecash = actions.next.variants?.find(
      (variant) => variant.id === "ecash",
    );
    expect(ecash).toMatchObject({
      available: false,
      reason: "No trusted mints",
    });
  });

  it("disables the ecash variant on receive when no trusted mints exist", () => {
    const actions = getAvailableActions("amountEntry", mintQuoteEntry([]));
    const ecash = actions.next.variants?.find(
      (variant) => variant.id === "ecash",
    );
    expect(ecash?.available ?? false).toBe(false);
  });
});

describe("amountEntryAvailability — exceedsBalance", () => {
  const balanceContext = (balances: Record<string, number>) => ({
    trustedMintUrls: Object.keys(balances),
    mintBalances: balances,
  });

  it("flags a send amount above the largest mint balance", () => {
    const actions = getAvailableActions("amountEntry", {
      destination: "sendEcash",
      effectiveAmount: { value: 2500, unit: "sat" },
      methodContext: balanceContext({ [MINT1]: 1000, [MINT2]: 2000 }),
    });

    expect(actions.next.exceedsBalance).toBe(true);
    // Still available — ecash rounds the amount down to the balance.
    expect(actions.next.available).toBe(true);
  });

  it("does not flag a send amount within the largest mint balance", () => {
    const actions = getAvailableActions("amountEntry", {
      destination: "sendEcash",
      effectiveAmount: { value: 2000, unit: "sat" },
      methodContext: balanceContext({ [MINT1]: 1000, [MINT2]: 2000 }),
    });

    expect(actions.next.exceedsBalance).toBe(false);
  });

  it("uses the richest mint even when a poorer mint is selected", () => {
    const actions = getAvailableActions("amountEntry", {
      destination: "sendEcash",
      selectedMintUrl: MINT1,
      effectiveAmount: { value: 1500, unit: "sat" },
      methodContext: balanceContext({ [MINT1]: 1000, [MINT2]: 2000 }),
    });

    // 1500 exceeds the selected MINT1 (1000) but fits inside MINT2 (2000),
    // the best single-mint send — so it is NOT over balance.
    expect(actions.next.exceedsBalance).toBe(false);
  });

  it("flags a melt (lightning) send above every mint", () => {
    const actions = getAvailableActions("amountEntry", {
      destination: "meltQuote",
      selectedMintUrl: MINT1,
      effectiveAmount: { value: 5000, unit: "sat" },
      methodContext: balanceContext({ [MINT1]: 1000, [MINT2]: 2000 }),
    });

    expect(actions.next.exceedsBalance).toBe(true);
  });

  it("never flags a receive (mintQuote) regardless of amount", () => {
    const actions = getAvailableActions("amountEntry", {
      destination: "mintQuote",
      selectedMintUrl: MINT1,
      effectiveAmount: { value: 1_000_000, unit: "sat" },
      methodContext: balanceContext({ [MINT1]: 0 }),
    });

    expect(actions.next.exceedsBalance).toBe(false);
  });

  it("does not flag a zero/empty amount", () => {
    const actions = getAvailableActions("amountEntry", {
      destination: "sendEcash",
      effectiveAmount: { value: 0, unit: "sat" },
      methodContext: balanceContext({ [MINT1]: 0, [MINT2]: 0 }),
    });

    expect(actions.next.exceedsBalance).toBe(false);
  });
});

describe("mintSelectorAvailability", () => {
  it("always exposes cancel as available", () => {
    const actions = getAvailableActions("mintSelector", {
      items: [],
      destination: "sendEcash",
    });

    expect(actions.cancel.available).toBe(true);
  });
});

describe("receiveHubAvailability", () => {
  const hubEntry = (mintInfoNuts: Record<string, unknown>) => ({
    type: "receive",
    id: "receive-hub",
    unit: "sat",
    methodContext: {
      trustedMintUrls: [MINT1],
      mintBalances: { [MINT1]: 0 },
      mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints([
        { mintUrl: MINT1, mintInfo: { nuts: mintInfoNuts } },
      ]),
    },
  });

  it("exposes every option when a bolt11 mint exists on the Bitcoin account", () => {
    const actions = getAvailableActions(
      "receiveHub",
      hubEntry({ "4": { methods: [{ method: "bolt11", unit: "sat" }] } }),
    );

    expect(actions.qrDisplay.available).toBe(true);
    expect(actions.scanQr.available).toBe(true);
    expect(actions.paste.available).toBe(true);
    expect(actions.fixedAmount.available).toBe(true);
    expect(actions.nutDrop.available).toBe(true);
  });

  // Nut Drop advertises a standing request that names `sat`, so a fiat account
  // could never be dropped to — the row says why instead of opening a dead end.
  it("disables nutDrop (with reason) on a non-sat account", () => {
    const actions = getAvailableActions("receiveHub", {
      ...hubEntry({ "4": { methods: [{ method: "bolt11", unit: "usd" }] } }),
      unit: "usd",
    });

    expect(actions.nutDrop.available).toBe(false);
    expect(actions.nutDrop.reason).toMatch(/Bitcoin account/);
    expect(actions.qrDisplay.available).toBe(true);
  });

  it("disables fixedAmount (with reason) when no mint supports bolt11", () => {
    const actions = getAvailableActions(
      "receiveHub",
      hubEntry({ "4": { methods: [{ method: "onchain", unit: "sat" }] } }),
    );

    expect(actions.fixedAmount.available).toBe(false);
    expect(actions.fixedAmount.reason).toMatch(/Lightning/);
    expect(actions.qrDisplay.available).toBe(true);
  });

  it("gates every option except back until the hub entry loads", () => {
    const actions = getAvailableActions("receiveHub", {});

    expect(actions.qrDisplay.available).toBe(false);
    expect(actions.scanQr.available).toBe(false);
    expect(actions.paste.available).toBe(false);
    expect(actions.fixedAmount.available).toBe(false);
    expect(actions.nutDrop.available).toBe(false);
    expect(actions.back.available).toBe(true);
  });
});

describe("amountEntry — the log explains each Next method", () => {
  afterEach(() => setLogger(null));

  const methodLogs = (entry: Record<string, unknown>) => {
    const logs: Record<string, unknown>[] = [];
    const record = (event: string, fields?: Record<string, unknown>) => {
      if (event.startsWith("screenActions.availability.amountEntry.method.")) {
        logs.push(fields ?? {});
      }
    };
    setLogger({ debug: record, info: record, warn: record, error: record });
    getAvailableActions("amountEntry", entry);
    return Object.fromEntries(logs.map((log) => [log.id, log]));
  };

  it("names the rule, its operands and each mint's verdict for a disabled method", () => {
    const logs = methodLogs({
      destination: "mintQuote",
      effectiveAmount: { value: 500, unit: "sat" },
      unit: "sat",
      methodContext: {
        trustedMintUrls: [MINT1, MINT2],
        mintBalances: { [MINT1]: 0, [MINT2]: 0 },
        mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints([
          {
            mintUrl: MINT1,
            mintInfo: {
              nuts: {
                "4": {
                  methods: [
                    { method: "bolt11", unit: "sat", min_amount: 1_000 },
                  ],
                },
              },
            },
          },
          { mintUrl: MINT2, mintInfo: { nuts: { "4": { methods: [] } } } },
        ]),
      },
    });

    expect(logs.lightning).toMatchObject({
      flow: "mintQuote",
      shown: true,
      available: false,
      rule: "nextCanFire && receiveLightningCompatible",
      conditions: { nextCanFire: true, receiveLightningCompatible: false },
    });
    const mints = logs.lightning?.mints as Record<string, string>;
    // The mint that merely lacks the method sorts after the one the amount rules out.
    expect(Object.keys(mints)).toEqual([MINT1, MINT2]);
    expect(mints[MINT1]).toMatch(/^AMOUNT_BELOW_MINT_MIN: .*1,000/);
    expect(mints[MINT2]).toMatch(/^MINT_METHOD_UNSUPPORTED/);
    expect(logs.ecash).toMatchObject({
      available: true,
      rule: "nextCanFire && hasAccountMint",
      conditions: { hasAccountMint: true },
    });
    expect(logs.onchain).toMatchObject({ shown: false, available: false });
    expect(String(logs.onchain?.rule)).toMatch(/^hidden:/);
  });

  it("says why Lightning is never offered for a bitcoin address", () => {
    const logs = methodLogs({
      destination: "meltQuote",
      meltTarget: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080",
      effectiveAmount: { value: 5_000, unit: "sat" },
      unit: "sat",
    });

    expect(logs.lightning).toMatchObject({
      available: false,
      rule: "never: the melt target is a bitcoin address",
      mints: null,
    });
    expect(logs.onchain).toMatchObject({
      shown: true,
      rule: "nextCanFire && sendOnchainSupported && sendOnchainCompatible",
    });
  });
});

describe("sendTokenAvailability — cancelling a locked send", () => {
  const THEIR_KEY = `02${"11".repeat(32)}`;
  const OUR_KEY = `02${"22".repeat(32)}`;
  const NOW = 1_800_000_000_000;
  const LOCKTIME_SEC = Math.floor(NOW / 1000) + 3600;

  const lockedEntry = (
    tags: string[][],
    state = "pending",
  ): Record<string, unknown> => ({
    type: "send",
    state,
    operationId: "op-1",
    token: {
      proofs: [
        {
          secret: JSON.stringify([
            "P2PK",
            { nonce: "ab".repeat(16), data: THEIR_KEY, tags },
          ]),
        },
      ],
    },
  });

  const cancelFor = (entry: Record<string, unknown>, now = NOW) =>
    getAvailableActions("sendToken", entry, now).cancel;

  it("offers cancel for an ordinary pending send", () => {
    expect(
      cancelFor({
        type: "send",
        state: "pending",
        operationId: "op-1",
        token: { proofs: [{ secret: "plain-random-secret" }] },
      }).available,
    ).toBe(true);
  });

  it("refuses a permanent lock, and says why", () => {
    // Coco throws on reclaiming an executed P2PK send, so offering the button
    // would be offering a failure.
    const cancel = cancelFor(lockedEntry([]));
    expect(cancel.available).toBe(false);
    expect(cancel.reasonCode).toBe("lock-permanent");
  });

  it("refuses mixed proofs when one remains permanently locked", () => {
    const secret = (tags: string[][]) =>
      JSON.stringify([
        "P2PK",
        { nonce: "ab".repeat(16), data: THEIR_KEY, tags },
      ]);
    const entry = {
      type: "send",
      state: "pending",
      operationId: "op-1",
      token: {
        proofs: [
          {
            secret: secret([
              ["locktime", String(Math.floor(NOW / 1000) - 120)],
              ["refund", OUR_KEY],
            ]),
          },
          { secret: secret([]) },
        ],
      },
    };
    expect(cancelFor(entry).available).toBe(false);
  });

  it("says when a timed lock can be taken back, not just that it cannot now", () => {
    const cancel = cancelFor(
      lockedEntry([
        ["locktime", String(LOCKTIME_SEC)],
        ["refund", OUR_KEY],
      ]),
    );
    expect(cancel.available).toBe(false);
    expect(cancel.reasonCode).toBe("lock-active");
    // The token's own date — the clock-skew margin is this wallet's caution,
    // not the recipient's deadline.
    expect(cancel.availableAt).toBe(LOCKTIME_SEC * 1000);
  });

  it("offers it again once the lock has opened", () => {
    const entry = lockedEntry([
      ["locktime", String(LOCKTIME_SEC)],
      ["refund", OUR_KEY],
    ]);
    expect(cancelFor(entry, LOCKTIME_SEC * 1000 + 120_000).available).toBe(
      true,
    );
  });

  it("still cancels a locked send that never executed", () => {
    // Nothing was swapped, so the rollback is local and the lock is irrelevant.
    expect(cancelFor(lockedEntry([], "prepared")).available).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// amountEntry — a lock the flow was SEEDED with is a requirement
// ---------------------------------------------------------------------------

describe("amountEntryAvailability — required locks", () => {
  const LOCK_KEY =
    "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
  const lockedEntry = (over: Record<string, unknown> = {}) => ({
    destination: "sendEcash",
    numericValue: 100,
    effectiveAmount: { value: 100, unit: "sat" },
    ...over,
  });

  it("offers only as Locked Ecash when the flow arrived with a lock key", () => {
    const actions = getAvailableActions(
      "amountEntry",
      lockedEntry({ p2pkLockPubkey: LOCK_KEY }),
    );
    expect(actions.next.variants?.map((v) => v.id)).toEqual(["locked-ecash"]);
    expect(actions.next.variants?.[0]).toMatchObject({
      label: "as Locked Ecash",
      available: true,
    });
  });

  it("reads the seeded terms as well as the bare key", () => {
    const actions = getAvailableActions(
      "amountEntry",
      lockedEntry({ p2pkLock: { pubkey: LOCK_KEY } }),
    );
    expect(actions.next.variants?.map((v) => v.id)).toEqual(["locked-ecash"]);
  });

  // Without a seeded lock the screen still owns the choice, so every rail
  // stays listed — locking is a preference there, not a requirement.
  it("keeps the full menu for an ordinary ecash send", () => {
    const actions = getAvailableActions("amountEntry", lockedEntry());
    expect(actions.next.variants?.map((v) => v.id)).toEqual([
      "ecash",
      "locked-ecash",
      "lightning",
    ]);
  });

  // A NUT-10 condition means the payment IS locked; calling it plain ecash
  // would promise a bearer token the execution will not produce.
  it("names a NUT-10 payment request as locked ecash", () => {
    const actions = getAvailableActions("amountEntry", {
      destination: "paymentRequest",
      numericValue: 100,
      effectiveAmount: { value: 100, unit: "sat" },
      paymentRequestLockPubkey: LOCK_KEY,
    });
    const ecash = actions.next.variants?.find((v) => v.id === "ecash");
    expect(ecash?.label).toBe("as Locked Ecash (payment request)");
  });

  it("names a plain payment request as plain ecash", () => {
    const actions = getAvailableActions("amountEntry", {
      destination: "paymentRequest",
      numericValue: 100,
      effectiveAmount: { value: 100, unit: "sat" },
    });
    const ecash = actions.next.variants?.find((v) => v.id === "ecash");
    expect(ecash?.label).toBe("as Ecash (payment request)");
  });
});

describe("amountEntryAvailability — npub.cash fallback", () => {
  const NPUB = "npub1" + "q".repeat(58);
  const npcEntry = {
    destination: "sendEcash",
    numericValue: 100,
    effectiveAmount: { value: 100, unit: "sat" },
    meltTarget: `${NPUB}@npub.cash`,
    meltTargetIsNpcFallback: true,
    methodContext: {
      mintBalances: { [MINT1]: 1000 },
      capabilities: deriveMintMethodCapabilityMapFromTrustedMints([
        {
          mintUrl: MINT1,
          mintInfo: {
            nuts: { "5": { methods: [{ method: "bolt11", unit: "sat" }] } },
          },
        },
      ]),
    },
  };

  it("names the destination and truncates the npub so the caveat fits", () => {
    const actions = getAvailableActions("amountEntry", npcEntry);
    const lightning = actions.next.variants?.find((v) => v.id === "lightning");
    expect(lightning?.label).toBe("as Lightning (npub.cash)");
    // The bech32 is middle-truncated; the domain — the part that carries the
    // meaning — stays whole.
    expect(lightning?.description).toContain("…");
    expect(lightning?.description).not.toContain(NPUB);
    expect(lightning?.description).toContain("@npub.cash");
  });

  it("warns that npub.cash was our choice, not theirs", () => {
    const actions = getAvailableActions("amountEntry", npcEntry);
    const lightning = actions.next.variants?.find((v) => v.id === "lightning");
    expect(lightning?.description).toContain(
      "haven't published a Lightning address",
    );
    expect(lightning?.isCaution).toBe(true);
  });

  it("disables everything that needs the mint while offline, keeping plain ecash", () => {
    const actions = getAvailableActions("amountEntry", {
      ...npcEntry,
      offline: true,
    });
    const lightning = actions.next.variants?.find((v) => v.id === "lightning");
    expect(lightning?.available).toBe(false);
    expect(lightning?.reason).toBe("Needs the mint, and you're offline");
    const sendEntry = {
      ...npcEntry,
      destination: "sendEcash",
      meltTarget: undefined,
      mintUnreachable: true,
    };
    const send =
      getAvailableActions("amountEntry", sendEntry).next.variants ?? [];
    expect(send.find((v) => v.id === "ecash")?.available).toBe(true);
    const locked = send.find((v) => v.id === "locked-ecash");
    expect(locked?.label).toBe("as Locked Ecash");
    expect(locked?.available).toBe(false);
    expect(locked?.reason).toBe("Needs the mint, which isn't responding");
  });

  it("leaves an advertised Lightning address unwarned", () => {
    const actions = getAvailableActions("amountEntry", {
      ...npcEntry,
      meltTarget: "calle@getalby.com",
      meltTargetIsNpcFallback: undefined,
    });
    const lightning = actions.next.variants?.find((v) => v.id === "lightning");
    expect(lightning?.label).toBe("as Lightning");
    expect(lightning?.description).toBe("Pay calle@getalby.com over Lightning");
  });
});
