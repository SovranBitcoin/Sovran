/**
 * App-level balance hook.
 *
 * The balance breakdown now lives in colada (`useColadaBalance`); this is a
 * thin Sovran adapter that returns the single total and layers mock mode on
 * top. `total` is spendable + reserved (coco's BalanceSnapshot.total), in
 * real sats: a testnut mint's keysets say `sat` too, and its ecash is not
 * money (wallet `units/accounts`).
 */

import { useCallback } from 'react';
import { useColadaBalance } from 'wallet/react';

import { useIsTestnutMint } from '@/shared/stores/global/mintTestnutStore';
import { useMockDataStore } from '@/shared/stores/runtime/mockDataStore';
import { useSettingsStore } from '@/shared/stores/global/settingsStore';

export function useAppBalance(): number | null {
  const mockMode = useSettingsStore((s) => s.mockMode);
  const mockBalance = useMockDataStore((s) => s.mockBalance);
  const isTestnutMint = useIsTestnutMint();
  const isRealMint = useCallback((mintUrl: string) => !isTestnutMint(mintUrl), [isTestnutMint]);
  const { status, total } = useColadaBalance('sat', isRealMint);
  return mockMode ? mockBalance : status === 'ready' ? total : null;
}
