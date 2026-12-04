import {
  createChainSteps,
  type RebalanceEventSink,
  type RebalanceLegStatus,
  type RebalanceLegUpdate,
  type RebalanceRoutingInfo,
} from 'wallet';

import {
  formatStrandedRoutingDetail,
  type StepState,
  type TransferStep,
} from '@/features/mint/components/rebalance';
import { formatCandidateRoutingDetail } from '@/features/mint/lib/rebalanceRunState';
import type { RunTrustRecord } from '@/features/mint/lib/rebalanceWalletPort';
import { activePubkey } from '@/shared/stores/global/profileStore';
import { foldIntoSwapToast } from '@/shared/hooks/usePaymentStatusListener';
import { describeError } from '@/shared/lib/errors';
import { mintLocalId } from '@/shared/lib/id';
import { cashuLog } from '@/shared/lib/logger';
import { extractDomain } from '@/shared/lib/url';
import {
  useSwapTransactionsStore,
  type SwapLegLocalStatus,
} from '@/shared/stores/profile/swapTransactionsStore';
import { setTransactionAnnotation } from '@/shared/stores/profile/transactionAnnotationStore';

/** A swap history group, with the account it was started for. */
export interface StartedGroup {
  id: string;
  account: string | undefined;
}

/**
 * Whether the profile stores (swap history, transaction annotations) still
 * hold `account`'s data. After an account switch they hold another's, and a
 * late write from a run started for the old one must not land there.
 */
function profileStoresHold(account: string | undefined): boolean {
  if (activePubkey() === account) return true;
  cashuLog.info('mint.rebalance.group_write_skipped_other_account');
  return false;
}

/** The swap history store, while it still holds `account`'s groups. */
export function swapHistoryOf(account: string | undefined) {
  return profileStoresHold(account) ? useSwapTransactionsStore.getState() : null;
}

/**
 * The record of the mints a run trusted, kept on its swap group. Saved while
 * the profile stores still hold the group's account, and not otherwise: with
 * no record the mint is not trusted.
 */
export function runTrustRecordOf(group: () => StartedGroup | null): RunTrustRecord {
  return {
    async save(mintUrl) {
      const started = group();
      const history = started && swapHistoryOf(started.account);
      if (!started || !history) throw new Error('No swap to record the trusted mint on');
      await history.recordRunTrust(started.id, mintUrl);
    },
    clear(mintUrls) {
      const started = group();
      if (started && mintUrls.length > 0) swapHistoryOf(started.account)?.forgetRunTrust(mintUrls);
    },
  };
}

/** Row copy for a melt the wallet sent but could not yet confirm. */
export const PAYMENT_PENDING_DETAIL =
  'Payment pending. Please wait and reopen later; the app will recover this operation automatically.';

/** Row copy for a transfer whose money has left but has not been seen to arrive. */
const SETTLING_DETAIL =
  'Sent. The receiving mint has not credited it yet; this updates when it does.';

function routingToStepState(routing: RebalanceRoutingInfo | null): Partial<StepState> {
  if (!routing) return { routingDetail: undefined };
  switch (routing.kind) {
    case 'searching':
      return {
        routingDetail: 'Searching for middleman route…',
        routeSuggestion: { status: 'searching' },
      };
    case 'candidate':
      return {
        routeSuggestion: { status: 'found', path: routing.path, pathNames: routing.pathNames },
        routingDetail: formatCandidateRoutingDetail({
          routeIndex: routing.index,
          routeCount: routing.count,
          pathNames: routing.pathNames,
        }),
      };
    case 'hop':
      return {
        routingDetail: `Hop ${routing.hopIndex + 1}/${routing.hopCount}: ${extractDomain(routing.fromMintUrl)} → ${extractDomain(routing.toMintUrl)}`,
      };
    case 'stranded':
      return { routingDetail: formatStrandedRoutingDetail(routing.stranded) };
  }
}

/** Map an engine leg update onto the row state the rebalance screen renders. */
function legUpdateToStepState(update: RebalanceLegUpdate): Partial<StepState> {
  const next: Partial<StepState> = {};
  if ('routing' in update) Object.assign(next, routingToStepState(update.routing ?? null));
  if ('error' in update) {
    next.errorMessage =
      update.error == null ? undefined : describeError(update.error, 'cashu').text;
  }
  if (update.invoice !== undefined) next.invoice = update.invoice;
  if (update.operationId !== undefined) next.operationId = update.operationId;
  if (update.status === 'paymentPending') {
    // Still in flight: never failed, and never run again by a retry.
    next.status = 'paymentPending';
    next.routingDetail = PAYMENT_PENDING_DETAIL;
  } else if (update.status === 'settling') {
    next.status = 'settling';
    next.routingDetail = SETTLING_DETAIL;
  } else if (update.status) {
    next.status = update.status;
  }
  return next;
}

/** Persisted swap-leg status for an engine status; null when history keeps the previous one. */
function toSwapLegStatus(status: RebalanceLegStatus): SwapLegLocalStatus | null {
  switch (status) {
    case 'routing':
    case 'skipped':
      return null;
    default:
      return status;
  }
}

/**
 * Record one plan step's engine events: row state for the screen, swap legs
 * and quote tags for transaction history, and inserted rows for middleman hops.
 */
export function createRebalanceStepSink({
  step,
  group,
  swapLegIds,
  isCurrentSession,
  updateStepState,
  insertChainRows,
}: {
  step: TransferStep;
  /**
   * Swap group of the current run; null records row state only. History
   * writes go to its account only, however late they come.
   */
  group: StartedGroup | null;
  /** Engine leg id → persisted swap leg id, shared across a run's retries. */
  swapLegIds: Record<string, string>;
  isCurrentSession: () => boolean;
  updateStepState: (stepId: string, update: Partial<StepState>) => void;
  /** Show hop rows after `afterStepId`, which is marked skipped with `routingDetail`. */
  insertChainRows: (afterStepId: string, hopSteps: TransferStep[], routingDetail: string) => void;
}): RebalanceEventSink {
  const groupId = group?.id ?? null;
  const swapStore = () => swapHistoryOf(group?.account);
  const annotate = (quoteId: string, legId: string, role: 'mint' | 'melt') => {
    if (groupId && profileStoresHold(group?.account)) {
      setTransactionAnnotation(`quote:${quoteId}`, swapAnnotation(groupId, legId, role));
    }
  };
  const chainByLeg: Record<string, { chainId?: string; hopIndex?: number }> = {};
  const swapAnnotation = (swapGroupId: string, legId: string, role: 'mint' | 'melt') => {
    const chain = chainByLeg[legId];
    // Colada groups the timeline by swapGroupId.
    return {
      swap: {
        groupId: swapGroupId,
        role,
        ...(chain?.chainId && { chainId: chain.chainId, hopIndex: chain.hopIndex }),
      },
    };
  };

  return {
    legOpened(legId, leg) {
      if (!isCurrentSession()) return;
      chainByLeg[legId] = { chainId: leg.chainId, hopIndex: leg.chainHopIndex };
      const history = swapStore();
      if (!groupId || swapLegIds[legId] || !history) return;
      const swapLegId = history.addLeg(groupId, leg);
      swapLegIds[legId] = swapLegId;
      history.setLegStatus(groupId, swapLegId, { localStatus: 'pending' });
    },
    legUpdated(legId, update) {
      if (!isCurrentSession()) return;
      updateStepState(legId, legUpdateToStepState(update));
      const swapLegId = swapLegIds[legId];
      const localStatus = update.status ? toSwapLegStatus(update.status) : null;
      if (!groupId || !swapLegId || !localStatus) return;
      swapStore()?.setLegStatus(
        groupId,
        swapLegId,
        localStatus === 'failed'
          ? { localStatus, errorMessage: describeError(update.error, 'cashu').text }
          : { localStatus }
      );
    },
    swapPrepared(legId, operation) {
      if (!isCurrentSession()) return;
      updateStepState(legId, { operationId: operation.id });
      const swapLegId = swapLegIds[legId];
      if (!groupId || !swapLegId) return;
      const history = swapStore();
      if (!history) return;
      history.tagMintSwap(groupId, swapLegId, operation.id);
      const mintQuoteId = operation.destinationQuote.quoteId;
      if (mintQuoteId) {
        history.tagMintQuote(groupId, swapLegId, {
          quoteId: mintQuoteId,
          operationId: operation.destinationOperationId,
        });
        annotate(mintQuoteId, legId, 'mint');
      }
      const meltQuoteId = operation.sourceQuote.quoteId;
      if (meltQuoteId) {
        history.tagMelt(groupId, swapLegId, {
          quoteId: meltQuoteId,
          operationId: operation.sourceOperationId,
        });
        annotate(meltQuoteId, legId, 'melt');
      }
      // The engine can only name a leg's payments once Coco has prepared them
      // (`wallet.mintSwap.prepare` returns their ids), so a leg paid before
      // this moment may already have a toast of its own: the swap takes it.
      const recorded = swapStore()?.groups[groupId]?.legs.find((leg) => leg.id === swapLegId);
      if (recorded) foldIntoSwapToast(recorded);
    },
    routeAttemptStarted(stepId, { route, index, count }) {
      const chainId = mintLocalId('chain');
      const hopSteps = createChainSteps({
        baseStep: step,
        chainPath: route.path,
        chainId,
        idPrefix: `auto-route-${stepId}-${index}`,
        makeId: mintLocalId,
      });
      if (isCurrentSession())
        insertChainRows(
          stepId,
          hopSteps,
          formatCandidateRoutingDetail({
            routeIndex: index,
            routeCount: count,
            pathNames: route.pathNames,
          })
        );
      return { chainId, hopLegIds: hopSteps.map((hop) => hop.id) };
    },
  };
}
