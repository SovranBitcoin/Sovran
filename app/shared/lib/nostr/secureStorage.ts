import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { z } from 'zod';
import { Platform } from 'react-native';
import { isNostrPubkeyHex } from '@/shared/lib/protocolIds';
import * as bip39 from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { useCallback, useEffect, useState } from 'react';

import { nostrLog, redactError } from '../logger';
import { useSecureStoreState } from '@/shared/stores/runtime/secureStoreState';
import { legacyNip46SecureKeys } from '@/shared/lib/profile/legacyNip46Cleanup';
import { derivedKeysAreWellFormed } from './derivationIntegrity';
import { REDUX_ERA_ROW, readReduxEraRoot, type ReduxEraRoot } from './reduxEraRoot';
import {
  SecureVaultManifest,
  secureVaultChunkKey,
  secureVaultManifestKey,
} from '../persist/secureVaultManifest';

// Keys for secure storage
const STORAGE_KEYS = {
  USER_MNEMONIC: 'user_mnemonic',
  MIGRATIONS_COMPLETE_PREFIX: 'migrations_complete_',
  // Legacy key (pre per-account migration) — still checked for backward compat
  MIGRATIONS_COMPLETE_LEGACY: 'migrations_complete',
  DERIVED_KEYS_PREFIX: 'derived_keys_',
  CASHU_MNEMONIC_PREFIX: 'cashu_mnemonic_',
  CASHU_SEED_PREFIX: 'cashu_seed_',
  IMPORTED_NSEC_PREFIX: 'imported_nsec_',
  // Bookkeeping index of every key written via secureSet. Lets clearAllSecureData
  // delete keys the caller cannot enumerate (orphans from migrations, partial
  // imported-profile writes, pre-release builds). Filled lazily on each write —
  // installs that predate this index are still wiped via the caller-supplied
  // list so behaviour only improves, never regresses.
  KEY_INDEX: 'secure_key_index',
} as const;

export interface CachedDerivedKeys {
  npub: string;
  /** @SECRET nsec — never log or surface in error payloads */
  nsec: string;
  pubkey: string;
  /** @SECRET raw private key hex — never log or surface in error payloads */
  privateKeyHex: string;
  mnemonicHash: string;
}

// iOS keychain options. `requireAuthentication: false` writes items under the
// `app:no-auth` keychain service alias (expo-secure-store v55) so reads are
// silent. We do NOT want a biometric gate on boot — multiple providers
// (AppGate, NostrKeysProvider, CocoManager) hit SecureStore in
// parallel and each prompt is per-call, so flipping this to `true` would show
// a cascade of FaceID sheets every cold start.
const IOS_SECURE_OPTIONS = {
  requireAuthentication: false,
} as const;

const secureOptions = (): SecureStore.SecureStoreOptions =>
  Platform.OS === 'ios' ? IOS_SECURE_OPTIONS : {};

function assertAccountIndex(accountIndex: number): void {
  if (!Number.isInteger(accountIndex) || accountIndex < 0) {
    throw new Error(`Invalid accountIndex: ${accountIndex}`);
  }
}

// isNostrPubkeyHex moved to '@/shared/lib/protocolIds' (the canonical
// identifier module) — use it at any trust boundary that takes a `pubkey`
// string from untrusted input (relay payloads, deep-link params, feed-spec
// JSON); `value.length === 64` alone passes UTF-8 mojibake and arbitrary
// 64-char strings into NDK/Nostr filters (audit 26#F-005).

function assertPubkeyHex(pubkeyHex: string): void {
  if (!isNostrPubkeyHex(pubkeyHex)) {
    throw new Error('Invalid pubkeyHex: expected 64 hex chars');
  }
}

type SecureGetResult =
  { kind: 'value'; value: string } | { kind: 'absent' } | { kind: 'error'; error: unknown };

async function secureGetResult(key: string): Promise<SecureGetResult> {
  try {
    const value = await SecureStore.getItemAsync(key, secureOptions());
    return value === null ? { kind: 'absent' } : { kind: 'value', value };
  } catch (error) {
    return { kind: 'error', error };
  }
}

function lockMnemonic(error: unknown): void {
  if (useSecureStoreState.getState().secureStoreState === 'locked') return;
  // Never forward arbitrary native error names/messages (they can contain keys).
  const name = error instanceof Error ? error.name : '';
  const errorName = [
    'Error',
    'TypeError',
    'RangeError',
    'SecurityException',
    'UnrecoverableKeyException',
  ].includes(name)
    ? name
    : 'SecureStoreError';
  useSecureStoreState.setState({ secureStoreState: 'locked', errorName });
  nostrLog.warn('secure.mnemonic.locked', { platform: Platform.OS, errorName });
}

async function secureGet(key: string, op: string): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(key, secureOptions());
  } catch (error) {
    nostrLog.error(`nostr.secure.${op}_failed`, { error: redactError(error) });
    return null;
  }
}

async function secureSet(key: string, value: string, op: string): Promise<boolean> {
  try {
    await SecureStore.setItemAsync(key, value, secureOptions());
  } catch (error) {
    nostrLog.error(`nostr.secure.${op}_failed`, { error: redactError(error) });
    return false;
  }
  if (key !== STORAGE_KEYS.KEY_INDEX) {
    // Bookkeeping is best-effort; a failure to update the index does not roll
    // back the actual write. clearAllSecureData treats the index as a hint.
    rememberKey(key).catch((error) =>
      nostrLog.warn('nostr.secure.index_remember_failed', { error: redactError(error) })
    );
  }
  return true;
}

async function secureDelete(key: string, op: string): Promise<boolean> {
  try {
    await SecureStore.deleteItemAsync(key, secureOptions());
    return true;
  } catch (error) {
    nostrLog.error(`nostr.secure.${op}_failed`, { error: redactError(error) });
    return false;
  }
}

// ── secure_key_index ────────────────────────────────────────────
// Serialised RMW chain: concurrent rememberKey calls would otherwise read the
// same baseline and lose entries on the round-trip through SecureStore.
let keyIndexQueue: Promise<void> = Promise.resolve();

/** The saved list of key names, or null when it is not one. */
function parseKeyIndex(raw: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every((key) => typeof key === 'string') ? parsed : null;
  } catch {
    return null;
  }
}

/** Throws when the keychain does not answer, and when the list reads but is not one. */
async function readKeyIndex(): Promise<string[]> {
  const raw = await readSensitiveValue(STORAGE_KEYS.KEY_INDEX);
  if (raw === null) return [];
  const index = parseKeyIndex(raw);
  if (!index) throw new Error('Secure key index is unreadable');
  return index;
}

async function rememberKey(key: string): Promise<void> {
  const next = keyIndexQueue.then(async () => {
    const existing = await readKeyIndex();
    if (existing.includes(key)) return;
    existing.push(key);
    await SecureStore.setItemAsync(
      STORAGE_KEYS.KEY_INDEX,
      JSON.stringify(existing),
      secureOptions()
    );
  });
  keyIndexQueue = next.catch(() => {});
  return next;
}

/** Payment recovery must distinguish an unavailable keychain from an absent value. */
export function readSensitiveValue(key: string): Promise<string | null> {
  return SecureStore.getItemAsync(key, secureOptions());
}

/** Register for Delete All before writing, then verify durable storage. */
export async function writeSensitiveValue(
  key: string,
  value: string,
  manifestKey?: string
): Promise<void> {
  if (!manifestKey) await rememberKey(key);
  await SecureStore.setItemAsync(key, value, secureOptions());
  if ((await readSensitiveValue(key)) !== value) {
    throw new Error('Secure storage verification failed');
  }
}

/**
 * Wraps a parser of a SecureStore blob with self-heal: on parse failure or
 * invariant violation, the corrupt blob is deleted so the next session falls
 * through to the slow rederivation path exactly once instead of every boot.
 */
async function parseOrSelfHeal<T>(
  raw: string,
  key: string,
  op: string,
  parse: (raw: string) => T
): Promise<T | null> {
  try {
    return parse(raw);
  } catch (error) {
    nostrLog.error(`nostr.secure.${op}_failed`, { error: redactError(error) });
    await secureDelete(key, `${op}_self_heal`);
    return null;
  }
}

/**
 * Reads the dev-only debug mnemonic from `Constants.expoConfig.extra.debugMnemonic`.
 *
 * The value is injected by `app.config.js` exclusively for the `development`
 * EAS build profile (and `expo start`/dev-client launches) from a non-`EXPO_PUBLIC_*`
 * env var. EXPO_PUBLIC_* vars are inlined verbatim into every JS bundle that
 * builds with them set — so any production EAS build kicked from a shell that
 * happened to export the var would ship a known 12-word seed in the bundle
 * (SOV-00 §4.1 D5; audits 04/10/11). Routing through `extra` instead means
 * preview/production bundles never observe the value: app.config.js refuses
 * to write it unless buildProfile is 'development'. The `__DEV__` gate then
 * dead-strips the read in release minification as a second layer.
 */
function getDebugMnemonicOverride(): string | null {
  if (!__DEV__) {
    return null;
  }

  let raw: unknown;
  try {
    const Constants = require('expo-constants').default;
    raw = Constants.expoConfig?.extra?.debugMnemonic;
  } catch {
    // expo-constants not available (e.g. tests or non-Expo RN). The unit
    // test for this function exercises this branch.
    return null;
  }

  if (typeof raw !== 'string') {
    return null;
  }

  const mnemonic = raw.trim();
  if (!mnemonic) {
    return null;
  }

  const words = mnemonic.split(/\s+/);
  if (words.length !== 12) {
    throw new Error('extra.debugMnemonic must be exactly 12 words');
  }

  const normalized = words.join(' ');
  if (!bip39.validateMnemonic(normalized, wordlist)) {
    throw new Error('extra.debugMnemonic failed BIP-39 validation');
  }

  return normalized;
}

/**
 * Securely stores the user's mnemonic phrase
 * @param mnemonic The 12-word mnemonic phrase to store
 * @returns Promise<boolean> True if stored successfully, false otherwise
 */
export async function storeMnemonic(mnemonic: string): Promise<boolean> {
  if (!mnemonic || typeof mnemonic !== 'string') {
    nostrLog.error('nostr.secure.store_mnemonic_failed', {
      error: 'Invalid mnemonic provided',
    });
    return false;
  }
  const words = mnemonic.trim().split(' ');
  if (words.length !== 12) {
    nostrLog.error('nostr.secure.store_mnemonic_failed', {
      error: 'Mnemonic must be exactly 12 words',
    });
    return false;
  }
  // Reject mnemonics that fail the BIP-39 wordlist or checksum: a single
  // mistyped word on restore otherwise persists, derives a wrong identity,
  // and silently strands the user's funds against the correct mnemonic.
  if (!bip39.validateMnemonic(mnemonic, wordlist)) {
    nostrLog.error('nostr.secure.store_mnemonic_failed', {
      error: 'Mnemonic failed BIP-39 validation',
    });
    return false;
  }

  return secureSet(STORAGE_KEYS.USER_MNEMONIC, mnemonic, 'store_mnemonic');
}

// Single-flight guard: SecureStore reads with requireAuthentication:true
// (IOS_SECURE_OPTIONS) trigger a FaceID/TouchID prompt per call. Multiple
// concurrent boot-time callers (useMnemonic hydration, NostrKeysProvider
// derivation, AppGate reinstall-detection) must share one prompt, not race
// to issue several. Mirrors `inflightEnsureMnemonic` below.
let inflightRetrieveMnemonic: Promise<string | null> | null = null;

/**
 * Retrieves the user's mnemonic phrase from secure storage. The same BIP-39
 * gate that storeMnemonic enforces on the write side is re-checked here:
 * historical bad writes from prior app versions and rare SecureStore
 * corruption both produce a 12-word string with a bad checksum, and a silent
 * wrong-identity derivation is worse than a loud null. Bad reads are NOT
 * auto-deleted — the user is the only holder of the seed, so a corrupt blob
 * is surfaced to the recovery path instead of being destroyed.
 *
 * Concurrent callers share one in-flight promise so a single FaceID prompt
 * resolves the whole boot wave.
 */
export function retrieveMnemonic(): Promise<string | null> {
  if (inflightRetrieveMnemonic) {
    return inflightRetrieveMnemonic;
  }
  inflightRetrieveMnemonic = retrieveMnemonicInner().finally(() => {
    inflightRetrieveMnemonic = null;
  });
  return inflightRetrieveMnemonic;
}

async function retrieveMnemonicInner(): Promise<string | null> {
  const result = await secureGetResult(STORAGE_KEYS.USER_MNEMONIC);
  if (result.kind === 'error') {
    lockMnemonic(result.error);
    return null;
  }
  if (result.kind === 'absent') return null;
  const { value } = result;
  if (!bip39.validateMnemonic(value, wordlist)) {
    nostrLog.warn('nostr.secure.mnemonic_corrupt');
    return null;
  }
  return value;
}

/**
 * Source of a generated mnemonic — used by ensureMnemonicExists to decide
 * whether the seed was actually created by this app installation (`fresh`)
 * or injected from outside (`debug`, simulating an existing user).
 */
type GeneratedMnemonic = { mnemonic: string; source: 'fresh' | 'debug' };

/**
 * Generates a new 12-word mnemonic phrase
 * @returns Promise<GeneratedMnemonic> The generated mnemonic and its source
 */
async function generateMnemonic(): Promise<GeneratedMnemonic> {
  try {
    const debugMnemonic = getDebugMnemonicOverride();
    if (debugMnemonic) {
      nostrLog.debug('nostr.secure.using_debug_mnemonic');
      return { mnemonic: debugMnemonic, source: 'debug' };
    }

    // Generate 128 bits of entropy (16 bytes) for a 12-word mnemonic
    const entropy = new Uint8Array(16);
    crypto.getRandomValues(entropy);

    // Generate mnemonic from entropy
    const mnemonic = bip39.entropyToMnemonic(entropy, wordlist);

    nostrLog.info('nostr.secure.mnemonic_generated');
    return { mnemonic, source: 'fresh' };
  } catch (error) {
    nostrLog.error('nostr.secure.generate_mnemonic_failed', { error: redactError(error) });
    throw new Error('Failed to generate mnemonic');
  }
}

// Single-flight guard: concurrent callers (boot races, legacy-bootstrap,
// React StrictMode double-invoke) all observe the same generate+store
// outcome instead of each generating a fresh mnemonic and racing to overwrite.
let inflightEnsureMnemonic: Promise<string | null> | null = null;

// Inspect durable metadata, not the possibly unhydrated Zustand defaults.
// Only an explicitly empty profile list is evidence of a fresh installation.
const EmptyProfileEnvelope = z.object({
  state: z.object({ profiles: z.array(z.unknown()).length(0) }),
});

/**
 * Generates and stores a new mnemonic if none exists
 * @returns Promise<string | null> The mnemonic (existing or newly generated), or null if failed
 */
export function ensureMnemonicExists(): Promise<string | null> {
  if (inflightEnsureMnemonic) {
    return inflightEnsureMnemonic;
  }
  inflightEnsureMnemonic = ensureMnemonicExistsInner().finally(() => {
    inflightEnsureMnemonic = null;
  });
  return inflightEnsureMnemonic;
}

async function ensureMnemonicExistsInner(): Promise<string | null> {
  try {
    if (useSecureStoreState.getState().secureStoreState === 'locked') return null;
    // Check if mnemonic already exists
    const existingMnemonic = await retrieveMnemonic();
    if (existingMnemonic) {
      nostrLog.debug('nostr.secure.mnemonic_exists');
      return existingMnemonic;
    }

    // retrieveMnemonic returns null for both "no value stored" and
    // "value stored but BIP-39 invalid". Before falling through to
    // generate-and-store (which SecureStore.setItemAsync semantics would
    // overwrite the existing blob), peek at the raw entry. If a value is
    // there but failed validation, refuse to overwrite — the user is the
    // only holder of the seed and a silent identity replacement strands
    // any funds derived from the corrupt mnemonic. Surface a loud failure
    // so the user can reinstall and restore from backup with the
    // correctly-typed mnemonic.
    if (useSecureStoreState.getState().secureStoreState === 'locked') return null;
    const rawExisting = await secureGetResult(STORAGE_KEYS.USER_MNEMONIC);
    if (rawExisting.kind === 'error') {
      lockMnemonic(rawExisting.error);
      return null;
    }
    if (rawExisting.kind === 'value') {
      nostrLog.error('nostr.secure.refusing_overwrite_corrupt_mnemonic');
      lockMnemonic(new Error('Stored mnemonic is invalid'));
      return null;
    }

    // Android backup can restore account metadata without any SecureStore
    // entry. A successful null read is not permission to replace that root.
    // Keep the account rows and database intact for explicit phrase recovery.
    try {
      const profiles = await AsyncStorage.getItem('profile-store');
      if (profiles !== null && !EmptyProfileEnvelope.safeParse(JSON.parse(profiles)).success) {
        lockMnemonic(new Error('Saved accounts require their recovery phrase'));
        return null;
      }
    } catch (error) {
      lockMnemonic(error);
      return null;
    }

    // A phone coming straight from a release before 0.0.45 has its phrase in
    // the old redux row and nowhere else. Take that phrase as the root rather
    // than hand the user a new wallet over the old one. If the row had a
    // wallet whose phrase cannot be read, ask for the phrase instead.
    let reduxEra: ReduxEraRoot;
    try {
      reduxEra = readReduxEraRoot(await AsyncStorage.getItem(REDUX_ERA_ROW));
    } catch (error) {
      lockMnemonic(error);
      return null;
    }
    if (reduxEra.kind === 'unreadable') {
      lockMnemonic(new Error('Earlier wallet requires its recovery phrase'));
      return null;
    }
    if (reduxEra.kind === 'phrase') {
      // seedCreatedAt stays unset: this install did not create the phrase, so
      // startup offers a restore from the mints. The old proofs stay in the
      // row until `cashu/legacyEcashClaim` has claimed them (ADR 32).
      if (!(await storeMnemonic(reduxEra.mnemonic))) {
        nostrLog.error('nostr.secure.store_redux_era_mnemonic_failed');
        return null;
      }
      nostrLog.info('nostr.secure.mnemonic_stored', { source: 'redux_era' });
      return reduxEra.mnemonic;
    }

    // Generate new mnemonic
    nostrLog.info('nostr.secure.generating_mnemonic');
    const generated = await generateMnemonic();

    // Mark seedCreatedAt BEFORE storing the mnemonic so a crash in the narrow
    // window between mark and store still leaves a recoverable invariant: the
    // next boot sees no mnemonic, regenerates, and remarks. Marking after the
    // store would risk a crash window where retrieveMnemonic succeeds but
    // seedCreatedAt is null forever — a genuine fresh install indistinguishable
    // from a restore.
    //
    // Only mark for *fresh* seeds. Debug-injected seeds via the
    // `extra.debugMnemonic` override must look like a pre-existing seed so the
    // dev environment can exercise the restore-gate flow on every clean install.
    if (generated.source === 'fresh') {
      try {
        const { useWalletLifecycleStore } =
          await import('@/shared/stores/global/walletLifecycleStore');
        useWalletLifecycleStore.getState().markSeedCreatedNow();
      } catch (markError) {
        nostrLog.warn('nostr.secure.mark_seed_created_failed', { error: redactError(markError) });
      }
    } else {
      nostrLog.info('nostr.secure.skip_mark_seed_created', {
        reason: 'debug_mnemonic_treated_as_pre_existing',
      });
    }

    // Store the new mnemonic
    const stored = await storeMnemonic(generated.mnemonic);
    if (!stored) {
      nostrLog.error('nostr.secure.store_new_mnemonic_failed');
      return null;
    }

    nostrLog.info('nostr.secure.mnemonic_stored', { source: generated.source });
    return generated.mnemonic;
  } catch (error) {
    nostrLog.error('nostr.secure.ensure_mnemonic_failed', { error: redactError(error) });
    return null;
  }
}

/**
 * Clears all data from secure storage including per-account keys.
 *
 * The caller supplies the indexes/pubkeys it knows about, but expo-secure-store
 * has no listKeys API and profileStore can drift from SecureStore (migrations
 * dropping indexes, partially-written imported_nsec_{pubkey} from a crashed
 * addProfile, pre-release builds with retired indexes). The persistent
 * secure_key_index built up by every prior secureSet call closes that gap so
 * a 'Delete All' actually deletes everything we ever wrote, not just what the
 * current profileStore happens to remember.
 *
 * @param accountIndexes Explicit list of account indexes to clear.
 * @param importedPubkeys Hex pubkeys of imported profiles whose nsec records should be deleted.
 * @param profilePubkeys Hex pubkeys of every profile, for keys named by pubkey that were never indexed.
 * @returns Promise<boolean> True if cleared successfully, false otherwise
 */
export async function clearAllSecureData(
  accountIndexes: number[],
  importedPubkeys: string[] = [],
  profilePubkeys: readonly string[] = []
): Promise<boolean> {
  const clear = await prepareSecureDataReset(accountIndexes, importedPubkeys, profilePubkeys);
  if (clear === 'damaged') throw new Error('A saved secure record is damaged');
  return clear();
}

/** A vault's chunk counts, or null when its manifest reads but does not parse. */
function parseVaultManifest(raw: string): readonly [number, number] | null {
  try {
    return SecureVaultManifest.parse(JSON.parse(raw)).slots;
  } catch {
    return null;
  }
}

/**
 * The chunks of a vault whose manifest cannot say how many there are: each
 * slot from 0 up to the first one missing. A vault writes its chunks in that
 * order, and `clear` below deletes them from the end, so the run is unbroken.
 */
async function probeVaultChunks(manifestKey: string): Promise<string[]> {
  const found: string[] = [];
  for (const slot of [0, 1]) {
    // No further than a manifest could count.
    for (let index = 0; index < 100_000; index++) {
      const key = secureVaultChunkKey(manifestKey, slot, index);
      if ((await readSensitiveValue(key)) === null) break;
      found.push(key);
    }
  }
  return found;
}

/**
 * Read every deletion manifest before the caller destroys any wallet database.
 *
 * `'damaged'` when the key list or a vault manifest reads but does not parse:
 * nothing can then prove what else is saved, and nothing is deleted. A
 * keychain that does not answer throws instead; that passes, and a retry is
 * the answer to it.
 *
 * `pastDamage` is the person's second confirmation after that refusal. A
 * damaged list then gives up whatever key names are still legible in it, with
 * every vault these profiles could have (`vaultNames`), and a damaged manifest
 * has its chunks probed. A key only the damaged record named stays behind, and
 * the screen that asks has to say so (ADR 0020).
 */
export async function prepareSecureDataReset(
  accountIndexes: number[],
  importedPubkeys: string[] = [],
  profilePubkeys: readonly string[] = [],
  pastDamage?: { vaultNames: readonly string[] }
): Promise<(() => Promise<boolean>) | 'damaged'> {
  await keyIndexQueue;
  const callerKeys: string[] = [
    STORAGE_KEYS.USER_MNEMONIC,
    STORAGE_KEYS.MIGRATIONS_COMPLETE_LEGACY,
  ];

  for (const i of accountIndexes) {
    callerKeys.push(
      migrationsCompleteKey(i),
      derivedKeysKey(i),
      cashuMnemonicKey(i),
      cashuSeedKey(i)
    );
  }

  for (const pubkey of importedPubkeys) {
    callerKeys.push(importedNsecKey(pubkey));
  }

  // Remote Login's secrets: its bunker secrets were written outside the index.
  callerKeys.push(...legacyNip46SecureKeys(profilePubkeys));

  // Union with the bookkeeping index so orphaned keys (drift between
  // profileStore and SecureStore) get deleted alongside the caller-supplied
  // list. Belt-and-braces: if the index is absent (older install) the caller
  // list still wipes the well-known keys.
  const rawIndex = await readSensitiveValue(STORAGE_KEYS.KEY_INDEX);
  let indexed = rawIndex === null ? [] : parseKeyIndex(rawIndex);
  if (!indexed) {
    if (!pastDamage) return 'damaged';
    indexed = [
      ...Array.from(rawIndex!.matchAll(/"([A-Za-z0-9._-]+)"/g), (match) => match[1]),
      ...profilePubkeys
        .filter(isNostrPubkeyHex)
        .flatMap((pubkey) =>
          pastDamage.vaultNames.map((name) => secureVaultManifestKey(pubkey, name))
        ),
    ];
  }
  const allKeys = Array.from(new Set([...callerKeys, ...indexed]));

  const chunkKeys: string[] = [];
  const probedChunkKeys: string[] = [];
  for (const key of allKeys) {
    if (!key.startsWith('routstr_v1_') || !key.endsWith('_manifest')) continue;
    const raw = await readSensitiveValue(key);
    if (raw === null) continue;
    const slots = parseVaultManifest(raw);
    if (!slots) {
      if (!pastDamage) return 'damaged';
      probedChunkKeys.push(...(await probeVaultChunks(key)));
      continue;
    }
    for (let slot = 0; slot < slots.length; slot++) {
      for (let index = 0; index < slots[slot]; index++) {
        chunkKeys.push(secureVaultChunkKey(key, slot, index));
      }
    }
  }

  return async () => {
    // Last first and one at a time: a deletion that fails leaves a run the
    // next probe finds whole.
    for (const key of probedChunkKeys.reverse()) {
      if (!(await secureDelete(key, 'clear_recovery_chunk'))) return false;
    }
    // Keep manifests until all their chunks are gone, so a failed wipe is retryable.
    const chunks = await Promise.all(
      chunkKeys.map((key) => secureDelete(key, 'clear_recovery_chunk'))
    );
    if (!chunks.every(Boolean)) return false;
    const results = await Promise.all(allKeys.map((key) => secureDelete(key, 'clear_key')));
    const allOk =
      results.every(Boolean) && (await secureDelete(STORAGE_KEYS.KEY_INDEX, 'clear_index'));
    if (allOk) nostrLog.info('nostr.secure.all_data_cleared', { count: allKeys.length });
    else nostrLog.warn('nostr.secure.all_data_cleared_with_errors', { count: allKeys.length });
    return allOk;
  };
}

// ── Derived Keys Cache ──────────────────────────────────────────

function derivedKeysKey(accountIndex: number): string {
  assertAccountIndex(accountIndex);
  return `${STORAGE_KEYS.DERIVED_KEYS_PREFIX}${accountIndex}`;
}

function cashuMnemonicKey(accountIndex: number): string {
  assertAccountIndex(accountIndex);
  return `${STORAGE_KEYS.CASHU_MNEMONIC_PREFIX}${accountIndex}`;
}

/**
 * 64-bit truncated SHA-256 of the mnemonic, hex-encoded. Used to bind cached
 * derived-keys / cashu-mnemonic / cashu-seed blobs to a specific mnemonic so a
 * fresh restore (different mnemonic, same SecureStore residue) cannot
 * accidentally serve the prior install's identity from cache.
 *
 * Birthday-bound collisions on the previous 32-bit djb2 fingerprint were
 * ~65K mnemonics — small enough that an Apple family-share install chain
 * could see real wrong-identity cache hits. 64 bits puts the bound at ~4B
 * which is comfortably outside any realistic single-device population. The
 * value is only ever compared for equality, so a mismatch on existing
 * stored blobs triggers a one-shot cache miss + re-derivation on the next
 * cold start — no schema bump or migration is needed.
 */
export function hashMnemonic(mnemonic: string): string {
  return bytesToHex(sha256(utf8ToBytes(mnemonic))).slice(0, 16);
}

export function storeDerivedKeys(accountIndex: number, keys: CachedDerivedKeys): Promise<boolean> {
  return secureSet(derivedKeysKey(accountIndex), JSON.stringify(keys), 'store_keys');
}

// The shape each cache must have to be used. A blob of any other shape is
// read as absent by `readAccountSecretsUnchanged` and left where it is; the
// next cache write, made only once the account has passed its check, replaces it.
const HEX_64 = /^[0-9a-fA-F]{64}$/;
const DerivedKeysCache = z.object({
  npub: z.string().startsWith('npub1'),
  nsec: z.string().startsWith('nsec1'),
  pubkey: z.string().regex(HEX_64),
  privateKeyHex: z.string().regex(HEX_64),
  mnemonicHash: z.string(),
});
const CashuMnemonicCache = z.object({
  value: z.string().refine((phrase) => bip39.validateMnemonic(phrase, wordlist)),
  mnemonicHash: z.string(),
});

/** Throws a plain error: a zod error could carry the secret fields into the log. */
function parseCache<T>(schema: z.ZodType<T>, raw: string, name: string): T {
  const parsed = schema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error(`${name} cache has the wrong shape`);
  return parsed.data;
}

export function storeCashuMnemonic(
  accountIndex: number,
  cashuMnemonicValue: string,
  mnemonicHash: string
): Promise<boolean> {
  const payload = JSON.stringify({ value: cashuMnemonicValue, mnemonicHash });
  return secureSet(cashuMnemonicKey(accountIndex), payload, 'store_cashu_mnemonic');
}

// ── Cashu Seed Cache ────────────────────────────────────────────
// Caches the 64-byte PBKDF2-derived seed so we skip the ~5s derivation on warm starts.

function cashuSeedKey(accountIndex: number): string {
  assertAccountIndex(accountIndex);
  return `${STORAGE_KEYS.CASHU_SEED_PREFIX}${accountIndex}`;
}

export function storeCashuSeed(
  accountIndex: number,
  seed: Uint8Array,
  mnemonicHash: string
): Promise<boolean> {
  const payload = JSON.stringify({ hex: bytesToHex(seed), mnemonicHash });
  return secureSet(cashuSeedKey(accountIndex), payload, 'store_cashu_seed');
}

export async function retrieveCashuSeed(
  accountIndex: number
): Promise<{ seed: Uint8Array; mnemonicHash: string } | null> {
  const key = cashuSeedKey(accountIndex);
  const raw = await secureGet(key, 'retrieve_cashu_seed');
  if (!raw) return null;
  return parseOrSelfHeal(raw, key, 'retrieve_cashu_seed', (s) => {
    const parsed = JSON.parse(s) as { hex: string; mnemonicHash: string };
    const seed = hexToBytes(parsed.hex);
    // Cashu BIP39 seed is exactly 64 bytes; anything else is a corrupt blob.
    // Treating short/long buffers as cache-hit would derive a plausible-but-
    // wrong seed and strand deterministic proof counters.
    if (seed.length !== 64) {
      throw new Error(`cashu seed wrong length: ${seed.length}`);
    }
    return { seed, mnemonicHash: parsed.mnemonicHash };
  });
}

/** What secure storage holds for one account, as the integrity check reads it. */
export interface StoredAccountSecrets {
  importedNsec: string | null;
  derivedKeys: CachedDerivedKeys | null;
  walletPhrase: { value: string; mnemonicHash: string } | null;
  walletSeed: { seed: Uint8Array; mnemonicHash: string } | null;
  /**
   * The `nsec` inside `derived_keys_<i>`, read even when the rest of the blob
   * is the wrong shape. Recovery information shows it; nothing loads from it.
   */
  keptDerivedNsec: string | null;
}

/**
 * Read an account's stored secrets and change nothing. Unlike the `retrieve*`
 * readers, a blob of the wrong shape is left where it is and read as absent:
 * only a well-formed value that disagrees is evidence of a mismatch, and
 * a check that deleted what it was checking could destroy the only copy of a
 * key. `importedPubkey` is the row's key when the account is imported.
 */
export async function readAccountSecretsUnchanged(
  accountIndex: number,
  importedPubkey: string | null
): Promise<StoredAccountSecrets> {
  const parse = <T>(raw: string | null, read: (raw: string) => T): T | null => {
    if (!raw) return null;
    try {
      return read(raw);
    } catch {
      return null;
    }
  };
  const [keys, phrase, seed, nsec] = await Promise.all([
    secureGet(derivedKeysKey(accountIndex), 'integrity_read_keys'),
    secureGet(cashuMnemonicKey(accountIndex), 'integrity_read_cashu_mnemonic'),
    secureGet(cashuSeedKey(accountIndex), 'integrity_read_cashu_seed'),
    importedPubkey && isNostrPubkeyHex(importedPubkey)
      ? secureGet(importedNsecKey(importedPubkey), 'integrity_read_nsec')
      : null,
  ]);
  return {
    importedNsec: nsec,
    derivedKeys: parse(keys, (raw) => {
      const cache = parseCache(DerivedKeysCache, raw, 'derived keys');
      if (!derivedKeysAreWellFormed(cache)) throw new Error('derived keys cache holds no key');
      return cache;
    }),
    keptDerivedNsec: parse(keys, (raw) => {
      const nsec = (JSON.parse(raw) as { nsec?: unknown }).nsec;
      return typeof nsec === 'string' ? nsec : null;
    }),
    walletPhrase: parse(phrase, (raw) => parseCache(CashuMnemonicCache, raw, 'cashu mnemonic')),
    walletSeed: parse(seed, (raw) => {
      const parsed = JSON.parse(raw) as { hex: string; mnemonicHash: string };
      if (typeof parsed.mnemonicHash !== 'string') throw new Error('cashu seed cache has no hash');
      const seed = hexToBytes(parsed.hex);
      // The same rule as `retrieveCashuSeed`: anything but 64 bytes is not a
      // seed. It says nothing about which wallet this is, so it reads as absent.
      if (seed.length !== 64) throw new Error('cashu seed cache has the wrong length');
      return { seed, mnemonicHash: parsed.mnemonicHash };
    }),
  };
}

// ── Migrations Complete Flag (per-account) — tombstone ──────────
// Nothing reads or writes these any more; the migration gate that set them is
// gone. The key helper survives for one reason: every install that shipped
// before the removal still has `migrations_complete_*` records sitting in its
// keychain, and 'Delete All' must keep deleting them. Drop this and those
// records are orphaned forever.

function migrationsCompleteKey(accountIndex: number): string {
  return `${STORAGE_KEYS.MIGRATIONS_COMPLETE_PREFIX}${accountIndex}`;
}

// ── Imported Nsec Storage ───────────────────────────────────────

function importedNsecKey(pubkeyHex: string): string {
  assertPubkeyHex(pubkeyHex);
  return `${STORAGE_KEYS.IMPORTED_NSEC_PREFIX}${pubkeyHex}`;
}

export function storeImportedNsec(pubkeyHex: string, nsecValue: string): Promise<boolean> {
  return secureSet(importedNsecKey(pubkeyHex), nsecValue, 'store_nsec');
}

export function retrieveImportedNsec(pubkeyHex: string): Promise<string | null> {
  return secureGet(importedNsecKey(pubkeyHex), 'retrieve_nsec');
}

// ── Hooks ───────────────────────────────────────────────────────

interface UseMnemonicReturn {
  value: string | null;
  loading: boolean;
  refresh: () => Promise<void>;
}

/**
 * React hook over `retrieveMnemonic`. Auto-loads on mount when `autoLoad` is
 * true (default). The mnemonic is the only key consumed via a hook today; if
 * other keys grow consumers, generalize then.
 */
export function useMnemonic(autoLoad: boolean = true): UseMnemonicReturn {
  const [value, setValue] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(autoLoad);
  const refresh = useCallback(async () => {
    setLoading(true);
    let stored: string | null;
    try {
      stored = await retrieveMnemonic();
    } catch (error) {
      // try/catch rather than try/finally: the React Compiler bails on a
      // `try` with no `catch`.
      setLoading(false);
      throw error;
    }
    // Null is "nothing stored" or a read that failed. A failed read has
    // already locked the secure store (`useSecureStoreState`), which is where
    // a caller tells the two apart.
    setValue(stored);
    setLoading(false);
  }, []);

  useEffect(() => {
    if (!autoLoad) return;
    // Nobody awaits this read. A keychain failure never rejects: it locks the
    // secure store inside `retrieveMnemonic`. What can reject is the
    // development-only seed export, which must not look like locked keys.
    refresh().catch((error: unknown) => {
      nostrLog.warn('nostr.secure.mnemonic_autoload_failed', { error: redactError(error) });
    });
  }, [autoLoad, refresh]);

  return { value, loading, refresh };
}

/** Read and validate the account's manifests before any destructive step. */
export async function prepareProfileSecureRemoval(
  accountIndex: number,
  pubkey: string,
  vaultNames: readonly string[]
): Promise<() => Promise<void>> {
  assertAccountIndex(accountIndex);
  assertPubkeyHex(pubkey);
  await keyIndexQueue;
  const indexed = await readKeyIndex();
  const keys = new Set([
    derivedKeysKey(accountIndex),
    cashuMnemonicKey(accountIndex),
    cashuSeedKey(accountIndex),
    migrationsCompleteKey(accountIndex),
    importedNsecKey(pubkey),
  ]);
  const chunks: string[] = [];
  const manifests = new Set([
    ...vaultNames.map((name) => secureVaultManifestKey(pubkey, name)),
    ...indexed.filter((key) => key.startsWith(`routstr_v1_${pubkey}_`)),
  ]);
  for (const key of manifests) {
    // Every indexed vault must have a readable manifest; unclassified records refuse.
    if (!key.endsWith('_manifest')) throw new Error('Unclassified account recovery record');
    const raw = await readSensitiveValue(key);
    if (raw === null) continue;
    const manifest = SecureVaultManifest.parse(JSON.parse(raw));
    function empty(record: unknown): boolean {
      if (record === null) return true;
      if (Array.isArray(record)) return record.length === 0;
      if (typeof record === 'object') return Object.values(record).every(empty);
      return false;
    }
    if (manifest.generation === null) throw new Error('Uncommitted account recovery record');
    for (let slot = 0; slot < manifest.slots.length; slot++) {
      let value = '';
      for (let index = 0; index < manifest.slots[slot]; index++) {
        const chunk = secureVaultChunkKey(key, slot, index);
        chunks.push(chunk);
        const part = await readSensitiveValue(chunk);
        if (part === null) throw new Error('Incomplete account recovery record');
        value += part;
      }
      if (
        slot === manifest.generation % 2 &&
        bytesToHex(sha256(utf8ToBytes(value))) !== manifest.digest
      )
        throw new Error('Corrupt account recovery record');
      // Retained alternate generations may also contain bearer proofs. Never guess spentness.
      if (value !== '') {
        try {
          if (empty(JSON.parse(value))) continue;
        } catch {
          // A damaged migration archive may contain credentials. Suppress parser excerpts.
        }
        throw new Error('Account recovery requires review');
      }
    }
    keys.add(key);
  }
  return async () => {
    // Delete chunks before manifests; retaining the manifest makes retry enumeration safe.
    for (const key of [...chunks, ...keys]) {
      if (!(await secureDelete(key, 'remove_profile')))
        throw new Error('Account key deletion failed');
    }
    // Keep the shared index and mnemonic: missing entries are harmless deletion hints.
  };
}
