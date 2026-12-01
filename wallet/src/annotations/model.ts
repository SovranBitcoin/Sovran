// ---------------------------------------------------------------------------
// Transaction annotations — flat model (framework-agnostic)
// ---------------------------------------------------------------------------
//
// coco's history `metadata` is `Record<string, string>`, read-only, and only
// auto-populated for receive operations. Wallets still need to attach
// per-transaction side-data that coco never stores: who the counterparty was,
// how/what was scanned, whether a token was P2PK-locked, how an invoice was
// distributed, where the payment happened, and which swap group a leg belongs
// to.
//
// colada owns that side-data as "annotations". They persist as a flat
// `Record<string, string>` — deliberately the same shape as coco's `metadata`
// so an annotation merges straight into an entry's metadata at read time and
// could be upstreamed into coco verbatim if coco ever exposes a write API.
// Callers never touch the flat keys: they write/read the rich
// `TransactionAnnotation` shape and `encode`/`decode` bridge the two.

/** The flat, persisted/merged form. coco-metadata-compatible. */
export type AnnotationRecord = Record<string, string>;

// Literal sets double as the decode allowlist, so a new member is accepted on
// read as soon as it is added here.
const COUNTERPARTY_DIRECTIONS = ["sender", "recipient"] as const;
const SCAN_METHODS = ["qr", "nfc", "paste", "deeplink", "ble"] as const;
const LOCK_DIRECTIONS = ["incoming", "outgoing"] as const;
const LOCK_SIG_FLAGS = ["SIG_INPUTS", "SIG_ALL"] as const;
const DISTRIBUTION_SOURCES = ["copy", "share", "airdrop", "displayed"] as const;
const SWAP_ROLES = ["mint", "melt"] as const;

export type CounterpartyDirection = (typeof COUNTERPARTY_DIRECTIONS)[number];
export type ScanMethod = (typeof SCAN_METHODS)[number];
export type LockDirection = (typeof LOCK_DIRECTIONS)[number];
export type LockSigFlag = (typeof LOCK_SIG_FLAGS)[number];
export type DistributionSource = (typeof DISTRIBUTION_SOURCES)[number];
export type SwapRole = (typeof SWAP_ROLES)[number];

/** Which half of an AI request a movement is: the token handed to the node, or
 *  the unused remainder it gave back. */
const AI_PAYMENT_ROLES = ["payment", "change"] as const;
export type AiPaymentRole = (typeof AI_PAYMENT_ROLES)[number];
/** Which side of a NUT-18 payment request this transaction was. */
export type PaymentRequestRole = "payer" | "payee";
/** How the token travelled (`http` = POST transport on the send side; coco's
 *  receive ingest reports `inband`/`post`). Distinct name from types.ts's
 *  `PaymentRequestTransport` (the decoded `{type, target}` transport entry). */
export type PaymentRequestAnnotationTransport =
  "nostr" | "http" | "inband" | "post";
/** Who produced a persisted onchain-melt outpoint: the mint's quote row, or
 *  our own mempool.space destination-address match (best-effort). */
export type OnchainOutpointSource = "mint" | "heuristic";
/** How a post payment travelled: `nip57` = a signed kind-9734 zap request
 *  rode the LNURL callback (the recipient's server publishes the 9735
 *  receipt); `plain` = the target didn't advertise `allowsNostr`, so it was
 *  paid as a normal lightning send but is still recorded as a post payment. */
export type ZapReceiptKind = "nip57" | "plain";

/** The rich, decoded form callers read and write. Every field is optional. */
export interface TransactionAnnotation {
  counterparty?: {
    pubkey?: string;
    displayName?: string;
    avatarUrl?: string;
    nip05?: string;
    direction?: CounterpartyDirection;
  };
  scan?: {
    method?: ScanMethod;
    raw?: string;
    container?: string;
    optionKinds?: string[];
    inputType?: string;
  };
  lock?: {
    type?: "p2pk";
    /** The key the token's `data` field named — the primary lock target. */
    pubkey?: string;
    direction?: LockDirection;
    /** Every key on the main path, when the lock named more than one. */
    pubkeys?: string[];
    /** `n_sigs`; absent means the NUT-11 default of one. */
    requiredSignatures?: number;
    /** Unix SECONDS, the unit NUT-11 writes — converted at the UI edge only. */
    locktime?: number;
    /**
     * Keys that may spend after `locktime`. An ABSENT list is not an empty
     * one: absent means the token carried no `refund` tag, so after the
     * locktime anyone holding it can spend. Never collapse the two.
     */
    refundKeys?: string[];
    /** `n_sigs_refund`; absent means one. */
    refundRequiredSignatures?: number;
    sigFlag?: LockSigFlag;
  };
  distribution?: {
    source?: DistributionSource;
  };
  location?: {
    lat: number;
    lng: number;
  };
  swap?: {
    groupId?: string;
    role?: SwapRole;
    chainId?: string;
    hopIndex?: number;
  };
  /**
   * An AI request paid per call, which is a send and a receive that mean one
   * thing. The node is handed a token worth its admission gate and returns
   * whatever it did not use, so history otherwise shows two unexplained
   * movements minutes or milliseconds apart. `groupId` pairs them the way
   * `swap.groupId` pairs a swap's legs.
   *
   * `sessionId` and `messageId` tie the payment to the exchange it bought, so
   * a cost can be traced to the answer it produced and back — the same
   * relationship a zap has to the post it was sent for.
   */
  ai?: {
    groupId?: string;
    role?: AiPaymentRole;
    sessionId?: string;
    /** The assistant message this paid for. */
    messageId?: string;
    model?: string;
  };
  /**
   * Per-request Cashu-payment-request advertise conditions for a single-use
   * "Fixed Amount → as Ecash" request (keyed by `op:<operationId>`). Lets one
   * request carry its own P2PK-lock / advertised-mint choices, seeded from the
   * global `mintStore` default, without mutating that global. `excludedMints`
   * is the explicit exclusion list (empty array = advertise all).
   */
  creqCustomization?: {
    p2pkLock?: boolean;
    excludedMints?: string[];
  };
  /**
   * Marks a send/receive as having been settled via a NUT-18 Cashu payment
   * request, so the history detail can say "payment request" instead of
   * presenting it as plain bearer ecash. `role` is which side we were
   * (`payer` = we paid someone's creq, `payee` = a payment arrived on our
   * creq); `requestId` is the short NUT-18 `i` field for cross-referencing;
   * `transport` is how the token travelled. The creq string itself is
   * deliberately NOT persisted here (it's large and reconstructible facts
   * only belong in coco).
   */
  paymentRequest?: {
    role?: PaymentRequestRole;
    requestId?: string;
    transport?: PaymentRequestAnnotationTransport;
  };
  /**
   * Onchain melt (NUT-30 send) settlement facts, persisted so the detail
   * screen keeps its explorer link and fee line after the mint stops serving
   * the quote row (coco's MeltHistoryEntry never carries the outpoint).
   * `outpoint` is the spec `txid:vout`; `feeReserveSats` is the SELECTED
   * option's maximum fee; `effectiveFeeSats` is the actual settled cost when
   * coco reports one.
   *
   * `settledOffchain` persists the off-chain (internal) settlement verdict so
   * reopening a completed send never re-derives it from live polling. A
   * mint-provided `outpoint` always outranks it: readers must derive
   * `settledInternally = settledOffchain && !outpoint`, and a `heuristic`
   * `outpointSource` must be overwritten whenever the mint reports the real
   * outpoint. `address`/`amountSats` are the melt destination facts needed to
   * find the tx ourselves when the mint withholds the outpoint.
   */
  onchainMelt?: {
    outpoint?: string;
    outpointSource?: OnchainOutpointSource;
    feeIndex?: number;
    feeReserveSats?: number;
    effectiveFeeSats?: number;
    settledOffchain?: boolean;
    address?: string;
    amountSats?: number;
    /** The tx was boosted via the mempool.space Accelerator. */
    accelerated?: boolean;
  };
  /**
   * Marks a melt as a payment for a nostr post (a "zap"), so the history
   * detail can render the zapped post and link back to its thread. Only
   * small reconstructible facts are persisted — the post `eventId` plus a
   * short display snapshot (author, ~120-char content preview, the preset
   * emoji and comment). The raw nostr event is deliberately NOT stored.
   */
  zap?: {
    /** Zapped post's nostr event id (hex). */
    eventId?: string;
    /** Zapped post's kind (the 9734 `k` tag). */
    eventKind?: number;
    /** Post author's nostr pubkey (hex). */
    authorPubkey?: string;
    authorName?: string;
    authorAvatarUrl?: string;
    /** First ~120 chars of the post content, newlines collapsed. */
    contentPreview?: string;
    /** Preset emoji chosen in the zap menu. */
    emoji?: string;
    /** Zap comment (9734 content / canned preset message). */
    comment?: string;
    receiptKind?: ZapReceiptKind;
  };
}

/** How one field is written to its flat key, and read back. Absent is `undefined`. */
interface Codec {
  encode(value: unknown): string | undefined;
  decode(raw: string | undefined): unknown;
  /** Whether the raw value counts as the group being there; by default, when it decodes. */
  present?(raw: string | undefined): boolean;
}

const text: Codec = {
  encode: (value) =>
    typeof value === "string" && value.length > 0 ? value : undefined,
  decode: (raw) => raw || undefined,
};

/** A persisted value outside its literal set decodes as absent. */
const oneOf = (allowed: readonly string[]): Codec => ({
  encode: text.encode,
  decode: (raw) => allowed.find((candidate) => candidate === raw),
});

/** Numbers persist as strings. */
const numeric: Codec = {
  encode: (value) =>
    typeof value === "number" && Number.isFinite(value)
      ? String(value)
      : undefined,
  decode: (raw) => {
    if (raw == null || raw === "") return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  },
};

/** A list of strings, written even when empty. */
const listOrEmpty: Codec = {
  encode: (value) => (value ? JSON.stringify(value) : undefined),
  decode: (raw) => {
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed) && parsed.every((v) => typeof v === "string")) {
        return parsed;
      }
    } catch {
      // malformed persisted value → treat as absent
    }
    return undefined;
  },
};

const list: Codec = {
  encode: (value) =>
    (value as { length?: number } | undefined)?.length
      ? JSON.stringify(value)
      : undefined,
  decode: listOrEmpty.decode,
};

/** A verdict that only ever flips one way: absence means unknown, so only `true` is written. */
const flag: Codec = {
  encode: (value) => (value === true ? "1" : undefined),
  decode: (raw) => (raw === "1" ? true : undefined),
};

/** Written when false too, so a stored `false` overrides a default. */
const bool: Codec = {
  encode: (value) =>
    typeof value === "boolean" ? (value ? "1" : "0") : undefined,
  decode: (raw) => (raw == null ? undefined : raw === "1"),
};

type Fields<T> = {
  [F in keyof Required<T>]: readonly [key: string, codec: Codec];
};

/** Every field's flat key and codec. The keys are what is stored: never rename one. */
const GROUPS: {
  [G in keyof Required<TransactionAnnotation>]: Fields<
    NonNullable<TransactionAnnotation[G]>
  >;
} = {
  counterparty: {
    pubkey: ["counterpartyPubkey", text],
    displayName: ["counterpartyDisplayName", text],
    avatarUrl: ["counterpartyAvatarUrl", text],
    nip05: ["counterpartyNip05", text],
    direction: ["counterpartyDirection", oneOf(COUNTERPARTY_DIRECTIONS)],
  },
  scan: {
    method: ["scanMethod", oneOf(SCAN_METHODS)],
    raw: ["scanRaw", text],
    container: ["scanContainer", text],
    optionKinds: ["scanOptionKinds", list],
    inputType: ["scanInputType", text],
  },
  lock: {
    // Any recorded type is a lock, though only "p2pk" is one this build knows.
    type: ["lockType", { ...oneOf(["p2pk"]), present: (raw) => !!raw }],
    pubkey: ["lockPubkey", text],
    direction: ["lockDirection", oneOf(LOCK_DIRECTIONS)],
    pubkeys: ["lockPubkeys", list],
    // Written even when empty: "no refund tag" and "an empty refund tag"
    // mean different things to whoever holds the token.
    refundKeys: ["lockRefundKeys", listOrEmpty],
    requiredSignatures: ["lockRequiredSigs", numeric],
    locktime: ["lockLocktime", numeric],
    refundRequiredSignatures: ["lockRefundRequiredSigs", numeric],
    sigFlag: ["lockSigFlag", oneOf(LOCK_SIG_FLAGS)],
  },
  distribution: {
    source: ["distributionSource", oneOf(DISTRIBUTION_SOURCES)],
  },
  location: {
    lat: ["geoLat", numeric],
    lng: ["geoLng", numeric],
  },
  ai: {
    groupId: ["aiGroupId", text],
    role: ["aiRole", oneOf(AI_PAYMENT_ROLES)],
    sessionId: ["aiSessionId", text],
    messageId: ["aiMessageId", text],
    model: ["aiModel", text],
  },
  swap: {
    groupId: ["swapGroupId", text],
    role: ["swapRole", oneOf(SWAP_ROLES)],
    chainId: ["swapChainId", text],
    hopIndex: ["swapHopIndex", numeric],
  },
  creqCustomization: {
    p2pkLock: ["creqP2pkLock", bool],
    excludedMints: ["creqExcludedMints", listOrEmpty],
  },
  paymentRequest: {
    role: ["paymentRequestRole", oneOf(["payer", "payee"])],
    requestId: ["paymentRequestId", text],
    transport: [
      "paymentRequestTransport",
      oneOf(["nostr", "http", "inband", "post"]),
    ],
  },
  onchainMelt: {
    outpoint: ["onchainOutpoint", text],
    outpointSource: ["onchainOutpointSource", oneOf(["mint", "heuristic"])],
    feeIndex: ["onchainFeeIndex", numeric],
    feeReserveSats: ["onchainFeeReserveSats", numeric],
    effectiveFeeSats: ["onchainEffectiveFeeSats", numeric],
    settledOffchain: ["onchainSettledOffchain", flag],
    address: ["onchainAddress", text],
    amountSats: ["onchainAmountSats", numeric],
    accelerated: ["onchainAccelerated", flag],
  },
  zap: {
    eventId: ["zapEventId", text],
    eventKind: ["zapEventKind", numeric],
    authorPubkey: ["zapAuthorPubkey", text],
    authorName: ["zapAuthorName", text],
    authorAvatarUrl: ["zapAuthorAvatarUrl", text],
    contentPreview: ["zapContentPreview", text],
    emoji: ["zapEmoji", text],
    comment: ["zapComment", text],
    receiptKind: ["zapReceiptKind", oneOf(["nip57", "plain"])],
  },
};

/** Groups that mean nothing without every field: half a coordinate is no place. */
const WHOLE_GROUPS: ReadonlySet<string> = new Set(["location"]);

/**
 * Flatten a rich annotation patch into the persisted `Record<string, string>`.
 * Only defined, non-empty fields are written, so patches are additive and a
 * later `set` never clears earlier keys it doesn't mention.
 */
export function encodeAnnotation(
  patch: TransactionAnnotation,
): AnnotationRecord {
  const record: AnnotationRecord = {};
  for (const [group, fields] of Object.entries(GROUPS)) {
    const values = patch[group as keyof TransactionAnnotation] as
      Record<string, unknown> | undefined;
    if (!values) continue;
    const written = Object.entries(fields).flatMap(([field, [key, codec]]) => {
      const raw = codec.encode(values[field]);
      return raw === undefined ? [] : [[key, raw] as const];
    });
    if (
      WHOLE_GROUPS.has(group) &&
      written.length < Object.keys(fields).length
    ) {
      continue;
    }
    for (const [key, raw] of written) record[key] = raw;
  }
  return record;
}

/** One group of a flat record, or undefined when too few of its fields decoded. */
export function decodeAnnotationGroup<G extends keyof TransactionAnnotation>(
  group: G,
  record: AnnotationRecord,
): TransactionAnnotation[G] | undefined {
  const fields: Fields<Record<string, unknown>> = GROUPS[group];
  const values: Record<string, unknown> = {};
  let present = 0;
  for (const [field, [key, codec]] of Object.entries(fields)) {
    const value = codec.decode(record[key]);
    if (value !== undefined) values[field] = value;
    if (codec.present?.(record[key]) ?? value !== undefined) present += 1;
  }
  const needed = WHOLE_GROUPS.has(group) ? Object.keys(fields).length : 1;
  return present >= needed ? (values as TransactionAnnotation[G]) : undefined;
}

/**
 * Decode a flat record into the rich shape. A sub-object is only present when at
 * least one of its fields decoded, so callers can null-check `annotation.scan`
 * etc. directly.
 */
export function decodeAnnotation(
  record: AnnotationRecord,
): TransactionAnnotation {
  const annotation: Record<string, unknown> = {};
  for (const group of Object.keys(GROUPS) as (keyof TransactionAnnotation)[]) {
    const values = decodeAnnotationGroup(group, record);
    if (values) annotation[group] = values;
  }
  return annotation as TransactionAnnotation;
}
