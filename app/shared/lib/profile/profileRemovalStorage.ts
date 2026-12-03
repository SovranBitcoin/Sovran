import { sqliteFiles, numberedJournalSuffixes } from '@/shared/platform/walletDatabaseFiles';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as FileSystem from 'expo-file-system/legacy';
import * as SQLite from 'expo-sqlite';
import { z } from 'zod';
import { persistRegistry } from '@/shared/lib/persist/persistConfig';
import { unreadableKeys } from '@/shared/lib/persist/preserveUnreadable';
import { withSkippedPersistWrites } from '@/shared/lib/persist/profileWriteBarrier';
import { profileVaultNames } from '@/shared/lib/profile/profileVaultNames';
import { assertRoutstrStorageEmptyForRemoval } from '@/shared/lib/routstr/securePersistence';
import { prepareProfileSecureRemoval } from '@/shared/lib/nostr/secureStorage';
import { clearLegacyBunkerSecrets } from '@/shared/lib/profile/legacyNip46Cleanup';
import { removePlaintextCaches } from '@/shared/lib/cache/createPubkeyScopedCache';

/** Legacy Whitenoise AsyncStorage namespaces written by 0.1.0–0.1.3; kept here so profile removal still wipes them. */
const LEGACY_WHITENOISE_NAMESPACES = [
  'group-state',
  'key-package',
  'invite-received',
  'invite-unread',
  'invite-seen',
  'inbox-cursor',
  'history',
  'dm-index',
] as const;

export async function wipeLegacyWhitenoiseStorageForAccounts(
  accountIndexes: readonly number[]
): Promise<void> {
  if (accountIndexes.length === 0) return;
  const prefixes = accountIndexes.flatMap((idx) =>
    LEGACY_WHITENOISE_NAMESPACES.map((ns) => `whitenoise:${idx}:${ns}:`)
  );
  const keys = await AsyncStorage.getAllKeys();
  const matching = keys.filter((key) => prefixes.some((prefix) => key.startsWith(prefix)));
  if (matching.length > 0) await AsyncStorage.multiRemove(matching);
}
import '@/shared/lib/nostr/giftWrapCache';
import '@/shared/lib/nostr/nip04Cache';
import {
  selectActiveProfile,
  useProfileStore,
  PROFILE_STORE_PERSIST_VERSION,
  type ProfileEntry,
} from '@/shared/stores/global/profileStore';
import type { RemovalPorts } from './removeProfile';
import { TIMED_OUT, settleWithin } from './settleWithin';
import { forgetWalletDatabases } from '@/shared/lib/cashu/walletDatabaseRecord';
import {
  liveStores,
  declaredStores,
  persistedStoreKeys,
} from '@/shared/lib/account/accountRegistry';

const States = z.array(z.object({ state: z.string().max(32) })).max(64);
const CanonicalQuotes = z.array(
  z.object({
    state: z.string().max(32).nullable(),
    reusable: z.union([z.literal(0), z.literal(1)]),
    amountPaid: z.string().regex(/^(0|[1-9][0-9]{0,35})$/),
    amountIssued: z.string().regex(/^(0|[1-9][0-9]{0,35})$/),
  })
);
const TableNames = z.array(z.object({ name: z.string().max(128) })).max(128);
const PAYMENT_REQUESTS = 'coco_cashu_payment_request_receive_operations';
const PaymentRequests = z
  .array(
    z.object({
      state: z.string().max(32),
      singleUse: z.union([z.literal(0), z.literal(1)]),
    })
  )
  .max(64);
// The installed Coco v2 SQLite adapter's terminal states. Unknown tables/states refuse.
const terminalStates: Record<string, readonly string[]> = {
  coco_cashu_mint_quotes: ['ISSUED'],
  coco_cashu_canonical_mint_quotes: ['ISSUED'],
  coco_cashu_melt_quotes: ['PAID'],
  coco_cashu_send_operations: ['finalized', 'rolled_back'],
  coco_cashu_melt_operations: ['finalized', 'rolled_back'],
  coco_cashu_receive_operations: ['finalized', 'rolled_back'],
  coco_cashu_mint_operations: ['finalized', 'failed'],
  coco_cashu_payment_request_receive_operations: ['completed', 'cancelled'],
  coco_cashu_payment_request_receive_attempts: ['finalized', 'rejected'],
};
const knownTables = new Set([
  ...Object.keys(terminalStates),
  'coco_cashu_proofs',
  'coco_cashu_migrations',
  'coco_cashu_mints',
  'coco_cashu_keysets',
  'coco_cashu_counters',
  'coco_cashu_history',
  'coco_cashu_keypairs',
  'coco_cashu_auth_sessions',
]);
const walletName = (index: number) => (index === 0 ? 'coco.db' : `coco-${index}.db`);
const nostrName = (index: number) => (index === 0 ? 'nostr' : `nostr-${index}`);
const pathFor = (name: string) => `${FileSystem.documentDirectory}SQLite/${name}`;
const deletedWallets = new Set<string>();
const securePlans = new Map<string, () => Promise<void>>();
// A profile used after a partial removal must be re-inspected; it can hold new funds.
useProfileStore.subscribe((state) => {
  const active = selectActiveProfile(state);
  if (active) {
    securePlans.delete(active.pubkey);
    deletedWallets.delete(active.pubkey);
  }
});

async function inspectWallet(
  profile: ProfileEntry
): Promise<'empty' | 'balance' | 'pending' | 'unreadable'> {
  if (
    !Number.isSafeInteger(profile.accountIndex) ||
    profile.accountIndex < 0 ||
    !/^[0-9a-f]{64}$/.test(profile.pubkey)
  )
    return 'unreadable';
  if (persistRegistry.some((entry) => entry.capturedOwner === profile.pubkey)) return 'unreadable';
  const name = walletName(profile.accountIndex);
  const path = pathFor(name);
  if (numberedJournalSuffixes(await sqliteFiles(), name).length) return 'unreadable';
  for (const suffix of [
    '.pre-v2',
    '.pre-v2.partial',
    '.pre-v2-wal',
    '.pre-v2-shm',
    '.pre-v2-wal.unfinished',
    '.pre-v2-shm.unfinished',
    '.pre-v2-journal',
  ]) {
    if ((await FileSystem.getInfoAsync(`${path}${suffix}`)).exists) return 'unreadable';
  }
  if (!(await FileSystem.getInfoAsync(path)).exists) {
    // Only an acknowledged deletion in this runtime can bypass reopening on retry.
    if (!deletedWallets.has(profile.pubkey)) return 'unreadable';
  } else {
    const db = await SQLite.openDatabaseAsync(name, { useNewConnection: true });
    try {
      await db.execAsync('PRAGMA query_only = ON; BEGIN;');
      const check = await db.getFirstAsync<{ quick_check: string }>('PRAGMA quick_check');
      if (check?.quick_check !== 'ok') return 'unreadable';
      const tables = TableNames.parse(
        await db.getAllAsync(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
        )
      );
      if (tables.some(({ name }) => !knownTables.has(name))) return 'unreadable';
      if (
        ![
          'coco_cashu_proofs',
          'coco_cashu_mint_quotes',
          'coco_cashu_canonical_mint_quotes',
          'coco_cashu_melt_quotes',
          'coco_cashu_send_operations',
          'coco_cashu_receive_operations',
          'coco_cashu_melt_operations',
          'coco_cashu_mint_operations',
        ].every((name) => tables.some((table) => table.name === name))
      )
        return 'unreadable';
      const proofs = States.parse(
        await db.getAllAsync('SELECT DISTINCT state FROM coco_cashu_proofs')
      );
      if (proofs.some(({ state }) => state !== 'spent')) return 'balance';
      // Reusable quotes can accrue new funds after an ISSUED observation. Offline state
      // cannot prove them settled; never delete their signing/accounting records.
      const quotes = CanonicalQuotes.parse(
        await db.getAllAsync(
          'SELECT state, reusable, amountPaid, amountIssued FROM coco_cashu_canonical_mint_quotes'
        )
      );
      for (const quote of quotes) {
        if (quote.reusable === 1 || quote.state !== 'ISSUED') return 'pending';
        if (BigInt(quote.amountPaid) > BigInt(quote.amountIssued)) return 'pending';
        if (quote.amountPaid !== quote.amountIssued) return 'unreadable';
      }
      for (const { name } of tables) {
        const terminal = terminalStates[name];
        if (!terminal) continue;
        if (name === PAYMENT_REQUESTS) {
          // Every profile has a standing request it can be paid through. It is
          // an address: the row holds request details, never proofs or a
          // payment. A payment the wallet has taken in is an attempt, and the
          // attempts table below still refuses on one that is not finished.
          // Counting the standing request itself as pending made removal
          // impossible for any profile that had ever been opened. A one-off
          // request is still waiting for a specific payment and still refuses.
          //
          // Not covered: a payment delivered over Nostr that the wallet has not
          // taken in yet has no attempt row. It can be fetched again with the
          // same key while relays keep it (ADR 0030).
          const requests = PaymentRequests.parse(
            await db.getAllAsync(`SELECT DISTINCT state, singleUse FROM ${PAYMENT_REQUESTS}`)
          );
          if (
            requests.some(
              ({ state, singleUse }) =>
                !terminal.includes(state) && !(state === 'active' && singleUse === 0)
            )
          )
            return 'pending';
          continue;
        }
        const states = States.parse(await db.getAllAsync(`SELECT DISTINCT state FROM ${name}`));
        if (states.some(({ state }) => !terminal.includes(state))) return 'pending';
      }
    } finally {
      // Close failure aborts preflight too. No migrations, manager, seed or network.
      await db.closeAsync();
    }
  }
  // Plaintext SDK records can also contain payment tokens or provider credentials.
  assertRoutstrStorageEmptyForRemoval(
    await AsyncStorage.getItem(`routstr-store:profile:${profile.pubkey}`)
  );
  const keys = await AsyncStorage.getAllKeys();
  for (const key of keys) {
    if (key.startsWith('routstr-sdk:') && key.endsWith(`:profile:${profile.pubkey}`)) {
      // Unknown SDK data is deliberately refused rather than classified from display copy.
      const raw = await AsyncStorage.getItem(key);
      if (raw !== null && !['null', '{}', '[]'].includes(raw)) return 'unreadable';
    }
  }
  if (!securePlans.has(profile.pubkey))
    securePlans.set(
      profile.pubkey,
      await prepareProfileSecureRemoval(profile.accountIndex, profile.pubkey, profileVaultNames())
    );
  return 'empty';
}

async function deleteFiles(name: string): Promise<void> {
  for (const suffix of [
    '-journal',
    '-wal',
    '-shm',
    '.pre-v2',
    '.pre-v2.partial',
    '.pre-v2-wal',
    '.pre-v2-shm',
    '.pre-v2-wal.unfinished',
    '.pre-v2-shm.unfinished',
    '.pre-v2-journal',
    ...(name.startsWith('coco') ? numberedJournalSuffixes(await sqliteFiles(), name) : []),
    '',
  ]) {
    const path = `${pathFor(name)}${suffix}`;
    await FileSystem.deleteAsync(path, { idempotent: true });
    if ((await FileSystem.getInfoAsync(path)).exists)
      throw new Error('Account database deletion failed');
  }
}

/**
 * Delete the Nostr cache database of each account, by file. Used by delete-all:
 * the cache is still open then, and unlinking the file does not need it closed.
 */
export async function deleteNostrCaches(accountIndexes: readonly number[]): Promise<void> {
  const names = new Set(accountIndexes.map(nostrName));
  // Every cache on the phone, not only those of listed accounts: one can
  // outlive its account's row in the list, and the next identity made at that
  // index would open it. The listed ones are deleted whatever happens to the
  // listing; a listing that fails is thrown after them.
  let listingError: unknown = null;
  try {
    for (const name of await nostrCachesOnDisk()) names.add(name);
  } catch (error) {
    listingError = error;
  }
  for (const name of names) await deleteFiles(name);
  if (listingError) throw new Error('Nostr caches could not be listed');
}

/** The Nostr cache databases that have any file in the SQLite directory. */
async function nostrCachesOnDisk(): Promise<string[]> {
  // No directory yet means no databases. One that is there and cannot be
  // listed throws: the caller must not take that for "nothing left".
  const files = await sqliteFiles();
  const names = new Set<string>();
  for (const file of files) {
    const name = /^(nostr(?:-\d+)?)(?:-journal|-wal|-shm)?$/.exec(file)?.[1];
    if (name) names.add(name);
  }
  return [...names];
}

const INSPECTION_TIMEOUT_MS = 10_000;

/**
 * The inspection only reads, so unlike the deletions it can be given up on: a
 * database that does not answer in time is reported unreadable, the removal is
 * refused before anything is deleted, and the lock is released.
 */
/** Accounts whose inspection was given up on and has not finished: its database is still open. */
const abandonedInspections = new Set<string>();

async function inspectWalletWithin(profile: ProfileEntry): ReturnType<RemovalPorts['inspect']> {
  // A retry must not open the database again, and go on to delete its files,
  // under a reader that is still holding it.
  if (abandonedInspections.has(profile.pubkey)) return 'unreadable';
  const work = inspectWallet(profile);
  const result = await settleWithin(work, INSPECTION_TIMEOUT_MS);
  if (result !== TIMED_OUT) return result;
  abandonedInspections.add(profile.pubkey);
  const finished = () => abandonedInspections.delete(profile.pubkey);
  void work.then(finished, finished);
  return 'unreadable';
}

export const profileRemovalPorts: RemovalPorts = {
  inventory: () => useProfileStore.getState(),
  inspect: inspectWalletWithin,
  prepare: async (profile) => {
    const secure = securePlans.get(profile.pubkey);
    if (!secure) throw new Error('Account secure deletion plan is unavailable');
    const keys = await AsyncStorage.getAllKeys();
    const prefixes = LEGACY_WHITENOISE_NAMESPACES.map(
      (ns) => `whitenoise:${profile.accountIndex}:${ns}:`
    );
    const scoped = persistedStoreKeys('profile').flatMap((name) => [
      `${name}:profile:${profile.pubkey}`,
      // Blobs the store could not load, kept beside it.
      ...unreadableKeys(name).map((side) => `${side}:profile:${profile.pubkey}`),
    ]);
    // Include retired query-cache blobs using registry metadata, even if never mounted.
    for (const entry of declaredStores) {
      if (entry.profileStorage && entry.queryCache)
        scoped.push(`${entry.name}:profile:${profile.pubkey}`);
    }
    const owned = keys.filter(
      (key) =>
        prefixes.some((prefix) => key.startsWith(prefix)) ||
        (key.startsWith('routstr-sdk:') && key.endsWith(`:profile:${profile.pubkey}`))
    );
    return [
      {
        name: 'profile storage and Whitenoise/Routstr state',
        run: async () => {
          for (const key of new Set([...scoped, ...owned])) await AsyncStorage.removeItem(key);
        },
      },
      {
        name: 'query and plaintext caches',
        run: async () => {
          withSkippedPersistWrites(() => {
            for (const entry of liveStores) entry.queryCache?.removeViewer(profile.pubkey);
          });
          await removePlaintextCaches(profile.pubkey);
        },
      },
      { name: 'Nostr database', run: () => deleteFiles(nostrName(profile.accountIndex)) },
      { name: 'account keys and payment recovery records', run: secure },
      {
        name: 'NIP-46 bunker secrets',
        run: () => clearLegacyBunkerSecrets(profile.pubkey),
      },
      {
        name: 'wallet database',
        run: async () => {
          // Forgotten first, and known to be saved: a removal that stops
          // before the row is dropped must not leave an account that asks for
          // a restore when opened.
          await forgetWalletDatabases([profile.accountIndex]);
          await deleteFiles(walletName(profile.accountIndex));
          deletedWallets.add(profile.pubkey);
        },
      },
      {
        name: 'profile list',
        run: async () => {
          const options = useProfileStore.persist.getOptions();
          // Metadata updates during the awaited commit must not re-save the removed row.
          useProfileStore.persist.setOptions({
            storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
          });
          try {
            const state = useProfileStore.getState();
            const profiles = state.profiles.filter((entry) => entry.pubkey !== profile.pubkey);
            await AsyncStorage.setItem(
              'profile-store',
              JSON.stringify({
                state: { activeAccountIndex: state.activeAccountIndex, profiles },
                version: PROFILE_STORE_PERSIST_VERSION,
              })
            );
            useProfileStore.setState((current) => ({
              profiles: current.profiles.filter((entry) => entry.pubkey !== profile.pubkey),
            }));
          } finally {
            useProfileStore.persist.setOptions({ storage: options.storage });
          }
          securePlans.delete(profile.pubkey);
          deletedWallets.delete(profile.pubkey);
        },
      },
    ];
  },
};
