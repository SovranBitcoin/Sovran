import { useEffect } from 'react';
import { useManagerContext } from '@cashu/coco-react';

import { createSwapLegReconciler } from '@/shared/lib/cashu/reconcileSwapLegs';
import { runTrustStorage } from '@/shared/lib/cashu/managerInternals';
import { releaseRunTrust } from '@/shared/lib/cashu/releaseRunTrust';

/**
 * Keeps saved swap legs honest after their run has ended: once when the wallet
 * opens, and again whenever Coco finalizes a mint or settles a melt, a leg left
 * without a known outcome is checked against its own operations. Each pass
 * then gives back the trust a swap run gave a middleman mint and never took back.
 */
export function useSwapLegReconciler(): void {
  const { manager } = useManagerContext();

  useEffect(() => {
    if (!manager) return;
    const reconciler = createSwapLegReconciler(manager, (isCurrent) =>
      releaseRunTrust(runTrustStorage(manager), isCurrent)
    );
    reconciler.run();
    const offs = [
      manager.on('mint-swap:updated', reconciler.run),
      manager.on('proofs:state-changed', reconciler.run),
      manager.on('proofs:deleted', reconciler.run),
      manager.on('proofs:saved', reconciler.run),
      manager.on('mint-op:failed', reconciler.run),
      manager.on('mint-op:finalized', reconciler.run),
      manager.on('melt-op:finalized', reconciler.run),
      manager.on('melt-op:rolled-back', reconciler.run),
    ];
    return () => {
      reconciler.stop();
      offs.forEach((off) => off());
    };
  }, [manager]);
}
