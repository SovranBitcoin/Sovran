// ---------------------------------------------------------------------------
// WalletContextTracker — maintains a live WalletContext from Manager events
//
// Subscribes to Manager events (proofs, mints) and maintains an up-to-date
// WalletContext. Framework-agnostic — no React dependency.
// ---------------------------------------------------------------------------

import type { Manager } from '@cashu/coco-core';
import { amountToNumber } from '../amount';
import { getAvailableProofs } from './cocoInternals';
import { getKeysetUnits } from './keysetUnits';
import { errField, logger, mintUrlFields } from '../logger';
import { deriveMintMethodCapabilityMapFromTrustedMints } from '../mint-capabilities';
import type { WalletContext } from '../types';

interface WalletContextTrackerConfig {
  getPreferredMintUrl?: () => string | undefined;
  /**
   * The wallet's ACTIVE unit. The tracker snapshots proofs and balances for
   * every unit, then getContext() serves the view for this unit — balances,
   * proof amounts, and the capability map are all denominated per unit, so
   * machine-internal comparisons (exceedsBalance, offline proof composition)
   * never mix usd-cents with sat proofs. Omit for sat-only wallets.
   */
  getActiveUnit?: () => string;
  /**
   * The testnut split. A mint on the other side of it (a testnut mint while a
   * real account is active, or the reverse) stays trusted but is marked
   * `outsideAccount`: every method reads unsupported and its balance reads 0,
   * so it can neither enable a payment method nor lend its funds to the active
   * account. The machine gates the amount screen on this context, so omitting
   * the split here lets a test mint's 1 sat onchain floor enable onchain for
   * real sats. Omit both for wallets without a test account.
   */
  isTestnutMint?: (mintUrl: string) => boolean;
  isTestnutAccount?: () => boolean;
}

type TrustedMint = Awaited<
  ReturnType<Manager['mint']['getAllTrustedMints']>
>[number];
type ManagerEventName = Parameters<Manager['on']>[0];

export interface WalletContextTracker {
  getContext: () => WalletContext;
  subscribe: (listener: () => void) => () => void;
  refresh: () => Promise<void>;
  dispose: () => void;
}

// After this many consecutive top-level refresh failures we stop scheduling
// the next retry. The tracker stays alive (so a future Manager event can
// reset the counter and resume), but a poisoned state — disposed manager,
// gone DB — no longer spins the JS thread or floods logs.
const MAX_CONSECUTIVE_REFRESH_FAILURES = 5;

function countReadyProofs(proofAmounts: Record<string, number[]>): number {
  return Object.values(proofAmounts).reduce(
    (sum, proofs) => sum + proofs.length,
    0,
  );
}

export function createWalletContextTracker(
  manager: Manager,
  config?: WalletContextTrackerConfig,
): WalletContextTracker {
  // All-unit snapshots from the last successful refresh. getContext()
  // derives (and caches) the active-unit view from these, so a unit switch
  // is served instantly from the same snapshot — no refresh race.
  let trustedMints: {
    mintUrl: string;
    mintInfo?: unknown;
    keysetUnits?: string[];
  }[] = [];
  let proofsByMint: Record<string, { amount: number; unit: string }[]> = {};
  // Mints whose notes could not be read at the last refresh. Their notes are
  // unknown, which is not the same as holding none.
  let notesUnavailable: string[] = [];
  let proofAmountsByUnit: Record<string, Record<string, number[]>> = {};
  let balancesByMintAndUnit: Record<string, Record<string, number>> = {};
  let unitBalances: Record<string, Record<string, number>> = {};
  let revision = 0;

  let unitView: {
    unit: string;
    revision: number;
    /** Which mints sat across the split when this view was derived. */
    outsideAccountKey: string;
    trustedMintUrls: string[];
    mintBalances: Record<string, number>;
    proofAmounts: Record<string, number[]>;
    mintMethodCapabilities: WalletContext['mintMethodCapabilities'];
  } | null = null;

  const activeUnit = (): string =>
    (config?.getActiveUnit?.() || 'sat').toLowerCase();

  function viewFor(unit: string) {
    // Read live, like the unit: neither switching account nor a mint being
    // classified as testnut after the last refresh may serve a stale side.
    const testnutAccount = config?.isTestnutAccount?.() ?? false;
    const outsideAccount = (mintUrl: string) =>
      (config?.isTestnutMint?.(mintUrl) ?? false) !== testnutAccount;
    const outsideAccountKey = trustedMints
      .filter((mint) => outsideAccount(mint.mintUrl))
      .map((mint) => mint.mintUrl)
      .join(' ');
    if (
      unitView &&
      unitView.unit === unit &&
      unitView.revision === revision &&
      unitView.outsideAccountKey === outsideAccountKey
    ) {
      return unitView;
    }
    unitView = {
      unit,
      revision,
      outsideAccountKey,
      trustedMintUrls: trustedMints.map((m) => m.mintUrl),
      mintBalances: Object.fromEntries(
        Object.entries(balancesByMintAndUnit).map(([url, byUnit]) => [
          url,
          outsideAccount(url) ? 0 : (byUnit[unit] ?? 0),
        ]),
      ),
      proofAmounts: Object.fromEntries(
        Object.keys(proofsByMint).map((url) => [
          url,
          proofAmountsByUnit[unit]?.[url] ?? [],
        ]),
      ),
      mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints(
        trustedMints.map((mint) => ({
          mintUrl: mint.mintUrl,
          mintInfo: mint.mintInfo,
          outsideAccount: outsideAccount(mint.mintUrl),
        })),
        unit,
      ),
    };
    logger.debug('walletContextTracker.unitView.derived', {
      unit,
      revision,
      trustedMintCount: unitView.trustedMintUrls.length,
      readyProofCount: countReadyProofs(unitView.proofAmounts),
    });
    return unitView;
  }

  const listeners = new Set<() => void>();
  let refreshing = false;
  let pendingRefresh = false;
  let consecutiveFailures = 0;
  let disposed = false;
  let refreshSequence = 0;

  logger.info('walletContextTracker.create', {
    hasPreferredMintGetter: !!config?.getPreferredMintUrl,
    maxConsecutiveRefreshFailures: MAX_CONSECUTIVE_REFRESH_FAILURES,
  });

  function emit() {
    logger.debug('walletContextTracker.emit', {
      listenerCount: listeners.size,
      trustedMintCount: trustedMints.length,
      balanceMintCount: Object.keys(balancesByMintAndUnit).length,
      proofMintCount: Object.keys(proofsByMint).length,
    });
    listeners.forEach((fn) => fn());
  }

  async function refresh() {
    if (disposed) {
      logger.debug('walletContextTracker.refresh.skipped', {
        reason: 'disposed',
      });
      return;
    }
    if (refreshing) {
      pendingRefresh = true;
      logger.debug('walletContextTracker.refresh.coalesced', {
        pendingRefresh,
        consecutiveFailures,
      });
      return;
    }
    refreshing = true;
    const refreshId = ++refreshSequence;
    logger.debug('walletContextTracker.refresh.start', {
      refreshId,
      consecutiveFailures,
    });

    try {
      const [mints, balances] = await Promise.all([
        manager.mint.getAllTrustedMints(),
        manager.wallet.balances.byMintAndUnit(),
      ]);

      const unreadable: string[] = [];
      const proofs: Record<string, { amount: number; unit: string }[]> = {};
      await Promise.all(
        mints.map(async (mint) => {
          const mintUrl = (mint as TrustedMint).mintUrl;
          try {
            const available = await getAvailableProofs(manager, mintUrl);
            proofs[mintUrl] = available.map((p) => ({
              amount: amountToNumber(p.amount),
              unit: (p.unit || 'sat').toLowerCase(),
            }));
          } catch (e) {
            // Never an empty list: that reads as "holds no notes", and every
            // offline send, suggestion and note pick would silently vanish.
            logger.error('walletContextTracker.notes.unavailable', {
              ...mintUrlFields(mintUrl),
              error: errField(e),
            });
            unreadable.push(mintUrl);
          }
        }),
      );

      const keysetUnitsByMint: Record<string, string[] | undefined> =
        Object.fromEntries(
          await Promise.all(
            mints.map(async (mint) => {
              const mintUrl = (mint as TrustedMint).mintUrl;
              try {
                return [mintUrl, await getKeysetUnits(manager, mintUrl)] as const;
              } catch (e) {
                logger.warn('walletContextTracker.getKeysetUnits.failed', {
                  ...mintUrlFields(mintUrl),
                  error: errField(e),
                });
                // Unknown (not empty): capability gating must not turn a
                // read failure into "mint issues nothing".
                return [mintUrl, undefined] as const;
              }
            }),
          ),
        );

      trustedMints = mints.map((mint) => ({
        mintUrl: mint.mintUrl,
        mintInfo: mint.mintInfo,
        keysetUnits: keysetUnitsByMint[mint.mintUrl],
      }));
      balancesByMintAndUnit = Object.fromEntries(
        Object.entries(balances).map(([url, byUnit]) => [
          url,
          Object.fromEntries(
            Object.entries(byUnit).map(([unit, snap]) => [
              unit.toLowerCase(),
              amountToNumber(snap.total),
            ]),
          ),
        ]),
      );
      unitBalances = {};
      for (const [mintUrl, byUnit] of Object.entries(balancesByMintAndUnit)) {
        for (const [unit, balance] of Object.entries(byUnit)) {
          (unitBalances[unit] ??= {})[mintUrl] = balance;
        }
      }
      proofsByMint = proofs;
      notesUnavailable = unreadable;
      proofAmountsByUnit = {};
      for (const [mintUrl, held] of Object.entries(proofs)) {
        for (const proof of held) {
          ((proofAmountsByUnit[proof.unit] ??= {})[mintUrl] ??= []).push(
            proof.amount,
          );
        }
      }
      for (const byMint of Object.values(proofAmountsByUnit)) {
        for (const amounts of Object.values(byMint)) {
          amounts.sort((a, b) => a - b);
        }
      }
      revision += 1;
      consecutiveFailures = 0;
      logger.info('walletContextTracker.refresh.done', {
        refreshId,
        revision,
        trustedMintCount: trustedMints.length,
        balanceMintCount: Object.keys(balancesByMintAndUnit).length,
        proofMintCount: Object.keys(proofsByMint).length,
        listenerCount: listeners.size,
      });

      emit();
    } catch (e) {
      consecutiveFailures += 1;
      logger.warn('walletContextTracker.refresh.failed', {
        consecutiveFailures,
        error: errField(e),
      });
      // Drop any queued retry on persistent failure so we don't re-enter the
      // loop; the next Manager event still scheduled new work via .on().
      if (consecutiveFailures >= MAX_CONSECUTIVE_REFRESH_FAILURES) {
        logger.warn('walletContextTracker.refresh.backoffLimit', {
          refreshId,
          consecutiveFailures,
        });
        pendingRefresh = false;
      }
    } finally {
      refreshing = false;
      if (
        pendingRefresh &&
        consecutiveFailures < MAX_CONSECUTIVE_REFRESH_FAILURES &&
        !disposed
      ) {
        pendingRefresh = false;
        logger.debug('walletContextTracker.refresh.pendingReplay', {
          refreshId,
          consecutiveFailures,
        });
        void refresh();
      }
    }
  }

  const eventNames = [
    'proofs:saved',
    'proofs:state-changed',
    'proofs:deleted',
    'proofs:reserved',
    'proofs:released',
    'mint:added',
    'mint:trusted',
    'mint:untrusted',
  ] as const;

  const unsubscribes = eventNames.map((eventName) =>
    manager.on(eventName as ManagerEventName, () => {
      // A new Manager event is a fresh signal — reset the failure budget so
      // a previously-poisoned tracker can recover once the underlying issue
      // (e.g. DB rehydration finishing) is resolved.
      logger.info('walletContextTracker.managerEvent', {
        eventName,
        consecutiveFailures,
      });
      consecutiveFailures = 0;
      void refresh();
    }),
  );

  void refresh();

  return {
    getContext: () => {
      const view = viewFor(activeUnit());
      return {
        trustedMintUrls: view.trustedMintUrls,
        mintBalances: view.mintBalances,
        unitBalances,
        mintMethodCapabilities: view.mintMethodCapabilities,
        proofAmounts: view.proofAmounts,
        proofAmountsByUnit,
        notesUnavailable,
        preferredMintUrl: config?.getPreferredMintUrl?.(),
      };
    },
    subscribe: (listener) => {
      listeners.add(listener);
      logger.debug('walletContextTracker.subscribe', {
        listenerCount: listeners.size,
      });
      return () => {
        listeners.delete(listener);
        logger.debug('walletContextTracker.unsubscribe', {
          listenerCount: listeners.size,
        });
      };
    },
    refresh,
    dispose: () => {
      if (disposed) {
        logger.debug('walletContextTracker.dispose.skipped', {
          reason: 'already_disposed',
        });
        return;
      }
      disposed = true;
      logger.info('walletContextTracker.dispose', {
        listenerCount: listeners.size,
        trustedMintCount: trustedMints.length,
        balanceMintCount: Object.keys(balancesByMintAndUnit).length,
        proofMintCount: Object.keys(proofsByMint).length,
      });
      unsubscribes.forEach((unsub) => unsub());
      listeners.clear();
    },
  };
}
