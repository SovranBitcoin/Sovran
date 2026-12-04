/**
 * @jest-environment node
 *
 * Tapping a month on the history screen. The real screen, list, month selector
 * and FlashList run; only the phone is replaced: row measurement (known
 * heights per row) and the scroll view. The scroll view behaves like iOS on
 * Fabric: commands run in order when the frame is drawn, offsets are clamped
 * to the mounted content, an animated scroll takes many frames, and every move
 * is reported to JS afterwards.
 */
import type { HistoryEntry } from '@cashu/coco-core';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import { TransactionsScreen } from '@/features/transactions/screens/TransactionsScreen';
import { DEFAULT_TRANSACTION_FILTERS } from '@/features/transactions/components/TransactionsFilterContext';
import { useSwapTransactionsStore } from '@/shared/stores/profile/swapTransactionsStore';
import { formatDate } from '@/shared/lib/date';
import { useSettingsStore } from '@/shared/stores/global/settingsStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HEADER = 150;
const WINDOW = 800;
const ANIMATION_FRAMES = 30;

// ---------------------------------------------------------------------------
// The phone
// ---------------------------------------------------------------------------

type Scroller = {
  props: {
    onScroll?: (event: unknown) => void;
    onScrollBeginDrag?: (event: unknown) => void;
    contentContainerStyle?: { paddingBottom?: number; minHeight?: number };
  };
};
const mockPhone = {
  scroller: null as Scroller | null,
  offset: 0,
  commands: [] as { y: number; animated?: boolean }[],
  animation: null as { from: number; to: number; frame: number } | null,
  pillScrolls: [] as { x: number; animated?: boolean }[],
};

/** Whether some rows are taller, so no estimate of an undrawn day is right. */
let mockUneven = false;
type RowProps = { children?: unknown; historyEntry?: HistoryEntry; group?: unknown };
function mockRowHeights(node: unknown): number {
  if (Array.isArray(node))
    return node.reduce<number>((sum, child) => sum + mockRowHeights(child), 0);
  if (!React.isValidElement<RowProps>(node)) return 0;
  const { historyEntry, group, children } = node.props;
  if (historyEntry) return 74 + (mockUneven ? ((historyEntry.createdAt / 60_000) % 7) * 6 : 0);
  return group ? 74 : mockRowHeights(children);
}

jest.mock('@shopify/flash-list/dist/recyclerview/utils/measureLayout', () => ({
  ...jest.requireActual('@shopify/flash-list/dist/recyclerview/utils/measureLayout'),
  measureParentSize: () => ({ width: 400, height: 800 }),
  measureFirstChildLayout: () => ({ x: 0, y: 150, width: 400, height: 0 }),
  measureItemLayout: (view: { props: { children: unknown } }) => ({
    x: 0,
    y: 0,
    width: 400,
    height: 34 + 16 + mockRowHeights(view.props.children),
  }),
}));
jest.mock('@shopify/flash-list/dist/recyclerview/components/CompatView', () => ({
  CompatView: 'CompatView',
  CompatAnimatedView: 'CompatView',
}));
jest.mock('@shopify/flash-list/dist/recyclerview/components/CompatScroller', () => {
  const R = jest.requireActual<typeof import('react')>('react');
  class NativeScroll extends R.Component<Scroller['props'] & { children?: React.ReactNode }> {
    override componentDidMount() {
      mockPhone.scroller = this;
      mockPhone.offset = 0;
      mockPhone.commands = [];
      mockPhone.animation = null;
    }
    scrollTo(command: { y: number; animated?: boolean }) {
      mockPhone.commands.push(command);
    }
    override render() {
      return R.createElement('NativeScroll', null, this.props.children);
    }
  }
  return { CompatScroller: NativeScroll, CompatAnimatedScroller: NativeScroll };
});
jest.mock('react-native-web/dist/exports/ScrollView', () => {
  const R = jest.requireActual<typeof import('react')>('react');
  return {
    __esModule: true,
    default: class PillRow extends R.Component<{ children?: React.ReactNode }> {
      scrollTo(command: { x: number; animated?: boolean }) {
        mockPhone.pillScrolls.push(command);
      }
      override render() {
        return R.createElement('PillRow', null, this.props.children);
      }
    },
  };
});

const flat = (style: unknown): Record<string, number> =>
  Object.assign({}, ...[style].flat(Infinity as 1).filter(Boolean));

function contentHeight() {
  const rows = renderer.root
    .findAllByType('CompatView' as never)
    .find((n) => n.props.index === undefined && flat(n.props.style).height > 0);
  const container = flat(mockPhone.scroller!.props.contentContainerStyle);
  const total =
    HEADER + (rows ? flat(rows.props.style).height : 0) + (container.paddingBottom ?? 0);
  return Math.max(total, container.minHeight ?? 0);
}

/** Every rendered section: title -> its y on screen. */
function onScreen() {
  const found: Record<string, number> = {};
  for (const cell of renderer.root.findAllByType('CompatView' as never)) {
    if (typeof cell.props.index !== 'number') continue;
    const title = cell.findAll((n) => n.type === ('Text' as never))[0];
    const label = [title?.props.children].flat().join('');
    found[label] = HEADER + flat(cell.props.style).top - mockPhone.offset;
  }
  return found;
}

type Painted = { offset: number; selected: string | null; sections: Record<string, number> };
let painted: Painted[] = [];

/** Draw one frame: mount, run the scroll commands in order, then tell JS. */
function frame(count = 1) {
  for (let i = 0; i < count; i++) {
    const events: number[] = [];
    const move = (y: number) => {
      const next = Math.min(Math.max(0, y), Math.max(0, contentHeight() - WINDOW));
      if (next === mockPhone.offset) return;
      mockPhone.offset = next;
      events.push(next);
    };
    move(mockPhone.offset); // the content may have become shorter
    const run = mockPhone.commands;
    mockPhone.commands = [];
    for (const { y, animated } of run) {
      mockPhone.animation = animated ? { from: mockPhone.offset, to: y, frame: 0 } : null;
      if (!animated) move(y);
    }
    if (mockPhone.animation) {
      const { from, to } = mockPhone.animation;
      const progress = ++mockPhone.animation.frame / ANIMATION_FRAMES;
      move(from + (to - from) * progress);
      if (progress >= 1) mockPhone.animation = null;
    }
    painted.push({ offset: mockPhone.offset, selected: selected(), sections: onScreen() });
    for (const y of events) scrollEvent(y);
    act(() => {
      jest.advanceTimersByTime(16);
    });
  }
}

function scrollEvent(y: number) {
  act(() => {
    mockPhone.scroller!.props.onScroll?.({
      nativeEvent: {
        contentOffset: { x: 0, y },
        contentSize: { width: 400, height: contentHeight() },
        layoutMeasurement: { width: 400, height: WINDOW },
      },
    });
  });
}

/** A finger drags the list to `y`. */
function drag(y: number) {
  act(() => mockPhone.scroller!.props.onScrollBeginDrag?.({}));
  mockPhone.animation = null;
  mockPhone.offset = y;
  scrollEvent(y);
  frame();
}

// ---------------------------------------------------------------------------
// The wallet's history, paged
// ---------------------------------------------------------------------------

const mockHistory = {
  all: [] as HistoryEntry[],
  loaded: 0,
  /** While held, pages stay in flight. */
  held: false,
  requested: 0,
  failing: false,
  latency: 5,
  state: {
    history: [] as HistoryEntry[],
    hasMore: true,
    isFetching: true,
    loadFailed: false as boolean,
    moreFailed: false as boolean,
    loadedBackTo: null as number | null,
  },
  listeners: new Set<() => void>(),
  loadMore: async () => {},
  refresh: jest.fn(async () => {}),
};
let pageSize = 10;
function publish(isFetching: boolean, moreFailed = false) {
  const { history: previous } = mockHistory.state;
  const next = mockHistory.all.slice(0, mockHistory.loaded);
  const same = next.length === previous.length && next.every((e, i) => e === previous[i]);
  mockHistory.state = {
    history: same ? previous : next,
    hasMore: mockHistory.loaded < mockHistory.all.length,
    isFetching,
    loadFailed: false,
    moreFailed,
    loadedBackTo: next.at(-1)?.createdAt ?? null,
  };
  for (const listener of mockHistory.listeners) listener();
}
function deliver(count = pageSize) {
  act(() => {
    mockHistory.loaded = Math.min(mockHistory.all.length, mockHistory.loaded + count);
    publish(false);
  });
}
mockHistory.loadMore = async () => {
  if (mockHistory.state.isFetching || !mockHistory.state.hasMore) return;
  mockHistory.requested++;
  publish(true);
  if (mockHistory.held) return;
  setTimeout(
    () => (mockHistory.failing ? act(() => publish(false, true)) : deliver()),
    mockHistory.latency
  );
};
jest.mock('@/features/transactions/hooks/useHistoryWithMelts', () => ({
  useHistoryWithMelts: (size: number) => {
    const R = jest.requireActual<typeof import('react')>('react');
    mockUsePageSize(size);
    const state = R.useSyncExternalStore(
      (listener: () => void) => {
        mockHistory.listeners.add(listener);
        return () => void mockHistory.listeners.delete(listener);
      },
      () => mockHistory.state
    );
    return { ...state, loadMore: mockHistory.loadMore, refresh: mockHistory.refresh };
  },
}));
function mockUsePageSize(size: number) {
  pageSize = size;
}

// ---------------------------------------------------------------------------
// The rest of the app, as host elements
// ---------------------------------------------------------------------------

function mockHost(name: string) {
  return (props: Record<string, unknown>) => {
    const R = jest.requireActual<typeof import('react')>('react');
    return R.createElement(name, props, props.children as React.ReactNode);
  };
}
jest.mock('@/features/transactions/components/Transaction', () => ({
  Transaction: mockHost('TxRow'),
}));
jest.mock('@/features/transactions/components/SwapTransactionRow', () => ({
  SwapTransactionRow: mockHost('SwapRow'),
}));
jest.mock('@/shared/ui/composed/Surface', () => ({ Surface: mockHost('Surface') }));
jest.mock('@/shared/ui/composed/SectionHeading', () => ({ SectionHeading: mockHost('Heading') }));
jest.mock('@/shared/ui/composed/BottomButtons', () => ({ BottomButtons: mockHost('Buttons') }));
jest.mock('@/shared/ui/composed/ButtonHandler', () => ({ ButtonHandler: mockHost('Handler') }));
jest.mock('@/shared/ui/primitives/Spinner', () => ({ Spinner: mockHost('Spinner') }));
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: mockHost('Text') }));
jest.mock('@/shared/ui/primitives/Pressable', () => ({ Pressable: mockHost('Pressable') }));
jest.mock('@/shared/ui/primitives/View/Spacer', () => ({ Spacer: mockHost('Spacer') }));
jest.mock('@/shared/ui/primitives/View/HStack', () => ({ HStack: mockHost('HStack') }));
jest.mock('@/shared/ui/primitives/View/VStack', () => ({ VStack: mockHost('VStack') }));
jest.mock('@/shared/ui/primitives/View/View', () => ({ View: mockHost('View') }));
jest.mock('assets/icons', () => mockHost('Icon'));
jest.mock('@/shared/ui/composed/Screen', () => ({
  Screen: (props: {
    stickyContent: React.ReactNode;
    children: React.ReactNode;
    onHeaderHeightChange: (height: number) => void;
  }) => {
    const R = jest.requireActual<typeof import('react')>('react');
    const { onHeaderHeightChange } = props;
    R.useEffect(() => onHeaderHeightChange(150), [onHeaderHeightChange]);
    return R.createElement(R.Fragment, null, props.stickyContent, props.children);
  },
}));
jest.mock('@/shared/hooks/useScreenInsets', () => ({
  useScreenBottomPadding: () => 34,
  useScreenInsets: () => ({ top: 0, bottom: 34 }),
}));
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (token: string | readonly string[]) =>
    typeof token === 'string' ? 'c' : token.map(() => 'c'),
}));
jest.mock('@/shared/lib/color', () => ({
  ...jest.requireActual('@/shared/lib/color'),
  withAlpha: (c: string) => c,
}));
jest.mock('@/shared/styles/appStyle', () => ({
  useStylePaint: () => ({
    style: { space: { item: 1, section: 1, related: 1 } },
    text: { primary: 'c', secondary: 'c', tertiary: 'c' },
    cardIsBare: false,
  }),
}));
jest.mock('@/shared/stores/global/mintTestnutStore', () => ({
  useIsTestnutMint: () => mockNoTestnut,
  isTestnutMint: () => false,
}));
const mockNoTestnut = () => false;
jest.mock('@/shared/hooks/useGuardedRouter', () => ({ guardedRouter: { navigate: jest.fn() } }));
let mockReducedMotion = false;
jest.mock('react-native-reanimated', () => ({
  ...jest.requireActual('react-native-reanimated'),
  useReducedMotion: () => mockReducedMotion,
}));
jest.mock('@/runtime/connectivity', () => ({ useOfflineStatus: () => ({ isOffline: false }) }));
jest.mock('@/shared/lib/popup', () => ({ paramPopup: jest.fn(), staticPopup: jest.fn() }));
jest.mock('@/shared/lib/cashu/utils', () => ({ attemptRollback: jest.fn() }));
jest.mock('@cashu/coco-react', () => ({ useManager: () => ({}) }));
jest.mock('@/shared/lib/logger', () => {
  const R = jest.requireActual<typeof import('react')>('react');
  const log: Record<string, unknown> = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    startSpan: () => ({ end: jest.fn() }),
  };
  log.child = () => log;
  const named: Record<string, unknown> = {
    SHOW_LOGS: false,
    redactError: (e: unknown) => e,
    useLifecycleLogger: () => {},
    mintUrlLogFields: () => ({}),
    timedDerive: (_opts: unknown, derive: () => unknown) => derive(),
    Log: ({ children }: { children: React.ReactNode }) =>
      R.createElement(R.Fragment, null, children),
  };
  return new Proxy(named, { get: (target, key: string) => (key in target ? target[key] : log) });
});

// ---------------------------------------------------------------------------

let renderer: TestRenderer.ReactTestRenderer;
let nextId = 0;

function entry(createdAt: Date, over: Record<string, unknown> = {}): HistoryEntry {
  nextId++;
  return {
    id: `tx-${nextId}`,
    createdAt: createdAt.getTime(),
    amount: 100,
    unit: 'sat',
    mintUrl: 'https://a.example',
    type: 'receive',
    state: 'finalized',
    ...over,
  } as unknown as HistoryEntry;
}
/** `days` days of a month, newest first; day k holds `rows(k)` entries. */
function month(year: number, index: number, days: number, rows: (k: number) => number) {
  return Array.from({ length: days }, (_, k) =>
    Array.from({ length: rows(k) }, (_unused, r) =>
      entry(new Date(year, index, 27 - k, 12, 59 - r))
    )
  ).flat();
}
const oneToFour = (k: number) => 1 + ((k * 7) % 4);

async function open(filters = {}) {
  await act(async () => {
    renderer = TestRenderer.create(<Screen filters={filters} />, {
      createNodeMock: (element) => element,
    });
  });
}
function Screen({ filters = {} }: { filters?: object }) {
  return <TransactionsScreen filters={{ ...DEFAULT_TRANSACTION_FILTERS, ...filters }} />;
}
/** Deliver the first page, then let the screen load and settle. */
function settle() {
  deliver();
  frame(80);
}
function pills() {
  return renderer.root
    .findAllByType('Pressable' as never)
    .filter((n) => String(n.props.testID).startsWith('transactions-month-'));
}
const pillKeys = () => pills().map((n) => String(n.props.testID).slice(-7));
function selected() {
  const pill = pills().find((n) => n.props.accessibilityState.selected);
  return pill ? String(pill.props.testID).slice(-7) : null;
}
function tap(key: string) {
  painted = [];
  act(() => {
    pills()
      .find((n) => n.props.testID === `transactions-month-${key}`)!
      .props.onPress();
  });
}
/** A payment arrives at the top of the list. */
function receiveOne() {
  act(() => {
    mockHistory.all = [entry(new Date(2026, 10, 28)), ...mockHistory.all];
    mockHistory.loaded++;
    publish(false);
  });
}
/** Where `title` was drawn in each frame since the tap. */
const trail = (title: string) => painted.map((p) => p.sections[title]);

beforeEach(() => {
  jest.useFakeTimers();
  nextId = 0;
  painted = [];
  mockUneven = false;
  Object.assign(mockPhone, {
    scroller: null,
    offset: 0,
    commands: [],
    animation: null,
    pillScrolls: [],
  });
  Object.assign(mockHistory, {
    all: [],
    loaded: 0,
    held: false,
    requested: 0,
    failing: false,
    latency: 5,
    state: { history: [], hasMore: true, isFetching: true, loadFailed: false },
  });
  mockHistory.refresh.mockClear();
  useSettingsStore.setState({ mockMode: false });
  useSwapTransactionsStore.setState({ groups: {}, quoteIdToGroup: {} });
});
afterEach(() => {
  act(() => renderer?.unmount());
  jest.useRealTimers();
});

/** Five months, uneven days; August is the oldest and has only two rows. */
function fiveMonths() {
  return [
    ...month(2026, 10, 12, oneToFour),
    ...month(2026, 9, 15, oneToFour),
    ...month(2026, 8, 14, () => 9),
    ...month(2026, 7, 2, () => 1),
  ];
}

const NOV = '2026-11';
const OCT = '2026-10';
const SEP = '2026-09';
const AUG = '2026-08';
// As the list words them: in the machine's locale.
const FIRST_DAY: Record<string, string> = Object.fromEntries(
  [NOV, OCT, SEP, AUG].map((month) => [
    month,
    formatDate(new Date(2026, Number(month.slice(5)) - 1, 27).getTime(), 'long-date'),
  ])
);

const oldSwap = {
  id: 'old',
  unit: 'sat',
  createdAt: new Date(2026, 1, 1).getTime(),
  title: 'Balance split',
  state: 'finished' as const,
  legs: [],
};

/** The tap landed in its first drawn frame and nothing moved in any later one. */
function expectLanded(key: string) {
  expect(painted.length).toBeGreaterThan(0);
  expect([...new Set(painted.map((p) => p.selected))]).toEqual([key]);
  expect([...new Set(trail(FIRST_DAY[key]).map(Math.round))]).toEqual([HEADER]);
  expect(mockPhone.commands).toEqual([]);
  // The first frame already shows every day the last one does: no blank flash.
  expect(visibleDays(painted[0])).toEqual(visibleDays(painted.at(-1)!));
}
const visibleDays = ({ sections }: Painted) =>
  Object.entries(sections)
    .filter(([, y]) => y >= HEADER && y < WINDOW)
    .sort(([, a], [, b]) => a - b);

describe('opening the history', () => {
  it('offers every month without scrolling, in one step', async () => {
    // More than one read, with the oldest rows on top of the All tab.
    mockHistory.all = [
      ...fiveMonths(),
      ...month(2026, 6, 20, () => 25),
      entry(new Date(2026, 5, 2)),
      entry(new Date(2026, 5, 1), { type: 'melt', state: 'PENDING' }),
    ];
    useSwapTransactionsStore.setState({ groups: { old: oldSwap }, quoteIdToGroup: {} });
    mockHistory.latency = 300;
    await open();
    deliver();
    const seen = [pillKeys().join()];
    for (let i = 0; i < 80; i++) {
      frame();
      const now = pillKeys().join();
      if (now !== seen.at(-1)) seen.push(now);
    }
    expect(seen.filter(Boolean)).toEqual([
      [NOV, OCT, SEP, AUG, '2026-07', '2026-06', '2026-02'].join(),
    ]);
    expect(selected()).toBe(NOV);
    expect(mockPhone.offset).toBe(0);
  });

  it('stops asking when a page cannot be read, and asks again at the end of the list', async () => {
    mockHistory.all = [...fiveMonths(), ...month(2025, 5, 20, () => 20)];
    await open();
    mockHistory.failing = true;
    deliver();
    frame(80);
    const asked = mockHistory.requested;
    expect(asked).toBeLessThanOrEqual(2);
    mockHistory.failing = false;
    drag(contentHeight() - WINDOW);
    frame(20);
    expect(mockHistory.requested).toBeGreaterThan(asked);
    expect(pillKeys()).toContain('2025-06');
  });
});

describe('a history that cannot be read', () => {
  // A failed first page is not "No transactions found": it says so, with a retry.
  it('shows the failure with a retry, not the empty state', async () => {
    await open();
    act(() => {
      mockHistory.state = {
        history: [],
        hasMore: true,
        isFetching: false,
        loadFailed: true,
        moreFailed: false,
        loadedBackTo: null,
      };
      for (const listener of mockHistory.listeners) listener();
    });
    frame(5);
    const has = (text: string) =>
      renderer.root.findAll((node) => node.props.title === text || node.props.children === text)
        .length > 0;
    expect(has('No transactions found')).toBe(false);
    expect(has("Couldn't load your transactions")).toBe(true);
    const retry = renderer.root.findAll(
      (node) => node.props.testID === 'transactions-load-retry' && !!node.props.onPress
    )[0];
    act(() => {
      retry.props.onPress();
    });
    expect(mockHistory.refresh).toHaveBeenCalledTimes(1);
  });
});

describe.each([
  ['even rows', false],
  ['uneven rows', true],
])('tapping a month, %s', (_name, uneven) => {
  beforeEach(() => {
    mockUneven = uneven;
  });

  it.each([OCT, SEP, AUG, NOV])(
    '%s is selected and drawn at its start in one frame',
    async (key) => {
      mockHistory.all = fiveMonths();
      await open();
      settle();
      if (key === NOV) drag(4000);
      tap(key);
      expect(selected()).toBe(key);
      frame(60);
      expectLanded(key);
    }
  );

  it('going back up lands exactly too, over days never drawn before', async () => {
    mockHistory.all = fiveMonths();
    await open();
    settle();
    tap(AUG);
    frame(60);
    tap(OCT);
    frame(60);
    expectLanded(OCT);
  });

  it('the last of several quick taps wins, with no month in between', async () => {
    mockHistory.all = fiveMonths();
    await open();
    settle();
    tap(AUG);
    frame(2);
    tap(OCT);
    frame(2);
    tap(SEP);
    frame(60);
    expectLanded(SEP);
  });

  it.each([OCT, SEP, AUG])(
    'a flick still gliding neither moves it, blanks it nor changes %s',
    async (key) => {
      mockHistory.all = fiveMonths();
      await open();
      settle();
      drag(600);
      tap(key);
      scrollEvent(640); // reported before the tap's scroll reached the phone
      frame(30);
      receiveOne();
      frame(30);
      expectLanded(key);
    }
  );
});

describe.each([
  ['even rows', false],
  ['uneven rows', true],
])('data arriving after the tap, %s', (_name, uneven) => {
  beforeEach(() => {
    mockUneven = uneven;
  });

  it('stays on the date while older pages land, with old pending rows above it', async () => {
    mockHistory.all = fiveMonths();
    // Far more history than one read: the rest is still in flight at the tap.
    mockHistory.all.push(...month(2026, 6, 20, () => 60));
    mockHistory.all.splice(
      mockHistory.all.length - 3,
      0,
      entry(new Date(2026, 6, 8, 1), { type: 'melt', state: 'PENDING' }),
      entry(new Date(2026, 6, 8, 0), { type: 'melt', state: 'PENDING' })
    );
    await open();
    mockHistory.held = true;
    deliver(mockHistory.all.length - 400);
    frame(80);
    tap(SEP);
    frame(5);
    deliver(200);
    frame(5);
    mockHistory.held = false;
    deliver(200);
    frame(60);
    expect(pillKeys()).toContain('2026-07');
    expectLanded(SEP);
  });

  it('stays on the date when a payment arrives at the top of the list', async () => {
    mockHistory.all = fiveMonths();
    await open();
    settle();
    tap(SEP);
    frame(30);
    receiveOne();
    frame(60);
    expectLanded(SEP);
  });

  it('stays on the last month when it loses rows and no longer fills the screen', async () => {
    const shrink = fiveMonths();
    mockHistory.all = [...shrink, ...month(2026, 7, 25, () => 3).slice(6)];
    await open();
    settle();
    tap(AUG);
    frame(10);
    act(() => {
      mockHistory.all = shrink;
      mockHistory.loaded = shrink.length;
      publish(false);
    });
    frame(60);
    expect([...new Set(painted.map((p) => p.selected))]).toEqual([AUG]);
    expect([...new Set(trail(FIRST_DAY[AUG]).map(Math.round))]).toEqual([HEADER]);
  });

  it('stays on the last month when it grows and then loses rows', async () => {
    mockHistory.all = fiveMonths();
    await open();
    settle();
    tap(AUG);
    frame(10);
    const shrink = mockHistory.all;
    act(() => {
      mockHistory.all = [...shrink, ...month(2026, 7, 25, () => 3).slice(6)];
      mockHistory.loaded = mockHistory.all.length;
      publish(false);
    });
    frame(10);
    act(() => {
      mockHistory.all = shrink;
      mockHistory.loaded = shrink.length;
      publish(false);
    });
    frame(60);
    expectLanded(AUG);
  });

  it('does not change the month when rows arrive and nobody scrolled', async () => {
    mockHistory.all = fiveMonths();
    await open();
    settle();
    drag(5000);
    const before = selected();
    receiveOne();
    frame(30);
    expect(selected()).toBe(before);
  });
});

describe('scrolling after the tap', () => {
  it('hands the selection to the finger, by the day under the month row', async () => {
    mockHistory.all = fiveMonths();
    await open();
    settle();
    tap(SEP);
    frame(30);
    drag(mockPhone.offset + 10);
    expect(selected()).toBe(SEP);
    drag(mockPhone.offset - 20);
    expect(selected()).toBe(SEP);
    drag(mockPhone.offset - 400);
    expect(selected()).toBe(OCT);
    const y = mockPhone.offset;
    act(() => publish(true));
    act(() => publish(false));
    frame(30);
    expect(mockPhone.offset).toBe(y);
  });

  it('scrolling back up over days never drawn before shifts nothing', async () => {
    mockHistory.all = fiveMonths();
    await open();
    settle();
    tap(AUG);
    frame(30);
    for (let steps = 0; mockPhone.offset > 0; steps++) {
      expect(steps).toBeLessThan(200);
      const before = onScreen();
      const from = mockPhone.offset;
      const to = Math.max(0, from - 120);
      painted = [];
      drag(to);
      frame(2);
      const moved = from - to;
      for (const [title, y] of Object.entries(onScreen())) {
        if (before[title] !== undefined) expect([title, y]).toEqual([title, before[title] + moved]);
      }
      expect(mockPhone.offset).toBe(to);
    }
  });

  it('a drag that starts before the phone reported the landing wins', async () => {
    mockHistory.all = fiveMonths();
    await open();
    settle();
    tap(SEP);
    mockPhone.commands = []; // the phone moved, but has not said so yet
    drag(300);
    act(() => publish(true));
    act(() => publish(false));
    frame(30);
    expect(mockPhone.offset).toBe(300);
    expect(selected()).toBe(NOV);
  });

  it('a scroll that is not a drag (status bar, VoiceOver) also releases the date', async () => {
    mockHistory.all = fiveMonths();
    await open();
    settle();
    tap(SEP);
    frame(30);
    tap(SEP);
    frame(5);
    mockPhone.offset = 400;
    scrollEvent(400);
    frame(3);
    mockPhone.offset = 0;
    scrollEvent(0);
    frame(5);
    expect(selected()).toBe(NOV);
    act(() => publish(true));
    act(() => publish(false));
    frame(30);
    expect(mockPhone.offset).toBe(0);
  });
});

describe('filters', () => {
  const asMint = (e: HistoryEntry) =>
    Object.assign({}, e, { type: 'mint', state: 'ISSUED' }) as HistoryEntry;
  const ecashEverySecond = () => fiveMonths().map((e, i) => (i % 2 ? e : asMint(e)));

  it('keeps the month and its start when the new filter has it', async () => {
    mockHistory.all = ecashEverySecond();
    await open();
    settle();
    tap(SEP);
    frame(30);
    painted = [];
    await act(async () => renderer.update(<Screen filters={{ paymentType: 'ecash' }} />));
    frame(60);
    expectLanded(SEP);
  });

  it('goes to the newest month, at the top, when the new filter does not have it', async () => {
    mockHistory.all = fiveMonths().map((e) =>
      [9, 8, 7].includes(new Date(e.createdAt).getMonth()) ? asMint(e) : e
    );
    await open();
    settle();
    tap(AUG);
    frame(30);
    const bottom = () => Math.max(...Object.values(onScreen())) + mockPhone.offset;
    await act(async () => renderer.update(<Screen filters={{ paymentType: 'ecash' }} />));
    frame(60);
    expect(selected()).toBe(NOV);
    expect(mockPhone.offset).toBe(0);
    drag(contentHeight() - WINDOW);
    frame(5);
    // No empty room left over from the jump below the last day.
    expect(contentHeight() - bottom()).toBeLessThan(600);
  });
});

describe('the month row', () => {
  const labels = () =>
    pills().map((n) => [n.findAllByType('Text' as never)[0].props.children].flat().join(''));

  it('keeps every label when an older year arrives', async () => {
    mockHistory.all = [...month(2026, 10, 10, () => 9), ...month(2025, 11, 10, () => 60)];
    await open();
    mockHistory.held = true;
    deliver(90);
    frame(80);
    const before = labels();
    mockHistory.held = false;
    deliver(600);
    frame(20);
    expect(labels().slice(0, before.length)).toEqual(before);
    expect(labels().at(-1)).toBe('December 2025');
  });

  it('keeps the selected month in view, without motion when the phone asks for none', async () => {
    mockHistory.all = fiveMonths();
    await open();
    settle();
    const cells = renderer.root.findAllByType('View' as never).filter((n) => n.props.onLayout);
    act(() =>
      cells.forEach((cell, i) => cell.props.onLayout({ nativeEvent: { layout: { x: i * 110 } } }))
    );
    mockReducedMotion = true;
    tap(SEP);
    expect(mockPhone.pillScrolls.at(-1)).toEqual({ x: 120, animated: false });
    mockReducedMotion = false;
    tap(AUG);
    expect(mockPhone.pillScrolls.at(-1)).toEqual({ x: 230, animated: true });
  });
});
