import { useBalanceContext } from '@cashu/coco-react';
import { amountToNumber } from 'wallet/amount';

import { useIsTestnutMint } from '@/shared/stores/global/mintTestnutStore';

type TotalsByUnit = ReturnType<typeof useBalanceContext>['balances']['totalByUnit'];

/**
 * Whether the wallet holds anything, in any unit. Amounts in different units
 * cannot be added up, and the reminders that ask only need to know that there
 * is something to lose, so one non-zero total in one unit is enough.
 */
export function holdsMoneyInAnyUnit(totalByUnit: TotalsByUnit): boolean {
  return Object.values(totalByUnit).some((balance) => amountToNumber(balance.total) > 0);
}

/**
 * A testnut's ecash is worthless (wallet `units/accounts`), so a wallet that
 * holds only that has no money to lose.
 */
export function useHoldsMoney(): boolean {
  const { balances } = useBalanceContext();
  const isTestnutMint = useIsTestnutMint();
  return Object.entries(balances.byMintAndUnit).some(
    ([mintUrl, byUnit]) => !isTestnutMint(mintUrl) && holdsMoneyInAnyUnit(byUnit)
  );
}
