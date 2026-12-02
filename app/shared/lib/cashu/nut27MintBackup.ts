/**
 * @fileoverview NUT-27 Nostr mint backup: the codec.
 *
 * Wallets such as cashu.me back their mint list up to Nostr relays: a kind
 * `30078` addressable event (`d` = `mint-list`) whose content is the list,
 * NIP-44 v2 encrypted to itself, signed by a key derived from the wallet seed:
 * `SHA256(seed || UTF-8("cashu-mint-backup"))`, where `seed` is the 64-byte
 * BIP-39 seed of the Cashu mnemonic. The same seed restored anywhere derives
 * the same key, finds the event and reads the mints back.
 *
 * Pure and read-mostly: no relay I/O, nothing saved. Recovery discovery reads
 * backups through it (`fetchBackedUpMintUrls`); `encodeMintBackupEvent` exists
 * for interop tests and a later backup writer. What a relay returns is
 * untrusted: an event counts only when it is signed by the derived key and
 * decrypts. Its list is then read entry by entry, since another wallet wrote it.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import * as nip44 from 'nostr-tools/nip44';
import { finalizeEvent, getPublicKey, verifyEvent, type Event } from 'nostr-tools/pure';
import { z } from 'zod';

export const MINT_BACKUP_KIND = 30078;
const MINT_BACKUP_D_TAG = 'mint-list';
const DOMAIN_SEPARATOR = new TextEncoder().encode('cashu-mint-backup');
/** BIP-39 `mnemonicToSeed` output length. */
const SEED_BYTES = 64;
/** A backup is a short list; a longer one is read up to here. */
const MAX_BACKUP_MINTS = 200;
const MAX_MINT_URL_LENGTH = 2048;
/** NIP-44 v2 caps plaintext at 64 KiB; its base64 payload stays under this. */
const MAX_CONTENT_LENGTH = 100_000;
/** A backup carries a `d` tag and perhaps a `client` tag. Caps as for other relay events. */
const MAX_TAGS = 32;
const MAX_TAG_VALUES = 8;
const MAX_TAG_VALUE_LENGTH = 2048;

export interface MintBackupKeys {
  privateKey: Uint8Array;
  /** x-only, 32-byte hex: the event author to look for. */
  publicKeyHex: string;
}

const BackupMintUrl = z.string().min(1).max(MAX_MINT_URL_LENGTH);
const BackupTimestamp = z.number().int().nonnegative().optional();

/** The decrypted content. `timestamp` is optional: not every writer sets it. */
const MintBackupPayload = z.object({
  mints: z.array(BackupMintUrl).max(MAX_BACKUP_MINTS),
  timestamp: BackupTimestamp,
});
type MintBackupPayload = z.infer<typeof MintBackupPayload>;

/** A decoded backup. `createdAtSec` is the event's `created_at`: seconds, not ms. */
type MintBackup = MintBackupPayload & { createdAtSec: number };

/**
 * Another wallet's content, read entry by entry. A mint that is empty, too
 * long or not text costs that entry, and a list past the cap is cut to it:
 * one strict parse cost the whole backup, and recovery then found no mints.
 * `timestamp` is not used here, so one that is not whole seconds is dropped.
 * Null when there is no list, or a list with entries and none readable: that
 * is not a backup, and an older event may be.
 */
function readBackupPayload(json: unknown): MintBackupPayload | null {
  const listed = z.object({ mints: z.array(z.unknown()) }).safeParse(json);
  if (!listed.success) return null;
  const mints = listed.data.mints
    .filter((mint): mint is string => BackupMintUrl.safeParse(mint).success)
    .slice(0, MAX_BACKUP_MINTS);
  if (mints.length === 0 && listed.data.mints.length > 0) return null;
  const timestamp = BackupTimestamp.safeParse((json as { timestamp?: unknown }).timestamp);
  return timestamp.success && timestamp.data !== undefined
    ? { mints, timestamp: timestamp.data }
    : { mints };
}

/** Zod reads every item before it checks a length, so the count is checked first. */
const boundedArray = <Item extends z.ZodType>(item: Item, max: number) =>
  z.custom<unknown[]>((value) => Array.isArray(value) && value.length <= max).pipe(z.array(item));

/**
 * The event fields the codec reads, as a relay delivers them. Every field is
 * bounded: the shape is checked before the event is serialised and hashed, so
 * a relay cannot make that work as large as it likes.
 */
const MintBackupEventShape = z.object({
  id: z.string().regex(/^[0-9a-f]{64}$/),
  kind: z.literal(MINT_BACKUP_KIND),
  pubkey: z.string().regex(/^[0-9a-f]{64}$/),
  created_at: z.number().int().nonnegative(),
  content: z.string().max(MAX_CONTENT_LENGTH),
  tags: boundedArray(boundedArray(z.string().max(MAX_TAG_VALUE_LENGTH), MAX_TAG_VALUES), MAX_TAGS),
  sig: z.string().regex(/^[0-9a-f]{128}$/),
});

/** NUT-27 key pair for a wallet seed (the 64-byte BIP-39 seed). */
export function deriveMintBackupKeys(seed: Uint8Array): MintBackupKeys {
  if (seed.length !== SEED_BYTES) {
    throw new RangeError(`NUT-27 needs the ${SEED_BYTES}-byte BIP-39 seed`);
  }
  const combined = new Uint8Array(seed.length + DOMAIN_SEPARATOR.length);
  combined.set(seed);
  combined.set(DOMAIN_SEPARATOR, seed.length);
  const privateKey = sha256(combined);
  combined.fill(0);
  return { privateKey, publicKeyHex: getPublicKey(privateKey) };
}

/** The relay filter that finds a seed's backup. */
export function mintBackupFilter(publicKeyHex: string): {
  kinds: number[];
  authors: string[];
  '#d': string[];
} {
  return { kinds: [MINT_BACKUP_KIND], authors: [publicKeyHex], '#d': [MINT_BACKUP_D_TAG] };
}

function selfConversationKey(keys: MintBackupKeys): Uint8Array {
  return nip44.v2.utils.getConversationKey(keys.privateKey, keys.publicKeyHex);
}

/** A signed backup event for `mints`, as NUT-27 describes it. */
export function encodeMintBackupEvent(
  keys: MintBackupKeys,
  payload: MintBackupPayload,
  options: { createdAtSec: number; client?: string }
): Event {
  const plaintext = JSON.stringify(MintBackupPayload.parse(payload));
  return finalizeEvent(
    {
      kind: MINT_BACKUP_KIND,
      created_at: options.createdAtSec,
      tags: [['d', MINT_BACKUP_D_TAG], ...(options.client ? [['client', options.client]] : [])],
      content: nip44.v2.encrypt(plaintext, selfConversationKey(keys)),
    },
    keys.privateKey
  );
}

/**
 * The mint list in one relay event, or null when the event is not this seed's
 * backup: wrong kind or `d` tag, another author, a bad signature, content that
 * does not decrypt, or plaintext with no readable mint list.
 */
export function decodeMintBackupEvent(keys: MintBackupKeys, raw: unknown): MintBackup | null {
  const event = MintBackupEventShape.safeParse(raw);
  if (!event.success) return null;
  const { data } = event;
  if (data.pubkey !== keys.publicKeyHex) return null;
  if (!data.tags.some((tag) => tag[0] === 'd' && tag[1] === MINT_BACKUP_D_TAG)) return null;
  if (!verifyEvent({ ...data })) return null;
  let plaintext: string;
  try {
    plaintext = nip44.v2.decrypt(data.content, selfConversationKey(keys));
  } catch {
    return null;
  }
  let json: unknown;
  try {
    json = JSON.parse(plaintext);
  } catch {
    return null;
  }
  const payload = readBackupPayload(json);
  return payload && { ...payload, createdAtSec: data.created_at };
}

/**
 * The newest valid backup among relay events (addressable: the latest wins).
 * Equal `created_at` goes to the lowest event id (NIP-01), so the answer does
 * not depend on which relay answered first. A list `usable` turns down is
 * passed over like an unreadable one, so it cannot hide an older backup.
 */
export function latestMintBackup(
  keys: MintBackupKeys,
  events: readonly unknown[],
  usable: (mints: readonly string[]) => boolean = () => true
): MintBackup | null {
  let latest: { backup: MintBackup; id: string } | null = null;
  for (const raw of events) {
    const backup = decodeMintBackupEvent(keys, raw);
    if (!backup || !usable(backup.mints)) continue;
    // A decoded event passed `verifyEvent`, so its id is its hash.
    const id = (raw as { id: string }).id;
    if (
      !latest ||
      backup.createdAtSec > latest.backup.createdAtSec ||
      (backup.createdAtSec === latest.backup.createdAtSec && id < latest.id)
    ) {
      latest = { backup, id };
    }
  }
  return latest?.backup ?? null;
}
