// The units a mint can actually issue: those it holds keys for. Some mints
// advertise NUT-04/05 method-units without keysets (coco throws "No valid
// keysets found" on attempt), so unit support gates on the stored keysets,
// like coco's own WalletService validKeysets filter.

import type { Manager } from "@cashu/coco-core";

import { getMintKeysets } from "./cocoInternals";

export async function getKeysetUnits(
  manager: Manager,
  mintUrl: string,
): Promise<string[]> {
  const keysets = await getMintKeysets(manager, mintUrl);
  const units = new Set<string>();
  for (const keyset of keysets) {
    if (!keyset.keypairs || Object.keys(keyset.keypairs).length === 0) continue;
    units.add((keyset.unit || "sat").toLowerCase());
  }
  return [...units];
}
