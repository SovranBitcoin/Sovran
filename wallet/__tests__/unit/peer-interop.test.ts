/**
 * What the peer wallets emit, read by Sovran's own boundary.
 *
 * Every fixture names where it comes from, in a checkout of the peer:
 *  - "copied": the encoded string stands in the peer's own tests.
 *  - "encoder": the output of the peer's encoder, run on the stated inputs.
 *    minibits and cashu.me encode with `@cashu/cashu-ts` 4.11.0 and 4.9.0
 *    (their package.json); those releases' `PaymentRequest.toEncodedRequest`
 *    and `getEncodedTokenBinary` produced the strings here.
 *  - "rebuilt": written here field by field from the peer's encoder source,
 *    because that encoder (Kotlin, Swift) was not run. The bytes follow the
 *    code; they are not captured output.
 *
 * Not covered: macadamia's creqA, which cashu-swift encodes and is not in a
 * checkout. Nothing here was tapped or paid between devices.
 */
import { bech32m } from "@scure/base";
import { nip19 } from "nostr-tools";
import { describe, expect, it } from "vitest";

import { defaultDetectors } from "../../src/detectors";
import {
  decodeEcashTokenMetadata,
  ecashTokenTextFromBinary,
} from "../../src/ecash";
import { parsePaymentInput } from "../../src/parse";
import { decodePaymentRequest } from "@cashu/cashu-ts";

import {
  decodePaymentRequestInfo,
  paymentRequestDelivery,
} from "../../src/payment-request";

/** The Nostr transport Sovran would pay the request over, if it is one. */
const nip17Transport = (info: Parameters<typeof paymentRequestDelivery>[0]) => {
  const delivery = paymentRequestDelivery(info);
  return delivery.via === "nostr" ? delivery.transport : null;
};

// ── A CBOR writer for the "rebuilt" fixtures ───────────────────────────────

type Cbor = string | number | bigint | boolean | null | Cbor[] | [string, Cbor][] | CborMap;
class CborMap {
  constructor(readonly entries: [string, Cbor][]) {}
}
const map = (...entries: [string, Cbor][]) => new CborMap(entries);

function head(major: number, arg: number): number[] {
  if (arg < 24) return [(major << 5) | arg];
  if (arg < 0x100) return [(major << 5) | 24, arg];
  return [(major << 5) | 25, arg >> 8, arg & 0xff];
}
function cbor(value: Cbor): number[] {
  if (value === null) return [0xf6];
  if (value === true) return [0xf5];
  if (value === false) return [0xf4];
  if (typeof value === "number") return head(0, value);
  // A 64-bit unsigned integer, for values no smaller head holds.
  if (typeof value === "bigint") {
    return [0x1b, ...Array.from({ length: 8 }, (_, i) => Number((value >> BigInt(8 * (7 - i))) & 0xffn))];
  }
  if (typeof value === "string") {
    const bytes = [...new TextEncoder().encode(value)];
    return [...head(3, bytes.length), ...bytes];
  }
  if (value instanceof CborMap) {
    return [
      ...head(5, value.entries.length),
      ...value.entries.flatMap(([key, item]) => [...cbor(key), ...cbor(item)]),
    ];
  }
  return [...head(4, value.length), ...(value as Cbor[]).flatMap(cbor)];
}
const base64 = (bytes: number[]) => Buffer.from(bytes).toString("base64");
const base64Url = (bytes: number[]) => Buffer.from(bytes).toString("base64url");

// ── Payment requests ───────────────────────────────────────────────────────

/** The nprofile minibits' encoder was given: its three default relays. */
const MINIBITS_TARGET =
  "nprofile1qyvhwumn8ghj7un9d3shjtndd9hxjcnfw3ejucmpwd5qz9nhwden5te0wfjkccte9ec8y6tdv9kzumn9wsq3gamnwvaz7tmjv4kxz7fwv3sk6atn9e5k7qpq0elfcs4fr0l0r8af98jlmgdh9c8tcxjvz9qkw038js35mp4dma8qc8vd3u";
/** The nprofile cashu.me's encoder was given: its three default relays. */
const CASHU_ME_TARGET =
  "nprofile1qy28wumn8ghj7un9d3shjtnyv9kh2uewd9hszrthwden5te0dehhxtnvdakqz9nhwden5te0wfjkccte9ec8y6tdv9kzumn9wsqzqln7n3p2jxl77x06j209lksmwtswhsdycy2pvulz09prfkr2mh6w5tlgyp";
const CDK_NPROFILE =
  "nprofile1qy28wumn8ghj7un9d3shjtnyv9kh2uewd9hsz9mhwden5te0wfjkccte9curxven9eehqctrv5hszrthwden5te0dehhxtnvdakqqgydaqy7curk439ykptkysv7udhdhu68sucm295akqefdehkf0d495cwunl5";
const NUT26_BASIC =
  "CREQB1QYQQWER9D4HNZV3NQGQQSQQQQQQQQQQRAQPSQQGQQSQQZQG9QQVXSAR5WPEN5TE0D45KUAPWV4UXZMTSD3JJUCM0D5RQQRJRDANXVET9YPCXZ7TDV4H8GXHR3TQ";

/**
 * Numo's nostr request, field by field from its builder, as the creqA it
 * first makes (CashuPaymentHelper.kt:120-146). Numo then converts it to
 * bech32 (:154-155) and puts that on its unified tab, upper-cased
 * (payment/UnifiedPaymentRequest.kt:30-34): the usual thing a payer taps.
 */
const NUMO_NOSTR_CREQA = `creqA${base64Url(
  cbor(
    map(
      ["i", "3f9c1a7e"],
      ["a", 2100],
      ["u", "sat"],
      ["d", "Payment for 2100 sats"],
      ["s", true],
      ["t", [map(["t", "nostr"], ["a", CDK_NPROFILE], ["g", [["n", "17"]]])]],
    ),
  ),
)}`;
const NUMO_UNIFIED_CREQB = decodePaymentRequest(NUMO_NOSTR_CREQA)
  .toEncodedCreqB()
  .toUpperCase();
/** 1000-sat bolt11; Numo upper-cases it in the unified URI. */
const NUMO_BOLT11 =
  "lnbc10u1p4pcn75pp5nx5zweympssrmvmecek6n3ynhj7emfe3dynls8q3yu62uhje9rksdqqcqzzsxqyz5vqsp5lersjjw2atsnqhzhqac00xvvcelcw6gqfy7u2jka25q9y2dhczns9qxpqysgqckuv826yw544mrwgnt6k0r529wrczsj03hwrtgg0ch4gewreqt75gg838wrd6twg5dp7n9m9eze6km22svvx8jq5jmrv4pvr0q4dffqpp0ftc3";
/** What Numo's HCE tag says on the unified tab (PaymentRequestActivity.kt:1197-1204, 1225-1235). */
const NUMO_UNIFIED_TAP = `BITCOIN:?LIGHTNING=${NUMO_BOLT11.toUpperCase()}&CREQ=${NUMO_UNIFIED_CREQB}`;

/**
 * macadamia's NIP-17 request: the fields Wallet/RequestView.swift:381-388
 * sets, with the transport it builds at :362, a type and an nprofile target
 * and no tags at all. Its QR shows the NUT-26 form (:236-240 keeps creqA for
 * the tag). cashu-swift is not in a checkout, so the bytes are cashu-ts's.
 */
const MACADAMIA_NOSTR_CREQB = decodePaymentRequest(
  `creqA${base64Url(
    cbor(
      map(
        ["i", "9b2f6c1d"],
        ["a", 500],
        ["u", "sat"],
        ["s", false],
        ["m", ["https://mint.macadamia.cash"]],
        ["t", [map(["t", "nostr"], ["a", CDK_NPROFILE])]],
      ),
    ),
  )}`,
)
  .toEncodedCreqB()
  .toUpperCase();

interface RequestFixture {
  peer: string;
  /** `repo/path:line`, and how the string was obtained. */
  source: string;
  encoded: string;
  amount: number | undefined;
  unit: string;
  mints: string[];
  /** The transport types offered, in order; empty means "hand it over". */
  transports: string[];
  target?: string;
  /** For a target that is the same key and relays under another spelling. */
  sameProfileAs?: string;
  locked?: boolean;
  supportedMethods?: { method: string; fee: number }[];
}

const REQUESTS: RequestFixture[] = [
  // ── Numo ────────────────────────────────────────────────────────────────
  {
    peer: "Numo, Cashu tab / NFC (no transport, unpadded base64url)",
    source:
      "rebuilt: Numo app/src/main/java/com/electricdreams/numo/ndef/CashuPaymentHelper.kt:70-95 (keys i, a, u, d, s, m; URL_SAFE|NO_PADDING)",
    encoded: `creqA${base64Url(
      cbor(
        map(
          ["i", "3f9c1a7e"],
          ["a", 2100],
          ["u", "sat"],
          ["d", "Payment for 2100 sats"],
          ["s", true],
          ["m", ["https://mint.minibits.cash/Bitcoin"]],
        ),
      ),
    )}`,
    amount: 2100,
    unit: "sat",
    mints: ["https://mint.minibits.cash/Bitcoin"],
    transports: [],
  },
  {
    peer: "Numo, unified tab: the nostr request as the creqB its tap carries",
    source:
      "rebuilt: Numo ndef/CashuPaymentHelper.kt:105-146 (transport t=nostr, a=nprofile, g=[[n,17]]), then :154-155 `toBech32String()`. The TLV bytes here come from cashu-ts's NUT-26 encoder, not CDK's.",
    encoded: NUMO_UNIFIED_CREQB,
    amount: 2100,
    unit: "sat",
    mints: [],
    transports: ["nostr"],
    sameProfileAs: CDK_NPROFILE,
  },
  // ── macadamia ───────────────────────────────────────────────────────────
  {
    peer: "macadamia, creqB (the vector its NUT-26 codec is tested against)",
    source: "copied: macadamia macadamiaTests/macadamiaTests.swift:589",
    encoded: NUT26_BASIC,
    amount: 1000,
    unit: "sat",
    mints: ["https://mint.example.com"],
    transports: [],
  },
  {
    peer: "macadamia, NIP-17 request (a nostr transport with no `n` tag)",
    source:
      "rebuilt: macadamia macadamia/Wallet/RequestView.swift:362 (`Transport(type: nostr, target: nprofile)`, no tags) and :381-388. The TLV bytes here come from cashu-ts's NUT-26 encoder, not cashu-swift's.",
    encoded: MACADAMIA_NOSTR_CREQB,
    amount: 500,
    unit: "sat",
    mints: ["https://mint.macadamia.cash"],
    transports: ["nostr"],
    sameProfileAs: CDK_NPROFILE,
  },
  // ── minibits ────────────────────────────────────────────────────────────
  {
    peer: "minibits (padded standard base64, nprofile + n:17, one mint)",
    source:
      "encoder: cashu-ts v4.11.0 toEncodedRequest on the inputs of minibits_wallet src/services/wallet/operations/cashuPaymentRequestApi.ts:213-232",
    encoded:
      "creqApmF0gaNhdGVub3N0cmFheLtucHJvZmlsZTFxeXZod3VtbjhnaGo3dW45ZDNzaGp0bmRkOWh4amNuZnczZWp1Y21wd2Q1cXo5bmh3ZGVuNXRlMHdmamtjY3RlOWVjOHk2dGR2OWt6dW1uOXdzcTNnYW1ud3Zhejd0bWp2NGt4ejdmd3Yzc2s2YXRuOWU1azdxcHEwZWxmY3M0ZnIwbDByOGFmOThqbG1nZGg5Yzh0Y3hqdno5cWt3MDM4anMzNW1wNGRtYThxYzh2ZDN1YWeBgmFuYjE3YWloYTFiMmMzZDRhYRVhdWNzYXRhbYF4Imh0dHBzOi8vbWludC5taW5pYml0cy5jYXNoL0JpdGNvaW5hZGZjb2ZmZWU=",
    amount: 21,
    unit: "sat",
    mints: ["https://mint.minibits.cash/Bitcoin"],
    transports: ["nostr"],
    target: MINIBITS_TARGET,
  },
  // ── cashu-wallet (cashubtc/wallet) ──────────────────────────────────────
  {
    peer: "cashu-wallet (padded base64url, `s: null`, nprofile + n:17)",
    source:
      "copied: cashubtc/wallet android/app/src/test/java/com/cashu/me/Core/PaymentRequestBuilderTest.kt:40",
    encoded:
      "creqAp2FpanJlcXVlc3QtaWRhYRgqYXVjc2F0YXP2YW2BdGh0dHBzOi8vbWludC5leGFtcGxlYWRmY29mZmVlYXSBo2F0ZW5vc3RyYWF4Z25wcm9maWxlMXFxczhuMG54MG11YWV3YXYya3N4OTl3d3N1OXN3cTVtbG5kam1uM2dtOXZsOXEybXptdXAweHFwemRtaHh1ZTY5dWhoeWV0dnY5dWp1ZXRjdjlraHFtcjk5bXZ0NTRhZ4GCYW5iMTc=",
    amount: 42,
    unit: "sat",
    mints: ["https://mint.example"],
    transports: ["nostr"],
    target:
      "nprofile1qqs8n0nx0muaewav2ksx99wwsu9swq5mlndjmn3gm9vl9q2mzmup0xqpzdmhxue69uhhyetvv9ujuetcv9khqmr99mvt54",
  },
  {
    peer: "cashu-wallet, NFC builder output without an amount (`a`, `s`, `d` written as null)",
    source:
      "rebuilt: cashubtc/wallet android/app/src/main/java/com/cashu/me/Core/PaymentRequestBuilder.kt:8-26 (buildNfc; padded getUrlEncoder). Builder output only: its NFC coordinator does not arm a tag without a positive amount (Core/NfcReceive/NfcReceiveTerms.kt:10-11, NfcReceiveCoordinator.kt:100-107, \"Set an amount to receive by tap.\"), so this is not something a payer taps.",
    encoded: `creqA${base64(
      cbor(
        map(
          ["i", "tap-1"],
          ["a", null],
          ["u", "sat"],
          ["s", null],
          ["m", ["https://mint.example"]],
          ["d", null],
        ),
      ),
    )
      .replace(/\+/g, "-")
      .replace(/\//g, "_")}`,
    amount: undefined,
    unit: "sat",
    mints: ["https://mint.example"],
    transports: [],
  },
  // ── cashu.me ────────────────────────────────────────────────────────────
  {
    peer: "cashu.me (padded standard base64, seed nprofile + n:17)",
    source:
      "encoder: cashu-ts v4.9.0 toEncodedRequest on the inputs of cashu.me src/stores/payment-request.ts:81-109",
    encoded:
      "creqApWF0gaNhdGVub3N0cmFheKducHJvZmlsZTFxeTI4d3VtbjhnaGo3dW45ZDNzaGp0bnl2OWtoMnVld2Q5aHN6cnRod2RlbjV0ZTBkZWhoeHRudmRha3F6OW5od2RlbjV0ZTB3ZmprY2N0ZTllYzh5NnRkdjlrenVtbjl3c3F6cWxuN24zcDJqeGw3N3gwNmoyMDlsa3Ntd3Rzd2hzZHljeTJwdnVsejA5cHJma3IybWg2dzV0bGd5cGFngYJhbmIxN2FpaDVjM2I5YTQxYWEYZGF1Y3NhdGFtgXVodHRwczovL21pbnQuY2FzaHUubWU=",
    amount: 100,
    unit: "sat",
    mints: ["https://mint.cashu.me"],
    transports: ["nostr"],
    target: CASHU_ME_TARGET,
  },
  {
    peer: "cashu.me, no amount and no mint",
    source:
      "encoder: cashu-ts v4.9.0 toEncodedRequest, cashu.me src/stores/payment-request.ts:81-109 with amount and mint unset",
    encoded:
      "creqApGF0gaNhdGVub3N0cmFheKducHJvZmlsZTFxeTI4d3VtbjhnaGo3dW45ZDNzaGp0bnl2OWtoMnVld2Q5aHN6cnRod2RlbjV0ZTBkZWhoeHRudmRha3F6OW5od2RlbjV0ZTB3ZmprY2N0ZTllYzh5NnRkdjlrenVtbjl3c3F6cWxuN24zcDJqeGw3N3gwNmoyMDlsa3Ntd3Rzd2hzZHljeTJwdnVsejA5cHJma3IybWg2dzV0bGd5cGFngYJhbmIxN2FpaDVjM2I5YTQyYXVjc2F0YWRjdGlw",
    amount: undefined,
    unit: "sat",
    mints: [],
    transports: ["nostr"],
    target: CASHU_ME_TARGET,
  },
  // ── cdk ─────────────────────────────────────────────────────────────────
  {
    peer: "cdk, `s` and `d` as CBOR null",
    source: "copied: cdk crates/cashu/src/nuts/nut18/payment_request.rs:336",
    encoded:
      "creqAp2FpaGI3YTkwMTc2YWEKYXVjc2F0YXP2YW2BeCJodHRwczovL25vZmVlcy50ZXN0bnV0LmNhc2h1LnNwYWNlYWT2YXSBo2F0ZW5vc3RyYWF4qW5wcm9maWxlMXFxc2dtNnFmYTNjOGR0ejJmdnpodmZxZWFjbXdtMGU1MHBlM2s1dGZtdnBqam1uMHZqN20ydGdwejNtaHh1ZTY5dWhoeWV0dnY5dWp1ZXJwZDQ2aHh0bmZkdXEzd2Ftbnd2YXo3dG1qdjRreHo3Znc4cWVueHZld3dkY3h6Y205OXVxczZhbW53dmF6N3Rtd2RhZWp1bXIwZHM0bGpoN25hZ4GCYW5iMTc=",
    amount: 10,
    unit: "sat",
    mints: ["https://nofees.testnut.cashu.space"],
    transports: ["nostr"],
  },
  {
    peer: "cdk, nostr nprofile, mint with a port",
    source: "copied: cdk crates/cashu/src/nuts/nut18/payment_request.rs:661",
    encoded:
      "creqApWF0gaNhdGVub3N0cmFheKlucHJvZmlsZTFxeTI4d3VtbjhnaGo3dW45ZDNzaGp0bnl2OWtoMnVld2Q5aHN6OW1od2RlbjV0ZTB3ZmprY2N0ZTljdXJ4dmVuOWVlaHFjdHJ2NWhzenJ0aHdkZW41dGUwZGVoaHh0bnZkYWtxcWd5ZGFxeTdjdXJrNDM5eWtwdGt5c3Y3dWRoZGh1NjhzdWNtMjk1YWtxZWZkZWhrZjBkNDk1Y3d1bmw1YWeBgmFuYjE3YWloYjdhOTAxNzZhYQphdWNzYXRhbYF3aHR0cHM6Ly84MzMzLnNwYWNlOjMzMzg=",
    amount: 10,
    unit: "sat",
    mints: ["https://8333.space:3338"],
    transports: ["nostr"],
    target: CDK_NPROFILE,
  },
  {
    peer: "cdk, HTTP POST + P2PK lock, base64url",
    source: "copied: cdk crates/cashu/src/nuts/nut18/payment_request.rs:727",
    encoded:
      "creqAqGF0gaNhdGRwb3N0YWF4G2h0dHBzOi8vYXBpLmV4YW1wbGUuY29tL3BheWFn92FpaDQ4NDBmNTFlYWEZA-hhdWNzYXRhbYF4GGh0dHBzOi8vbWludC5leGFtcGxlLmNvbWFkcFByb2R1Y3QgcHVyY2hhc2Vhc_VlbnV0MTCjYWtkUDJQS2FkeEIwM2JhZjBjM2FjMjIwMzY2YzJjMzk3YmY5MzA1NzljNDE2MzQzNTU4NGY1NzNiMTA5MTA5ODdjNTQ0YzU5ZTYxZjFhdIGCZ3B1cnBvc2Vnb2ZmbGluZQ==",
    amount: 1000,
    unit: "sat",
    mints: ["https://mint.example.com"],
    transports: ["post"],
    target: "https://api.example.com/pay",
    locked: true,
  },
  {
    peer: "cdk, the same request in legacy standard base64 (`+`, `/`)",
    source: "copied: cdk crates/cashu/src/nuts/nut18/payment_request.rs:728",
    encoded:
      "creqAqGF0gaNhdGRwb3N0YWF4G2h0dHBzOi8vYXBpLmV4YW1wbGUuY29tL3BheWFn92FpaDQ4NDBmNTFlYWEZA+hhdWNzYXRhbYF4GGh0dHBzOi8vbWludC5leGFtcGxlLmNvbWFkcFByb2R1Y3QgcHVyY2hhc2Vhc/VlbnV0MTCjYWtkUDJQS2FkeEIwM2JhZjBjM2FjMjIwMzY2YzJjMzk3YmY5MzA1NzljNDE2MzQzNTU4NGY1NzNiMTA5MTA5ODdjNTQ0YzU5ZTYxZjFhdIGCZ3B1cnBvc2Vnb2ZmbGluZQ==",
    amount: 1000,
    unit: "sat",
    mints: ["https://mint.example.com"],
    transports: ["post"],
    target: "https://api.example.com/pay",
    locked: true,
  },
  {
    peer: "cdk, nostr target that is an npub, two mints",
    source: "copied: cdk crates/cashu/src/nuts/nut18/payment_request.rs:809",
    encoded:
      "creqApWF0gaNhdGVub3N0cmFheD9ucHViMXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXEyOHNwajNhZ4KCYW5iMTeCYW5kOTczNWFpaGY5MmE1MWI4YWEYZGF1Y3NhdGFtgngZaHR0cHM6Ly9taW50MS5leGFtcGxlLmNvbXgZaHR0cHM6Ly9taW50Mi5leGFtcGxlLmNvbQ==",
    amount: 100,
    unit: "sat",
    mints: ["https://mint1.example.com", "https://mint2.example.com"],
    transports: ["nostr"],
    target: "npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq28spj3",
  },
  {
    peer: "cdk, minimal: no amount, no transport",
    source: "copied: cdk crates/cashu/src/nuts/nut18/payment_request.rs:864",
    encoded: "creqAo2FpaDdmNGEyYjM5YXVjc2F0YW2BeBhodHRwczovL21pbnQuZXhhbXBsZS5jb20=",
    amount: undefined,
    unit: "sat",
    mints: ["https://mint.example.com"],
    transports: [],
  },
  {
    peer: "cdk, P2PK lock with a tag, no transport",
    source: "copied: cdk crates/cashu/src/nuts/nut18/payment_request.rs:909",
    encoded:
      "creqApWFpaGM5ZTQ1ZDJhYWEZAfRhdWNzYXRhbYF4GGh0dHBzOi8vbWludC5leGFtcGxlLmNvbWVudXQxMKNha2RQMlBLYWR4QjAyYzNiNWJiMjdlMzYxNDU3YzkyZDkzZDc4ZGQ3M2QzZDUzNzMyMTEwYjJjZmU4YjUwZmJjMGFiYzYxNWU5YzMzMWF0gYJndGltZW91dGQzNjAw",
    amount: 500,
    unit: "sat",
    mints: ["https://mint.example.com"],
    transports: [],
    locked: true,
  },
  {
    peer: "cdk, preferred mints with supported methods (`mp`, `sm`)",
    source: "copied: cdk crates/cashu/src/nuts/nut18/payment_request.rs:952",
    encoded:
      "creqApmFpdXByZWZlcnJlZF9mZWVfbWV0aG9kc2FhGGRhdWNzYXRhbYF4GGh0dHBzOi8vbWludC5leGFtcGxlLmNvbWJtcPVic22CoWJtbmZib2x0MTGiYm1uZmJvbHQxMmJtZgU=",
    amount: 100,
    unit: "sat",
    mints: ["https://mint.example.com"],
    transports: [],
    supportedMethods: [
      { method: "bolt11", fee: 0 },
      { method: "bolt12", fee: 5 },
    ],
  },
  // ── nutshell ────────────────────────────────────────────────────────────
  {
    peer: "nutshell, nostr request (unpadded standard base64)",
    source: "copied: nutshell tests/wallet/test_wallet_payment_request.py:37",
    encoded:
      "creqApWF0gaNhdGVub3N0cmFheKlucHJvZmlsZTFxeTI4d3VtbjhnaGo3dW45ZDNzaGp0bnl2OWtoMnVld2Q5aHN6OW1od2RlbjV0ZTB3ZmprY2N0ZTljdXJ4dmVuOWVlaHFjdHJ2NWhzenJ0aHdkZW41dGUwZGVoaHh0bnZkYWtxcWd5ZGFxeTdjdXJrNDM5eWtwdGt5c3Y3dWRoZGh1NjhzdWNtMjk1YWtxZWZkZWhrZjBkNDk1Y3d1bmw1YWeBgmFuYjE3YWloYjdhOTAxNzZhYQphdWNzYXRhbYF4Imh0dHBzOi8vbm9mZWVzLnRlc3RudXQuY2FzaHUuc3BhY2U",
    amount: 10,
    unit: "sat",
    mints: ["https://nofees.testnut.cashu.space"],
    transports: ["nostr"],
    target: CDK_NPROFILE,
  },
  {
    peer: "nutshell, creqB",
    source: "copied: nutshell tests/wallet/test_wallet_payment_request.py:142-145",
    encoded: NUT26_BASIC,
    amount: 1000,
    unit: "sat",
    mints: ["https://mint.example.com"],
    transports: [],
  },
  // ── cashu-ts ────────────────────────────────────────────────────────────
  {
    peer: "cashu-ts, nostr request without an amount",
    source: "copied: cashu-ts test/wallet/paymentRequests.test.ts:73",
    encoded:
      "creqApGF0gaNhdGVub3N0cmFheKlucHJvZmlsZTFxeTI4d3VtbjhnaGo3dW45ZDNzaGp0bnl2OWtoMnVld2Q5aHN6OW1od2RlbjV0ZTB3ZmprY2N0ZTljdXJ4dmVuOWVlaHFjdHJ2NWhzenJ0aHdkZW41dGUwZGVoaHh0bnZkYWtxcWd5bWRleDNndmZzZnVqcDN4eW43ZTdxcnM4eXlxOWQ4enN1MnpxdWp4dXhjYXBmcXZ6YzhncnFka3RzYWeBgmFuYjE3YWloNDg0MGY1MWVhdWNzYXRhbYFwaHR0cHM6Ly9taW50LmNvbQ==",
    amount: undefined,
    unit: "sat",
    mints: ["https://mint.com"],
    transports: ["nostr"],
  },
  {
    peer: "cashu-ts v4, request without a transport",
    source: "encoder: cashu-ts v4.11.0 toEncodedRequest (id b7a90176, 10 sat, one mint)",
    encoded:
      "creqApGFpaGI3YTkwMTc2YWEKYXVjc2F0YW2BeCJodHRwczovL25vZmVlcy50ZXN0bnV0LmNhc2h1LnNwYWNl",
    amount: 10,
    unit: "sat",
    mints: ["https://nofees.testnut.cashu.space"],
    transports: [],
  },
  {
    peer: "cashu-ts v4, creqB with a nostr target and relay tags",
    source:
      "encoder: cashu-ts v4.11.0 toEncodedCreqB on minibits' request above (relays become `r` tags)",
    encoded:
      "CREQB1QYQQSCF3VGEXXVMYXSPQQZQQQQQQQQQQQQ2SXQQPQQZQQQGQQ5QZY6R5W3C8XW309AKKJMN59EKKJMNFVF5HGUEWVDSHX6P0GF5HGCM0D9HQVQQXVDHKVEN9V5RSPPQPQQQSQQSQYPL8A8ZZ4YDLAUVL4Y57TLDPKUHQA0Q6FSG5ZEE7Y72ZXNVX4H05UQCQRSQHYXTHWDEN5TE0WFJKCCTE9EKKJMNFVF5HGUEWVDSHX6QRQQVSZUSKWAEHXW309AEX2MRP0YH8QUNFD4SKCTNWV46QXQQHQ9EPGAMNWVAZ7TMJV4KXZ7FWV3SK6ATN9E5K7QCQQ5QKUQ33XUGLFT8V",
    amount: 21,
    unit: "sat",
    mints: ["https://mint.minibits.cash/Bitcoin"],
    transports: ["nostr"],
    // A creqB target is the bare key plus `r` tags; it decodes to an nprofile
    // of the same key and relays, spelled in its own TLV order.
    sameProfileAs: MINIBITS_TARGET,
  },
  {
    peer: "cashu-ts, creqB from the NUT-26 interop vectors",
    source: "copied: cashu-ts test/wallet/paymentRequests.test.ts:793",
    encoded:
      "CREQB1QYQQSC3HVYUNQVFHXCPQQZQQQQQQQQQQQQ9QXQQPQQZSQ9MGW368QUE69UHNSVENXVH8XURPVDJN5VENXVUQWQREQYQQZQQZQQSGM6QFA3C8DTZ2FVZHVFQEACMWM0E50PE3K5TFMVPJJMN0VJ7M2TGRQQZSZMSZXYMSXQQHQ9EPGAMNWVAZ7TMJV4KXZ7FWV3SK6ATN9E5K7QCQRGQHY9MHWDEN5TE0WFJKCCTE9CURXVEN9EEHQCTRV5HSXQQSQ9EQ6AMNWVAZ7TMWDAEJUMR0DSRYDPGF",
    amount: 10,
    unit: "sat",
    mints: ["https://8333.space:3338"],
    transports: ["nostr"],
  },
  // ── coco / cocod ────────────────────────────────────────────────────────
  {
    peer: "cocod (NUT-24 X-Cashu request, HTTP POST + P2PK lock)",
    source: "copied: coco packages/cocod/src/routes.test.ts:18",
    encoded:
      "CREQB1QYQQ2UN9WYKNZQSQPQQQQQQQQQQQQ9GRQQQSQPQQQYQQ2QQCDP68GURN8GHJ7MTFDE6ZUETCV9KHQMR99E3K7MGXQQX8GETNWSS8QCTED4JKUAQ8QQ0QZQQPQYPQQ9MGW368QUE69UHK27RPD4CXCEFWVDHK6TMSV9USSQZFQYQQZQQZQPPRQVNP89SKXCE3V56RSCEJX4JK2ETZ8YERSWTZX5CRXVTRVV6NWERP89NX2DEJVCEKVEFJ8QMRZEPJXC6XYERRXQMNGV3S893RZVPHVFSNYU24ZDV",
    amount: 21,
    unit: "sat",
    mints: ["https://mint.example.com"],
    transports: ["post"],
    target: "https://example.com/pay",
    locked: true,
  },
];

describe("payment requests the peers emit", () => {
  it.each(REQUESTS)("$peer", (fixture) => {
    const info = decodePaymentRequestInfo(fixture.encoded);
    expect(info, fixture.source).not.toBeNull();
    expect({
      amount: info!.amount,
      unit: info!.unit,
      mints: info!.mints,
      transports: (info!.transports ?? []).map((transport) => transport.type),
      locked: !!info!.lockP2pkPubkey,
      supportedMethods: info!.supportedMethods,
    }).toEqual({
      amount: fixture.amount,
      unit: fixture.unit,
      mints: fixture.mints,
      transports: fixture.transports,
      locked: fixture.locked ?? false,
      supportedMethods: fixture.supportedMethods,
    });
    // No peer's Nostr request is one Sovran refuses for its `n` tag when it
    // is scanned: each either declares NIP-17 or carries no `n` tag at all.
    // The one exception is CDK's own test vector, whose npub is a made-up
    // string that fails its bech32 checksum: nobody can be sent to it.
    if (fixture.transports.includes("nostr")) {
      const madeUp = fixture.target?.startsWith("npub1qqqq") ?? false;
      expect(nip17Transport(info!) === null, fixture.source).toBe(madeUp);
    }
    if (fixture.target) {
      expect(info!.transports?.[0]?.target).toBe(fixture.target);
    }
    if (fixture.sameProfileAs) {
      expect(nip19.decode(info!.transports![0].target)).toEqual(
        nip19.decode(fixture.sameProfileAs),
      );
    }
  });

  it.each(REQUESTS)("$peer: scanned, pasted or tapped, it is a payment request", (fixture) => {
    const parsed = parsePaymentInput(fixture.encoded, defaultDetectors);
    expect(parsed.options.map((option) => option.kind)).toEqual(["paymentRequest"]);
  });

  // Each peer's own spelling, respelled the ways the others write theirs.
  describe.each(REQUESTS.filter((fixture) => /^creqA/.test(fixture.encoded)))(
    "$peer, respelled",
    (fixture) => {
      const bytes = [...Buffer.from(fixture.encoded.slice(5), "base64")];
      const spellings: [string, string][] = [
        ["unpadded base64url", `creqA${base64Url(bytes)}`],
        [
          "padded base64url",
          `creqA${base64(bytes).replace(/\+/g, "-").replace(/\//g, "_")}`,
        ],
        ["padded standard base64", `creqA${base64(bytes)}`],
        ["unpadded standard base64", `creqA${base64(bytes).replace(/=+$/, "")}`],
        ["upper-case CREQA prefix", `CREQA${base64Url(bytes)}`],
        ["lower-case creqa prefix", `creqa${base64Url(bytes)}`],
      ];
      it.each(spellings)("%s", (_name, spelling) => {
        expect(decodePaymentRequestInfo(spelling)).toEqual(
          decodePaymentRequestInfo(fixture.encoded),
        );
      });
    },
  );

  describe.each(REQUESTS.filter((fixture) => /^CREQB1/.test(fixture.encoded)))(
    "$peer, respelled",
    (fixture) => {
      it("lower case", () => {
        expect(decodePaymentRequestInfo(fixture.encoded.toLowerCase())).toEqual(
          decodePaymentRequestInfo(fixture.encoded),
        );
      });
      it("mixed case is not bech32m and is refused", () => {
        const mixed = `creqb1${fixture.encoded.slice(6)}`;
        expect(decodePaymentRequestInfo(mixed)).toBeNull();
      });
    },
  );
});

// What a payer usually taps on a Numo terminal: the unified URI, with a
// Lightning invoice beside a nostr creqB. Sovran writes the token back to
// the tag, as on main; a tap sends nothing over the request's transport.
describe("Numo's unified tap", () => {
  const parsed = parsePaymentInput(NUMO_UNIFIED_TAP, defaultDetectors);

  it("offers the ecash request and the Lightning invoice", () => {
    expect(parsed.options.map((option) => `${option.kind}:${option.paramKey}`)).toEqual([
      "paymentRequest:creq",
      "lightningInvoice:lightning",
    ]);
  });

  it("reads the creqB as a 2100 sat request whose Nostr transport declares NIP-17", () => {
    const request = parsed.options.find((option) => option.kind === "paymentRequest")!;
    expect(request.value).toBe(NUMO_UNIFIED_CREQB);
    const info = decodePaymentRequestInfo(request.value)!;
    expect(info).toMatchObject({ requestId: "3f9c1a7e", amount: 2100, unit: "sat" });
    expect(info.lockP2pkPubkey).toBeNull();
    expect(
      nip17Transport(info)?.tags?.filter((tag) => tag[0] === "n"),
    ).toEqual([["n", "17"]]);
  });
});

// macadamia writes its Nostr transport without an `n` tag
// (Wallet/RequestView.swift:362) and reads NIP-17 gift wraps
// (Settings/nostr/NostrService.swift:383). A scanned request of its kind
// stays payable over NIP-17, as on main.
describe("macadamia's NIP-17 request", () => {
  it("names no NIP and is still the transport Sovran pays a scan over", () => {
    const info = decodePaymentRequestInfo(MACADAMIA_NOSTR_CREQB)!;
    const transport = nip17Transport(info);
    expect(transport?.type).toBe("nostr");
    expect((transport?.tags ?? []).filter((tag) => tag[0] === "n")).toEqual([]);
  });
});

describe("fields a request may carry that Sovran does not know", () => {
  const known: [string, Cbor][] = [
    ["i", "future-1"],
    ["a", 7],
    ["u", "sat"],
    ["m", ["https://mint.example.com"]],
  ];
  const encode = (...extra: [string, Cbor][]) =>
    `creqA${base64Url(cbor(map(...known, ...extra)))}`;

  it.each([
    ["an unknown text field", ["zz", "later"] as [string, Cbor]],
    ["an unknown nested field", ["zz", map(["x", [1, 2, 3]], ["y", null])] as [string, Cbor]],
    ["an unknown null field", ["zz", null] as [string, Cbor]],
  ])("ignores %s", (_name, extra) => {
    expect(decodePaymentRequestInfo(encode(extra))).toMatchObject({
      requestId: "future-1",
      amount: 7,
      unit: "sat",
      mints: ["https://mint.example.com"],
    });
  });

  it("reads every known field written as null as absent", () => {
    const allNull = `creqA${base64Url(
      cbor(
        map(
          ["i", null],
          ["a", null],
          ["u", null],
          ["s", null],
          ["m", null],
          ["mp", null],
          ["d", null],
          ["t", null],
          ["nut10", null],
        ),
      ),
    )}`;
    expect(decodePaymentRequestInfo(allNull)).toMatchObject({
      amount: undefined,
      unit: "sat",
      mints: [],
      lockP2pkPubkey: null,
    });
  });
});

// A request is untrusted input: whatever type a field arrives as, reading it
// must end in "not a payment request", never in a thrown error. On `main` a
// numeric mint or a numeric `nut10.k` threw out of the decoder.
describe("fields of the wrong type", () => {
  const nostr = (extra: [string, Cbor][] = []) => map(["t", "nostr"], ["a", MINIBITS_TARGET], ...extra);
  const lock = (...fields: [string, Cbor][]) => map(...fields);
  const KEY = `02${"a".repeat(64)}`;
  const encode = (...fields: [string, Cbor][]) =>
    `creqA${base64Url(cbor(map(["u", "sat"], ...fields)))}`;

  it.each<[string, [string, Cbor]]>([
    ["a numeric id", ["i", 7]],
    ["a numeric unit", ["u", 7]],
    ["a numeric mint", ["m", [7]]],
    ["a mint list that is one string", ["m", "https://mint.example.com"]],
    ["a mint that is a list", ["m", [["https://mint.example.com"]]]],
    ["a text `mp`", ["mp", "yes"]],
    ["a text `s`", ["s", "yes"]],
    ["a transport list that is text", ["t", "nostr"]],
    ["a transport that is a number", ["t", [7]]],
    ["a numeric transport type", ["t", [map(["t", 7], ["a", MINIBITS_TARGET])]]],
    ["a numeric transport target", ["t", [map(["t", "nostr"], ["a", 7])]]],
    ["transport tags that are text", ["t", [nostr([["g", "n"]])]]],
    ["a transport tag that is text", ["t", [nostr([["g", ["n"]]])]]],
    ["a transport tag holding a list", ["t", [nostr([["g", [["n", ["17"]]]]])]]],
    ["a numeric `nut10`", ["nut10", 7]],
    ["a numeric `nut10` kind", ["nut10", lock(["k", 7], ["d", KEY])]],
    ["a numeric `nut10` data", ["nut10", lock(["k", "P2PK"], ["d", 7])]],
    ["`nut10` tags that are text", ["nut10", lock(["k", "P2PK"], ["d", KEY], ["t", "x"])]],
    ["a `nut10` tag that is text", ["nut10", lock(["k", "P2PK"], ["d", KEY], ["t", ["x"]])]],
    ["an amount that is a list", ["a", [21]]],
    ["a text amount", ["a", "21"]],
    // The SDK turns these into "not stated" before any typed check of its
    // output could see them, so the request read as one to hand over.
    ["a transport list that is `false`", ["t", false]],
    ["a transport list that is zero", ["t", 0]],
    ["a `nut10` that is zero", ["nut10", 0]],
    ["a `nut10` that is `false`", ["nut10", false]],
    ["a mint list that is `false`", ["m", false]],
    ["an id that is `false`", ["i", false]],
    ["a transport with no type", ["t", [map(["a", MINIBITS_TARGET])]]],
    ["a `nut10` with no kind", ["nut10", map(["d", `02${"a".repeat(64)}`])]],
    ["a numeric description", ["d", 7]],
  ])("is not a payment request with %s", (_name, field) => {
    const encoded = encode(field);
    expect(() => decodePaymentRequestInfo(encoded)).not.toThrow();
    expect(decodePaymentRequestInfo(encoded)).toBeNull();
    expect(() => parsePaymentInput(encoded, defaultDetectors)).not.toThrow();
    expect(defaultDetectors.isPaymentRequest(encoded)).toBe(false);
  });

  // An amount too large to hold exactly is never rounded into one: it reads
  // as not stated, and the payer is asked for the amount (as on `main`).
  it.each([
    ["2^53", 2n ** 53n],
    ["the largest 64-bit value", 2n ** 64n - 1n],
  ])("reads an amount of %s as not stated, without throwing", (_name, amount) => {
    const encoded = encode(["a", amount], ["t", [nostr()]]);
    expect(decodePaymentRequestInfo(encoded)).toMatchObject({ amount: undefined, unit: "sat" });
  });

  // A transport is usable only with a target of the form its type needs: an
  // http(s) URL for POST, a real key for Nostr. One without is passed over,
  // never selected with an empty address. The same in both encodings.
  describe("a transport without a usable target", () => {
    const POST_URL = "https://pay.example.com/tokens";
    const creqA = (...transports: Cbor[]) => encode(["a", 21], ["t", transports]);
    const sub = (tag: number, value: number[]) => [tag, value.length >> 8, value.length & 0xff, ...value];
    const bytesOf = (value: string) => [...new TextEncoder().encode(value)];
    /** NUT-26: unit sat, then one 0x07 transport per entry (kind, target?). */
    const creqB = (...transports: { kind: 0 | 1; target?: number[] }[]) =>
      bech32m.encode(
        "creqb",
        bech32m.toWords(
          Uint8Array.from([
            ...sub(0x03, [0x00]),
            ...transports.flatMap(({ kind, target }) =>
              sub(0x07, [...sub(0x01, [kind]), ...(target ? sub(0x02, target) : [])]),
            ),
          ]),
        ),
        false,
      );
    const KEY = [...Buffer.from(nip19.decode(MINIBITS_TARGET).data.pubkey as string, "hex")];
    const delivered = (encoded: string) => {
      const info = decodePaymentRequestInfo(encoded);
      expect(info, encoded).not.toBeNull();
      return paymentRequestDelivery(info!);
    };

    const OFF_CURVE = Array.from({ length: 32 }, () => 0xcd);

    it.each([
      ["creqA, POST with no target", creqA(map(["t", "post"]))],
      ["creqA, POST with an empty target", creqA(map(["t", "post"], ["a", ""]))],
      ["creqA, POST to something that is no URL", creqA(map(["t", "post"], ["a", "pay.example.com"]))],
      ["creqA, POST to a non-http URL", creqA(map(["t", "post"], ["a", "ftp://pay.example.com/x"]))],
      ["creqA, Nostr with no target", creqA(map(["t", "nostr"]))],
      ["creqB, POST to something that is no URL", creqB({ kind: 1, target: bytesOf("pay.example.com") })],
      ["creqB, POST to a non-http URL", creqB({ kind: 1, target: bytesOf("ftp://pay.example.com/x") })],
      ["creqA, POST over plain http", creqA(map(["t", "post"], ["a", "http://pay.example.com/x"]))],
      ["creqA, POST over plain http to a private address", creqA(map(["t", "post"], ["a", "http://192.168.1.2/x"]))],
      ["creqB, POST over plain http", creqB({ kind: 1, target: bytesOf("HTTP://pay.example.com/x") })],
      ["creqB, Nostr with 32 bytes that are no key", creqB({ kind: 0, target: OFF_CURVE })],
    ])("%s: cannot be paid, and is not read as a hand-over", (_name, encoded) => {
      expect(delivered(encoded).via).toBe("none");
    });

    // NUT-26 has no way to write a field of the wrong type; what it can do is
    // leave a transport's target out or cut its key short, and the SDK
    // refuses the whole request for either.
    it.each([
      ["POST with no target", creqB({ kind: 1 })],
      ["Nostr with no target", creqB({ kind: 0 })],
      ["Nostr with a one-byte key", creqB({ kind: 0, target: [0xab] })],
      ["no target, then a usable transport", creqB({ kind: 1 }, { kind: 0, target: KEY })],
    ])("creqB, %s: not a payment request", (_name, encoded) => {
      expect(() => decodePaymentRequestInfo(encoded)).not.toThrow();
      expect(decodePaymentRequestInfo(encoded)).toBeNull();
    });

    it.each([
      ["creqA", creqA(map(["t", "post"], ["a", ""]), map(["t", "nostr"], ["a", MINIBITS_TARGET]))],
      ["creqB", creqB({ kind: 1, target: bytesOf("pay.example.com") }, { kind: 0, target: KEY })],
      ["creqA over plain http", creqA(map(["t", "post"], ["a", "http://pay.example.com/x"]), map(["t", "nostr"], ["a", MINIBITS_TARGET]))],
    ])("%s: a POST without a usable target is passed over for the Nostr transport after it", (_name, encoded) => {
      expect(delivered(encoded).via).toBe("nostr");
    });

    it.each([
      ["creqA", creqA(map(["t", "nostr"]), map(["t", "post"], ["a", POST_URL]))],
      ["creqB", creqB({ kind: 0, target: OFF_CURVE }, { kind: 1, target: bytesOf(POST_URL) })],
      ["creqA with an upper-case scheme", creqA(map(["t", "post"], ["a", "HTTPS://pay.example.com/tokens"]))],
    ])("%s: a usable POST is still where it goes", (_name, encoded) => {
      expect(delivered(encoded)).toEqual({ via: "post", host: "pay.example.com" });
    });

    it("an empty transport list is still a hand-over", () => {
      expect(delivered(encode(["a", 21], ["t", []])).via).toBe("handOver");
      expect(delivered(encode(["a", 21])).via).toBe("handOver");
    });
  });

  it("still reads the same request with every field of its own type", () => {
    const encoded = encode(
      ["i", "ok"],
      ["a", 21],
      ["m", ["https://mint.example.com"]],
      ["mp", true],
      ["s", true],
      ["d", "coffee"],
      ["t", [nostr([["g", [["n", "17"]]]])]],
      ["nut10", lock(["k", "P2PK"], ["d", KEY], ["t", [["sigflag", "SIG_INPUTS"]]])],
    );
    expect(decodePaymentRequestInfo(encoded)).toMatchObject({
      requestId: "ok",
      amount: 21,
      mints: ["https://mint.example.com"],
      mintsPreferred: true,
      lockP2pkPubkey: KEY,
      transports: [{ type: "nostr", target: MINIBITS_TARGET, tags: [["n", "17"]] }],
    });
  });
});

// ── Tokens ─────────────────────────────────────────────────────────────────

/** cashu.me's `getEncodedTokenBinary` output for the NUT-00 V4 example token. */
const CRAWB_HEX =
  "6372617742a4616d7768747470733a2f2f383333332e73706163653a33333338617563736174617481a2616948009a1f293253e41e617082a361610261737840343037393135626332313262653631613737653365366432616562346337323739383062646135316364303661366166633239653238363137363861373833376163582102bc9097997d81afb2cc7346b5e4345a9346bd2a506eb7958598a72f0cf85163eaa3616108617378406665313531303933313465363164373735366230663865653066323361363234616361613366346530343266363134333363373238633730353762393331626561635821029e8e5050b890a7d6c0968db16bc1d5d5fa040ea1de284f6ec69d61299f67105961646a5468616e6b20796f752e";

const TOKENS: {
  format: string;
  source: string;
  token: string | null;
  amount: number;
  mint: string;
  memo?: string;
}[] = [
  {
    format: "cashuA, one mint, padded",
    source: "copied: cdk crates/cashu/src/nuts/nut00/token.rs:641",
    token:
      "cashuAeyJ0b2tlbiI6W3sibWludCI6Imh0dHBzOi8vODMzMy5zcGFjZTozMzM4IiwicHJvb2ZzIjpbeyJhbW91bnQiOjIsImlkIjoiMDA5YTFmMjkzMjUzZTQxZSIsInNlY3JldCI6IjQwNzkxNWJjMjEyYmU2MWE3N2UzZTZkMmFlYjRjNzI3OTgwYmRhNTFjZDA2YTZhZmMyOWUyODYxNzY4YTc4MzciLCJDIjoiMDJiYzkwOTc5OTdkODFhZmIyY2M3MzQ2YjVlNDM0NWE5MzQ2YmQyYTUwNmViNzk1ODU5OGE3MmYwY2Y4NTE2M2VhIn0seyJhbW91bnQiOjgsImlkIjoiMDA5YTFmMjkzMjUzZTQxZSIsInNlY3JldCI6ImZlMTUxMDkzMTRlNjFkNzc1NmIwZjhlZTBmMjNhNjI0YWNhYTNmNGUwNDJmNjE0MzNjNzI4YzcwNTdiOTMxYmUiLCJDIjoiMDI5ZThlNTA1MGI4OTBhN2Q2YzA5NjhkYjE2YmMxZDVkNWZhMDQwZWExZGUyODRmNmVjNjlkNjEyOTlmNjcxMDU5In1dfV0sInVuaXQiOiJzYXQiLCJtZW1vIjoiVGhhbmsgeW91IHZlcnkgbXVjaC4ifQ==",
    amount: 10,
    mint: "https://8333.space:3338",
    memo: "Thank you very much.",
  },
  {
    format: "cashuA, one mint, unpadded",
    source: "copied: cdk crates/cashu/src/nuts/nut00/token.rs:645",
    token:
      "cashuAeyJ0b2tlbiI6W3sibWludCI6Imh0dHBzOi8vODMzMy5zcGFjZTozMzM4IiwicHJvb2ZzIjpbeyJhbW91bnQiOjIsImlkIjoiMDA5YTFmMjkzMjUzZTQxZSIsInNlY3JldCI6IjQwNzkxNWJjMjEyYmU2MWE3N2UzZTZkMmFlYjRjNzI3OTgwYmRhNTFjZDA2YTZhZmMyOWUyODYxNzY4YTc4MzciLCJDIjoiMDJiYzkwOTc5OTdkODFhZmIyY2M3MzQ2YjVlNDM0NWE5MzQ2YmQyYTUwNmViNzk1ODU5OGE3MmYwY2Y4NTE2M2VhIn0seyJhbW91bnQiOjgsImlkIjoiMDA5YTFmMjkzMjUzZTQxZSIsInNlY3JldCI6ImZlMTUxMDkzMTRlNjFkNzc1NmIwZjhlZTBmMjNhNjI0YWNhYTNmNGUwNDJmNjE0MzNjNzI4YzcwNTdiOTMxYmUiLCJDIjoiMDI5ZThlNTA1MGI4OTBhN2Q2YzA5NjhkYjE2YmMxZDVkNWZhMDQwZWExZGUyODRmNmVjNjlkNjEyOTlmNjcxMDU5In1dfV0sInVuaXQiOiJzYXQiLCJtZW1vIjoiVGhhbmsgeW91IHZlcnkgbXVjaC4ifQ",
    amount: 10,
    mint: "https://8333.space:3338",
    memo: "Thank you very much.",
  },
  {
    format: "cashuB",
    source: "copied: cdk crates/cashu/src/nuts/nut00/token.rs:654",
    token:
      "cashuBpGF0gaJhaUgArSaMTR9YJmFwgaNhYQFhc3hAOWE2ZGJiODQ3YmQyMzJiYTc2ZGIwZGYxOTcyMTZiMjlkM2I4Y2MxNDU1M2NkMjc4MjdmYzFjYzk0MmZlZGI0ZWFjWCEDhhhUP_trhpXfStS6vN6So0qWvc2X3O4NfM-Y1HISZ5JhZGlUaGFuayB5b3VhbXVodHRwOi8vbG9jYWxob3N0OjMzMzhhdWNzYXQ=",
    amount: 1,
    mint: "http://localhost:3338",
    memo: "Thank you",
  },
  {
    format: "crawB (binary, as cashu.me writes it to an NFC tag)",
    source:
      "encoder: cashu-ts v4.9.0 getEncodedTokenBinary, as called at cashu.me src/components/DisplayTokenComponent.vue:595-600, on the NUT-00 V4 example token",
    token: ecashTokenTextFromBinary(Buffer.from(CRAWB_HEX, "hex")),
    amount: 10,
    mint: "https://8333.space:3338",
    memo: "Thank you.",
  },
];

describe("tokens the peers emit", () => {
  it.each(TOKENS)("$format", ({ token, amount, mint, memo, source }) => {
    expect(token, source).not.toBeNull();
    expect(decodeEcashTokenMetadata(token!)).toMatchObject({
      amount,
      mint,
      unit: "sat",
      ...(memo ? { memo } : {}),
    });
    expect(
      parsePaymentInput(token!, defaultDetectors).options.map((option) => option.kind),
    ).toEqual(["ecashToken"]);
  });

  it("takes only crawB for a binary token", () => {
    const bytes = Buffer.from(CRAWB_HEX, "hex");
    expect(ecashTokenTextFromBinary(bytes)).toMatch(/^cashuB/);
    expect(ecashTokenTextFromBinary(Buffer.from("crawA"))).toBeNull();
    expect(ecashTokenTextFromBinary(Buffer.from("crawB"))).toBeNull();
    expect(ecashTokenTextFromBinary(Buffer.from("cashuBabc"))).toBeNull();
  });
});
