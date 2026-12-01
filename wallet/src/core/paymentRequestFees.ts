import { Keyset } from "@cashu/cashu-ts";
import type { Keyset as StoredKeyset, Manager } from "@cashu/coco-core";
import { AuthoredError } from "../errors";
import { getMintKeysets } from "./cocoInternals";

type PaymentRequestFeesUnsupportedCode =
  /** The mint's keysets could not be loaded, so fees are unknown. */
  | "keysets-unavailable"
  /** The mint charges redemption fees (or has no keyset for the unit). */
  | "redemption-fees";

/**
 * Thrown before any proofs are reserved when a NUT-18 payment request can't
 * be paid from this mint. `code` says why; `cause` keeps the underlying
 * keyset-load failure for `keysets-unavailable`.
 */
export class PaymentRequestFeesUnsupportedError extends AuthoredError {
  readonly code: PaymentRequestFeesUnsupportedCode;
  readonly mintUrl: string;
  readonly unit: string;

  constructor(
    code: PaymentRequestFeesUnsupportedCode,
    details: { mintUrl: string; unit: string },
    options?: { cause?: unknown },
  ) {
    super(
      code === "keysets-unavailable"
        ? "Unable to verify mint redemption fees. Try again before paying this request."
        : "This payment request needs a mint without ecash redemption fees. Choose another mint or ask for a Lightning invoice.",
      options,
    );
    this.name = "PaymentRequestFeesUnsupportedError";
    this.code = code;
    this.mintUrl = details.mintUrl;
    this.unit = details.unit;
  }
}

function hasVerifiedPreV3Keys(keyset: StoredKeyset, unit: string): boolean {
  if (!keyset.active || keyset.unit !== unit || !keyset.keypairs) return false;
  if (!/^(00[0-9a-f]{14}|01[0-9a-f]{64})$/.test(keyset.id)) return false;
  return Keyset.verifyKeysetId({
    id: keyset.id,
    unit,
    keys: keyset.keypairs,
    input_fee_ppk: keyset.feePpk,
    final_expiry: keyset.finalExpiry,
  });
}

/** NUT-18 requires the net amount. Sovran requires zero fees across transports
 * until each send path supports Coco's coverReceiverFees option. */
export async function assertPaymentRequestFeesSupported(
  manager: Manager,
  mintUrl: string,
  unit: string,
  requiresPreV3Keyset = false,
): Promise<void> {
  const knownKeysets = await getMintKeysets(manager, mintUrl).catch(
    (cause: unknown) => {
      throw new PaymentRequestFeesUnsupportedError(
        "keysets-unavailable",
        { mintUrl, unit },
        { cause },
      );
    },
  );
  const requestUnit = unit.trim().toLowerCase();
  const keysets = knownKeysets.filter(
    (keyset) => (keyset.unit || "sat").toLowerCase() === requestUnit,
  );
  // Coco 58abfae excludes BLS keysets from stored and refreshed Send metadata,
  // then chooses the cheapest active, verified hex keyset for this exact unit.
  if (requiresPreV3Keyset && !keysets.some((k) => hasVerifiedPreV3Keys(k, requestUnit))) {
    throw new AuthoredError("This locked request needs an active pre-v3 keyset for its unit.");
  }
  // Include inactive keysets: an exact-match send may use their existing proofs.
  if (keysets.length === 0 || keysets.some((keyset) => keyset.feePpk !== 0)) {
    throw new PaymentRequestFeesUnsupportedError("redemption-fees", {
      mintUrl,
      unit,
    });
  }
}
