import {
  profilePersistWrite,
  trackProfilePersistWrite,
} from '@/shared/lib/persist/profileWriteBarrier';
import { z } from 'zod';
import type { StateStorage } from 'zustand/middleware';

import {
  NoProfileYetError,
  captureProfileStorageOwner,
  createProfileScopedStorage,
  profileStorageOwnerAppears,
} from '@/shared/lib/cashu/profileScopedStorage';
import { mintLocalId } from '@/shared/lib/id';
import { RELEASED_DEFAULT_NODE } from './providers';
import { PersistedLineupSchema } from './lineup';
import { createSecureVault } from '../persist/secureVault';

const Envelope = z.looseObject({ state: z.record(z.string(), z.unknown()) });
const Secrets = z.object({
  apiKey: z.string().max(8192).nullable().default(null),
  legacyAccounts: z
    .record(z.string().max(512), z.looseObject({ apiKey: z.string().max(8192) }))
    .default({}),
  pendingPayments: z
    .record(
      z.string().max(128),
      z.looseObject({
        encoded: z.string().max(65_536),
        nodeBaseUrl: z.string().max(512),
        operationId: z.string().max(128),
      })
    )
    .default({}),
});
const EMPTY = { apiKey: null, legacyAccounts: {}, pendingPayments: {} };
type SecretSet = z.infer<typeof Secrets>;
type AccountRow = SecretSet['legacyAccounts'][string];

/**
 * The plain copy holds credentials that differ from the vault's: a release
 * from before the vault ran again and saved its own. A load refuses, so
 * neither copy is replaced unseen, until the person asks for
 * `keepBothCopies`.
 */
export class RoutstrCredentialConflictError extends Error {
  constructor() {
    super('Conflicting provider credentials require recovery');
  }
}

/** The node a recovery row is asked at, as the store reads it: its own field, else its map key. */
const issuerOf = (key: string, row: AccountRow) =>
  typeof row.nodeBaseUrl === 'string' && row.nodeBaseUrl.length <= 512 ? row.nodeBaseUrl : key;
/** Marked as collected, as the store reads it. Anything else is still asked. */
const collected = (row: AccountRow) =>
  Number.isInteger(row.reclaimedAt) && (row.reclaimedAt as number) >= 0;

// Compare JSON objects by their fields while retaining the order of array values.
// Canonicalization is only for the conflict check, never for storage.
function comparableSecrets(secrets: SecretSet): string {
  return JSON.stringify(secrets, (_, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, (value as Record<string, unknown>)[key]])
        )
      : value
  );
}

function plainLiveIssuer(envelope: z.infer<typeof Envelope>): string | null {
  const { nodeBaseUrl, lastKnownLineup } = envelope.state;
  if (typeof nodeBaseUrl === 'string' && nodeBaseUrl.length <= 512) return nodeBaseUrl;
  // getItem supplies version 1 for an unversioned plain envelope.
  const version = envelope.version === undefined ? 1 : envelope.version;
  if (nodeBaseUrl == null && typeof version === 'number' && version < 2)
    return RELEASED_DEFAULT_NODE;
  return PersistedLineupSchema.safeParse(lastKnownLineup).data?.nodeBaseUrl ?? null;
}

/**
 * One set holding every key and recovery token of two copies that disagree.
 *
 * Each is the only route to money already paid, so none is dropped, and a key
 * is only ever sent to the node that issued it, so none is filed under a node
 * its own copy does not name:
 *
 * - The plain copy's live key stays live. The node saved beside it in that
 *   copy issued it, and the copy is handed on with that node unchanged.
 * - The vault's live key has no node saved in the vault. It is never paired
 *   with the plain copy's node: it is kept as a recovery row, the one that
 *   already names it, else one that names no node and is sent nowhere.
 * - The same key at the same node is one row. Where only one copy marks it
 *   collected, it stays to be asked again; asking is free and repeatable.
 * - A row or payment whose map key is taken by a different one gets a new
 *   key and keeps its node.
 *
 * Joining the result with the same plain copy again adds nothing, so a stop
 * between the two writes is safe.
 */
function bothCopies(vault: SecretSet, plain: SecretSet, liveIssuer: string | null): SecretSet {
  const legacyAccounts = { ...vault.legacyAccounts };
  // Without a plain archive row, the live key itself is evidence of activity.
  // Where both archives have a row, the loop below reconciles their marks.
  if (
    plain.apiKey &&
    liveIssuer !== null &&
    !Object.entries(plain.legacyAccounts).some(
      ([key, row]) => row.apiKey === plain.apiKey && issuerOf(key, row) === liveIssuer
    )
  ) {
    for (const [key, row] of Object.entries(legacyAccounts)) {
      if (row.apiKey === plain.apiKey && issuerOf(key, row) === liveIssuer && collected(row)) {
        legacyAccounts[key] = { ...row, reclaimedAt: null };
      }
    }
  }
  for (const [key, row] of Object.entries(plain.legacyAccounts)) {
    const node = issuerOf(key, row);
    const twin = Object.entries(legacyAccounts).find(
      ([heldKey, held]) => held.apiKey === row.apiKey && issuerOf(heldKey, held) === node
    );
    if (twin) {
      if (collected(twin[1]) && !collected(row)) {
        legacyAccounts[twin[0]] = { ...row, nodeBaseUrl: node };
      }
    } else if (Object.hasOwn(legacyAccounts, key)) {
      legacyAccounts[mintLocalId('routstr-account')] = { ...row, nodeBaseUrl: node };
    } else legacyAccounts[key] = row;
  }
  const displaced = vault.apiKey !== plain.apiKey ? vault.apiKey : null;
  if (displaced !== null && !Object.values(legacyAccounts).some((r) => r.apiKey === displaced)) {
    // `unknown` is the key the store files a key with no node under.
    const free = !Object.hasOwn(legacyAccounts, 'unknown');
    legacyAccounts[free ? 'unknown' : mintLocalId('routstr-account')] = { apiKey: displaced };
  }
  const pendingPayments = { ...vault.pendingPayments };
  for (const [id, payment] of Object.entries(plain.pendingPayments)) {
    const held = Object.values(pendingPayments).some(
      (p) =>
        p.encoded === payment.encoded &&
        p.nodeBaseUrl === payment.nodeBaseUrl &&
        p.operationId === payment.operationId
    );
    if (held) continue;
    const free = !Object.hasOwn(pendingPayments, id);
    pendingPayments[free ? id : mintLocalId('routstr-payment')] = payment;
  }
  return { apiKey: plain.apiKey, legacyAccounts, pendingPayments };
}

/** Inspect legacy plaintext payment fields without hydrating or migrating the account. */
export function assertRoutstrStorageEmptyForRemoval(raw: string | null): void {
  if (raw === null) return;
  const envelope = Envelope.parse(JSON.parse(raw));
  const secrets = Secrets.parse(envelope.state);
  if (
    secrets.apiKey !== null ||
    Object.keys(secrets.legacyAccounts).length > 0 ||
    Object.keys(secrets.pendingPayments).length > 0
  ) {
    throw new Error('Provider payment records require review');
  }
}

interface RoutstrPersistenceOptions {
  /**
   * Called once when a load found no account and one has since appeared, so
   * the store can load again. Without it the store would stay on what it read
   * before the account existed: nothing.
   */
  onFirstAccount?: () => void;
}

interface RoutstrPersistence extends StateStorage {
  /**
   * Join two copies that disagree into the vault and clear the plain copy,
   * for the account that is active now. Run only when a person asks; the
   * store loads again afterwards. Throws, with both copies as they were, when
   * the vault cannot be written.
   */
  keepBothCopies: (name: string) => Promise<void>;
}

/** Keep credentials out of the chat blob without changing its public store shape. */
export function createRoutstrPersistence(
  options: RoutstrPersistenceOptions = {}
): RoutstrPersistence {
  const queues = new Map<string, Promise<void>>();
  /**
   * Blobs this process has read. The store persists whatever it holds on every
   * `set`, hydrated or not, so a read that failed — the keychain is locked
   * when iOS launches the app in the background — leaves it holding defaults
   * that the first write after the unlock would put in place of the key, the
   * recovery tokens and every session. A blob may be created unread; it may
   * not be replaced unread.
   */
  const read = new Set<string>();
  /**
   * The account everything is filed under, or null before any account has a
   * row: the first launch, until the keys provider adds account 0. Other
   * per-account stores use the bare key in that window. This one cannot. The
   * vault is named by the account, and a bare blob from an old release may
   * hold a key in plain text that only a load for its account moves out.
   */
  async function ownerIfAny(): Promise<string | null> {
    try {
      return await captureProfileStorageOwner();
    } catch (error) {
      if (error instanceof NoProfileYetError) return null;
      throw error;
    }
  }
  let waitingForAccount = false;
  function run<T>(owner: string, action: () => Promise<T>): Promise<T> {
    const result = (queues.get(owner) ?? Promise.resolve()).then(action);
    queues.set(
      owner,
      result.then(
        () => {},
        () => {}
      )
    );
    return result;
  }

  async function load(owner: string, name: string, joinCopies = false) {
    // Persist's outer barrier owns and drains the whole secure-storage operation.
    const storage = createProfileScopedStorage(owner, true);
    const vault = createSecureVault(owner, name);
    const raw = await storage.getItem(name);
    const secure = await vault.read();
    const envelope = raw === null ? null : Envelope.parse(JSON.parse(raw));
    const legacy = Secrets.parse(envelope?.state ?? {});
    const hasLegacy =
      legacy.apiKey !== null ||
      Object.keys(legacy.legacyAccounts).length > 0 ||
      Object.keys(legacy.pendingPayments).length > 0;
    let secrets = secure === null ? EMPTY : Secrets.parse(JSON.parse(secure));
    if (envelope && hasLegacy) {
      const disagree = secure !== null && comparableSecrets(secrets) !== comparableSecrets(legacy);
      if (disagree && !joinCopies) throw new RoutstrCredentialConflictError();
      secrets = disagree ? bothCopies(secrets, legacy, plainLiveIssuer(envelope)) : legacy;
      await vault.write(JSON.stringify(secrets));
      // The secure generation is verified before the plaintext copy changes.
      await storage.setItem(
        name,
        JSON.stringify({ ...envelope, state: { ...envelope?.state, ...EMPTY } })
      );
    }
    return {
      storage,
      vault,
      envelope,
      secrets,
      secureRaw: hasLegacy ? JSON.stringify(secrets) : secure,
    };
  }

  return {
    getItem(name) {
      // Reads may migrate plaintext credentials. Drain that entire operation before switching.
      return trackProfilePersistWrite(
        (async () => {
          const owner = await ownerIfAny();
          if (owner === null) {
            // Nothing is filed under an account that does not exist. Report
            // nothing stored, and have the store load again once it does.
            if (!waitingForAccount) {
              waitingForAccount = true;
              void profileStorageOwnerAppears().then(() => {
                waitingForAccount = false;
                options.onFirstAccount?.();
              });
            }
            return null;
          }
          return run(owner, async () => {
            const { envelope, secrets } = await load(owner, name);
            read.add(`${owner}:${name}`);
            if (!envelope) {
              if (secrets === EMPTY) return null;
              // Only the vault is left: a reinstall that kept the keychain, or
              // a cleared chat store. 0.1.3, the last release at version 1,
              // had no vault, so this is given no version and the store runs
              // no migration over it. Stamped 1, the store took it for a 0.1.3
              // blob and filed the key under that release's default node.
              return JSON.stringify({ state: secrets });
            }
            return JSON.stringify({
              version: 1,
              ...envelope,
              state: { ...envelope.state, ...secrets },
            });
          });
        })()
      );
    },
    async setItem(name, value) {
      const owner = await ownerIfAny();
      // No account to file this under, and never the bare key. The store keeps
      // it in memory, and its next save after the account exists carries it.
      if (owner === null) return;
      return run(owner, async () => {
        const { storage, vault, secureRaw, envelope: stored } = await load(owner, name);
        if (!read.has(`${owner}:${name}`)) {
          if (stored !== null || secureRaw !== null) {
            throw new Error('Provider storage was never read; refusing to replace it');
          }
          read.add(`${owner}:${name}`);
        }
        const envelope = Envelope.parse(JSON.parse(value));
        const secrets = Secrets.parse(envelope.state);
        const nextSecrets = JSON.stringify(secrets);
        if (nextSecrets !== secureRaw) await vault.write(nextSecrets);
        await storage.setItem(
          name,
          JSON.stringify({ ...envelope, state: { ...envelope.state, ...EMPTY } })
        );
      });
    },
    async removeItem(name) {
      const owner = await ownerIfAny();
      if (owner === null) return;
      return run(owner, async () => {
        const { storage } = await load(owner, name);
        // Clearing a chat store is not evidence that a provider paid back its
        // balance. Retain recovery material until the explicit Delete All flow.
        await storage.removeItem(name);
      });
    },
    async keepBothCopies(name) {
      const owner = await ownerIfAny();
      if (owner === null) return;
      // Dropped during an account switch, like any save, and drained by one.
      await profilePersistWrite(() => run(owner, () => load(owner, name, true)));
    },
  };
}
