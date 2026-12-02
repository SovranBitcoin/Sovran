/**
 * App-level balance hook.
 *
 * The balance breakdown lives in colada (`useColadaBalance`); this is a thin
 * Sovran adapter that returns the single total. `total` is spendable +
 * reserved (coco's BalanceSnapshot.total), in real sats: a testnut mint's
 * keysets say `sat` too, and its ecash is not money (wallet `units/accounts`).
 *
 * Always the real balance, in mock mode too: the one reader saves it on the
 * profile, and demo figures belong to the screens that draw them.
 */

import { useCallback } from 'react';
import { useColadaBalance } from 'wallet/react';

import { useIsTestnutMint } from '@/shared/stores/global/mintTestnutStore';

export function useAppBalance(): number | null {
  const isTestnutMint = useIsTestnutMint();
  const isRealMint = useCallback((mintUrl: string) => !isTestnutMint(mintUrl), [isTestnutMint]);
  const { status, total } = useColadaBalance('sat', isRealMint);
  return status === 'ready' ? total : null;
}
