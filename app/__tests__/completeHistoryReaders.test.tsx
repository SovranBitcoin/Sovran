/**
 * @jest-environment node
 *
 * Screens that present what they read from history as complete — the
 * payments with one person, an AI request, the month's spent and received
 * totals on the wallet home — read every page of it, not only the newest one.
 *
 * History is a paged stand-in with 150 entries, newest first: a screen that
 * never asks for more sees only the newest 100 (the page size every one of
 * them used). The entry each case looks for sits at 120.
 */
import type { HistoryEntry } from '@cashu/coco-core';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { encodeAnnotation, type TransactionAnnotation } from 'wallet';

import { failNextPage, loadedCounts, setPagedHistory } from './helpers/pagedHistory';
import { CounterpartyTransactions } from '@/features/transactions/components/CounterpartyTransactions';
import { AiRequestScreen } from '@/features/transactions/screens/AiRequestScreen';
import { WalletScreen } from '@/features/wallet/screens/WalletScreen';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mockHost(name: string) {
  return (props: Record<string, unknown>) => {
    const R = jest.requireActual<typeof import('react')>('react');
    return R.createElement(name, props, props.children as React.ReactNode);
  };
}

jest.mock(
  '@/features/transactions/hooks/useHistoryWithMelts',
  () => jest.requireActual('./helpers/pagedHistory').pagedHistoryModule
);
jest.mock('@/features/transactions', () => ({
  useHistoryWithMelts:
    jest.requireActual('./helpers/pagedHistory').pagedHistoryModule.useHistoryWithMelts,
  ...jest.requireActual('@/features/transactions/hooks/useCompleteHistory'),
  HistoryLoadRetry: jest.requireActual('@/features/transactions/components/HistoryLoadRetry')
    .HistoryLoadRetry,
  Transactions: mockHost('Transactions'),
  SpentThisMonth: mockHost('SpentThisMonth'),
  ReceivedThisMonth: mockHost('ReceivedThisMonth'),
}));
jest.mock('@/features/transactions/components/Transactions', () => ({
  Transactions: mockHost('Transactions'),
}));
jest.mock('@/features/transactions/hooks/useSwapMintInfo', () => ({
  useSwapMintInfo: () => ({}),
}));
jest.mock('@/features/transactions/components/detail/TransactionDetailShell', () => ({
  TransactionDetailShell: mockHost('TransactionDetailShell'),
}));
jest.mock('@/features/transactions/components/detail/AiConversationSection', () => ({
  AiConversationSection: mockHost('AiConversationSection'),
}));
jest.mock('@/shared/hooks/useNostrProfileMetadata', () => ({
  useNostrProfileMetadata: () => ({ metadata: null }),
}));
jest.mock('expo-linear-gradient', () => ({ LinearGradient: mockHost('LinearGradient') }));
jest.mock('@/shared/ui/composed/Screen', () => ({ Screen: mockHost('Screen') }));
jest.mock('@/shared/ui/composed/AmountFormatter', () => ({
  AmountFormatter: mockHost('AmountFormatter'),
}));
jest.mock('@/shared/ui/composed/DetailsList', () => ({ DetailsList: mockHost('DetailsList') }));
jest.mock('@/shared/blocks/transfer', () => ({
  TransferEntryRow: mockHost('TransferEntryRow'),
  TransferSeparator: mockHost('TransferSeparator'),
  TransferCard: mockHost('TransferCard'),
}));
jest.mock('@/shared/ui/primitives/Text', () => ({
  Text: mockHost('Text'),
  UntranslatedText: mockHost('UntranslatedText'),
}));
jest.mock('@/shared/ui/primitives/Spinner', () => ({ Spinner: mockHost('Spinner') }));
jest.mock('@/shared/ui/primitives/Pressable', () => ({ Pressable: mockHost('Pressable') }));
jest.mock('@/shared/ui/primitives/View/View', () => ({ View: mockHost('View') }));
jest.mock('@/shared/ui/primitives/View/VStack', () => ({ VStack: mockHost('VStack') }));
jest.mock('@/shared/ui/primitives/View/HStack', () => ({ HStack: mockHost('HStack') }));
jest.mock('@/shared/ui/primitives/View/Spacer', () => ({ Spacer: mockHost('Spacer') }));
jest.mock('assets/icons', () => mockHost('Icon'));
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (token: string | readonly string[]) =>
    typeof token === 'string' ? token : [...token],
}));
jest.mock('@/shared/lib/color', () => ({
  ...jest.requireActual('@/shared/lib/color'),
  withAlpha: (c: string) => c,
}));
jest.mock('@/shared/lib/currency', () => ({
  formatAmount: (input: { amount: number; unit: string }) => `${input.amount} ${input.unit}`,
}));
jest.mock('@/shared/lib/logger', () => {
  const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const R = jest.requireActual<typeof import('react')>('react');
  const named: Record<string, unknown> = {
    redactError: (e: unknown) => e,
    useLifecycleLogger: jest.fn(),
    Log: (props: { children?: React.ReactNode }) => R.createElement('Log', props, props.children),
  };
  // Every other export is a domain logger (log, walletLog, ...).
  return new Proxy(named, { get: (target, key: string) => (key in target ? target[key] : log) });
});

// The wallet home around its history: everything else is inert.
jest.mock('@/shared/blocks/PullToAiRefreshControl', () => ({
  usePullToAiRefreshControl: () => ({ refreshControl: null }),
}));
jest.mock('@/shared/lib/theme/backgroundBlur', () => ({ useBackgroundConfig: jest.fn() }));
jest.mock('@/features/wallet/components/Account', () => ({ Account: mockHost('Account') }));
jest.mock('@/features/payments/components/MessageEcashToReview', () => ({
  MessageEcashToReview: mockHost('MessageEcashToReview'),
}));
jest.mock('@/shared/config/features', () => ({ hasFeature: () => false }));
jest.mock('@/features/wallet/components/BitcoinNearYou', () => ({
  BitcoinNearYou: mockHost('BitcoinNearYou'),
}));
jest.mock('@/shared/ui/composed/BootEntrance', () => ({ BootEntrance: mockHost('BootEntrance') }));
jest.mock('@/shared/lib/qrButtonAnchor', () => ({ setQRButtonFrame: jest.fn() }));
jest.mock('@/navigation/headerLayout', () => ({ useHeaderHeight: () => 0 }));
jest.mock('@/shared/ui/composed/LayoutDebugWrapper', () => ({
  LayoutDebugWrapper: mockHost('LayoutDebugWrapper'),
}));
jest.mock('@/features/wallet/home/HomeLayouts', () => ({ HomeTop: mockHost('HomeTop') }));
jest.mock('@/shared/styles/appStyle', () => ({
  useAppStyle: () => ({ space: { group: 0, gutter: 0 } }),
}));
jest.mock('@/shared/hooks/useGuardedRouter', () => ({ guardedRouter: { navigate: jest.fn() } }));
jest.mock('wallet/react', () => ({ usePaymentFlowMachine: () => ({}) }));
jest.mock('@/runtime/WalletProjection', () => ({ useWalletContext: () => ({}) }));
jest.mock('@/shared/stores/runtime/swapStatusStore', () => ({
  useSwapStatusStore: () => false,
}));
jest.mock('@/shared/stores/runtime/clearPaymentContext', () => ({
  clearPaymentContext: jest.fn(),
  scanRootToken: jest.fn(),
}));
jest.mock('@/features/wallet/hooks/useAmbientNfcArm', () => ({ useAmbientNfcArm: jest.fn() }));
jest.mock('@/features/wallet/hooks/useWalletTabFocusPublisher', () => ({
  useWalletTabFocusPublisher: jest.fn(),
}));
jest.mock('@/features/wallet/hooks/useActiveUnit', () => ({
  useActiveUnit: () => ({ unit: 'sat' }),
}));
jest.mock('@/features/wallet/components/WalletGradientOverlay', () => ({
  useContentHeightStore: () => ({ store: null, onContentSizeChange: jest.fn() }),
  WalletGradientOverlay: mockHost('WalletGradientOverlay'),
}));

const PUBKEY = 'a'.repeat(64);
const NOW = Date.UTC(2026, 10, 30, 12);

function entry(
  i: number,
  over: Partial<Record<string, unknown>> = {},
  annotation?: TransactionAnnotation
): HistoryEntry {
  return {
    id: `entry-${i}`,
    type: 'receive',
    state: 'finalized',
    amount: 1,
    unit: 'sat',
    mintUrl: 'https://mint.example',
    // Newest first, one minute apart: all 150 fall inside the month.
    createdAt: NOW - i * 60_000,
    ...over,
    ...(annotation ? { metadata: encodeAnnotation(annotation) } : {}),
  } as unknown as HistoryEntry;
}

function historyWith(at: number, ...older: HistoryEntry[]): HistoryEntry[] {
  const all = Array.from({ length: 150 }, (_, i) => entry(i));
  all.splice(at, older.length, ...older);
  return all;
}

let renderer: TestRenderer.ReactTestRenderer;
async function render(element: React.ReactElement) {
  await act(async () => {
    renderer = TestRenderer.create(element);
  });
  return renderer;
}
const ids = (history: readonly HistoryEntry[]) => history.map((e) => e.id);
const retryButtons = (testID: string) =>
  renderer.root.findAll(
    (node) => (node.type as unknown) === 'Pressable' && node.props.testID === testID
  );
const pressRetry = (testID: string) => act(async () => retryButtons(testID)[0]!.props.onPress());

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });
});
afterEach(() => {
  act(() => renderer?.unmount());
  jest.useRealTimers();
});

it('lists a payment with the person that is older than the newest 100 entries', async () => {
  setPagedHistory(historyWith(120, entry(120, {}, { counterparty: { pubkey: PUBKEY } })));

  await render(<CounterpartyTransactions pubkey={PUBKEY} excludeId="entry-0" />);

  const list = renderer.root.findByType('Transactions' as never);
  expect(ids(list.props.history)).toEqual(['entry-120']);
});

it('keeps reading every page after a switch to another wallet', async () => {
  const withPayment = (length: number, at: number) =>
    Array.from({ length }, (_, i) =>
      i === at ? entry(i, {}, { counterparty: { pubkey: PUBKEY } }) : entry(i)
    );
  setPagedHistory(withPayment(1200, 1100));
  await render(<CounterpartyTransactions pubkey={PUBKEY} excludeId="entry-0" />);
  expect(ids(renderer.root.findByType('Transactions' as never).props.history)).toEqual([
    'entry-1100',
  ]);

  await act(async () => setPagedHistory(withPayment(700, 650)));

  expect(ids(renderer.root.findByType('Transactions' as never).props.history)).toEqual([
    'entry-650',
  ]);
});

it('finds an AI request older than the newest 100 entries', async () => {
  const ai = (role: 'payment' | 'change'): TransactionAnnotation => ({
    ai: { groupId: 'ai-1', role, model: 'claude-opus-5' },
  });
  setPagedHistory(
    historyWith(
      120,
      entry(120, { id: 'ai-change', type: 'receive', amount: 40 }, ai('change')),
      entry(121, { id: 'ai-send', type: 'send', amount: 100 }, ai('payment'))
    )
  );

  await render(<AiRequestScreen groupId="ai-1" />);

  const items = renderer.root.findByType('DetailsList' as never).props.items as {
    title: string;
    value: string;
  }[];
  expect(items).toEqual(
    expect.arrayContaining([
      { title: 'Paid', value: '100 sat' },
      { title: 'Returned', value: '40 sat' },
    ])
  );
});

it('says an AI request is still loading, not missing, before history arrives', async () => {
  setPagedHistory([], { held: true });

  await render(<AiRequestScreen groupId="ai-1" />);

  expect(renderer.root.findAllByType('Spinner' as never)).toHaveLength(1);
  const texts = renderer.root.findAllByType('Text' as never).map((t) => t.props.children);
  expect(texts).not.toContain('AI request not found.');
});

it('says an AI request could not be loaded, with a retry, when a page of history fails', async () => {
  const ai = (role: 'payment' | 'change'): TransactionAnnotation => ({
    ai: { groupId: 'ai-1', role, model: 'claude-opus-5' },
  });
  // The request straddles the first page's edge: the change is on page two.
  const history = Array.from({ length: 700 }, (_, i) => entry(i));
  history[499] = entry(499, { id: 'ai-change', type: 'receive', amount: 40 }, ai('change'));
  history[500] = entry(500, { id: 'ai-send', type: 'send', amount: 100 }, ai('payment'));
  setPagedHistory(history);
  failNextPage();

  await render(<AiRequestScreen groupId="ai-1" />);

  // Half a request is not shown as its totals, and a failed read is not "not found".
  expect(renderer.root.findAllByType('DetailsList' as never)).toHaveLength(0);
  const texts = () => renderer.root.findAllByType('Text' as never).map((t) => t.props.children);
  expect(texts()).not.toContain('AI request not found.');
  expect(texts()).toContain("Couldn't load this request");

  await pressRetry('ai-request-load-retry');

  const items = renderer.root.findByType('DetailsList' as never).props.items as {
    title: string;
    value: string;
  }[];
  expect(items).toEqual(
    expect.arrayContaining([
      { title: 'Paid', value: '100 sat' },
      { title: 'Returned', value: '40 sat' },
    ])
  );
});

it('says so when older payments with the person could not be loaded', async () => {
  const history = Array.from({ length: 700 }, (_, i) =>
    i === 10 || i === 600 ? entry(i, {}, { counterparty: { pubkey: PUBKEY } }) : entry(i)
  );
  setPagedHistory(history);
  failNextPage();

  await render(<CounterpartyTransactions pubkey={PUBKEY} excludeId="entry-0" />);

  const list = () => ids(renderer.root.findByType('Transactions' as never).props.history);
  expect(list()).toEqual(['entry-10']);
  await pressRetry('counterparty-load-retry');
  expect(list()).toEqual(['entry-10', 'entry-600']);
  expect(retryButtons('counterparty-load-retry')).toHaveLength(0);
});

// The home is the screen the app opens on: it reads its own newest page, and
// further back only when the month it charts does not fit in that page.
const SIX_HOURS = 6 * 60 * 60_000;
const spread = (length: number, step: number) =>
  Array.from({ length }, (_, i) => entry(i, { createdAt: NOW - i * step }));

it('reads the wallet home back to the start of the month and no further', async () => {
  // Six hours apart from the 30th: the month is entries 0 to about 118.
  setPagedHistory(spread(5000, SIX_HOURS));

  await render(<WalletScreen />);

  expect(loadedCounts()).toEqual({ 100: 200 });
  for (const chart of ['SpentThisMonth', 'ReceivedThisMonth', 'Transactions']) {
    const history = renderer.root.findByType(chart as never).props.history as HistoryEntry[];
    expect(ids(history)).toContain('entry-110');
    expect(history).toHaveLength(200);
  }
});

it('reads the wallet home once when its newest page already reaches last month', async () => {
  setPagedHistory(spread(5000, 4 * SIX_HOURS));

  await render(<WalletScreen />);

  expect(loadedCounts()).toEqual({ 100: 100 });
});

it('keeps the month charts off the wallet home until the whole month is read', async () => {
  setPagedHistory(spread(5000, SIX_HOURS));
  failNextPage();

  await render(<WalletScreen />);

  // The list still shows what is loaded; a partial month is not charted as its total.
  expect(renderer.root.findByType('Transactions' as never).props.history).toHaveLength(100);
  expect(renderer.root.findAllByType('SpentThisMonth' as never)).toHaveLength(0);
  await pressRetry('wallet-month-load-retry');
  expect(renderer.root.findByType('SpentThisMonth' as never).props.history).toHaveLength(200);
});

it('totals the month on the wallet home from every entry in it', async () => {
  setPagedHistory(historyWith(120, entry(120, { type: 'send', amount: 7 })));

  await render(<WalletScreen />);

  for (const chart of ['SpentThisMonth', 'ReceivedThisMonth']) {
    const history = renderer.root.findByType(chart as never).props.history as HistoryEntry[];
    expect(history).toHaveLength(150);
    expect(ids(history)).toContain('entry-120');
  }
});
