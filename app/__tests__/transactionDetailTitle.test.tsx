/**
 * @jest-environment node
 */

// The detail screen's title and its timeline card are read from ONE model,
// built in the shell's own render. So the first title committed is already
// the right one: never the entry-only guess, and never what the previous
// entry's timeline said.

import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import type { HistoryEntry } from '@cashu/coco-core';
import { buildTimelineModel, mergeEntryUpdate, type TimelineModel } from 'wallet';
import {
  TIMELINE_SPACES,
  walkTimelineSpace,
  describeTimelineSurfaces,
  type TimelineSpaceNode,
} from 'wallet/timeline-space';

import { TransactionDetailShell } from '@/features/transactions/components/detail/TransactionDetailShell';
import {
  timelineIdentityNames,
  type TimelineInputs,
} from '@/features/transactions/components/detail/timeline/useTimelineModel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** One row per commit: the title the header shows and the model the card drew. */
const mockCommits: { title: string; card: TimelineModel | null }[] = [];
let mockCardModel: TimelineModel | null = null;
let mockCardMounts = 0;
let mockCardEntryId: string | null = null;
let mockOurPubkeys: readonly string[] | undefined;

jest.mock('@/features/transactions/lib/useFocusedTransaction', () => ({
  useFocusedTransaction: () => {},
}));
jest.mock('@/shared/ui/composed/IdentityHeader', () => {
  return {
    useIdentityHeader: ({ title }: { title: string }) => ({
      headerTitle: title,
      probe: null,
      contentStyle: undefined,
    }),
  };
});
jest.mock('@/features/transactions/components/detail/timeline', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  return {
    useTimelineModel: jest.requireActual(
      '@/features/transactions/components/detail/timeline/useTimelineModel'
    ).useTimelineModel,
    ResolvedTimelineCard: ({
      timeline,
    }: {
      timeline: { model: TimelineModel; entryId: string };
    }) => {
      ReactActual.useEffect(() => {
        mockCardMounts += 1;
      }, []);
      // Children commit first: the shell's layout effect then reads this.
      ReactActual.useLayoutEffect(() => {
        mockCardEntryId = timeline.entryId;
        mockCardModel = timeline.model;
      });
      return null;
    },
  };
});
jest.mock('@/shared/ui/composed/Screen', () => ({
  Screen: ({ children }: React.PropsWithChildren) => <>{children}</>,
  // The header as the user sees it: what the screen last set, over the title
  // the route's layout gives it. Options merge, so setting none clears none.
  useScreenOptions: (factory: () => { headerTitle?: string }, deps: React.DependencyList) => {
    const ReactActual = jest.requireActual<typeof import('react')>('react');
    const shown = ReactActual.useRef('(route default title)');
    ReactActual.useLayoutEffect(() => {
      shown.current = factory().headerTitle ?? shown.current;
    }, deps);
    // No deps: runs once per COMMIT, never for a render React threw away.
    ReactActual.useLayoutEffect(() => {
      mockCommits.push({ title: shown.current, card: mockCardModel });
    });
  },
}));
jest.mock('@/shared/hooks/useOurP2pkPubkeys', () => ({
  useOurP2pkPubkeys: () => mockOurPubkeys,
}));
jest.mock('@/shared/hooks/useVisualActivityEffect', () => ({
  useVisualActivityEffect: (effect: () => void | (() => void)) => {
    const ReactActual = jest.requireActual<typeof import('react')>('react');
    ReactActual.useEffect(effect, [effect]);
  },
}));
jest.mock('@/features/transactions/lib/transactionIdentity', () => ({
  transactionIdentitySnapshot: () => undefined,
  useTransactionIdentity: () => undefined,
}));
jest.mock('@/shared/hooks/useNostrProfileMetadata', () => ({
  useNostrProfileMetadata: () => ({ metadata: null, isResolving: false }),
}));
jest.mock('@/shared/ui/composed/Nip05Identity', () => ({ PaymentIdentity: () => null }));
jest.mock('@/shared/ui/composed/ContactRow', () => ({
  ContactRow: () => null,
  nostrIdentity: () => null,
}));
jest.mock('@/shared/hooks/useGuardedRouter', () => ({ guardedRouter: { push: jest.fn() } }));
jest.mock('@/shared/lib/nav/profileRoutes', () => ({ buildModalProfileHref: () => '/' }));
jest.mock('@/features/transactions/components/detail/HistoryEntryHeader', () => ({
  HistoryEntryHeader: () => null,
}));
jest.mock('@/features/transactions/components/detail/HistoryEntryRefresh', () => ({
  HistoryEntryRefresh: () => null,
}));
jest.mock('@/features/transactions/components/detail/TransactionProbe', () => ({
  TransactionProbe: () => null,
}));
jest.mock('@/features/transactions/components/CounterpartyTransactions', () => ({
  CounterpartyTransactions: () => null,
}));
jest.mock('@/shared/lib/popup/E2EToastProbe', () => ({ E2EToastProbe: () => null }));
jest.mock('@/shared/lib/popup/E2EActionMenuProbe', () => ({ E2EActionMenuProbe: () => null }));
jest.mock('@/shared/ui/primitives/View/View', () => ({
  View: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('@/shared/ui/primitives/View/VStack', () => ({
  VStack: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('react-native-reanimated', () => ({ useReducedMotion: () => false }));
jest.mock('@/shared/lib/logger', () => {
  const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { log: logger, cashuLog: logger, paymentLog: logger, storeLog: logger };
});

/** A quote row of which, as for every melt, only `expiry` is read. */
function quoteExpiring(expiry: number | undefined): TimelineInputs['meltQuote'] {
  const row: unknown = expiry === undefined ? undefined : { expiry };
  return row as TimelineInputs['meltQuote'];
}

/** The shell as a screen with nothing but the entry renders it. */
function shellFor(node: TimelineSpaceNode) {
  return (
    <TransactionDetailShell
      screenName="DetailFixture"
      testID="detail-fixture"
      entry={node.input.historyEntry}
      footer={null}
      cancelling={node.input.cancelling}>
      {null}
    </TransactionDetailShell>
  );
}

/** Screens with inputs beyond the entry build the model and hand it over. */
function ScreenFixture({ node }: { node: TimelineSpaceNode }) {
  const { useTimelineModel } = jest.requireActual<
    typeof import('@/features/transactions/components/detail/timeline/useTimelineModel')
  >('@/features/transactions/components/detail/timeline/useTimelineModel');
  const { historyEntry, currentTime: _time, ourPubkeys: _keys, cancelling, ...inputs } = node.input;
  const timeline = useTimelineModel(historyEntry, { ...inputs, cancelling });
  return (
    <TransactionDetailShell
      screenName="DetailFixture"
      testID="detail-fixture"
      entry={historyEntry}
      footer={null}
      timeline={timeline}>
      {null}
    </TransactionDetailShell>
  );
}

const usesScreenInputs = (node: TimelineSpaceNode) => {
  const {
    meltQuote,
    tokenCreated,
    nostrSent,
    onchainConfirmationProgress,
    onchainSettledInternally,
  } = node.input;
  return (
    meltQuote !== undefined ||
    tokenCreated !== undefined ||
    nostrSent !== undefined ||
    onchainConfirmationProgress != null ||
    onchainSettledInternally !== undefined
  );
};

const element = (node: TimelineSpaceNode) =>
  usesScreenInputs(node) ? <ScreenFixture node={node} /> : shellFor(node);

function enterNode(node: TimelineSpaceNode) {
  jest.setSystemTime(node.input.currentTime);
  mockOurPubkeys = node.input.ourPubkeys;
}

function titlesCommittedBy(work: () => void): typeof mockCommits {
  mockCommits.length = 0;
  act(work);
  return [...mockCommits];
}

describe('transaction detail title', () => {
  beforeAll(() => jest.useFakeTimers());
  afterAll(() => jest.useRealTimers());
  beforeEach(() => {
    mockCommits.length = 0;
    mockCardModel = null;
  });

  const frames = TIMELINE_SPACES.flatMap((space) =>
    walkTimelineSpace(space).map((frame) => ({ flow: space.flow, frame }))
  );
  const coldNodes = [
    ...new Map(
      frames.map(({ flow, frame }) => [`${flow}|${frame.node.name}`, { flow, frame }])
    ).values(),
  ];

  it('commits the final title first, on a cold open of every state', () => {
    const shifted: string[] = [];
    for (const { flow, frame } of coldNodes) {
      enterNode(frame.node);
      let renderer!: TestRenderer.ReactTestRenderer;
      const commits = titlesCommittedBy(() => {
        renderer = TestRenderer.create(element(frame.node));
      });
      const titles = [...new Set(commits.map((commit) => commit.title))];
      const expected = describeTimelineSurfaces({
        node: frame.node,
        model: commits[0].card!,
      }).headerTitle;
      if (titles.length !== 1 || titles[0] !== expected || commits.some((c) => !c.card)) {
        shifted.push(`${flow} ${frame.node.name}: ${titles.join(' -> ')} (card says ${expected})`);
      }
      act(() => renderer.unmount());
    }
    expect(shifted).toEqual([]);
    expect(coldNodes.length).toBeGreaterThan(100);
  });

  it('commits the title of the model it draws, for every step the space can take', () => {
    const shifted: string[] = [];
    const seen = new Set<string>();
    for (const space of TIMELINE_SPACES) {
      walkTimelineSpace(space, (frame) => {
        if (!frame.from) return;
        const from = space.nodes.find((node) => node.name === frame.from!.name)!;
        // Same screen shape on both sides, as on a real screen.
        if (usesScreenInputs(from) !== usesScreenInputs(frame.node)) return;
        const key = `${space.flow}|${from.name}|${frame.node.name}`;
        if (seen.has(key)) return;
        seen.add(key);
        enterNode(from);
        let renderer!: TestRenderer.ReactTestRenderer;
        act(() => {
          renderer = TestRenderer.create(element(from));
        });
        mockOurPubkeys = frame.node.input.ourPubkeys;
        // Time moving on is a change of state too: the clock runs forward,
        // with every timer the screen set firing on the way.
        const elapsed = frame.node.input.currentTime - from.input.currentTime;
        const commits = titlesCommittedBy(() => {
          if (elapsed > 0) jest.advanceTimersByTime(elapsed);
          renderer.update(element(frame.node));
        });
        // Every commit's title is the one its own card model names...
        for (const commit of commits) {
          const own = describeTimelineSurfaces({
            node: frame.node,
            model: commit.card!,
          }).headerTitle;
          if (commit.title !== own)
            shifted.push(`${key}: committed ${commit.title}, card says ${own}`);
        }
        // ...and the screen settles on the model the frame itself resolves to.
        const expected = describeTimelineSurfaces(frame).headerTitle;
        const last = commits.at(-1);
        if (last && last.title !== expected) {
          shifted.push(`${key}: settled on ${last.title}, frame says ${expected}`);
        }
        const titles = [...new Set(commits.map((commit) => commit.title))];
        if (titles.length > 1) shifted.push(`${key}: ${titles.join(' -> ')}`);
        act(() => renderer.unmount());
      });
    }
    expect(shifted).toEqual([]);
    expect(seen.size).toBeGreaterThan(100);
  });

  it.each([
    ['already expired', -60, 'Quote expired'],
    ['still good', 600, 'Send Lightning'],
  ])(
    'commits one title for a quote whose expiry is read late (%s)',
    (_name, expiresInSec, expected) => {
      const at = 1_800_000_000_000;
      jest.setSystemTime(at);
      mockOurPubkeys = undefined;
      const unpaid = {
        id: 'melt-late',
        type: 'melt',
        state: 'UNPAID',
        quoteId: 'quote-late',
        amount: 50,
        unit: 'sat',
        mintUrl: 'https://mint.example.com',
        createdAt: at - 60_000,
        updatedAt: at - 60_000,
      } as unknown as HistoryEntry;
      const { useTimelineModel } = jest.requireActual<
        typeof import('@/features/transactions/components/detail/timeline/useTimelineModel')
      >('@/features/transactions/components/detail/timeline/useTimelineModel');
      // The Lightning send screen's shape: the entry now, its expiry later.
      function LateExpiry({ expiry }: { expiry: number | undefined }) {
        const timeline = useTimelineModel(unpaid, {
          meltQuote: quoteExpiring(expiry),
          awaitingInputs: expiry === undefined,
        });
        return (
          <TransactionDetailShell
            screenName="LightningSendScreen"
            testID="late"
            entry={unpaid}
            footer={null}
            timeline={timeline}>
            {null}
          </TransactionDetailShell>
        );
      }
      let renderer!: TestRenderer.ReactTestRenderer;
      const commits = [
        ...titlesCommittedBy(() => {
          renderer = TestRenderer.create(<LateExpiry expiry={undefined} />);
        }),
        ...titlesCommittedBy(() =>
          renderer.update(<LateExpiry expiry={Math.floor(at / 1000) + expiresInSec} />)
        ),
      ];
      // Nothing is named while the read runs; then exactly one title.
      const named = [...new Set(commits.map((commit) => commit.title).filter(Boolean))];
      expect(named).toEqual([expected]);
      expect(commits.at(-1)?.title).toBe(expected);
      act(() => renderer.unmount());
    }
  );

  it('judges a quote that arrives late by the time it arrives, not when the clock last ticked', () => {
    const at = 1_800_000_000_000;
    jest.setSystemTime(at);
    mockOurPubkeys = undefined;
    const unpaid = {
      id: 'melt-stale',
      type: 'melt',
      state: 'UNPAID',
      quoteId: 'quote-stale',
      amount: 50,
      unit: 'sat',
      mintUrl: 'https://mint.example.com',
      createdAt: at - 60_000,
      updatedAt: at - 60_000,
    } as unknown as HistoryEntry;
    const { useTimelineModel } = jest.requireActual<
      typeof import('@/features/transactions/components/detail/timeline/useTimelineModel')
    >('@/features/transactions/components/detail/timeline/useTimelineModel');
    function PolledQuote({ expiry }: { expiry: number | undefined }) {
      const timeline = useTimelineModel(unpaid, {
        meltQuote: quoteExpiring(expiry),
      });
      return (
        <TransactionDetailShell
          screenName="OnchainSendScreen"
          testID="stale"
          entry={unpaid}
          footer={null}
          timeline={timeline}>
          {null}
        </TransactionDetailShell>
      );
    }
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(<PolledQuote expiry={undefined} />);
    });
    // Two hours pass with nothing on screen due to change; then the quote
    // lands, an hour past its expiry.
    jest.setSystemTime(at + 2 * 3_600_000);
    const commits = titlesCommittedBy(() =>
      renderer.update(<PolledQuote expiry={Math.floor(at / 1000) + 3_600} />)
    );
    expect(commits.map((commit) => commit.title)).toEqual(commits.map(() => 'Quote expired'));
    act(() => renderer.unmount());
  });

  it("names entry B by B's timeline from its first commit when the shell is reused", () => {
    const at = 1_800_000_000_000;
    jest.setSystemTime(at);
    mockOurPubkeys = undefined;
    const settledA = {
      id: 'melt-a',
      type: 'melt',
      state: 'PAID',
      quoteId: 'quote-a',
      operationId: 'op-a',
      amount: 50,
      unit: 'sat',
      mintUrl: 'https://mint.example.com',
      createdAt: at - 60_000,
      updatedAt: at - 30_000,
    } as unknown as HistoryEntry;
    const unpaidB = {
      ...settledA,
      id: 'melt-b',
      state: 'UNPAID',
      quoteId: 'quote-b',
      operationId: 'op-b',
      updatedAt: at - 1_000,
    } as unknown as HistoryEntry;
    const shell = (entry: HistoryEntry) => (
      <TransactionDetailShell
        screenName="LightningSendScreen"
        testID="reused"
        entry={entry}
        footer={null}>
        {null}
      </TransactionDetailShell>
    );
    let renderer!: TestRenderer.ReactTestRenderer;
    const first = titlesCommittedBy(() => {
      renderer = TestRenderer.create(shell(settledA));
    });
    expect(new Set(first.map((commit) => commit.title))).toEqual(new Set(['Sent Lightning']));
    const swapped = titlesCommittedBy(() => renderer.update(shell(unpaidB)));
    expect(swapped[0].title).toBe('Send Lightning');
    expect(new Set(swapped.map((commit) => commit.title))).toEqual(new Set(['Send Lightning']));
    // The card drew B's own timeline in that same commit, not A's rows.
    expect(swapped[0].card?.outcome.kind).toBe('pending');
    expect(swapped[0].card?.steps.map((step) => step.rowKey)).not.toContain('paid');
    act(() => renderer.unmount());
  });
});

describe('timeline identity', () => {
  const at = 1_800_000_000_000;
  beforeAll(() => jest.useFakeTimers());
  afterAll(() => jest.useRealTimers());
  beforeEach(() => {
    jest.setSystemTime(at);
    mockOurPubkeys = undefined;
    mockCommits.length = 0;
    mockCardModel = null;
    mockCardMounts = 0;
  });

  const melt = (fields: Record<string, unknown>) =>
    ({
      type: 'melt',
      amount: 50,
      unit: 'sat',
      mintUrl: 'https://mint-a.example.com',
      createdAt: at - 60_000,
      updatedAt: at - 30_000,
      ...fields,
    }) as unknown as HistoryEntry;
  const shell = (entry: HistoryEntry) => (
    <TransactionDetailShell
      screenName="LightningSendScreen"
      testID="reused"
      entry={entry}
      footer={null}>
      {null}
    </TransactionDetailShell>
  );
  const coldRows = (entry: HistoryEntry) =>
    buildTimelineModel({ historyEntry: entry, currentTime: at, doneRowKeys: [] }).doneRowKeys;

  /** Opens A, then hands the same shell B: B's card must draw only B's rows. */
  function swap(a: HistoryEntry, b: HistoryEntry) {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(shell(a));
    });
    const drawnByA = mockCardModel!.doneRowKeys;
    const commits = titlesCommittedBy(() => renderer.update(shell(b)));
    act(() => renderer.unmount());
    return { drawnByA, commits };
  }

  it.each([
    [
      'legacy quotes with one id at two mints',
      melt({
        id: 'legacy:1',
        source: 'legacy',
        legacyHistoryId: '1',
        quoteId: 'q',
        state: 'PENDING',
      }),
      melt({
        id: 'legacy:2',
        source: 'legacy',
        legacyHistoryId: '2',
        quoteId: 'q',
        state: 'UNPAID',
        mintUrl: 'https://mint-b.example.com',
      }),
    ],
    [
      'synthetic melts with an empty quote id',
      melt({ id: 'melt-preview-1', quoteId: '', state: 'pending' }),
      melt({ id: 'melt-preview-2', quoteId: '', state: 'UNPAID' }),
    ],
  ])('keeps %s apart', (_name, a, b) => {
    expect(timelineIdentityNames(a)[0]).not.toBe(timelineIdentityNames(b)[0]);
    const { drawnByA, commits } = swap(a, b);
    // A drew rows B has not: they must not appear on B.
    expect(drawnByA.length).toBeGreaterThan(coldRows(b).length);
    for (const commit of commits) expect(commit.card?.doneRowKeys).toEqual(coldRows(b));
  });

  it('keeps batch-mint members apart, though coco gives them one operation id', () => {
    const member = (ordinal: number, quoteId: string) =>
      ({
        id: `batch-mint:batch-1:${ordinal}`,
        type: 'mint',
        source: 'operation',
        operationId: 'batch-1',
        batchMintOperationId: 'batch-1',
        quoteId,
        state: 'executing',
        amount: 21,
        unit: 'sat',
        mintUrl: 'https://mint-a.example.com',
        paymentRequest: '',
        createdAt: at,
        updatedAt: at,
      }) as unknown as HistoryEntry;
    const [first, second] = [member(0, 'q1'), member(1, 'q2')];
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(shell(first));
    });
    const firstIdentity = mockCardEntryId;
    act(() => renderer.update(shell(second)));
    expect(mockCardEntryId).not.toBe(firstIdentity);
    act(() => renderer.unmount());
  });

  // Each preview, what the payment flow's first report makes of it, and the
  // operation that ends it: merged by the screens' own merge, as they arrive.
  it.each([
    [
      'a quoted melt preview',
      {
        type: 'melt',
        id: 'melt-preview-1',
        quoteId: '',
        state: 'UNPAID',
        metadata: { phase: 'preview', meltQuoteId: 'quote-1' },
      },
      { type: 'melt', id: 'quote-row', quoteId: 'quote-1', state: 'PENDING' },
      { type: 'melt', id: 'op-1', operationId: 'op-1', quoteId: 'quote-1', state: 'rolled_back' },
    ],
    [
      'a melt preview whose quote failed',
      {
        type: 'melt',
        id: 'melt-preview-1',
        quoteId: '',
        state: 'UNPAID',
        metadata: { phase: 'preview' },
      },
      {
        type: 'melt',
        id: 'op-1',
        quoteId: 'quote-2',
        state: 'PENDING',
        metadata: { operationId: 'op-1' },
      },
      {
        type: 'melt',
        id: 'melt:op-1',
        operationId: 'op-1',
        quoteId: 'quote-2',
        state: 'rolled_back',
      },
    ],
    [
      'a payment request preview',
      { type: 'send', id: 'pr-preview-1', state: 'prepared', metadata: { phase: 'preview' } },
      { type: 'send', id: 'op-1', operationId: 'op-1', state: 'pending' },
      { type: 'send', id: 'send:op-1', operationId: 'op-1', state: 'rolled_back' },
    ],
  ])('keeps one identity, its rows and its card: %s', (_name, first, second, third) => {
    const asEntry = (fields: object) => melt(fields as Record<string, unknown>);
    const preview = asEntry(first);
    const merge = (current: HistoryEntry, update: object) =>
      mergeEntryUpdate(current as never, asEntry(update) as never) as unknown as HistoryEntry;
    const inFlight = merge(preview, second);
    const ended = merge(inFlight, third);

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(shell(preview));
    });
    const identity = mockCardEntryId;
    act(() => renderer.update(shell(inFlight)));
    expect(mockCardEntryId).toBe(identity);
    const drawnInFlight = mockCardModel!.doneRowKeys;
    expect(drawnInFlight.length).toBeGreaterThan(0);
    act(() => renderer.update(shell(ended)));
    expect(mockCardEntryId).toBe(identity);
    // The ending does not say how far the payment got; rows drawn stay.
    expect(mockCardModel!.doneRowKeys).toEqual(expect.arrayContaining([...drawnInFlight]));
    // One card the whole way: its entrance played once.
    expect(mockCardMounts).toBe(1);
    act(() => renderer.unmount());
  });

  it('starts another payment fresh, even one retrying the same quote', () => {
    const attempt = (id: string, state: string) =>
      melt({ id, operationId: id, quoteId: 'quote-1', state });
    const { commits } = swap(attempt('op-1', 'PENDING'), attempt('op-2', 'prepared'));
    for (const commit of commits) {
      expect(commit.card?.doneRowKeys).toEqual(coldRows(attempt('op-2', 'prepared')));
    }
  });
});
