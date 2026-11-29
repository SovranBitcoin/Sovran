/**
 * Loads every store the app declares with the first module graph, so each one
 * registers and reads its saved data at start rather than when its first screen
 * opens. Some (AI providers, notification policy, last messages) have no other
 * importer and must keep registering for installs that saved them.
 *
 * Renders nothing. The native-test state mirror that used to live here is gone
 * (FOLLOWUP(F308): drop the mount from AppRoot and rename this module).
 */
import '@/shared/stores/global/btcMapStore';
import '@/shared/stores/global/mempoolAddressCache';
import '@/shared/stores/global/mintMetadataStore';
import '@/shared/stores/global/mintTestnutStore';
import '@/shared/stores/global/relayMetadataStore';
import '@/shared/stores/global/ctaStore';
import '@/shared/stores/global/legacyEcashStore';
import '@/shared/stores/global/nostrMetadataCache';
import '@/shared/stores/global/pricelistStore';
import '@/shared/stores/global/profileStore';
import '@/shared/stores/global/settingsStore';
import '@/shared/stores/global/walletLifecycleStore';
import '@/shared/stores/global/wallpaperStore';
import '@/shared/stores/profile/dataMigrationStore';
import '@/shared/stores/profile/dmLastMessageStore';
import '@/shared/stores/profile/mintDistributionStore';
import '@/shared/stores/profile/mintStore';
import '@/shared/stores/profile/nostrSocialStore';
import '@/shared/stores/profile/npcMintStore';
import '@/shared/stores/profile/nutDropRedeemQueueStore';
import '@/shared/stores/profile/ownProfileMetadataStore';
import '@/shared/stores/profile/aiProviderDirectoryStore';
import '@/shared/stores/profile/ownContentStore';
import '@/shared/stores/profile/ownedMediaStore';
import '@/shared/stores/profile/recentPeopleStore';
import '@/shared/stores/profile/routstrStore';
import '@/shared/stores/profile/scanHistoryStore';
import '@/shared/stores/profile/searchHistoryStore';
import '@/shared/stores/profile/mintHistoryStore';
import '@/shared/stores/profile/sendReachabilityStore';
import '@/shared/stores/profile/swapTransactionsStore';
import '@/shared/stores/profile/themeStore';
import '@/shared/stores/profile/transactionAnnotationStore';
import '@/shared/stores/profile/transactionDistributionStore';
import '@/shared/stores/profile/transactionLocationStore';
import '@/shared/stores/runtime/amountDraftStore';
import '@/shared/stores/runtime/contactSendStore';
import '@/shared/stores/runtime/defaultMintSetupStore';
import '@/shared/stores/runtime/mockDataStore';
import '@/shared/stores/runtime/nearPayStore';
import '@/shared/stores/runtime/nfcTapStore';
import '@/shared/stores/runtime/paymentStatusStore';
import '@/shared/stores/runtime/secureStoreState';
import '@/shared/stores/runtime/sendLockStore';
import '@/shared/stores/runtime/detailsSheetStore';
import '@/shared/stores/runtime/notePickerStore';
import '@/shared/stores/runtime/pickerSheetStore';
import '@/shared/stores/runtime/popupStore';
import '@/shared/stores/runtime/rollbackStore';
import '@/shared/stores/runtime/swapStatusStore';
import '@/features/bitchat/stores/bitchatDmMessages';
import '@/shared/stores/profile/ignoreStore';
import '@/shared/stores/profile/notificationPolicyStore';

export function E2EStateMirror(): null {
  return null;
}
