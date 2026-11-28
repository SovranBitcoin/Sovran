// ---------------------------------------------------------------------------
// Coco internals — the wallet package's one reach past Coco's public API
//
// Coco exposes balances, not the notes behind them, and not a mint's stored
// keysets. The wallet needs both from the local database, with no network, so
// it reads the manager's `private` fields here and nowhere else in `wallet/`.
// A field Coco renames is reported by name (`CocoInternalsError`) instead of
// being read as "nothing held"; `coco-internals-shape.test.ts` runs every read
// against the installed manager, so an upgrade that moves one fails there.
// ---------------------------------------------------------------------------

import type { CoreProof, Keyset, Manager } from "@cashu/coco-core";

interface ProofUnitFilter {
  unit?: string;
  units?: string[];
}

interface CocoInternals {
  mintService?: {
    keysetRepo?: {
      getKeysetsByMintUrl?(mintUrl: string): Promise<Keyset[]>;
    };
  };
  proofRepository?: {
    getAvailableProofs?(
      mintUrl: string,
      filter?: ProofUnitFilter,
    ): Promise<CoreProof[]>;
  };
  /** Coco before 3.0: a service in front of the repository, which listed reserved proofs too. */
  proofService?: {
    getReadyProofs?(
      mintUrl: string,
      filter?: ProofUnitFilter,
    ): Promise<CoreProof[]>;
  };
}

/** The installed Coco no longer has an internal this wallet reads. */
export class CocoInternalsError extends Error {
  constructor(readonly missing: string) {
    super(
      `Coco manager has no ${missing}: wallet/src/core/cocoInternals.ts needs updating for this Coco version`,
    );
    this.name = "CocoInternalsError";
  }
}

function internals(manager: Manager): CocoInternals {
  return manager as unknown as CocoInternals;
}

/** Keysets Coco stored for one mint. Local read. */
export async function getMintKeysets(
  manager: Manager,
  mintUrl: string,
): Promise<Keyset[]> {
  const keysetRepo = internals(manager).mintService?.keysetRepo;
  if (typeof keysetRepo?.getKeysetsByMintUrl !== "function") {
    throw new CocoInternalsError("mintService.keysetRepo.getKeysetsByMintUrl");
  }
  return keysetRepo.getKeysetsByMintUrl(mintUrl);
}

/**
 * The notes a send can use at one mint: ready, not reserved by a prepared
 * operation, not in flight. The same read Coco's own selection starts from
 * (`ScopedProofs.selectAndReserve`), so what the wallet offers is what Coco
 * can take. Local read.
 */
export async function getAvailableProofs(
  manager: Manager,
  mintUrl: string,
  filter?: ProofUnitFilter,
): Promise<CoreProof[]> {
  const { proofRepository, proofService } = internals(manager);
  if (typeof proofRepository?.getAvailableProofs === "function") {
    return proofRepository.getAvailableProofs(mintUrl, filter);
  }
  if (typeof proofService?.getReadyProofs === "function") {
    const ready = await proofService.getReadyProofs(mintUrl, filter);
    return ready.filter(
      (proof) =>
        !proof.usedByOperationId && (proof.state ?? "ready") === "ready",
    );
  }
  throw new CocoInternalsError("proofRepository.getAvailableProofs");
}
