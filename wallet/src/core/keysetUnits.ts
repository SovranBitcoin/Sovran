// The units a mint can actually issue: those it holds keys for. Some mints
// advertise NUT-04/05 method-units without keysets (coco throws "No valid
// keysets found" on attempt), so unit support gates on the stored keysets
// with the same predicate as coco's WalletService.buildWallet: not BLS, has
// keypairs, unit normalised by coco's normalizeUnit.

import { isBlsKeyset } from "@cashu/cashu-ts";
import { DEFAULT_UNIT, normalizeUnit, type Manager } from "@cashu/coco-core";

import { getMintKeysets } from "./cocoInternals";

export async function getKeysetUnits(
  manager: Manager,
  mintUrl: string,
): Promise<string[]> {
  const keysets = await getMintKeysets(manager, mintUrl);
  const units = new Set<string>();
  for (const keyset of keysets) {
    if (isBlsKeyset(keyset.id)) continue;
    if (!keyset.keypairs || Object.keys(keyset.keypairs).length === 0) continue;
    units.add(normalizeUnit(keyset.unit || DEFAULT_UNIT));
  }
  return [...units];
}
