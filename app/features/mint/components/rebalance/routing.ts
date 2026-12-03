import { mintIssuerKey } from 'wallet';
import type { LegacyMintAudit } from '@/shared/stores/global/mintMetadataTypes';
import type { MiddlemanRoutingSettings } from '@/shared/stores/global/settingsStore';
import type { SwapGroup } from '@/shared/stores/profile/swapTransactionsStore';

/**
 * Auditor-based routing helper for Lightning "no_route" failures.
 *
 * The auditor API provides historical swap outcomes between mints. We build a directed graph of
 * observed swaps (both successful and failed), then pick intermediary mint(s) that satisfy the
 * user's quality settings (success rate, max fee, last swap OK, max hops).
 *
 * Local swap history from swapTransactionsStore is also merged into the graph so that
 * personally observed swap outcomes (e.g. minibits → sovran.money worked last week) supplement
 * the auditor data and improve routing decisions.
 *
 * This is intentionally heuristic:
 * - It's a best-effort suggestion (not a guarantee of a route).
 * - We keep it cheap to compute because it runs after a failed payment.
 */

type EdgeStats = {
  /** Number of successful swaps on this edge. */
  okCount: number;
  /** Total number of swaps on this edge (including failures). */
  totalCount: number;
  /** Timestamp (ms since epoch) of the most recent swap. */
  lastTs: number;
  /** Whether the most recent swap was OK. */
  lastOk: boolean;
  /** Successful swaps whose fee and time are known: the two averages are over these. */
  measuredCount: number;
  /** Average fee of those swaps (sats). */
  avgFee: number;
  /** Average time taken of those swaps (ms). */
  avgTimeTaken: number;
};

type SwapGraph = Map<string, Map<string, EdgeStats>>;

function parseTs(createdAt: string): number {
  const ts = Date.parse(createdAt);
  return Number.isFinite(ts) ? ts : 0;
}

function isSuccessfulSwap(swap: LegacyMintAudit['swaps'][number]): boolean {
  if (!swap) return false;
  if (swap.error) return false;
  const state = (swap.state || '').toLowerCase();
  if (state === 'failed' || state === 'error') return false;
  return true;
}

function addEdge(
  graph: SwapGraph,
  {
    from: fromUrl,
    to: toUrl,
    measured,
    ts,
    ok,
  }: {
    from: string;
    to: string;
    /** Fee (sats) and time (ms) of a successful swap, where they are known. */
    measured?: { fee: number; timeTaken: number };
    ts: number;
    ok: boolean;
  }
) {
  if (!fromUrl || !toUrl) return;
  const from = mintIssuerKey(fromUrl);
  const to = mintIssuerKey(toUrl);
  if (from === to) return;
  const out = graph.get(from) ?? new Map<string, EdgeStats>();
  const prev = out.get(to);

  const nextTotalCount = (prev?.totalCount ?? 0) + 1;
  const nextOkCount = (prev?.okCount ?? 0) + (ok ? 1 : 0);

  // Average fee/time only over successful swaps that measured them. A swap
  // with neither counts as a success and leaves the averages alone: read as a
  // fee of 0 it would pull an edge under the fee limit.
  const prevMeasured = prev?.measuredCount ?? 0;
  let nextMeasured = prevMeasured;
  let nextAvgFee = prev?.avgFee ?? 0;
  let nextAvgTime = prev?.avgTimeTaken ?? 0;
  if (ok && measured) {
    nextMeasured = prevMeasured + 1;
    nextAvgFee = (nextAvgFee * prevMeasured + measured.fee) / nextMeasured;
    nextAvgTime = (nextAvgTime * prevMeasured + measured.timeTaken) / nextMeasured;
  }

  // Track the most recent swap's state
  const isNewest = ts >= (prev?.lastTs ?? 0);
  const nextLastTs = Math.max(prev?.lastTs ?? 0, ts);
  const nextLastOk = isNewest ? ok : (prev?.lastOk ?? ok);

  out.set(to, {
    okCount: nextOkCount,
    totalCount: nextTotalCount,
    lastTs: nextLastTs,
    lastOk: nextLastOk,
    measuredCount: nextMeasured,
    avgFee: nextAvgFee,
    avgTimeTaken: nextAvgTime,
  });
  graph.set(from, out);
}

/**
 * Build a directed graph from auditor swap history.
 * Includes ALL swaps (successful and failed) so we can compute success rates.
 */
export function buildSwapGraph(audits: LegacyMintAudit[]): SwapGraph {
  const graph: SwapGraph = new Map();

  for (const audit of audits) {
    for (const swap of audit?.swaps ?? []) {
      if (!swap) continue;
      const from = swap.from_url;
      const to = swap.to_url;
      const ok = isSuccessfulSwap(swap);
      addEdge(graph, {
        from,
        to,
        measured: { fee: swap.fee ?? 0, timeTaken: swap.time_taken ?? 0 },
        ts: parseTs(swap.created_at),
        ok,
      });
    }
  }

  return graph;
}

/** Default routing settings (used when none are provided). */
const DEFAULT_SETTINGS: MiddlemanRoutingSettings = {
  maxHops: 1,
  maxFee: 5,
  minSuccessRate: 0.9,
  requireLastOk: true,
  trustMode: 'trusted_only',
};

/** Check if an edge passes the quality filters. */
function edgePassesFilters(edge: EdgeStats, settings: MiddlemanRoutingSettings): boolean {
  // Success rate check
  if (edge.totalCount > 0) {
    const successRate = edge.okCount / edge.totalCount;
    if (successRate < settings.minSuccessRate) return false;
  } else {
    // No data at all — skip this edge
    return false;
  }

  // Last swap must be OK
  if (settings.requireLastOk && !edge.lastOk) return false;

  return true;
}

/**
 * Score a complete path for ranking among candidates.
 * Higher is better.
 *
 * @param trustedBonus — bonus added per trusted intermediary node in the path.
 *   Used in `allow_untrusted` mode so trusted mints are always preferred.
 */
function scorePath(edges: EdgeStats[], trustedBonus = 0): number {
  let totalScore = trustedBonus;
  for (const edge of edges) {
    const countScore = edge.okCount * 10;
    const recencyScore = edge.lastTs / (1000 * 60 * 60);
    const feePenalty = edge.avgFee * 5;
    const timePenalty = edge.avgTimeTaken * 0.2;
    totalScore += countScore + recencyScore - feePenalty - timePenalty;
  }
  return totalScore;
}

interface RoutingResult {
  /** Ordered path of mint URLs from source to destination (inclusive). */
  path: string[] | null;
  reason: string;
}

/** Large bonus added per trusted intermediary to ensure trusted paths win over untrusted ones. */
const TRUSTED_BONUS_PER_HOP = 100_000;

/**
 * Find the best intermediary path from `from` to `to` through up to `maxHops` intermediaries.
 * The direct swap is never the answer: it is what has just failed.
 *
 * Uses BFS with quality filtering:
 * - Each edge must pass success rate, last-OK, and fee filters.
 * - Total fee across all hops must not exceed `maxFee`.
 * - In `trusted_only` mode, intermediary nodes must be in `trustedMintUrls`.
 * - An intermediary `mayRouteThrough` refuses is passed over, so the best path
 *   is the best among those that may be used.
 * - In `allow_untrusted` mode, trusted intermediaries receive a large scoring bonus
 *   so they are always preferred when available.
 * - Among all valid paths, pick the one with the highest score.
 */
export function pickIntermediaryPath({
  from,
  to,
  graph,
  settings,
  trustedMintUrls,
  mayRouteThrough,
}: {
  from: string;
  to: string;
  graph: SwapGraph;
  settings?: MiddlemanRoutingSettings;
  /** Set of mint URLs the user trusts. Used for trust-mode filtering. */
  trustedMintUrls?: Set<string>;
  /** Whether a mint may stand between the two ends; every mint may when absent. */
  mayRouteThrough?: (mintUrl: string) => boolean;
}): RoutingResult {
  const cfg = settings ?? DEFAULT_SETTINGS;
  const maxDepth = cfg.maxHops + 1; // maxHops intermediaries = maxHops+1 edges
  const trusted = new Set(Array.from(trustedMintUrls ?? [], mintIssuerKey));

  const aOut = graph.get(from);
  if (!aOut) {
    return { path: null, reason: 'No swap data from source mint in auditor history.' };
  }

  // BFS: each entry is { currentNode, path (nodes visited), edges (EdgeStats along path), totalFee }
  type BFSEntry = {
    node: string;
    path: string[];
    edges: EdgeStats[];
    totalFee: number;
  };

  const queue: BFSEntry[] = [{ node: from, path: [from], edges: [], totalFee: 0 }];
  let bestPath: string[] | null = null;
  let bestScore = -Infinity;

  while (queue.length > 0) {
    const entry = queue.shift()!;

    // Don't explore deeper than maxDepth edges
    if (entry.edges.length >= maxDepth) continue;

    const neighbors = graph.get(entry.node);
    if (!neighbors) continue;

    for (const [neighbor, edge] of neighbors.entries()) {
      if (!neighbor) continue;
      // A route has at least one mint between the two ends.
      if (neighbor === to && entry.node === from) continue;
      // Don't revisit nodes (avoid cycles); only `to` may appear as the terminal node
      if (entry.path.includes(neighbor) && neighbor !== to) continue;

      // Trust check for intermediary nodes (not the final destination)
      if (neighbor !== to) {
        if (cfg.trustMode === 'trusted_only' && !trusted.has(neighbor)) continue;
        if (mayRouteThrough && !mayRouteThrough(neighbor)) continue;
      }

      // Check edge quality
      if (!edgePassesFilters(edge, cfg)) continue;

      // Check cumulative fee
      const newFee = entry.totalFee + edge.avgFee;
      if (newFee > cfg.maxFee) continue;

      const newPath = [...entry.path, neighbor];
      const newEdges = [...entry.edges, edge];

      if (neighbor === to) {
        // Count how many intermediary nodes in this path are trusted (bonus for scoring)
        const intermediaries = newPath.slice(1, -1);
        const trustedCount = intermediaries.filter((url) => trusted.has(url)).length;
        const trustedBonus = trustedCount * TRUSTED_BONUS_PER_HOP;

        const score = scorePath(newEdges, trustedBonus);
        if (score > bestScore) {
          bestScore = score;
          bestPath = newPath;
        }
      } else if (newEdges.length < maxDepth) {
        // Continue exploring
        queue.push({
          node: neighbor,
          path: newPath,
          edges: newEdges,
          totalFee: newFee,
        });
      }
    }
  }

  if (!bestPath) {
    const modeHint =
      cfg.trustMode === 'trusted_only'
        ? ' Only trusted mints were considered. Try "Allow untrusted" in Swap Routing settings.'
        : '';
    return {
      path: null,
      reason: `No intermediary route found within ${cfg.maxHops} hop(s), ${cfg.maxFee} sat fee limit, and ${Math.round(cfg.minSuccessRate * 100)}% success rate.${modeHint}`,
    };
  }

  // Check if any intermediaries are untrusted (for UI signaling)
  const intermediaries = bestPath.slice(1, -1);
  const untrustedCount = intermediaries.filter((url) => !trusted.has(url)).length;
  const trustNote =
    untrustedCount > 0
      ? ` (${untrustedCount} untrusted mint(s) will be temporarily trusted for the swap)`
      : '';

  return {
    path: bestPath,
    reason: `Found route via ${bestPath.length - 2} intermediary mint(s) in auditor history.${trustNote}`,
  };
}

// ── Local swap history helpers ──────────────────────────────────────────

/**
 * Merge completed swap legs from the local swapTransactionsStore into an existing
 * SwapGraph so the BFS can leverage personally observed routes.
 *
 * Each completed ("done") leg adds a successful edge; each failed leg adds a
 * failed edge. This augments the auditor data without replacing it.
 */
export function addLocalHistoryEdges(graph: SwapGraph, groups: SwapGroup[]): void {
  for (const group of groups) {
    for (const leg of group.legs) {
      if (!leg.fromMintUrl || !leg.toMintUrl) continue;
      if (leg.fromMintUrl === leg.toMintUrl) continue;

      const ok = leg.localStatus === 'done';
      const failed = leg.localStatus === 'failed';
      if (!ok && !failed) continue;

      // A leg's fee and time are not kept, so it adds neither.
      // The timestamp comes from the parent group.
      addEdge(graph, {
        from: leg.fromMintUrl,
        to: leg.toMintUrl,
        ts: group.createdAt,
        ok,
      });
    }
  }
}

/**
 * Get intermediary candidates purely from local swap history.
 *
 * Returns mint URLs that have **successfully** swapped TO the given destination,
 * ordered by most recent success first. Excludes the source mint itself and the
 * destination (no self-loops).
 *
 * This is the "just try it" fallback: when the BFS graph (auditor + local edges)
 * finds no qualifying path (e.g. no data on source→intermediary), we still know
 * these intermediaries can reach the destination, so we let the user try each one
 * sequentially.
 */
export function getLocalCandidatesForDestination(
  groups: SwapGroup[],
  destination: string,
  excludeSource: string
): string[] {
  // mintUrl → most recent successful timestamp
  const candidateMap = new Map<string, number>();

  for (const group of groups) {
    for (const leg of group.legs) {
      if (leg.localStatus !== 'done') continue;
      if (mintIssuerKey(leg.toMintUrl) !== destination) continue;
      const via = mintIssuerKey(leg.fromMintUrl);
      if (via === excludeSource || via === destination) continue;

      const existing = candidateMap.get(via) ?? 0;
      candidateMap.set(via, Math.max(existing, group.createdAt));
    }
  }

  // Sort by most recent success first
  return Array.from(candidateMap.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([url]) => url);
}
