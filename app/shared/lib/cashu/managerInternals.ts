// ---------------------------------------------------------------------------
// Manager internals — typed seam (sovran-app)
// ---------------------------------------------------------------------------
//
// coco-core's `Manager` exposes a curated public API (`mint`, `wallet`,
// `history`, `ops`, …) but several wallet flows still need access to fields
// that the public surface marks `private`: `proofRepository`, `walletService`,
// `meltOperationRepository`, and `transactionRunner`. Without a seam,
// each caller writes its own `(manager as unknown as { … })` cast, and a
// future coco rename silently breaks all of them.
//
// This module is the deep adapter for those reach-ins. Every cast is
// collapsed into one place behind a small typed interface. Callers depend on
// the helper signatures — not on the cast — so a coco internals change trips
// the type-checker here (one file) instead of breaking N callers at runtime.
//
// Lives in sovran-app rather than colada because every caller is
// sovran-side (cashu-manager bootstrap, recovery screen, rebalance plan,
// transactions hooks, wallet context provider). colada's own
// internals stay inside that package.
//
// When coco promotes any of these to its public API, delete the corresponding
// helper and migrate callers to the official accessor. Until then, this file
// is the only sanctioned place to reach past the `private` boundary.
//
// Historical trigger: repeated TS2341/private-reach-in failures across mint-op
// cleanup, migration, and reserved-proof paths. Keep future reach-ins here.

import {
  CocoInitializationError,
  Manager,
  type CocoConfig,
  type CoreProof,
  type CoreEvents,
  type MintOperation,
} from '@cashu/coco-core';
import { getSecretsFromSerializedOutputData } from '@cashu/coco-core/adapter';
import type { Wallet } from '@cashu/cashu-ts';
import { getKeysetUnits, getMintKeysets } from 'wallet';
import { cashuLog, initPhase, mintUrlLogFields } from '@/shared/lib/logger';

import { reportCocoApiFailure } from './cocoFeedback';

interface BackgroundOwner {
  start(): Promise<void>;
}

interface ManagerInternals {
  eventBus: { emit<E extends keyof CoreEvents>(event: E, payload: CoreEvents[E]): Promise<void> };
  initPlugins(): Promise<void>;
  mintOperationWatcher?: BackgroundOwner;
  proofStateWatcher?: BackgroundOwner;
  meltQuoteWatcher?: BackgroundOwner;
  mintOperationProcessor?: BackgroundOwner;
  meltSettlementProcessor?: BackgroundOwner;
  mintSwapOperationProcessor?: BackgroundOwner;
  proofRepository: {
    getReservedProofs(): Promise<CoreProof[]>;
    getProofsBySecrets(mintUrl: string, secrets: string[]): Promise<CoreProof[]>;
  };
  walletService: {
    getWallet(mintUrl: string, unit: string): Promise<Wallet>;
  };
  walletRestoreService: {
    restoreKeyset(mintUrl: string, wallet: Wallet, keysetId: string, unit?: string): Promise<void>;
  };
  /** Coco makes every change to an operation in one of these, one at a time. */
  transactionRunner: {
    run<T>(
      work: (tx: {
        mintOperations: {
          getById(id: string): Promise<MintOperation | null>;
          delete(id: string): Promise<void>;
        };
        proofs: { getProofsBySecrets(mintUrl: string, secrets: string[]): Promise<CoreProof[]> };
        /** The rebalance swap a mint operation or its quote belongs to, finished ones included. */
        mintSwapOperations: {
          getByChild(kind: 'mint', operationId: string): Promise<object | null>;
          getByQuote(
            kind: 'mint',
            quote: { mintUrl: string; method: string; quoteId: string }
          ): Promise<object | null>;
        };
      }) => Promise<T>
    ): Promise<T>;
  };
}

function internals(manager: Manager): ManagerInternals {
  return manager as unknown as ManagerInternals;
}

// Automatic trust release must inspect proofs and update trust on the same SQLite handle.
const sessionRepositories = new WeakMap<Manager, CocoConfig['repo']>();

export function runTrustStorage(manager: Manager) {
  const repo = sessionRepositories.get(manager);
  if (!repo) throw new Error('Wallet repositories unavailable for trust cleanup');
  return {
    repo,
    async notifyUntrusted(metadata: CoreEvents['mint:updated']) {
      const { eventBus } = internals(manager);
      await eventBus.emit('mint:untrusted', { mintUrl: metadata.mint.mintUrl });
      await eventBus.emit('mint:updated', metadata);
    },
  };
}

/**
 * Coco 540cb2f has one factory for local setup and network recovery. Its
 * owner selection is fixed at construction, and disabling owners still runs
 * startup recovery. Split the pinned startup sequence here so recovery and
 * automatic claims can wait for Sovran's restore gate. Keep this adapter in
 * sync with Manager.create and Manager.initialize when upgrading Coco.
 */
export async function openLocalCocoManager(config: CocoConfig): Promise<Manager> {
  await initPhase('CocoManager.reposInit', () => config.repo.init());
  const LocalManager = Manager as unknown as new (config: CocoConfig) => Manager;
  const manager = new LocalManager(config);
  try {
    await internals(manager).initPlugins();
    sessionRepositories.set(manager, config.repo);
    return manager;
  } catch (error) {
    try {
      await manager.dispose();
    } catch (cleanupError) {
      throw new CocoInitializationError(
        'Coco initialization failed and cleanup could not be confirmed',
        'unconfirmed',
        new AggregateError([error, cleanupError])
      );
    }
    throw new CocoInitializationError('Coco initialization failed', 'confirmed', error);
  }
}

/** Start Coco's existing owners and run its startup sweeps in upstream order. */
export async function startCocoOperationRecovery(
  manager: Manager,
  isLive: () => boolean
): Promise<void> {
  const owners = internals(manager);
  const run = async (name: string, work: () => Promise<unknown> | undefined) => {
    if (!isLive()) return;
    try {
      await initPhase(`Coco-bg.${name}`, async () => work());
    } catch (error) {
      reportCocoApiFailure(name, error);
    }
  };

  await run('reconcileLegacyMintQuotes', () => manager.reconcileLegacyMintQuotes());
  await run('mintOperationWatcher.start', () => owners.mintOperationWatcher?.start());
  await run('proofStateWatcher.start', () => owners.proofStateWatcher?.start());
  await run('meltQuoteWatcher.start', () => owners.meltQuoteWatcher?.start());
  await run('mintOperationProcessor.start', () => owners.mintOperationProcessor?.start());
  await run('meltSettlementProcessor.start', () => owners.meltSettlementProcessor?.start());
  await run('ops.send.recovery.run', () => manager.ops.send.recovery.run());
  await run('ops.melt.recovery.run', () => manager.ops.melt.recovery.run());
  await run('recoverPendingPaymentRequestReceiveAttempts', () =>
    manager.recoverPendingPaymentRequestReceiveAttempts()
  );
  await run('recoverPendingMintOperations', () => manager.recoverPendingMintOperations());
  await run('mintSwapOperationProcessor.start', () => owners.mintSwapOperationProcessor?.start());
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The id, unit, active flag and NUT-02 fee of each keyset Coco saved for a
 * mint, through the wallet's keyset reach-in (`wallet/src/core/keysetUnits.ts`):
 * local DB, no network. Throws when the read fails.
 */
export async function getMintKeysetFees(
  manager: Manager,
  mintUrl: string
): Promise<{ id?: string; unit?: string; active?: boolean; feePpk?: number }[]> {
  const keysets = await getMintKeysets(manager, mintUrl);
  return keysets.map(({ id, unit, active, feePpk }) => ({ id, unit, active, feePpk }));
}

/**
 * Units a mint actually holds keysets (with keys) for, through the wallet's
 * keyset reach-in — local DB read, no network. A mint can only issue units it
 * has keypairs for, regardless of what NUT-04/05 advertises.
 */
export async function getMintKeysetUnits(manager: Manager, mintUrl: string): Promise<string[]> {
  cashuLog.debug('cashu.manager_internals.keyset_units.start', {
    ...mintUrlLogFields(mintUrl),
  });
  try {
    const result = await getKeysetUnits(manager, mintUrl);
    cashuLog.debug('cashu.manager_internals.keyset_units.done', {
      ...mintUrlLogFields(mintUrl),
      units: result.join(','),
    });
    return result;
  } catch (error) {
    cashuLog.warn('cashu.manager_internals.keyset_units.failed', {
      ...mintUrlLogFields(mintUrl),
      error: errorMessage(error),
    });
    throw error;
  }
}

/**
 * The proofs this wallet stores under any of these secrets, in whatever state.
 * Local read, no network. Lets the redux-era claim tell a proof an earlier
 * release already imported from one the wallet has never seen.
 */
export function getStoredProofsBySecrets(
  manager: Manager,
  mintUrl: string,
  proofSecrets: string[]
): Promise<CoreProof[]> {
  return internals(manager).proofRepository.getProofsBySecrets(mintUrl, proofSecrets);
}

/** Wallet for one mint+unit, via the private WalletService (v2 caches per (mint, unit)). */
export async function getWallet(manager: Manager, mintUrl: string, unit: string): Promise<Wallet> {
  cashuLog.debug('cashu.manager_internals.wallet.start', { ...mintUrlLogFields(mintUrl), unit });
  try {
    const wallet = await internals(manager).walletService.getWallet(mintUrl, unit);
    cashuLog.debug('cashu.manager_internals.wallet.done', { ...mintUrlLogFields(mintUrl), unit });
    return wallet;
  } catch (error) {
    cashuLog.warn('cashu.manager_internals.wallet.failed', {
      ...mintUrlLogFields(mintUrl),
      error: errorMessage(error),
    });
    throw error;
  }
}

/**
 * Drop one pending mint operation that can never mint, in one of Coco's own
 * transactions. Returns whether it was dropped.
 *
 * Recovery calls this after a restore. A wallet restored from its phrase
 * counts its outputs from zero, so a receive prepared before the restore has
 * caught up is built on outputs the mint signed long ago, and the mint
 * refuses them. Left alone, Coco finds those outputs among the restored
 * proofs, marks the operation finished and never mints the invoice it was
 * for. Dropped, the invoice is minted by a new operation on fresh outputs
 * (`restoredPendingMint.test.ts` pins both). Coco has no public way to abandon
 * an operation; revisit when it does.
 *
 * An operation leads to money, so it is dropped only on evidence:
 *
 * - One of its outputs is already stored as a proof. A pending operation has
 *   never sent its outputs, and a restore stores every signature the mint
 *   gives back, so a stored output is one the mint signed for something else.
 * - It is still pending. The caller picked it from a list read earlier, and
 *   Coco may have started issuing it since; deleting it then would lose the
 *   record of outputs the mint is signing.
 * - It is not the receiving side of a rebalance swap, which only the swap may
 *   touch (Coco's own writes refuse to, `assertOrdinaryChildWork`).
 *
 * All of it is read in the transaction that deletes, on the runner Coco moves
 * an operation to executing through. Those run one at a time, so nothing
 * changes in between.
 */
export async function deleteMintOperation(manager: Manager, id: string): Promise<boolean> {
  cashuLog.info('cashu.manager_internals.mint_operation_delete.start', { id });
  try {
    const kept = await internals(manager).transactionRunner.run(async (tx) => {
      const operation = await tx.mintOperations.getById(id);
      if (!operation) return 'missing';
      if (operation.state !== 'pending') return operation.state;
      const { mintUrl, method, quoteId } = operation;
      const swap =
        (await tx.mintSwapOperations.getByChild('mint', id)) ??
        (await tx.mintSwapOperations.getByQuote('mint', { mintUrl, method, quoteId }));
      if (swap) return 'swap-child';
      const { keepSecrets, sendSecrets } = getSecretsFromSerializedOutputData(operation.outputData);
      const stored = await tx.proofs.getProofsBySecrets(mintUrl, [...keepSecrets, ...sendSecrets]);
      if (stored.length === 0) return 'no-stored-output';
      await tx.mintOperations.delete(id);
      return null;
    });
    if (kept !== null) {
      cashuLog.info('cashu.manager_internals.mint_operation_delete.kept', { id, why: kept });
      return false;
    }
    cashuLog.info('cashu.manager_internals.mint_operation_delete.done', { id });
    return true;
  } catch (error) {
    cashuLog.warn('cashu.manager_internals.mint_operation_delete.failed', {
      id,
      error: errorMessage(error),
    });
    throw error;
  }
}

/**
 * NUT-02 keyset ids are hex: 16 chars (v1) or 66 chars (v2, version-byte
 * prefixed). Mints do serve ids outside that — `mint.minibits.cash` advertises
 * legacy ids like `9mlfd5vCzgGl` — and the two implementations disagree about
 * them: cashu-ts feeds the string straight into NUT-13 derivation and returns
 * garbage, while the native CDK creator parses it as a real `Id` and throws
 * `invalid keyset id` (rust/src/lib.rs `parse_keyset_id`). Neither can restore
 * anything useful, so screen these out before they can fail a healthy mint.
 */
export function isRestorableKeysetId(keysetId: string): boolean {
  return /^[0-9a-fA-F]{16}$|^[0-9a-fA-F]{66}$/.test(keysetId);
}

const DUPLICATE_SECRET_MESSAGE = 'Proof with secret already exists';
const PERSIST_FAILURE_MESSAGE = 'Failed to persist proofs';

/**
 * Whether a keyset restore failed only because the proofs were already in the
 * database.
 *
 * coco's `saveProofs` SELECTs each secret and throws `Proof with secret already
 * exists` if any row is present, so re-running recovery on a wallet that has
 * already recovered fails EVERY keyset that holds proofs. That is a benign,
 * fully-expected outcome being reported as failure — recovery is meant to be
 * safe to run twice. Classify it so the UI can say "already recovered".
 *
 * Matches on the message because coco raises a bare `Error` for the inner cause
 * and wraps it in `ProofOperationError`; there is no error code to key off.
 *
 * The wrapper message alone is NOT sufficient. coco puts `Failed to persist
 * proofs for N keyset group(s)` on EVERY `saveProofs` rejection — SQLITE_BUSY,
 * disk full, constraint violation — and hangs the real causes off `cause` as an
 * AggregateError. Treating the wrapper as benign turns a restore that saved
 * nothing into a green "Recovery Complete" that permanently clears the restore
 * gate, so only a wrapper whose every cause is a duplicate secret counts.
 */
export function isAlreadyRecoveredError(error: unknown): boolean {
  const message = errorMessage(error);
  if (message.includes(DUPLICATE_SECRET_MESSAGE)) return true;
  if (!message.includes(PERSIST_FAILURE_MESSAGE)) return false;

  // Duck-typed rather than `instanceof AggregateError` so a polyfilled or
  // cross-realm aggregate still reads. An unreadable cause stays a failure.
  const cause: unknown = error instanceof Error ? error.cause : undefined;
  const causes: unknown = (cause as { errors?: unknown } | undefined)?.errors;
  return (
    Array.isArray(causes) &&
    causes.length > 0 &&
    causes.every((inner) => errorMessage(inner).includes(DUPLICATE_SECRET_MESSAGE))
  );
}

/**
 * Restore ONE keyset, via the private WalletRestoreService.
 *
 * This is the body of coco's own `WalletApi.restore` loop (get the wallet for
 * the keyset's unit, then `restoreKeyset`). The recovery screen drives that
 * loop itself because `wallet.restore(mintUrl)` is `Promise<void>` that walks
 * every keyset silently and throws once at the end: it can report neither
 * "keyset 3 of 8" nor *which* keyset failed. On a real wallet one mint can
 * hold the UI for over a minute, so per-keyset granularity is the difference
 * between a progress display and a bare spinner.
 *
 * Keep in step with coco's loop if it changes — `restoreKeysetGuards.test.ts`
 * pins the call shape, and the cast lives in one place so a coco rename trips
 * the type-checker here rather than at runtime.
 */
export async function restoreKeysetForMint(
  manager: Manager,
  { mintUrl, keysetId, unit }: { mintUrl: string; keysetId: string; unit: string }
): Promise<void> {
  const wallet = await internals(manager).walletService.getWallet(mintUrl, unit);
  await internals(manager).walletRestoreService.restoreKeyset(mintUrl, wallet, keysetId, unit);
}

/** Counters scanned by a shallow probe before declaring a mint unused. */
const PROBE_COUNTER_WINDOW = 100;

/**
 * Does this seed have ANY history at this mint?
 *
 * "Search all mints" probes up to 100 unknown mints, and a full restore of each
 * — a 300-counter gap walk over every keyset — is wildly disproportionate when
 * the answer for nearly all of them is "nothing here". This asks the cheapest
 * question instead: one batch at counter 0 per keyset. An unused mint answers
 * with zero signatures, which costs one round trip and NO unblinding, because
 * `toProof` only runs for outputs the mint actually signed — and that is the
 * overwhelmingly common case, which is what makes the probe worth having.
 *
 * A mint that DOES have history is the expensive case: `Wallet.restore` unblinds
 * every signature inline before returning, so a hit pays for up to
 * `PROBE_COUNTER_WINDOW` proofs and then discards them, and the real restore
 * re-derives them from counter 0 anyway. Bounded and rare (only "Search all
 * mints" reaches here, and only for mints the user has actually used), but it is
 * the reason `PROBE_CONCURRENCY` is small: four hit-mints unblinding at once
 * rebuilds exactly the microtask pile-up the sequential redesign removed.
 * Avoiding it needs `Mint.restore` without the unblind step, which means
 * building the outputs from the seed here rather than through `Wallet`.
 *
 * Read-only: `Wallet.restore` returns proofs without persisting. Only mints
 * that answer yes go on to a real restore, which is what trusts them: asking
 * never does, so a run that stops after probing has no trust to take back.
 */
export async function probeMintForHistory(manager: Manager, mintUrl: string): Promise<boolean> {
  const { keysets } = await manager.mint.addMint(mintUrl);
  for (const keyset of keysets) {
    if (!isRestorableKeysetId(keyset.id)) continue;
    const unit = (keyset.unit ?? 'sat').toLowerCase();
    const wallet = await internals(manager).walletService.getWallet(mintUrl, unit);
    const { proofs } = await wallet.restore(0, PROBE_COUNTER_WINDOW, { keysetId: keyset.id });
    if (proofs.length > 0) {
      cashuLog.info('cashu.manager_internals.probe.hit', {
        ...mintUrlLogFields(mintUrl),
        keysetId: keyset.id,
        proofs: proofs.length,
      });
      return true;
    }
  }
  return false;
}
