/**
 * Requests other wallets actually emit, which cashu-ts rejects as written.
 */
import { describe, expect, it } from "vitest";

import { defaultDetectors } from "../../src/detectors";
import { parsePaymentInput } from "../../src/parse";
import { PaymentRequest, decodePaymentRequest } from "@cashu/cashu-ts";
import { canonicalMintUrl, decodePaymentRequestInfo } from "../../src/payment-request";
import { canonicalizePaymentRequest } from "../../src/payment-request-canonical";

// {i: "abc", a: null, u: "sat", d: null, m: ["https://m.x"]} — the shape
// cashubtc/wallet's Android PaymentRequestBuilder writes for an amountless
// request (absent optionals as CBOR null).
const ANDROID_CBOR =
  "a5" +
  "6169" + "63616263" +
  "6161" + "f6" +
  "6175" + "63736174" +
  "6164" + "f6" +
  "616d" + "81" + "6b68747470733a2f2f6d2e78";

const base64Url = (hex: string, padded: boolean) => {
  const encoded = Buffer.from(hex, "hex").toString("base64url");
  return padded ? encoded.padEnd(Math.ceil(encoded.length / 4) * 4, "=") : encoded;
};

describe("canonicalizePaymentRequest", () => {
  it.each([false, true])("decodes a null-field request (padded: %s)", (padded) => {
    const raw = `creqA${base64Url(ANDROID_CBOR, padded)}`;
    expect(() => decodePaymentRequest(raw)).toThrow();

    const info = decodePaymentRequestInfo(raw);
    expect(info).toMatchObject({ requestId: "abc", unit: "sat", mints: ["https://m.x"] });
    expect(info?.amount).toBeUndefined();
  });

  it("accepts an upper-case CREQA prefix", () => {
    const raw = `CREQA${base64Url(ANDROID_CBOR, false)}`;
    expect(decodePaymentRequestInfo(raw)?.requestId).toBe("abc");
  });

  it("hands the canonical spelling downstream from the parser", () => {
    const raw = `bitcoin:?creq=creqA${base64Url(ANDROID_CBOR, true)}`;
    const option = parsePaymentInput(raw, defaultDetectors).options.find(
      (o) => o.kind === "paymentRequest",
    );
    expect(option?.value).toBeDefined();
    expect(decodePaymentRequest(option!.value).id).toBe("abc");
  });

  it("leaves creqB and non-requests untouched", () => {
    expect(canonicalizePaymentRequest(" creqb1abc ")).toBe("creqb1abc");
    expect(canonicalizePaymentRequest("lnbc1")).toBe("lnbc1");
    expect(canonicalizePaymentRequest("creqA!!!")).toBe("creqA!!!");
  });

  // A scanned or pasted request is hostile input: the parser must answer,
  // never throw into the screen that asked.
  it.each([
    ["lists nested 400,000 deep", new Uint8Array(400_000).fill(0x81)],
    [
      "a 3 MB byte string",
      Uint8Array.from([0x5a, 0x00, 0x2d, 0xc6, 0xc0, ...new Uint8Array(3_000_000)]),
    ],
    [
      "a map holding a 3 MB byte string",
      Uint8Array.from([0xa1, 0x61, 0x69, 0x5a, 0x00, 0x2d, 0xc6, 0xc0, ...new Uint8Array(3_000_000)]),
    ],
  ])("leaves %s unchanged and does not throw", (_name, cbor) => {
    const raw = `creqA${Buffer.from(cbor).toString("base64url")}`;
    expect(canonicalizePaymentRequest(raw)).toBe(raw);
    expect(() => decodePaymentRequestInfo(raw)).not.toThrow();
    expect(() => parsePaymentInput(raw, defaultDetectors)).not.toThrow();
  });

  // The SDK takes the last of a field named twice, so Sovran refuses one. The
  // scan that does so first cannot read every request (one too big for it, or
  // with a key that is not UTF-8); those must be refused all the same.
  it.each([
    ["a short description", [0x61, 0x64, 0x61, 0x78]],
    [
      "a 3 MB description",
      [0x61, 0x64, 0x7a, 0x00, 0x2d, 0xc6, 0xc0, ...new Uint8Array(3_000_000).fill(0x78)],
    ],
    ["a key that is not UTF-8", [0x61, 0xff, 0x00]],
    ["a field nested 400,000 deep", [0x61, 0x64, ...new Uint8Array(400_000).fill(0x81), 0x00]],
  ])("offers no payment for an amount named twice after %s", (_name, first) => {
    const amountTwice = [0x61, 0x61, 0x01, 0x61, 0x61, 0x02];
    const cbor = Uint8Array.from([0xa3, ...first, ...amountTwice]);
    const raw = `creqA${Buffer.from(cbor).toString("base64url")}`;
    expect(decodePaymentRequestInfo(raw)).toBeNull();
    expect(
      parsePaymentInput(raw, defaultDetectors).options.filter(
        (o) => o.kind === "paymentRequest",
      ),
    ).toEqual([]);
  });

  it("still reads a 3 MB request that names each field once", () => {
    const cbor = Uint8Array.from([
      0xa2, 0x61, 0x64, 0x7a, 0x00, 0x2d, 0xc6, 0xc0,
      ...new Uint8Array(3_000_000).fill(0x78),
      0x61, 0x61, 0x02,
    ]);
    const raw = `creqA${Buffer.from(cbor).toString("base64url")}`;
    expect(decodePaymentRequestInfo(raw)?.amount).toBe(2);
  });
});

describe("request mint spelling", () => {
  it("matches our canonical mints and keeps the request's spelling", () => {
    const raw = new PaymentRequest(
      undefined, "r", 5, "sat",
      ["https://Mint.Example:443/Bitcoin/", "https://mint.example/Bitcoin"],
    ).toEncodedRequest();
    const info = decodePaymentRequestInfo(raw);
    expect(info?.mints).toEqual(["https://mint.example/Bitcoin"]);
    expect(info?.requestedMints).toEqual([
      "https://Mint.Example:443/Bitcoin/",
      "https://mint.example/Bitcoin",
    ]);
    expect(canonicalMintUrl("https://m.x/")).toBe("https://m.x");
    expect(canonicalMintUrl("not a url")).toBe("not a url");
  });
});
