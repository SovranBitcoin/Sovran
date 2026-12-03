/**
 * The store keys the index-to-pubkey migration moves. Frozen as they stood when
 * the migration shipped: it is a record of what older installs wrote, so it
 * must not follow the live store registry. Some names no longer have a store.
 */
export const INDEX_TO_PUBKEY_STORE_KEYS = [
  'mint-store',
  'mint-distribution-store',
  'npc-mint-store',
  'routstr-store',
  'ai-provider-directory-store',
  'scan-history-store',
  'search-history-store',
  'recent-people-store',
  'dm-last-message-store',
  'swap-transactions-store',
  'transaction-location-store',
  'transaction-distribution-store',
  'nostr-social-store',
  'own-content-store',
  'own-profile-metadata-store',
  'vertex-budget-store',
  'nostr-relay-list-store',
  'nostr-media-server-store',
  'nostr-metadata-cache',
  'theme-store',
  'bitchat-dm-messages-store',
  'feed-ignore-store',
  'notification-policy-store',
  'nip46-connections-store',
  'nip46-activity-store',
  'transaction-annotation-store',
  'owned-media-store',
  'data-migration-store',
  'feed-cache',
  'notifications-cache',
  'dm-conversations-cache',
  'dm-messages-cache',
  'own-profile-stats-cache',
] as const;

/** These bare keys now belong to global caches. Moving one would erase live global data. */
export const NOW_GLOBAL_STORE_KEYS: ReadonlySet<string> = new Set(['own-profile-stats-cache']);

export const damagedVaultName = (base: string) => `index-to-pubkey-damaged:${base}`;

export function legacyMigrationVaultNames(): string[] {
  return INDEX_TO_PUBKEY_STORE_KEYS.map(damagedVaultName);
}
