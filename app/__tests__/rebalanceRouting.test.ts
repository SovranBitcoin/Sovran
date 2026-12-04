/**
 * @jest-environment node
 *
 * The middleman route search of a rebalance: the graph built from auditor
 * swap history and the person's own swap legs, and the path picked from it.
 */
import {
  addLocalHistoryEdges,
  buildSwapGraph,
  pickIntermediaryPath,
} from '@/features/mint/components/rebalance/routing';
import type { LegacyMintAudit } from '@/shared/stores/global/mintMetadataTypes';
import type { MiddlemanRoutingSettings } from '@/shared/stores/global/settingsStore';
import type { SwapGroup } from '@/shared/stores/profile/swapTransactionsStore';

const A = 'https://a.example';
const B = 'https://b.example';
const MID = 'https://mid.example';
const RECENT = '2026-11-30T12:00:00Z';

const settings: MiddlemanRoutingSettings = {
  maxHops: 1,
  maxFee: 5,
  minSuccessRate: 0.9,
  requireLastOk: true,
  trustMode: 'trusted_only',
};

function audit(
  swaps: { from: string; to: string; fee?: number; at?: string; failed?: boolean }[]
): LegacyMintAudit {
  return {
    swaps: swaps.map((swap) => ({
      from_url: swap.from,
      to_url: swap.to,
      fee: swap.fee ?? 0,
      time_taken: 1000,
      created_at: swap.at ?? RECENT,
      state: swap.failed ? 'failed' : 'ok',
    })),
  } as unknown as LegacyMintAudit;
}

function localGroup(legs: { from: string; to: string; status: 'done' | 'failed' }[]): SwapGroup {
  return {
    id: 'group-1',
    unit: 'sat',
    createdAt: Date.parse(RECENT) + 1000,
    title: 'Swap',
    state: 'finished',
    legs: legs.map((leg, index) => ({
      id: `leg-${index}`,
      fromMintUrl: leg.from,
      toMintUrl: leg.to,
      amount: 100,
      localStatus: leg.status,
    })),
  };
}

const pick = (graph: ReturnType<typeof buildSwapGraph>) =>
  pickIntermediaryPath({ from: A, to: B, graph, settings, trustedMintUrls: new Set([MID]) }).path;

test('picks the route through a trusted middle mint', () => {
  const graph = buildSwapGraph([
    audit([
      { from: A, to: MID, fee: 2 },
      { from: MID, to: B, fee: 2 },
    ]),
  ]);

  expect(pick(graph)).toEqual([A, MID, B]);
});

test('passes over a middle mint that may not carry the transfer, for the next best that may', () => {
  const OTHER = 'https://other.example';
  const graph = buildSwapGraph([
    audit([
      { from: A, to: MID, fee: 0 },
      { from: MID, to: B, fee: 0 },
      { from: A, to: OTHER, fee: 2 },
      { from: OTHER, to: B, fee: 2 },
    ]),
  ]);
  const search = { from: A, to: B, graph, settings, trustedMintUrls: new Set([MID, OTHER]) };

  expect(pickIntermediaryPath(search).path).toEqual([A, MID, B]);
  expect(
    pickIntermediaryPath({ ...search, mayRouteThrough: (mintUrl) => mintUrl !== MID }).path
  ).toEqual([A, OTHER, B]);
});

test('a local leg, whose fee is not known, does not bring a fee over the limit under it', () => {
  // The auditor saw A → MID cost 8 sat, over the 5 sat limit.
  const graph = buildSwapGraph([
    audit([
      { from: A, to: MID, fee: 8 },
      { from: MID, to: B, fee: 0 },
    ]),
  ]);
  expect(pick(graph)).toBeNull();

  addLocalHistoryEdges(graph, [localGroup([{ from: A, to: MID, status: 'done' }])]);

  expect(pick(graph)).toBeNull();
});

test('a local leg still counts as a swap that worked', () => {
  // One failure of two: 50%, under the 90% the settings ask for.
  const graph = buildSwapGraph([
    audit([
      { from: A, to: MID, fee: 1, failed: true, at: '2026-11-01T00:00:00Z' },
      { from: A, to: MID, fee: 1 },
      { from: MID, to: B, fee: 1 },
    ]),
  ]);
  expect(pick(graph)).toBeNull();

  addLocalHistoryEdges(
    graph,
    Array.from({ length: 9 }, () => localGroup([{ from: A, to: MID, status: 'done' }]))
  );

  // 10 of 11 worked, and the fee the auditor saw still stands.
  expect(pick(graph)).toEqual([A, MID, B]);
});

describe('the direct swap, which has just failed', () => {
  test('is never the route, though it scores above the one through a middle mint', () => {
    const graph = buildSwapGraph([
      audit([
        { from: A, to: B, fee: 0 },
        // No readable date: these two edges score far below the direct one.
        { from: A, to: MID, fee: 1, at: 'unknown' },
        { from: MID, to: B, fee: 1, at: 'unknown' },
      ]),
    ]);

    expect(pick(graph)).toEqual([A, MID, B]);
  });

  test('is no route when it is all the history holds', () => {
    const graph = buildSwapGraph([audit([{ from: A, to: B, fee: 0 }])]);

    expect(pick(graph)).toBeNull();
  });
});
