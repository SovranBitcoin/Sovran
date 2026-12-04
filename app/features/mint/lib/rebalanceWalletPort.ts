import type { Proof } from '@cashu/cashu-ts';
import type { Manager } from '@cashu/coco-core';
import { getAvailableProofs, type RebalanceWalletPort } from 'wallet';
import { amountToNumber, requireAmount } from 'wallet/amount';
import { toRealUnit } from 'wallet/units';

import { releaseTrustWindow } from '@/features/mint/components/rebalance';
import { trackSwapTrustChange } from '@/shared/lib/cashu/swapGroupPhase';
import { getWallet } from '@/shared/lib/cashu/managerInternals';

/** The saved record of the mints a run trusted and has not untrusted since. */
export interface RunTrustRecord {
  /** Resolves once it is saved that the run trusts `mintUrl`; rejects when it could not be. */
  save(mintUrl: string): Promise<void>;
  /** These mints are no longer trusted for the run. */
  clear(mintUrls: readonly string[]): void;
}

/**
 * The wallet capabilities the rebalance engine drives, bound to one Coco
 * manager. Single-hop swap preparation, execution, observation and recovery
 * delegate directly to Coco's `manager.ops.mintSwap`.
 *
 * A mint is trusted only once `runTrust` has saved that this run trusts it,
 * so a run cut short leaves a record of whose trust it was, and the record is
 * cleared for each mint the run untrusts again. `releaseRunTrust` gives back
 * what is left.
 */
export function createRebalanceWalletPort(
  manager: Manager,
  unit: string,
  runTrust: RunTrustRecord,
  sessionSignal?: AbortSignal
): RebalanceWalletPort {
  if (toRealUnit(unit) !== 'sat') throw new Error('Mint swaps require sat balances');

  const filter = { units: ['sat'] };
  return {
    async balancesByMint() {
      const balances = await manager.wallet.balances.byMint(filter);
      return Object.fromEntries(
        Object.entries(balances).map(([mintUrl, balance]) => [
          mintUrl,
          amountToNumber(balance?.total),
        ])
      );
    },
    async worstCaseInputFee(mintUrl) {
      const proofs = await getAvailableProofs(manager, mintUrl, filter);
      const wallet = await getWallet(manager, mintUrl, 'sat');
      return requireAmount(wallet.getFeesForProofs(proofs as unknown as Proof[]));
    },
    mintSwap: manager.ops.mintSwap,
    // Tracked from the save on, so an account switch waits for the whole of it
    // before Coco closes.
    trustMint: (mintUrl) =>
      trackSwapTrustChange(
        (async () => {
          await runTrust.save(mintUrl);
          if (sessionSignal?.aborted) throw new Error('The wallet session closed');
          // When this fails the record stays: `releaseRunTrust` drops the
          // record of a mint it finds untrusted.
          await manager.mint.addMint(mintUrl, { trusted: true });
        })()
      ),
    async releaseTrust(mintUrls) {
      const { released, ...result } = await trackSwapTrustChange(
        releaseTrustWindow(manager, mintUrls, sessionSignal)
      );
      runTrust.clear(released);
      return result;
    },
  };
}
