/**
 * @jest-environment node
 *
 * Which middleman routes a rebalance is offered for a transfer Lightning
 * could not route: the auditor graph path first, then the mints the person's
 * own history has seen reach the destination.
 */
import { findRebalanceRouteCandidates } from '@/features/mint/lib/rebalanceRouteCandidates';
import { getDiscoveredMintMetadata } from '@/shared/lib/getDiscoveredMintMetadata';
import { cashuLog } from '@/shared/lib/logger';
import type { GetInfoResponse } from '@cashu/cashu-ts';
import type { MiddlemanRoutingSettings } from '@/shared/stores/global/settingsStore';
import { useSwapTransactionsStore } from '@/shared/stores/profile/swapTransactionsStore';

jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  }),
}));
jest.mock('@/shared/lib/logger', () => ({
  storeLog: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
  cashuLog: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
  mintUrlLogFields: () => ({}),
  redactError: (error: unknown) => error,
}));
// The barrel also exports the step rows; only its route search is wanted here.
jest.mock('@/features/mint/components/rebalance', () =>
  jest.requireActual('@/features/mint/components/rebalance/routing')
);
jest.mock('@/shared/lib/getDiscoveredMintMetadata', () => ({
  getDiscoveredMintMetadata: jest.fn(),
}));

const A = 'https://a.example';
const B = 'https://b.example';
const MID = 'https://mid.example';
const LOCAL = 'https://local.example';
const RECENT = '2026-11-30T12:00:00Z';

const middlemanRouting: MiddlemanRoutingSettings = {
  maxHops: 1,
  maxFee: 5,
  minSuccessRate: 0.9,
  requireLastOk: true,
  trustMode: 'trusted_only',
};

const mockMetadata = getDiscoveredMintMetadata as jest.Mock;
/** Auditor swap history, by the mint it was read for. */
let audits: Record<string, { from: string; to: string; fee?: number }[]> = {};

function savedSwap(unit: string, from: string, to: string, status: 'done' | 'failed' = 'done') {
  const groupId = useSwapTransactionsStore.getState().startGroup({ unit, title: 'Swap' });
  const legId = useSwapTransactionsStore
    .getState()
    .addLeg(groupId, { fromMintUrl: from, toMintUrl: to, amount: 100 });
  useSwapTransactionsStore.getState().setLegStatus(groupId, legId, { localStatus: status });
}

function find(overrides: Partial<Parameters<typeof findRebalanceRouteCandidates>[0]> = {}) {
  return findRebalanceRouteCandidates({
    unit: 'sat',
    fromMintUrl: A,
    toMintUrl: B,
    planSteps: [{ id: 'step-1', fromMintUrl: A, toMintUrl: B, amount: 100 }],
    trustedMintUrls: [A, B, MID, LOCAL],
    mintInfoMap: {},
    middlemanRouting,
    ...overrides,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  useSwapTransactionsStore.setState({ groups: {}, quoteIdToGroup: {} });
  audits = {
    [A]: [{ from: A, to: MID }],
    [MID]: [{ from: MID, to: B }],
  };
  mockMetadata.mockImplementation(async (mintUrl: string) => ({
    auditData: {
      swaps: (audits[mintUrl] ?? []).map((swap) => ({
        from_url: swap.from,
        to_url: swap.to,
        fee: swap.fee ?? 1,
        time_taken: 1000,
        created_at: RECENT,
        state: 'ok',
      })),
    },
  }));
});

test('offers the auditor graph route first, then the mints local history saw reach the destination', async () => {
  savedSwap('sat', LOCAL, B);

  const named: Partial<GetInfoResponse> = { name: 'Middle' };

  expect(await find({ mintInfoMap: { [MID]: named as GetInfoResponse } })).toEqual([
    { path: [A, MID, B], pathNames: [A, 'Middle', B], source: 'graph' },
    {
      path: [A, LOCAL, B],
      pathNames: ['a.example', 'local.example', 'b.example'],
      source: 'local_history',
    },
  ]);
});

test('accepts issuer URL aliases for the graph and local-history routes a person trusts', async () => {
  savedSwap('sat', LOCAL, B);
  const routes = await find({ trustedMintUrls: [A, B, MID + '/', LOCAL + '/'] });
  expect(routes.map(({ path }) => path)).toEqual([
    [A, MID, B],
    [A, LOCAL, B],
  ]);
});

test('offers nothing for a transfer whose ends are outside the account', async () => {
  savedSwap('sat', LOCAL, B);

  expect(await find({ isInAccount: (mintUrl) => mintUrl !== B })).toEqual([]);
  expect(mockMetadata).not.toHaveBeenCalled();
});

test('drops a route through a mint outside the account', async () => {
  savedSwap('sat', LOCAL, B);

  const routes = await find({ isInAccount: (mintUrl) => mintUrl !== LOCAL });

  expect(routes.map((route) => route.path)).toEqual([[A, MID, B]]);
});

test('offers the next best graph route when the best one passes through a mint outside the account', async () => {
  // The auditor saw both routes work; the one through MID is the cheaper.
  audits = {
    [A]: [
      { from: A, to: MID },
      { from: A, to: LOCAL, fee: 2 },
    ],
    [B]: [
      { from: MID, to: B },
      { from: LOCAL, to: B, fee: 2 },
    ],
  };
  expect((await find()).map((route) => route.path)).toEqual([[A, MID, B]]);

  const routes = await find({ isInAccount: (mintUrl) => mintUrl !== MID });

  expect(routes.map((route) => route.path)).toEqual([[A, LOCAL, B]]);
});

test('does not fall back to a route the auditor measured over the fee limit', async () => {
  // The auditor saw A → LOCAL cost 8 sat, over the 5 sat limit, so the graph
  // refuses the route; the person's own history saw LOCAL reach B.
  audits = { [A]: [{ from: A, to: LOCAL, fee: 8 }] };
  savedSwap('sat', LOCAL + '/', B);

  expect(await find()).toEqual([]);
  expect(await find({ middlemanRouting: { ...middlemanRouting, maxFee: 8 } })).toHaveLength(1);
});

describe('a mint the person swapped through once and no longer trusts', () => {
  beforeEach(() => {
    audits = {};
    savedSwap('sat', LOCAL, B);
  });
  const untrusted = { trustedMintUrls: [A, B] };

  test('is not offered as a fallback under "Trusted only"', async () => {
    expect(await find(untrusted)).toEqual([]);
    // Nor for a suggestion made before a run starts, which searches no graph.
    expect(await find({ ...untrusted, planSteps: null })).toEqual([]);
  });

  test('is offered once it is trusted again', async () => {
    expect((await find()).map((route) => route.path)).toEqual([[A, LOCAL, B]]);
  });

  test('is still offered under "Allow untrusted"', async () => {
    const allowUntrusted = {
      ...untrusted,
      middlemanRouting: { ...middlemanRouting, trustMode: 'allow_untrusted' as const },
    };

    expect((await find(allowUntrusted)).map((route) => route.path)).toEqual([[A, LOCAL, B]]);
    expect(await find({ ...allowUntrusted, planSteps: null })).toHaveLength(1);
  });
});

test('a swap that worked in another unit proves nothing for this one', async () => {
  audits = {};
  // usd went A → LOCAL → B; this transfer is in sat.
  savedSwap('usd', A, LOCAL);
  savedSwap('usd', LOCAL, B);

  expect(await find()).toEqual([]);
});

test('reads the audits of the two ends first, however many mints are trusted', async () => {
  const others = Array.from({ length: 14 }, (_, index) => `https://trusted-${index}.example`);

  await find({
    trustedMintUrls: [...others, MID],
    // A middleman hop: the plan's own steps do not name its ends.
    planSteps: others.slice(0, 6).map((url, index) => ({
      id: `s${index}`,
      fromMintUrl: url,
      toMintUrl: others[index + 6],
      amount: 1,
    })),
  });

  const asked = mockMetadata.mock.calls.map(([mintUrl]) => mintUrl);
  expect(asked).toHaveLength(12);
  expect(asked.slice(0, 2)).toEqual([A, B]);
});

test('an audit that throws costs that mint its edges, not the search', async () => {
  savedSwap('sat', LOCAL, B);
  const broken = new Error('audit parser failure');
  mockMetadata.mockImplementation(async (mintUrl: string) => {
    if (mintUrl === B) throw broken;
    return {
      auditData: {
        swaps: (audits[mintUrl] ?? []).map((swap) => ({
          from_url: swap.from,
          to_url: swap.to,
          fee: 1,
          time_taken: 1000,
          created_at: RECENT,
          state: 'ok',
        })),
      },
    };
  });

  const routes = await find();

  expect(routes.map((route) => route.path)).toEqual([
    [A, MID, B],
    [A, LOCAL, B],
  ]);
  expect(cashuLog.warn).toHaveBeenCalledWith(
    'mint.rebalance.route_audit_failed',
    expect.objectContaining({ error: broken })
  );
});
