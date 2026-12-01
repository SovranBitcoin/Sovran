import { useEffect } from 'react';

import { useProfileStore } from '@/shared/stores/global/profileStore';

import { useAppBalance } from './useAppBalance';

/** Syncs the live balance to the profile store for the active profile. */
export function useProfileBalanceSync(accountIndex: number): void {
  const balance = useAppBalance();

  useEffect(() => {
    const profile = useProfileStore.getState();
    if (balance !== null && profile.activeAccountIndex === accountIndex) {
      profile.updateProfileBalance(accountIndex, balance);
    }
  }, [balance, accountIndex]);
}
