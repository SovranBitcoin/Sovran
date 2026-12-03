import type { GetInfoResponse } from '@cashu/cashu-ts';
import { mintIssuerKey, type RebalanceRoute } from 'wallet';

import {
  addLocalHistoryEdges,
  buildSwapGraph,
  getLocalCandidatesForDestination,
  pickIntermediaryPath,
  type TransferStep,
} from '@/features/mint/components/rebalance';
import { createMiddlemanCandidateRoutes } from '@/features/mint/lib/rebalanceRunState';
import { fetchRebalanceRouteAudits } from '@/features/mint/lib/rebalanceRouteAudits';
import { getDiscoveredMintMetadata } from '@/shared/lib/getDiscoveredMintMetadata';
import { cashuLog, mintUrlLogFields, redactError } from '@/shared/lib/logger';
import { extractDomain } from '@/shared/lib/url';
import type { MiddlemanRoutingSettings } from '@/shared/stores/global/settingsStore';
import type { LegacyMintAudit } from '@/shared/stores/global/mintMetadataTypes';
import { useSwapTransactionsStore } from '@/shared/stores/profile/swapTransactionsStore';

/** Each candidate can cost a discovery call, and this runs after a failure. */
const MAX_GRAPH_CANDIDATES = 12;

async function fetchAudit(mintUrl: string): Promise<LegacyMintAudit | null> {
  try {
    const metadata = await getDiscoveredMintMetadata(mintUrl);
    // Discovery aggregates cannot establish edges between mints. Use only
    // retained swap observations here; local history is merged separately.
    return metadata?.auditData ?? null;
  } catch (error) {
    // One mint's audit costs that mint's edges, not the other routes.
    cashuLog.warn('mint.rebalance.route_audit_failed', {
      ...mintUrlLogFields(mintUrl),
      error: redactError(error),
    });
    return null;
  }
}

/**
 * Candidate middleman routes for a transfer Lightning could not route, best
 * first: the scored auditor + local-history graph path, then every mint our
 * own history has seen reach the destination. Under "Trusted only" both kinds
 * pass through trusted mints only.
 */
export async function findRebalanceRouteCandidates({
  unit,
  fromMintUrl: from,
  toMintUrl: to,
  planSteps,
  isInAccount = () => true,
  trustedMintUrls,
  mintInfoMap,
  middlemanRouting,
}: {
  isInAccount?: (mintUrl: string) => boolean;
  /** The transfer's unit: a swap seen to work in another unit proves nothing for it. */
  unit: string;
  fromMintUrl: string;
  toMintUrl: string;
  /** Steps of the running plan; null before a run starts (no graph search). */
  planSteps: readonly TransferStep[] | null;
  trustedMintUrls: readonly string[];
  mintInfoMap: Record<string, GetInfoResponse | null>;
  middlemanRouting: MiddlemanRoutingSettings;
}): Promise<RebalanceRoute[]> {
  const fromMintUrl = mintIssuerKey(from);
  const toMintUrl = mintIssuerKey(to);
  if (!isInAccount(fromMintUrl) || !isInAccount(toMintUrl)) return [];

  const swapGroups = Object.values(useSwapTransactionsStore.getState().groups).filter(
    (group) => group.unit === unit
  );
  let localFallbacks = getLocalCandidatesForDestination(swapGroups, toMintUrl, fromMintUrl);
  const trusted = new Set(trustedMintUrls.map(mintIssuerKey));
  if (middlemanRouting.trustMode === 'trusted_only') {
    // The engine trusts every middle mint of a route it is given, so a mint
    // the person has since removed must not be offered here.
    localFallbacks = localFallbacks.filter((via) => trusted.has(via));
  }

  let suggestion: { path: string[]; pathNames: string[] } | null = null;
  if (planSteps) {
    // The two ends first, so the cap never cuts them; then plan mints
    // (cheap), widened by trusted mints and local history.
    const candidates = Array.from(
      new Set([
        fromMintUrl,
        toMintUrl,
        ...planSteps.flatMap((step) => [
          mintIssuerKey(step.fromMintUrl),
          mintIssuerKey(step.toMintUrl),
        ]),
        ...trusted,
        ...localFallbacks,
      ])
    )
      .filter(isInAccount)
      .slice(0, MAX_GRAPH_CANDIDATES);
    const graph = buildSwapGraph(await fetchRebalanceRouteAudits(candidates, fetchAudit));
    // Personally observed routes supplement the auditor data.
    addLocalHistoryEdges(graph, swapGroups);
    const { path } = pickIntermediaryPath({
      from: fromMintUrl,
      to: toMintUrl,
      graph,
      settings: middlemanRouting,
      trustedMintUrls: trusted,
      // Decided in the search: a best path through a mint outside the account
      // would be dropped below with no other path considered.
      mayRouteThrough: isInAccount,
    });
    if (path) suggestion = { path, pathNames: path.map((url) => mintInfoMap[url]?.name || url) };
    // A fallback is for a route the graph knows too little about, not for one
    // whose measured fees are already over the limit.
    const measuredFee = (from: string, to: string) => graph.get(from)?.get(to)?.avgFee ?? 0;
    localFallbacks = localFallbacks.filter(
      (via) =>
        measuredFee(fromMintUrl, via) + measuredFee(via, toMintUrl) <= middlemanRouting.maxFee
    );
  }

  return createMiddlemanCandidateRoutes({
    fromMintUrl,
    toMintUrl,
    suggestion,
    localFallbackMintUrls: localFallbacks,
    getMintName: (mintUrl) => mintInfoMap[mintUrl]?.name || extractDomain(mintUrl),
  }).filter((route) => route.path.every(isInAccount));
}
