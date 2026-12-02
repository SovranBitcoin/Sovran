import { afterEach, describe, expect, it, vi } from "vitest";

import {
  decodeAnnotation,
  encodeAnnotation,
  getCounterparty,
  getPaymentRequest,
  getScanSource,
  getSwap,
  getZap,
  type TransactionAnnotation,
} from "../../src/annotations";

// A row that carries every group, including the ones stored as JSON lists.
const FULL: TransactionAnnotation = {
  counterparty: {
    pubkey: "ab".repeat(32),
    displayName: "Ann",
    direction: "sender",
  },
  scan: { method: "qr", raw: "cashuA…", optionKinds: ["ecash", "bolt11"] },
  lock: {
    type: "p2pk",
    pubkey: "cd".repeat(32),
    pubkeys: ["a", "b"],
    refundKeys: [],
  },
  swap: { groupId: "g1", role: "mint", hopIndex: 2 },
  paymentRequest: { role: "payer", requestId: "r1", transport: "nostr" },
  zap: { eventId: "e1", comment: "hi" },
  creqCustomization: { p2pkLock: false, excludedMints: ["https://m"] },
};
const entry = { metadata: encodeAnnotation(FULL) };

afterEach(() => vi.restoreAllMocks());

describe("annotation selectors", () => {
  it("each selector returns its own group, as the full decode does", () => {
    const full = decodeAnnotation(entry.metadata);
    expect(getCounterparty(entry)).toEqual(full.counterparty);
    expect(getScanSource(entry)).toEqual(full.scan);
    expect(getSwap(entry)).toEqual(full.swap);
    expect(getPaymentRequest(entry)).toEqual(full.paymentRequest);
    expect(getZap(entry)).toEqual(full.zap);
    expect(getCounterparty({ metadata: {} })).toBeNull();
    expect(getZap({})).toBeNull();
  });

  it("reading one group does not parse the JSON lists of the others", () => {
    const parse = vi.spyOn(JSON, "parse");
    getCounterparty(entry);
    getSwap(entry);
    getPaymentRequest(entry);
    getZap(entry);
    expect(parse).not.toHaveBeenCalled();
    getScanSource(entry); // scan's own `optionKinds` list is parsed
    expect(parse).toHaveBeenCalledTimes(1);
  });
});
