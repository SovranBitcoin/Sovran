import { NEARBY_PAYMENT_JOURNAL_KEY } from '@/features/nearPay/lib/nearbyPaymentStorage';
import { legacyMigrationVaultNames } from '@/shared/lib/migrations/legacyStoreKeys';
import { persistedStoreKeys } from '@/shared/lib/account/accountRegistry';
import { sdkRecoveryVaultNames } from '@/shared/lib/routstr/sdk/driver';

/**
 * Every name an account's secure vault can have. Removing an account reads
 * each one, and Delete All uses the list to find vaults when the saved list of
 * keys is too damaged to name them.
 */
export function profileVaultNames(): string[] {
  return [
    ...persistedStoreKeys('profile'),
    ...sdkRecoveryVaultNames(),
    ...legacyMigrationVaultNames(),
    NEARBY_PAYMENT_JOURNAL_KEY,
  ];
}
