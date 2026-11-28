/**
 * @jest-environment node
 */

// An expired onchain quote cannot be paid. The onchain send screen's Pay reads
// the same timeline verdict as its title and card, as the Lightning send does.

import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { buildTimelineModel } from 'wallet';
import { describeTimelineSurfaces, TIMELINE_SPACES } from 'wallet/timeline-space';
import { getAvailableActions } from '../../wallet/src/screen-actions/availability';

import { OnchainSendScreen } from '@/features/send/screens/OnchainSendScreen';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EXPIRY_SEC = 1_800_000_600;
const mockUseScreenActions = jest.fn();
let mockQuoteExpiry: number | null = EXPIRY_SEC;
const mockLocalGet = jest.fn();
const mockManagerContext = {
  manager: { quotes: { melt: { get: (...args: unknown[]) => mockLocalGet(...args) } } },
};
/** One row per commit: what the timeline concluded, and the Pay it sat over. */
const mockCommits: {
  outcome: string | null;
  awaiting?: boolean;
  pay: { text: string; disabled: boolean } | null;
}[] = [];
let mockButtons: { testID: string; text: string; disabled?: boolean }[] = [];

jest.mock('@cashu/coco-react', () => ({ useManagerContext: () => mockManagerContext }));
jest.mock('wallet/react', () => ({
  useScreenActions: (...args: unknown[]) => mockUseScreenActions(...args),
  useColadaTransactionAnnotation: () => ({}),
  usePaymentFlowMachine: () => ({}),
}));
jest.mock('@/features/transactions', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  return {
    TransactionDetailShell: ({
      footer,
      timeline,
    }: {
      footer: React.ReactNode;
      timeline?: { model: { outcome: { kind: string } }; awaitingInputs?: boolean } | null;
    }) => {
      // The footer's buttons commit first; this then reads them for the same commit.
      ReactActual.useLayoutEffect(() => {
        const pay = mockButtons.find((button) => button.testID === 'onchain-send-pay');
        mockCommits.push({
          outcome: timeline?.model.outcome.kind ?? null,
          awaiting: !!timeline?.awaitingInputs,
          pay: pay ? { text: pay.text, disabled: !!pay.disabled } : null,
        });
      });
      return ReactActual.createElement(ReactActual.Fragment, null, footer);
    },
    useTimelineModel: jest.requireActual(
      '@/features/transactions/components/detail/timeline/useTimelineModel'
    ).useTimelineModel,
    AccelerateSection: () => null,
    transactionLeadDetailItems: () => [],
    useBip321Info: () => ({ isBip321: false, optionKinds: null }),
    useIsTransactionHistoryView: () => false,
    amountDetailItem: () => null,
    stateDetailItem: () => null,
    mintDetailItem: () => null,
    entryDetailItems: () => [],
  };
});
jest.mock('@/shared/hooks/useOnchainMeltQuote', () => ({
  useOnchainMeltQuote: (_mintUrl: string, quoteId: string | undefined) => ({
    expiry: quoteId ? mockQuoteExpiry : null,
    state: null,
    outpoint: null,
    offchainSettled: false,
    request: 'bc1qexample',
    feeOptions: [],
  }),
}));
jest.mock('@/shared/hooks/useMempoolAcceleration', () => ({
  useMempoolAcceleration: () => ({ offer: null, accelerating: false, requestInvoice: jest.fn() }),
}));
jest.mock('@/shared/hooks/useMempoolTxConfirmations', () => ({
  useMempoolTxConfirmations: () => ({ status: null, unsupportedNetwork: false }),
}));
jest.mock('@/shared/hooks/useOnchainMeltOutpointDiscovery', () => ({
  useOnchainMeltOutpointDiscovery: () => undefined,
}));
jest.mock('@/shared/hooks/useMintInfo', () => ({ useMintInfo: () => null }));
jest.mock('@/runtime/WalletProjection', () => ({ useWalletContext: () => null }));
jest.mock('@/shared/config/features', () => ({ hasFeature: () => true }));
jest.mock('@/shared/lib/popup', () => ({ staticPopup: jest.fn() }));
jest.mock('@/shared/lib/url', () => ({ openExternalUrl: jest.fn() }));
jest.mock('@/shared/lib/currency', () => ({ formatAmount: () => '40 sats' }));
jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: () => 'black' }));
jest.mock('@/shared/hooks/useOurP2pkPubkeys', () => ({ useOurP2pkPubkeys: () => undefined }));
jest.mock('@/shared/hooks/useVisualActivityEffect', () => ({
  useVisualActivityEffect: (effect: () => void | (() => void)) => {
    const ReactActual = jest.requireActual<typeof import('react')>('react');
    ReactActual.useEffect(effect, [effect]);
  },
}));
jest.mock('@/shared/lib/logger', () => {
  const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return {
    log: logger,
    cashuLog: logger,
    paymentLog: logger,
    storeLog: logger,
    useLifecycleLogger: jest.fn(),
  };
});
jest.mock('@/shared/ui/composed/MiddleEllipsisValue', () => ({ MiddleEllipsisValue: () => null }));
jest.mock('@/shared/ui/composed/DetailsSection', () => ({ DetailsSection: () => null }));
jest.mock('@/shared/ui/composed/ScreenStates', () => ({
  ScreenErrorState: () => null,
  ScreenLoadingState: () => null,
}));
jest.mock('@/shared/ui/composed/BottomButtons', () => ({
  BottomButtons: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('@/shared/ui/composed/ButtonHandler', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  return {
    ButtonHandler: ({
      buttons,
    }: {
      buttons: { testID: string; text: string; condition?: boolean }[];
    }) => {
      const shown = buttons.filter((button) => button.condition !== false);
      ReactActual.useLayoutEffect(() => {
        mockButtons = shown;
      });
      return null;
    },
  };
});
jest.mock('@/shared/ui/primitives/Pressable', () => ({ Pressable: () => null }));
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: () => null }));
jest.mock('@/shared/ui/primitives/View/HStack', () => ({
  HStack: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('assets/icons', () => () => null);

function screenActions(quoteId: string, metadata: Record<string, string> = {}) {
  return {
    entry: {
      id: quoteId || 'melt-preview-1',
      type: 'melt',
      state: 'UNPAID',
      quoteId,
      amount: 40_000,
      unit: 'sat',
      mintUrl: 'https://mint.sovran.money',
      metadata: { method: 'onchain', onchainAddress: 'bc1qexample', ...metadata },
      createdAt: { datetime: '13 July 2026', valueOf: () => EXPIRY_SEC * 1000 - 600_000 },
    },
    error: null,
    source: null,
    mintUrl: 'https://mint.sovran.money',
    actions: {
      pay: { available: true, loading: false, execute: jest.fn() },
      cancel: { available: !!quoteId, loading: false, execute: jest.fn() },
    },
  };
}

async function open(actions: ReturnType<typeof screenActions>, nowMs: number) {
  mockUseScreenActions.mockReturnValue(actions);
  jest.setSystemTime(nowMs);
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(<OnchainSendScreen onCancel={jest.fn()} />);
  });
  act(() => renderer.unmount());
  return mockCommits.map(({ outcome, pay }) => ({ outcome, pay }));
}

describe('OnchainSendScreen quote expiry', () => {
  beforeAll(() => jest.useFakeTimers());
  afterAll(() => jest.useRealTimers());
  beforeEach(() => {
    mockCommits.length = 0;
    mockButtons = [];
    mockQuoteExpiry = EXPIRY_SEC;
    mockLocalGet.mockReset();
    mockLocalGet.mockResolvedValue({ quoteId: 'quote-1', expiry: EXPIRY_SEC });
  });

  it('offers Pay while the quote is good', async () => {
    const commits = await open(screenActions('quote-1'), (EXPIRY_SEC - 60) * 1000);
    expect(commits.at(-1)).toEqual({ outcome: 'pending', pay: { text: 'Pay', disabled: false } });
  });

  it('offers no Pay once the timeline says the quote expired', async () => {
    const commits = await open(screenActions('quote-1'), (EXPIRY_SEC + 60) * 1000);
    expect(commits.length).toBeGreaterThan(0);
    for (const commit of commits) expect(commit).toEqual({ outcome: 'expired', pay: null });
  });

  it('never offers a live Pay on a reopened quote while the mint is still being asked', async () => {
    mockQuoteExpiry = null;
    const commits = await open(screenActions('quote-1'), (EXPIRY_SEC + 60) * 1000);
    expect(commits[0]).toMatchObject({ pay: { text: 'Pay', disabled: true } });
    // Pay keeps its place, so nothing beside it moves.
    expect(commits.at(-1)).toEqual({ outcome: 'expired', pay: { text: 'Pay', disabled: true } });
    for (const commit of commits) expect(commit.pay?.disabled).toBe(true);
  });

  it('waits a second for an answer, then goes on without a live Pay', async () => {
    mockQuoteExpiry = null;
    mockLocalGet.mockImplementation(() => new Promise(() => {}));
    mockUseScreenActions.mockReturnValue(screenActions('quote-1'));
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<OnchainSendScreen onCancel={jest.fn()} />);
    });
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    act(() => renderer.unmount());
    expect(mockCommits.at(-1)?.awaiting).toBe(false);
    expect(mockCommits[0]?.awaiting).toBe(true);
    for (const commit of mockCommits) expect(commit.pay).toEqual({ text: 'Pay', disabled: true });
  });

  it('turns Pay on an expired preview into the fresh-quote path it already runs', async () => {
    const commits = await open(
      screenActions('', { meltQuoteId: 'quote-1', meltQuoteExpiresAt: String(EXPIRY_SEC) }),
      (EXPIRY_SEC + 60) * 1000
    );
    for (const commit of commits) {
      expect(commit).toEqual({
        outcome: 'expired',
        pay: { text: 'Get new quote', disabled: false },
      });
    }
  });

  it('offers Pay and Cancel exactly where the state space says, in every onchain-melt state', async () => {
    const space = TIMELINE_SPACES.find(({ flow }) => flow === 'onchain-melt')!;
    const wrong: string[] = [];
    for (const node of space.nodes) {
      const model = buildTimelineModel({ ...node.input, doneRowKeys: [] });
      const { offered } = describeTimelineSurfaces({ node, model });
      const { historyEntry, currentTime, meltQuote } = node.input;
      const expiry = meltQuote?.expiry ?? null;
      mockQuoteExpiry = expiry;
      mockLocalGet.mockResolvedValue(expiry === null ? null : { expiry });
      const actions = getAvailableActions('meltQuote', historyEntry as never, currentTime);
      mockUseScreenActions.mockReturnValue({
        entry: { ...historyEntry, createdAt: { datetime: '', valueOf: () => 0 } },
        error: null,
        source: null,
        mintUrl: historyEntry.mintUrl,
        actions: {
          pay: { ...actions.pay, loading: false, execute: jest.fn() },
          cancel: { ...actions.cancel, loading: false, execute: jest.fn() },
        },
      });
      jest.setSystemTime(currentTime);
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(<OnchainSendScreen onCancel={jest.fn()} />);
      });
      const shown = ['pay', 'cancel'].filter((name) =>
        mockButtons.some(({ testID, disabled }) => testID === `onchain-send-${name}` && !disabled)
      );
      act(() => renderer.unmount());
      if (shown.join() !== offered.join()) wrong.push(`${node.name}: ${shown} / ${offered}`);
    }
    expect(wrong).toEqual([]);
    expect(space.nodes.length).toBeGreaterThan(40);
  });
});
