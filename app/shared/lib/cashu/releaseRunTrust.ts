import type { CoreEvents } from '@cashu/coco-core';
import type { Repositories } from '@cashu/coco-core/adapter';
import { mintIssuerKey } from 'wallet';
import { requireAmount } from 'wallet/amount';

import { cashuLog, mintUrlLogFields, redactError } from '@/shared/lib/logger';
import { anySwapGroupHeld, trackSwapTrustChange } from '@/shared/lib/cashu/swapGroupPhase';
import { useSwapTransactionsStore } from '@/shared/stores/profile/swapTransactionsStore';

interface RunTrustStorage {
  repo: Pick<Repositories, 'withTransaction'>;
  notifyUntrusted(metadata: CoreEvents['mint:updated']): Promise<void>;
}

/** An incoming invoice can be paid before its proofs exist. Check operations, proofs
 * and trust in one adapter transaction so a concurrent credit cannot split the decision. */
export async function releaseRecordedMint(
  storage: RunTrustStorage,
  url: string,
  mayRelease: () => boolean,
  // A completed run may untrust funded intermediaries with an exact recovery notice.
  reportedSats = 0
): Promise<boolean> {
  const key = mintIssuerKey(url);
  const result = await storage.repo.withTransaction(async (tx) => {
    if (!mayRelease()) return false;
    if (!(await tx.mintRepository.isTrustedMint(key))) return true;
    const invoices = await tx.mintOperationRepository.getPending();
    if (invoices.some((op) => mintIssuerKey(op.mintUrl) === key)) return false;
    const swaps = await tx.mintSwap.operationRepository.listActive();
    if (swaps.some((op) => op.sourceMintUrl === key || op.destinationMintUrl === key)) return false;
    const proofs = await tx.proofRepository.getReadyProofs(key);
    if (proofs.some((proof) => proof.unit !== 'sat')) return false;
    if (proofs.length && !reportedSats) return false;
    if (
      proofs.reduce((sum, proof) => sum + requireAmount(proof.amount), 0) !== reportedSats ||
      !mayRelease()
    )
      return false;
    await tx.mintRepository.setMintTrusted(key, false);
    return {
      mint: await tx.mintRepository.getMintByUrl(key),
      keysets: await tx.keysetRepository.getKeysetsByMintUrl(key),
    };
  });
  if (typeof result === 'boolean') return result;
  await storage.notifyUntrusted(result);
  return true;
}

export async function releaseRunTrust(
  storage: RunTrustStorage,
  isCurrent: () => boolean = () => true
): Promise<void> {
  const mayRelease = () => isCurrent() && !anySwapGroupHeld();
  const recorded = new Set(
    Object.values(useSwapTransactionsStore.getState().groups).flatMap(
      (group) => group.trustedForRun ?? []
    )
  );
  for (const mintUrl of recorded) {
    if (!mayRelease()) return;
    try {
      const released = await trackSwapTrustChange(
        releaseRecordedMint(storage, mintUrl, mayRelease)
      );
      if (released && mayRelease()) useSwapTransactionsStore.getState().forgetRunTrust([mintUrl]);
    } catch (error) {
      cashuLog.warn('swap.run_trust.release_failed', {
        ...mintUrlLogFields(mintUrl),
        error: redactError(error),
      });
    }
  }
}
