// The wallet package's one reach past Coco's public API: a mint's stored
// keysets and the notes a send can use, read from the local database. A field
// Coco renames throws by name (`CocoInternalsError`) instead of reading as
// "nothing held"; `coco-internals-shape.test.ts` runs both reads against the
// installed manager.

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
    getProofsBySecrets?(mintUrl: string, secrets: string[]): Promise<CoreProof[]>;
  };
}

/** The installed Coco no longer has an internal this wallet reads. */
export class CocoInternalsError extends Error {
  constructor(readonly missing: string) {
    super(`Coco manager has no ${missing}: update cocoInternals.ts`);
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
 * The notes a send can use at one mint: ready, not reserved, not in flight.
 * The read Coco's own selection starts from (`ScopedProofs.selectAndReserve`).
 */
export async function getAvailableProofs(
  manager: Manager,
  mintUrl: string,
  filter?: ProofUnitFilter,
): Promise<CoreProof[]> {
  const { proofRepository } = internals(manager);
  if (typeof proofRepository?.getAvailableProofs !== "function") {
    throw new CocoInternalsError("proofRepository.getAvailableProofs");
  }
  return proofRepository.getAvailableProofs(mintUrl, filter);
}

/** The stored proofs with these secrets, whatever their state. Local read. */
export async function getProofsBySecrets(
  manager: Manager,
  mintUrl: string,
  secrets: string[],
): Promise<CoreProof[]> {
  const { proofRepository } = internals(manager);
  if (typeof proofRepository?.getProofsBySecrets !== "function") {
    throw new CocoInternalsError("proofRepository.getProofsBySecrets");
  }
  return proofRepository.getProofsBySecrets(mintUrl, secrets);
}
