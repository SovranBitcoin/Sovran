/**
 * Payment-request wire boundary.
 *
 * cashu-ts owns CBOR, TLV, and bech32m. Colada owns the throw-safe classifier
 * and the subset of decoded request data used to route funds. These tests pin
 * both without reproducing either wire codec.
 */
import {
  PaymentRequest,
  PaymentRequestTransportType,
  decodePaymentRequest,
  type NUT10Option,
} from "@cashu/cashu-ts";
import { describe, expect, it } from "vitest";
import { bech32m } from "@scure/base";

import { defaultDetectors } from "../../src/detectors";
import {
  decodePaymentRequestInfo,
  lockableMintsFromRequest,
  paymentRequestDelivery,
  sdkPaymentRequest,
  supportedMethodsRefusal,
} from "../../src/payment-request";
import { parsePaymentInput } from "../../src/parse";
import { reencodeSingleUsePaymentRequest } from "../../src/payment-request-receive";

const LOCK_HEX = "a".repeat(64);
const LOCK_KEY = `02${LOCK_HEX}`;
const REFUND_KEY = `03${"b".repeat(64)}`;
const MINTS = ["https://mint.one", "https://mint.two"];
const NOSTR_TARGET =
  "npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqshp52w2";
const SPEC_VECTOR =
  "CREQB1QYQQWER9D4HNZV3NQGQQSQQQQQQQQQQRAQPSQQGQQSQQZQG9QQVXSAR5WPEN5TE0D45KUAPWV4UXZMTSD3JJUCM0D5RQQRJRDANXVET9YPCXZ7TDV4H8GXHR3TQ";
const MALFORMED_SINGLE_USE_TAG = "CREQB1QSQQQDTFLFU";
const MALFORMED_SHORT_AMOUNT_TAG = "CREQB1QGQQYQGZSWP0M3";

const parse = (value: string) => parsePaymentInput(value, defaultDetectors);

describe("NUT-18 supported methods are read at Colada's boundary", () => {
  // cashubtc/nuts tests/18-tests.md: Preferred Mint List with Supported Methods.
  const creqA =
    "creqApmFpdXByZWZlcnJlZF9mZWVfbWV0aG9kc2FhGGRhdWNzYXRhbYF4GGh0dHBzOi8vbWludC5leGFtcGxlLmNvbWJtcPVic22CoWJtbmZib2x0MTGiYm1uZmJvbHQxMmJtZgU=";
  // The same request as NUT-26 (cashu-ts test/wallet/paymentRequests.test.ts:247).
  const creqB =
    "CREQB1QYQP2URJV4NX2UNJV4J97EN9V40K6ET5DPHKGUCZQQYQQQQQQQQQQQRYQVQQZQQ9QQVXSAR5WPEN5TE0D45KUAPWV4UXZMTSD3JJUCM0D5YSQQGPPGQQJQGQQE3X7MR5XYCS5QQ5QYQQVCN0D36RZVSZQQYQQQQQQQQQQQQ9FJ2568";

  it.each([creqA, creqB, creqB.toLowerCase()])(
    "decodes the request and its methods instead of failing %#",
    (encoded) => {
      // The patched SDK still refuses it: the leniency is Colada's.
      expect(() => decodePaymentRequest(encoded)).toThrow(
        "payment method constraints",
      );
      expect(decodePaymentRequestInfo(encoded)).toMatchObject({
        requestId: "preferred_fee_methods",
        amount: 100,
        unit: "sat",
        mints: ["https://mint.example.com"],
        mintsPreferred: true,
        supportedMethods: [
          { method: "bolt11", fee: 0 },
          { method: "bolt12", fee: 5 },
        ],
      });
      expect(defaultDetectors.isPaymentRequest(encoded)).toBe(true);
    },
  );

  it.each([creqA, creqB, creqB.toLowerCase()])(
    "hands the SDK the same request without the methods %#",
    (encoded) => {
      const forSdk = sdkPaymentRequest(encoded);
      const decoded = decodePaymentRequest(forSdk);
      expect(decoded.id).toBe("preferred_fee_methods");
      expect(decoded.amount?.toNumber()).toBe(100);
      expect(decoded.mints).toEqual(["https://mint.example.com"]);
      expect(decoded.mintsPreferred).toBe(true);
      // Nothing else is rewritten: the request keeps its encoding and case.
      expect(forSdk.slice(0, 6)).toBe(encoded.slice(0, 6));
    },
  );

  it("leaves a request without methods exactly as it was", () => {
    for (const encoded of [SPEC_VECTOR, SPEC_VECTOR.toLowerCase(), "creqABC", "creqHTTP"]) {
      expect(sdkPaymentRequest(encoded)).toBe(encoded);
    }
    expect(decodePaymentRequestInfo(SPEC_VECTOR)?.supportedMethods).toBeUndefined();
  });

  it("still fails closed on methods it cannot read", () => {
    // `sm` holding a text string instead of an array of methods.
    const malformed = "creqAomFhAWJzbWFh";
    expect(decodePaymentRequestInfo(malformed)).toBeNull();
  });

  describe("which mints may pay under them", () => {
    const info = decodePaymentRequestInfo(creqA)!;
    const listed = "https://mint.example.com";
    const outside = "https://other.example.com";
    const offers = (...methods: string[]) =>
      methods.map((method) => ({ method, minAmount: null, maxAmount: null }));

    it("accepts a listed mint that melts by a listed method, with no fee owed", () => {
      expect(supportedMethodsRefusal(info, listed, offers("bolt12"))).toBeNull();
      expect(supportedMethodsRefusal(info, listed, offers("bolt11", "onchain"))).toBeNull();
    });
    it("accepts a mint outside the list when its cheapest listed method is free", () => {
      expect(supportedMethodsRefusal(info, outside, offers("bolt11", "bolt12"))).toBeNull();
    });
    it("refuses a mint that cannot melt by any listed method", () => {
      expect(supportedMethodsRefusal(info, listed, offers("onchain"))).toMatch(
        /pay out by bolt11 or bolt12/,
      );
      expect(supportedMethodsRefusal(info, listed, [])).toMatch(/pay out by/);
    });
    it("refuses a mint outside the list that owes a method fee it cannot add", () => {
      expect(supportedMethodsRefusal(info, outside, offers("bolt12"))).toMatch(
        /extra fee/,
      );
    });
    // NUT-05 (nuts/05.md:266): `min_amount` / `max_amount` bound an operation
    // of the method-unit pair. The payee must be able to melt what it is paid.
    it.each([
      ["below the mint's minimum", { minAmount: 500, maxAmount: null }],
      ["above the mint's maximum", { minAmount: null, maxAmount: 50 }],
    ])("refuses an amount %s for the only listed method it offers", (_name, limits) => {
      expect(
        supportedMethodsRefusal(info, listed, [{ method: "bolt11", ...limits }], 100),
      ).toMatch(/cannot pay out this amount by bolt11 or bolt12/);
    });
    it("accepts an amount inside the limits, and any amount when none is stated", () => {
      const bounded = [{ method: "bolt11", minAmount: 100, maxAmount: 100 }];
      expect(supportedMethodsRefusal(info, listed, bounded, 100)).toBeNull();
      expect(supportedMethodsRefusal(info, listed, offers("bolt11"), 100)).toBeNull();
    });
    it("does not let a method the limits rule out supply the fee", () => {
      // bolt11 is free but cannot carry the amount; bolt12 can, and costs 5.
      const mint = [
        { method: "bolt11", minAmount: null, maxAmount: 50 },
        { method: "bolt12", minAmount: null, maxAmount: null },
      ];
      expect(supportedMethodsRefusal(info, outside, mint, 100)).toMatch(/extra fee/);
    });
    it("has nothing to say about a request without methods", () => {
      expect(
        supportedMethodsRefusal(decodePaymentRequestInfo(SPEC_VECTOR)!, outside, []),
      ).toBeNull();
    });
  });
});

describe("NUT-18 transport tags reach the caller", () => {
  const request = (tags?: string[][]) =>
    new PaymentRequest(
      [{ type: PaymentRequestTransportType.NOSTR, target: NOSTR_TARGET, ...(tags ? { tags } : {}) }],
      "tagged",
      100,
      "sat",
      MINTS,
    ).toEncodedRequest();

  it("keeps the `n` tag of a Nostr transport", () => {
    expect(decodePaymentRequestInfo(request([["n", "17"]]))?.transports).toEqual([
      { type: "nostr", target: NOSTR_TARGET, tags: [["n", "17"]] },
    ]);
    expect(decodePaymentRequestInfo(request([["n", "4"]]))?.transports).toEqual([
      { type: "nostr", target: NOSTR_TARGET, tags: [["n", "4"]] },
    ]);
  });

  const answered = (info: Parameters<typeof paymentRequestDelivery>[0]) => {
    const delivery = paymentRequestDelivery(info);
    return delivery.via === "nostr" ? delivery.transport : null;
  };

  it("tells NIP-17, an untagged transport, and another NIP apart", () => {
    const usable = (tags?: string[][]) =>
      answered(decodePaymentRequestInfo(request(tags))!);
    const nostr = { type: "nostr", target: NOSTR_TARGET };
    expect(usable([["n", "17"]])).toEqual({ ...nostr, tags: [["n", "17"]] });
    expect(usable([["n", "4", "17"]])).toEqual({ ...nostr, tags: [["n", "4", "17"]] });
    expect(usable(undefined)).toEqual(nostr);
    expect(usable([["relay", "wss://relay.example"]])).toEqual({
      ...nostr,
      tags: [["relay", "wss://relay.example"]],
    });
    expect(usable([["n", "4"]])).toBeNull();
    expect(answered({ transports: [{ type: "post", target: "https://x" }] })).toBeNull();
    expect(answered({})).toBeNull();
  });

  // NUT-18 sorts transports by preference: the first usable one is answered,
  // not the first that happens to carry the tag. A POST transport is answered
  // ahead of any of them, wherever it stands: that is where Coco delivers.
  it("answers the first usable Nostr transport in the request's order", () => {
    const untaggedA = { type: "nostr", target: NOSTR_TARGET };
    const nip17B = { type: "nostr", target: "nprofile1qqs2h2at4w46h2at4w46h2at4w46h2at4w46h2at4w46h2at4w46h2cw843ks", tags: [["n", "17"]] };
    const nip04A = { type: "nostr", target: NOSTR_TARGET, tags: [["n", "4"]] };
    const post = { type: "post", target: "https://x" };
    expect(answered({ transports: [untaggedA, nip17B] })).toBe(untaggedA);
    expect(answered({ transports: [nip17B, untaggedA] })).toBe(nip17B);
    expect(answered({ transports: [nip04A, nip17B] })).toBe(nip17B);
    expect(answered({ transports: [nip04A] })).toBeNull();
    expect(paymentRequestDelivery({ transports: [post, nip04A, untaggedA, nip17B] })).toEqual({
      via: "post",
      host: "x",
    });
  });
});

// Constraints that cannot be enforced are refused, never dropped: `main`
// refused every request with `sm`.
describe("NUT-18 supported methods that cannot be enforced", () => {
  const text = (value: string) => [0x60 + value.length, ...Buffer.from(value)];
  const creqA = (bytes: number[]) =>
    `creqA${Buffer.from(bytes).toString("base64url")}`;
  const method = (name: string, fee?: number) =>
    fee === undefined
      ? [0xa1, ...text("mn"), ...text(name)]
      : [0xa2, ...text("mn"), ...text(name), ...text("mf"), fee];
  const anyMint = [{ method: "bolt11", minAmount: null, maxAmount: null }];
  const refusal = (encoded: string) => {
    const info = decodePaymentRequestInfo(encoded);
    expect(info).not.toBeNull();
    return supportedMethodsRefusal(info!, "https://mint.example.com", anyMint, 100);
  };

  it("treats an empty list as a constraint no mint meets", () => {
    // { "u": "sat", "sm": [] }
    const encoded = creqA([0xa2, ...text("u"), ...text("sat"), ...text("sm"), 0x80]);
    expect(decodePaymentRequestInfo(encoded)?.supportedMethods).toEqual([]);
    expect(refusal(encoded)).toMatch(/accepts no payout method/);
  });

  // NUT-18: `u` MUST be set if `sm` is set. cdk rejects it
  // (crates/cdk/src/wallet/payment_request.rs:767).
  it("refuses methods without a unit", () => {
    // { "sm": [{ "mn": "bolt11" }] }
    const encoded = creqA([0xa1, ...text("sm"), 0x81, ...method("bolt11")]);
    expect(refusal(encoded)).toMatch(/without a unit/);
  });

  it("refuses a method named twice instead of letting the lower fee win", () => {
    // { "u": "sat", "sm": [{ mn: bolt11, mf: 5 }, { mn: bolt11 }] }
    const encoded = creqA([
      0xa2, ...text("u"), ...text("sat"), ...text("sm"),
      0x82, ...method("bolt11", 5), ...method("bolt11"),
    ]);
    expect(refusal(encoded)).toMatch(/more than once/);
  });

  it("still pays a well-formed list", () => {
    const encoded = creqA([
      0xa2, ...text("u"), ...text("sat"), ...text("sm"), 0x81, ...method("bolt11"),
    ]);
    expect(refusal(encoded)).toBeNull();
  });

  // One method entry that states a field twice has no one name or fee. Read
  // last-wins, `mf: 5` then `mf: 0` would pass as free. Such a request is not
  // read at all, so the SDK refuses it like any `sm` it is handed.
  describe("a method entry that repeats a field", () => {
    const request = (entry: number[]) =>
      creqA([0xa2, ...text("u"), ...text("sat"), ...text("sm"), 0x81, ...entry]);
    const mn = (name: string) => [...text("mn"), ...text(name)];
    const mf = (fee: number) => [...text("mf"), fee];

    it.each([
      ["`mf`, the free one last", [0xa3, ...mn("bolt11"), ...mf(5), ...mf(0)]],
      ["`mf`, the free one first", [0xa3, ...mn("bolt11"), ...mf(0), ...mf(5)]],
      ["`mn`", [0xa3, ...mn("bolt12"), ...mn("bolt11"), ...mf(0)]],
    ])("is refused as a creqA that repeats %s", (_name, entry) => {
      const encoded = request(entry);
      expect(decodePaymentRequestInfo(encoded)).toBeNull();
      expect(defaultDetectors.isPaymentRequest(encoded)).toBe(false);
      expect(sdkPaymentRequest(encoded)).toBe(encoded);
    });

    it("reads the same entry when each field is stated once", () => {
      const encoded = request([0xa2, ...mn("bolt11"), ...mf(5)]);
      expect(decodePaymentRequestInfo(encoded)?.supportedMethods).toEqual([
        { method: "bolt11", fee: 5 },
      ]);
    });

    // A null-valued field is dropped when a request is respelled for the SDK.
    // A repeat must be seen on the entry as it came: dropped first, a null
    // `mf` would hide the second `mf` behind it.
    const NULL = 0xf6;
    const UNDEFINED = 0xf7;
    it.each([
      ["a null `mf`, then a free one", [0xa3, ...mn("bolt11"), ...text("mf"), NULL, ...mf(0)]],
      ["a fee, then a null `mf`", [0xa3, ...mn("bolt11"), ...mf(5), ...text("mf"), NULL]],
      ["an undefined `mf`, then a free one", [0xa3, ...mn("bolt11"), ...text("mf"), UNDEFINED, ...mf(0)]],
      ["two null `mf`", [0xa3, ...mn("bolt11"), ...text("mf"), NULL, ...text("mf"), NULL]],
      ["a null `mn`, then a name", [0xa3, ...text("mn"), NULL, ...mn("bolt11"), ...mf(0)]],
      ["a name, then a null `mn`", [0xa3, ...mn("bolt11"), ...text("mn"), NULL, ...mf(0)]],
    ])("is refused as a creqA that repeats a field behind a null: %s", (_name, entry) => {
      const encoded = request(entry);
      expect(decodePaymentRequestInfo(encoded)).toBeNull();
      expect(defaultDetectors.isPaymentRequest(encoded)).toBe(false);
      expect(sdkPaymentRequest(encoded)).toBe(encoded);
    });

    it("refuses the same repeat however the request is spelled", () => {
      const encoded = request([0xa3, ...mn("bolt11"), ...text("mf"), NULL, ...mf(0)]);
      const body = encoded.slice(5);
      const padded = body + "=".repeat((4 - (body.length % 4)) % 4);
      for (const spelling of [
        `CREQA${body}`,
        `creqA${padded}`,
        `creqA${padded.replace(/-/g, "+").replace(/_/g, "/")}`,
      ]) {
        expect(decodePaymentRequestInfo(spelling), spelling).toBeNull();
      }
    });

    // Peers that write absent fields as null: a field stated once as null
    // states nothing, as before.
    it("still reads a fee stated once as null as no fee", () => {
      const encoded = request([0xa2, ...mn("bolt11"), ...text("mf"), NULL]);
      expect(decodePaymentRequestInfo(encoded)?.supportedMethods).toEqual([
        { method: "bolt11", fee: 0 },
      ]);
      // The SDK copy carries neither the methods nor the null.
      expect(decodePaymentRequestInfo(sdkPaymentRequest(encoded))?.supportedMethods).toBeUndefined();
    });

    it("refuses an entry whose only name is null", () => {
      const encoded = request([0xa2, ...text("mn"), NULL, ...mf(0)]);
      expect(decodePaymentRequestInfo(encoded)).toBeNull();
    });

    // NUT-18 lists `sm` as optional: a request leaves it out or states a
    // list. It gives a null `sm` no meaning, so one is not read as "no
    // constraint" (the respelling for the SDK would otherwise drop it and the
    // request would be paid from any mint). Nor is any top-level field stated
    // twice: which one the payee means cannot be told.
    const top = (...fields: number[][]) => creqA([0xa0 + fields.length, ...fields.flat()]);
    const unit = [...text("u"), ...text("sat")];
    const amount = (value: number) => [...text("a"), value];
    const methods = (...entries: number[][]) => [...text("sm"), 0x80 + entries.length, ...entries.flat()];
    const bolt11 = [0xa1, ...mn("bolt11")];
    it.each([
      ["a null `sm`", top(unit, [...text("sm"), NULL])],
      ["an undefined `sm`", top(unit, [...text("sm"), UNDEFINED])],
      ["a null `sm` twice", top(unit, [...text("sm"), NULL], [...text("sm"), NULL])],
      ["a null `sm`, then a list", top(unit, [...text("sm"), NULL], methods(bolt11))],
      ["a list, then a null `sm`", top(unit, methods(bolt11), [...text("sm"), NULL])],
      ["two `sm` lists", top(unit, methods(bolt11), methods(bolt11))],
      ["`a` twice", top(unit, amount(5), amount(1))],
      ["`u` twice beside a list", top(unit, unit, methods(bolt11))],
    ])("declines a creqA that states %s", (_name, encoded) => {
      expect(decodePaymentRequestInfo(encoded)).toBeNull();
      expect(defaultDetectors.isPaymentRequest(encoded)).toBe(false);
    });

    it("still reads the other fields a peer writes as null, and a list stated once", () => {
      // cashubtc/wallet (Android) writes `a`, `u`, `s` and `d` as null when
      // it has none (Core/PaymentRequestBuilder.kt:54-59); it never writes `sm`.
      const nulls = top([...text("i"), ...text("r1")], [...text("a"), NULL], [...text("d"), NULL]);
      expect(decodePaymentRequestInfo(nulls)).toMatchObject({ requestId: "r1", amount: undefined });
      expect(decodePaymentRequestInfo(top(unit, amount(5), methods(bolt11)))).toMatchObject({
        amount: 5,
        supportedMethods: [{ method: "bolt11", fee: 0 }],
      });
    });

    // NUT-26: each 0x0a entry holds sub-TLVs, 0x01 the name and 0x02 the fee.
    // cashu-ts test/wallet/paymentRequests.test.ts:247, lower-cased: bolt11
    // free, bolt12 with a fee of 5.
    const creqB =
      "creqb1qyqp2urjv4nx2unjv4j97en9v40k6et5dphkguczqqyqqqqqqqqqqqryqvqqzqq9qqvxsar5wpen5te0d45kuapwv4uxzmtsd3jjucm0d5ysqqgppgqqjqgqqe3x7mr5xycs5qq5qyqqvcn0d36rzvszqqyqqqqqqqqqqqq9fj2568";
    const tlv = (tag: number, value: number[]) => [tag, value.length >> 8, value.length & 0xff, ...value];
    /** The vector with `extra` sub-TLVs added to its bolt12 entry. */
    const withBolt12Fields = (extra: number[]) => {
      const bytes = [...bech32m.fromWords(bech32m.decode(creqB as `${string}1${string}`, false).words)];
      const out: number[] = [];
      for (let at = 0; at < bytes.length; ) {
        const length = (bytes[at + 1] << 8) | bytes[at + 2];
        const value = bytes.slice(at + 3, at + 3 + length);
        const isBolt12 = bytes[at] === 0x0a && Buffer.from(value).includes("bolt12");
        out.push(...tlv(bytes[at], isBolt12 ? [...value, ...extra] : value));
        at += 3 + length;
      }
      return bech32m.encode("creqb", bech32m.toWords(Uint8Array.from(out)), false);
    };

    it("is refused as a creqB that repeats the fee or the name", () => {
      const freeFee = tlv(0x02, [0, 0, 0, 0, 0, 0, 0, 0]);
      const otherName = tlv(0x01, [...Buffer.from("bolt11")]);
      // Rebuilt unchanged, the vector still reads: the rebuild is sound.
      expect(decodePaymentRequestInfo(withBolt12Fields([]))?.supportedMethods).toEqual([
        { method: "bolt11", fee: 0 },
        { method: "bolt12", fee: 5 },
      ]);
      // NUT-26 has no null. The nearest thing, an empty fee before a real
      // one, is a repeat like any other.
      const emptyFee = tlv(0x02, []);
      const emptyName = tlv(0x01, []);
      for (const extra of [freeFee, otherName, emptyFee, emptyName]) {
        const encoded = withBolt12Fields(extra);
        expect(decodePaymentRequestInfo(encoded)).toBeNull();
        expect(defaultDetectors.isPaymentRequest(encoded)).toBe(false);
      }
    });
  });

  // cashu-ts decodes NUT-26 with `@scure/base`, which refuses left-over bits
  // that are not zero padding. Splitting `sm` off re-encodes the request, so
  // it must refuse them too or it would hand the SDK a cleaned-up string.
  describe("a creqB whose bech32 padding is not canonical", () => {
    // cashu-ts test/wallet/paymentRequests.test.ts:247, lower-cased.
    const creqB =
      "creqb1qyqp2urjv4nx2unjv4j97en9v40k6et5dphkguczqqyqqqqqqqqqqqryqvqqzqq9qqvxsar5wpen5te0d45kuapwv4uxzmtsd3jjucm0d5ysqqgppgqqjqgqqe3x7mr5xycs5qq5qyqqvcn0d36rzvszqqyqqqqqqqqqqqq9fj2568";
    const { prefix, words } = bech32m.decode(creqB as `${string}1${string}`, false);
    const spare = (words.length * 5) % 8;

    it("is the vector, and decodes while its padding is zero", () => {
      expect(decodePaymentRequestInfo(creqB)?.supportedMethods).toHaveLength(2);
    });

    // bech32m is one case. The SDK refuses a mixed-case string, so it is not
    // re-encoded into one it would take.
    it("refuses mixed case", () => {
      const mixed = `CREQB1${creqB.slice(6)}`;
      expect(decodePaymentRequestInfo(mixed)).toBeNull();
      expect(sdkPaymentRequest(mixed)).toBe(mixed);
    });

    it("refuses a whole extra word of padding", () => {
      const padded = bech32m.encode(prefix, [...words, 0], false);
      expect(() => bech32m.fromWords([...words, 0])).toThrow();
      expect(decodePaymentRequestInfo(padded)).toBeNull();
    });

    it("refuses padding bits that are not zero", () => {
      // Make room for padding if the vector has none, then set its last bit.
      const base = spare === 0 ? [...words, 0] : [...words];
      const nonZero = [...base.slice(0, -1), base.at(-1)! | 1];
      // Only meaningful when that bit is padding, not data.
      const padBits = (nonZero.length * 5) % 8;
      expect(padBits).toBeGreaterThan(0);
      expect(() => bech32m.fromWords(nonZero)).toThrow();
      expect(decodePaymentRequestInfo(bech32m.encode(prefix, nonZero, false))).toBeNull();
    });
  });
});

describe("NUT-18 creqA installed-codec boundary", () => {
  it("round-trips unit, mints, transports, tags, and the embedded NUT-10 lock", () => {
    const lock: NUT10Option = {
      kind: "P2PK",
      data: LOCK_KEY,
      tags: [
        ["locktime", "1700000000"],
        ["refund", REFUND_KEY],
      ],
    };
    const request = new PaymentRequest(
      [
        {
          type: PaymentRequestTransportType.POST,
          target: "https://callback.example/pay",
          tags: [["auth", "bearer"]],
        },
        {
          type: PaymentRequestTransportType.NOSTR,
          target: NOSTR_TARGET,
          tags: [["n", "17"]],
        },
      ],
      "request-18",
      4_200,
      "usd",
      MINTS,
      "Locked request",
      true,
      lock,
    );

    const encoded = request.toEncodedCreqA();
    const decoded = decodePaymentRequest(encoded);
    const sovranInfo = decodePaymentRequestInfo(encoded);

    expect(encoded).toMatch(/^creqA/);
    expect(decoded.id).toBe("request-18");
    expect(decoded.amount?.toNumber()).toBe(4_200);
    expect(decoded.unit).toBe("usd");
    expect(decoded.mints).toEqual(MINTS);
    expect(decoded.transport).toEqual(request.transport);
    expect(decoded.singleUse).toBe(true);
    expect(decoded.nut10).toEqual(lock);
    expect(sovranInfo).toEqual({
      requestId: "request-18",
      hasSpendingCondition: true,
      amount: 4_200,
      unit: "usd",
      mints: MINTS,
      requestedMints: MINTS,
      transports: [
        {
          type: PaymentRequestTransportType.POST,
          target: "https://callback.example/pay",
          tags: [["auth", "bearer"]],
        },
        {
          type: PaymentRequestTransportType.NOSTR,
          target: NOSTR_TARGET,
          tags: [["n", "17"]],
        },
      ],
      lockP2pkPubkey: LOCK_KEY,
    });
    expect(lockableMintsFromRequest(encoded, LOCK_HEX)).toEqual(MINTS);
  });
});

describe("NUT-26 CREQB1 installed-codec boundary", () => {
  it("matches and decodes the published bech32m vector", () => {
    const encoded = new PaymentRequest(
      undefined,
      "demo123",
      1_000,
      "sat",
      ["https://mint.example.com"],
      "Coffee payment",
      true,
    ).toEncodedCreqB();
    const decoded = decodePaymentRequest(SPEC_VECTOR);

    expect(encoded).toBe(SPEC_VECTOR);
    expect(decoded.id).toBe("demo123");
    expect(decoded.amount?.toNumber()).toBe(1_000);
    expect(decoded.unit).toBe("sat");
    expect(decoded.singleUse).toBe(true);
    expect(decoded.mints).toEqual(["https://mint.example.com"]);
    expect(decoded.description).toBe("Coffee payment");
    expect(decodePaymentRequestInfo(SPEC_VECTOR)).toMatchObject({
      amount: 1_000,
      unit: "sat",
      mints: ["https://mint.example.com"],
    });
  });

  it("accepts all-upper and all-lower forms", () => {
    expect(decodePaymentRequestInfo(SPEC_VECTOR)).not.toBeNull();
    expect(decodePaymentRequestInfo(SPEC_VECTOR.toLowerCase())).toEqual(
      decodePaymentRequestInfo(SPEC_VECTOR),
    );
  });

  it("rejects an invalid checksum at the throw-safe Sovran boundary", () => {
    const replacement = SPEC_VECTOR.endsWith("Q") ? "P" : "Q";
    const corrupted = `${SPEC_VECTOR.slice(0, -1)}${replacement}`;

    expect(decodePaymentRequestInfo(corrupted)).toBeNull();
    expect(defaultDetectors.isPaymentRequest(corrupted)).toBe(false);
    expect(parse(corrupted)).toMatchObject({ type: "unknown", options: [] });
  });

  it("rejects mixed-case bech32m even though the installed decoder lowercases it", () => {
    const mixedCase = `c${SPEC_VECTOR.slice(1)}`;

    expect(decodePaymentRequestInfo(mixedCase)).toBeNull();
    expect(defaultDetectors.isPaymentRequest(mixedCase)).toBe(false);
    expect(parse(mixedCase)).toMatchObject({ type: "unknown", options: [] });
  });

  it("rejects the wrong HRP and malformed fixed-width TLV tags", () => {
    const wrongHrp = `CREQX${SPEC_VECTOR.slice("CREQB".length)}`;

    for (const value of [
      wrongHrp,
      MALFORMED_SINGLE_USE_TAG,
      MALFORMED_SHORT_AMOUNT_TAG,
    ]) {
      expect(decodePaymentRequestInfo(value)).toBeNull();
      expect(defaultDetectors.isPaymentRequest(value)).toBe(false);
    }
  });

  it("dispatches both standalone encodings and a BIP-321 creq parameter", () => {
    const creqA = new PaymentRequest(
      undefined,
      "dispatch-a",
      50,
      "sat",
      MINTS,
    ).toEncodedCreqA();

    for (const value of [creqA, SPEC_VECTOR]) {
      expect(parse(value)).toMatchObject({
        type: "payment",
        options: [expect.objectContaining({ kind: "paymentRequest" })],
      });
    }

    expect(parse(`bitcoin:?creq=${SPEC_VECTOR}`)).toMatchObject({
      type: "payment",
      container: "bip321",
      options: [
        expect.objectContaining({
          kind: "paymentRequest",
          paramKey: "creq",
          value: SPEC_VECTOR,
        }),
      ],
    });
  });
});

describe("NUT-18 mint preference backport", () => {
  it.each([undefined, false, true])(
    "round-trips mp=%s through both codecs",
    (mintsPreferred) => {
      const request = new PaymentRequest(
        undefined,
        "mp",
        12,
        "sat",
        MINTS,
        "preference",
        true,
        { kind: "P2PK", data: LOCK_KEY, tags: [] },
        mintsPreferred,
      );
      expect(request.toRawRequest().mp).toBe(mintsPreferred);
      expect(
        PaymentRequest.fromRawRequest(request.toRawRequest()).mintsPreferred,
      ).toBe(mintsPreferred);
      for (const encoded of [
        request.toEncodedCreqA(),
        request.toEncodedCreqB(),
      ]) {
        const decoded = decodePaymentRequest(encoded);
        expect(decoded.mintsPreferred).toBe(mintsPreferred);
        expect(decoded.mints).toEqual(MINTS);
        expect(decoded.amount?.toNumber()).toBe(12);
        expect(decoded.nut10?.data).toBe(LOCK_KEY);
        expect(decodePaymentRequestInfo(encoded)?.mintsPreferred).toBe(
          mintsPreferred,
        );
      }
    },
  );

  it("decodes tag 0x09 and ignores unrelated future TLV tags", () => {
    const encode = (bytes: number[]) =>
      bech32m.encode("creqb", bech32m.toWords(Uint8Array.from(bytes)), false);
    const encoded = encode([0x09, 0, 1, 1, 0x7f, 0, 2, 42, 43]);
    expect(decodePaymentRequest(encoded).mintsPreferred).toBe(true);
    expect(decodePaymentRequestInfo(encoded)?.mintsPreferred).toBe(true);
    expect(decodePaymentRequest(encode([0x09, 0, 1, 0])).mintsPreferred).toBe(
      false,
    );
    expect(decodePaymentRequestInfo(encode([0x09, 0, 0]))).toBeNull();
  });
});

it("preserves and explicitly overrides single-use mint preference", () => {
  const source = new PaymentRequest(
    undefined,
    "single",
    42,
    "sat",
    MINTS,
    "memo",
    true,
    undefined,
    true,
  ).toEncodedRequest();
  for (const mintsPreferred of [undefined, false, true]) {
    const result = reencodeSingleUsePaymentRequest(source, {
      mintsPreferred,
      displayMints: [MINTS[0]],
    });
    for (const encoded of [result.encodedRequest, result.encodedRequestB]) {
      const decoded = decodePaymentRequest(encoded);
      expect(decoded.mintsPreferred).toBe(mintsPreferred ?? true);
      expect(decoded.mints).toEqual([MINTS[0]]);
      expect(decoded.amount?.toNumber()).toBe(42);
      expect(decoded.singleUse).toBe(true);
      expect(decoded.id).toBe("single");
    }
  }
});
