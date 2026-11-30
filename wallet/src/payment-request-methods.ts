// rc.4 rejects sm and nutroot. Split out payment methods for Sovran to enforce
// and keep the entire NUT-10 alternative for its pre-v3 payer. Unreadable
// constraints stay with the original request so the SDK still refuses them.

import { bech32m } from "@scure/base";

import {
  base64UrlDecode,
  base64UrlEncode,
  cborHeader,
  cborItemEnd,
  encodeCborHeader,
} from "./payment-request-canonical";
import type { PaymentRequestSupportedMethod } from "./types";

interface SplitRequest {
  /** The SDK copy retains the entire NUT-10 condition. */
  request: string;
  methods?: PaymentRequestSupportedMethod[];
  preV3Alternative?: true;
}

class Unreadable extends Error {}

/** Refuse explicitly even if canonicalizing the input would make the SDK accept it. */
class Declined extends Error {}

const utf8 = new TextDecoder("utf-8", { fatal: true });

function uint(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Unreadable("fee");
  return value;
}

// ── creqA: CBOR ────────────────────────────────────────────────────────────

function cborText(bytes: Uint8Array, at: number): { text: string; end: number } {
  const { major, arg, size } = cborHeader(bytes, at);
  const end = at + size + arg;
  if (major !== 3 || end > bytes.length) throw new Unreadable("text");
  return { text: utf8.decode(bytes.subarray(at + size, end)), end };
}

/** CBOR null or undefined: how some encoders write a field they leave out. */
function isCborNothing(bytes: Uint8Array, at: number): boolean {
  return bytes[at] === 0xf6 || bytes[at] === 0xf7;
}

/** Read mn/mf before canonicalization so a null entry cannot hide a duplicate. */
function cborMethods(
  bytes: Uint8Array,
  at: number,
): PaymentRequestSupportedMethod[] {
  const list = cborHeader(bytes, at);
  if (list.major !== 4) throw new Unreadable("sm is not an array");
  const methods: PaymentRequestSupportedMethod[] = [];
  let next = at + list.size;
  for (let i = 0; i < list.arg; i++) {
    const entry = cborHeader(bytes, next);
    if (entry.major !== 5) throw new Unreadable("method is not a map");
    next += entry.size;
    let method: string | undefined;
    let fee: number | undefined;
    const stated = new Set<string>();
    for (let k = 0; k < entry.arg; k++) {
      const key = cborText(bytes, next);
      if (key.text !== "mn" && key.text !== "mf") {
        next = cborItemEnd(bytes, key.end);
        continue;
      }
      if (stated.has(key.text)) throw new Unreadable(`${key.text} twice`);
      stated.add(key.text);
      if (isCborNothing(bytes, key.end)) {
        next = key.end + 1;
      } else if (key.text === "mn") {
        const name = cborText(bytes, key.end);
        method = name.text;
        next = name.end;
      } else {
        const value = cborHeader(bytes, key.end);
        if (value.major !== 0) throw new Unreadable("fee is not a uint");
        fee = uint(value.arg);
        next = key.end + value.size;
      }
    }
    if (!method) throw new Unreadable("method without a name");
    methods.push({ method, fee: fee ?? 0 });
  }
  return methods;
}

function splitCreqA(value: string): SplitRequest | null {
  const bytes = base64UrlDecode(value.slice(5));
  if (!bytes) return null;
  const top = cborHeader(bytes, 0);
  if (top.major !== 5) return null;
  const kept: number[] = [];
  let keptEntries = 0;
  let methods: PaymentRequestSupportedMethod[] | null = null;
  const stated = new Set<string>();
  let nutroot = false;
  let next = top.size;
  for (let i = 0; i < top.arg; i++) {
    const valueAt = cborItemEnd(bytes, next);
    const end = cborItemEnd(bytes, valueAt);
    const key = cborHeader(bytes, next);
    const name = key.major === 3 ? cborText(bytes, next).text : null;
    if (name !== null) {
      if (stated.has(name)) throw new Declined(`${name} twice`);
      stated.add(name);
    }
    if (name === "sm") {
      if (isCborNothing(bytes, valueAt)) throw new Declined("null sm");
      methods = cborMethods(bytes, valueAt);
    } else if (name === "nutroot" && !isCborNothing(bytes, valueAt)) {
      nutroot = true;
    } else {
      kept.push(...bytes.subarray(next, end));
      keptEntries++;
    }
    next = end;
  }
  if (nutroot && !stated.has("nut10")) throw new Declined("nutroot only");
  if (next !== bytes.length || (!methods && !nutroot)) return null;
  return {
    request: `${value.slice(0, 5)}${base64UrlEncode(
      Uint8Array.from([...encodeCborHeader(5, keptEntries), ...kept]),
    )}`,
    methods: methods ?? undefined,
    ...(nutroot && { preV3Alternative: true }),
  };
}

// ── creqB: bech32m TLV ─────────────────────────────────────────────────────

const HRP = "creqb";
const TAG_SUPPORTED_METHOD = 0x0a;

// Validate case, checksum and padding before adapting the request.
function creqBBytes(value: string): Uint8Array | null {
  if (!/^creqb1/i.test(value)) return null;
  const { prefix, words } = bech32m.decode(value as `${string}1${string}`, false);
  return prefix === HRP ? bech32m.fromWords(words) : null;
}

function creqBEncode(bytes: number[]): string {
  return bech32m.encode(HRP, bech32m.toWords(Uint8Array.from(bytes)), false);
}

/** NUT-26 TLV: a 1-byte tag, a 2-byte big-endian length, then the value. */
function* tlv(bytes: Uint8Array): Generator<{ tag: number; from: number; to: number; at: number }> {
  let at = 0;
  while (at < bytes.length) {
    if (at + 3 > bytes.length) throw new Unreadable("tlv header");
    const from = at + 3;
    const to = from + ((bytes[at + 1] << 8) | bytes[at + 2]);
    if (to > bytes.length) throw new Unreadable("tlv length");
    yield { tag: bytes[at], from, to, at };
    at = to;
  }
}

/**
 * Sub-TLV `0x01` method name, `0x02` fee as a big-endian u64. Either one
 * repeated makes the entry unreadable.
 */
function tlvMethod(bytes: Uint8Array): PaymentRequestSupportedMethod {
  let method: string | undefined;
  let fee: number | undefined;
  for (const field of tlv(bytes)) {
    const value = bytes.subarray(field.from, field.to);
    if (field.tag === 0x01) {
      if (method !== undefined) throw new Unreadable("name twice");
      method = utf8.decode(value);
    }
    if (field.tag === 0x02) {
      if (fee !== undefined) throw new Unreadable("fee twice");
      if (value.length !== 8) throw new Unreadable("fee width");
      fee = uint(value.reduce((sum, byte) => sum * 256 + byte, 0));
    }
  }
  if (!method) throw new Unreadable("method without a name");
  return { method, fee: fee ?? 0 };
}

function splitCreqB(value: string): SplitRequest | null {
  const bytes = creqBBytes(value);
  if (!bytes) return null;
  const kept: number[] = [];
  const methods: PaymentRequestSupportedMethod[] = [];
  let nutroot = false;
  let nut10 = false;
  for (const field of tlv(bytes)) {
    if (field.tag === TAG_SUPPORTED_METHOD) {
      methods.push(tlvMethod(bytes.subarray(field.from, field.to)));
    } else if (field.tag === 0x0b) {
      if (nutroot) throw new Declined("nutroot twice");
      nutroot = true;
    } else {
      if (field.tag === 0x08) nut10 = true;
      kept.push(...bytes.subarray(field.at, field.to));
    }
  }
  if (nutroot && !nut10) throw new Declined("nutroot only");
  if (!methods.length && !nutroot) return null;
  const request = creqBEncode(kept);
  // bech32m is all one case; keep the case the request came in.
  return {
    request: value === value.toUpperCase() ? request.toUpperCase() : request,
    methods: methods.length ? methods : undefined,
    ...(nutroot && { preV3Alternative: true }),
  };
}

/**
 * Reads the constraints from the original bytes, before canonicalization can
 * remove null fields. A dual request keeps its NUT-10 field for validation.
 * On unreadable input the caller leaves the bytes to the strict SDK decoder.
 */
export function splitPaymentRequestConstraints(
  value: string,
): SplitRequest | "declined" | null {
  try {
    if (/^creqa/i.test(value)) return splitCreqA(value);
    if (/^creqb1/i.test(value)) return splitCreqB(value);
    return null;
  } catch (error) {
    if (error instanceof Declined) return "declined";
    // Unreadable CBOR, TLV or text: leave the request for the SDK to refuse.
    return null;
  }
}
