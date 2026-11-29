/**
 * @jest-environment node
 */

// An expired onchain quote cannot be paid. The onchain send screen's Pay reads
// the same timeline verdict as its title and card, as the Lightning send does.

import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { buildTimelineModel } from 'wallet';
import { describeTimelineSurfaces, TIMELINE_SPACES } from 'wallet/timeline-space';

import { OnchainSendScreen } from '@/features/send/screens/OnchainSendScreen';

import {
  createMeltScreenWallet,
  takenOver,
  type MeltEntry,
  type MeltScreenWallet,
} from './helpers/meltScreenWallet';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EXPIRY_SEC = 1_800_000_600;
let mockWallet: MeltScreenWallet;
let mockQuoteExpiry: number | null = EXPIRY_SEC;
let mockQuoteState: string | null = null;
/** One row per commit: what the timeline concluded, and the Pay it sat over. */
const mockCommits: {
  outcome: string | null;
  awaiting?: boolean;
  pay: { text: string; disabled: boolean } | null;
}[] = [];
let mockEntry: MeltEntry | null = null;
let mockButtons: { testID: string; text: string; disabled?: boolean; onPress?: () => void }[] = [];

// The quote is polled only on the focused page.
jest.mock('expo-router', () => ({ useIsFocused: () => true }));
jest.mock('@/shared/hooks/useForegroundFocusEffect', () => ({ useAppInForeground: () => true }));
jest.mock('@cashu/coco-react', () => ({ useManagerContext: () => ({ manager: mockWallet.coco }) }));
jest.mock('wallet/react', () => ({
  useScreenActions: jest.requireActual('../../wallet/src/react/useScreenActions').useScreenActions,
  useColadaTransactionAnnotation: () => ({}),
  usePaymentFlowMachine: () => ({}),
}));
jest.mock('../../wallet/src/react/ColadaProvider', () => ({
  useColadaContext: () => mockWallet.colada,
}));
jest.mock('@/features/transactions', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  return {
    TransactionDetailShell: ({
      footer,
      timeline,
      entry,
    }: {
      entry: MeltEntry;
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
        mockEntry = entry;
      });
      return ReactActual.createElement(ReactActual.Fragment, null, footer);
    },
    useTimelineModel: jest.requireActual(
      '@/features/transactions/components/detail/timeline/useTimelineModel'
    ).useTimelineModel,
    AccelerateSection: () => null,
    transactionLeadDetailItems: () => [],
    useBip321Info: () => ({ isBip321: false, optionKinds: null }),
    amountDetailItem: () => null,
    stateDetailItem: () => null,
    mintDetailItem: () => null,
    entryDetailItems: () => [],
  };
});
jest.mock('@/shared/hooks/useOnchainMeltQuote', () => ({
  useOnchainMeltQuote: (_mintUrl: string, quoteId: string | undefined) => ({
    expiry: quoteId ? mockQuoteExpiry : null,
    state: mockQuoteState,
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

async function open(entry: MeltEntry, onCancel: () => void = jest.fn()) {
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <OnchainSendScreen meltHistoryEntry={entry as never} onCancel={onCancel} />
    );
  });
  return renderer;
}

/** A live onchain send after coco's operation took it over, opened at `nowMs`. */
async function commitsAt(nowMs: number) {
  const entry = takenOver(await mockWallet.preview('onchain'), 'quote-1');
  jest.setSystemTime(nowMs);
  const renderer = await open(entry);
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
    mockQuoteState = null;
    mockWallet = createMeltScreenWallet();
    mockWallet.coco.quotes.melt.get.mockResolvedValue({ expiry: EXPIRY_SEC });
  });

  it('offers Pay while the quote is good', async () => {
    const commits = await commitsAt((EXPIRY_SEC - 60) * 1000);
    expect(commits.at(-1)).toEqual({ outcome: 'pending', pay: { text: 'Pay', disabled: false } });
  });

  it('offers no Pay once the timeline says the quote expired', async () => {
    const commits = await commitsAt(EXPIRY_SEC * 1000);
    expect(commits.length).toBeGreaterThan(0);
    for (const commit of commits) expect(commit).toEqual({ outcome: 'expired', pay: null });
  });

  it('never offers a live Pay on a quote while the mint is still being asked', async () => {
    mockQuoteExpiry = null;
    const commits = await commitsAt((EXPIRY_SEC + 60) * 1000);
    expect(commits[0]).toMatchObject({ pay: { text: 'Pay', disabled: true } });
    // Pay keeps its place, so nothing beside it moves.
    expect(commits.at(-1)).toEqual({ outcome: 'expired', pay: { text: 'Pay', disabled: true } });
    for (const commit of commits) expect(commit.pay?.disabled).toBe(true);
  });

  it('waits a second for an answer, then leaves the tap to the payment flow', async () => {
    mockQuoteExpiry = null;
    mockWallet.coco.quotes.melt.get.mockImplementation(() => new Promise(() => {}));
    const renderer = await open(takenOver(await mockWallet.preview('onchain'), 'quote-1'));
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    expect(mockCommits.at(-1)?.awaiting).toBe(false);
    expect(mockCommits[0]?.awaiting).toBe(true);
    for (const commit of mockCommits) {
      expect(commit.pay).toEqual({ text: 'Pay', disabled: commit.awaiting });
    }
    act(() => renderer.unmount());
  });

  it('starts a send that has no quote yet, with nothing to read its expiry from', async () => {
    mockQuoteExpiry = null;
    mockWallet.coco.quotes.melt.get.mockRejectedValue(new Error('locked'));
    const renderer = await open(await mockWallet.preview('onchain'));
    expect(mockWallet.coco.quotes.melt.get).not.toHaveBeenCalled();
    for (const commit of mockCommits) {
      expect(commit).toMatchObject({ awaiting: false, pay: { text: 'Pay', disabled: false } });
    }
    mockWallet.coco.quotes.melt.create.mockImplementationOnce(async () =>
      mockWallet.quote({ method: 'onchain', fee_options: [{ fee_index: 0, fee_reserve: 2 }] })
    );
    await act(async () => {
      mockButtons.find(({ testID }) => testID === 'onchain-send-pay')?.onPress?.();
    });
    expect(mockWallet.coco.ops.melt.execute).toHaveBeenCalledTimes(1);
    act(() => renderer.unmount());
  });

  it('offers no Pay on a payment reopened from history, read or not', async () => {
    mockQuoteExpiry = null;
    await mockWallet.preview('onchain');
    mockWallet.coco.quotes.melt.get.mockImplementation(() => new Promise(() => {}));
    const renderer = await open({
      ...mockWallet.operation(),
      type: 'melt',
      state: 'UNPAID',
      id: 'op-9',
      quoteId: 'quote-9',
    });
    expect(mockCommits.at(-1)?.awaiting).toBe(true);
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    expect(mockCommits.at(-1)?.awaiting).toBe(false);
    for (const commit of mockCommits) expect(commit.pay).toBeNull();
    expect(mockButtons.map(({ testID }) => testID)).toEqual([
      'onchain-send-details',
      'onchain-send-cancel',
    ]);
    act(() => renderer.unmount());
  });

  it('offers no Pay on a preview another payment of the same terms has replaced', async () => {
    const stale = await mockWallet.preview('onchain');
    const renderer = await open(stale);
    expect(mockCommits.at(-1)?.pay).toEqual({ text: 'Pay', disabled: false });
    await act(async () => {
      await mockWallet.preview('onchain');
    });
    expect(mockCommits.at(-1)?.pay).toBeNull();
    act(() => renderer.unmount());
  });

  it.each([
    ['refused', "Cannot cancel operation in state 'pending'. Expected 'prepared'.", 0],
    ['done', null, 1],
  ])('a Cancel that was %s dismisses only what it cancelled', async (_name, message, left) => {
    const onCancel = jest.fn();
    const entry = { ...mockWallet.operation(), type: 'melt', state: 'UNPAID', operationId: 'op-1' };
    const renderer = await open(entry, onCancel);
    if (message) mockWallet.coco.ops.melt.cancel.mockRejectedValueOnce(new Error(message));
    await act(async () => {
      await mockButtons.find(({ testID }) => testID === 'onchain-send-cancel')?.onPress?.();
    });
    expect(onCancel).toHaveBeenCalledTimes(left);
    expect(mockWallet.notifications.onMeltCancelFailed).toHaveBeenCalledTimes(1 - left);
    act(() => renderer.unmount());
  });

  it("offers no Cancel once the mint's own quote says the payment is in flight", async () => {
    mockQuoteState = 'PENDING';
    // Its operation has not said so yet.
    const entry = { ...mockWallet.operation(), type: 'melt', state: 'UNPAID', operationId: 'op-1' };
    const renderer = await open(entry);
    expect(mockButtons.map(({ testID }) => testID)).toEqual(['onchain-send-details']);
    act(() => renderer.unmount());
  });

  // An onchain quote is made after Pay: nothing but the preview's own id can
  // tell its operation from another payment's.
  it('follows its own payment from Pay on', async () => {
    const entry = await mockWallet.preview('onchain');
    const renderer = await open(entry);
    mockWallet.coco.quotes.melt.create.mockImplementationOnce(async () =>
      mockWallet.quote({ method: 'onchain', fee_options: [{ fee_index: 0, fee_reserve: 2 }] })
    );
    mockWallet.coco.ops.melt.prepare.mockResolvedValueOnce(mockWallet.operation({ amount: 5_003 }));
    mockWallet.coco.ops.melt.execute.mockImplementationOnce(() => new Promise(() => {}));
    await act(async () => {
      mockButtons.find(({ testID }) => testID === 'onchain-send-pay')?.onPress?.();
    });
    expect(mockEntry).toMatchObject({ id: 'op-1', quoteId: 'quote-1', localPreviewId: entry.id });
    act(() => renderer.unmount());
  });

  it.each([
    ['reopened from history', false],
    ['on the payment being made', true],
  ])('%s, offers exactly what the state space says in every state', async (_name, live) => {
    const space = TIMELINE_SPACES.find(({ flow }) => flow === 'onchain-melt')!;
    const wrong: string[] = [];
    let paysSomewhere = false;
    for (const node of space.nodes) {
      const model = buildTimelineModel({ ...node.input, doneRowKeys: [] });
      const surfaces = describeTimelineSurfaces({ node, model });
      const offered = live ? surfaces.offeredLive : surfaces.offered;
      const { historyEntry, currentTime, meltQuote } = node.input;
      const expiry = meltQuote?.expiry ?? null;
      mockQuoteExpiry = expiry;
      mockWallet = createMeltScreenWallet();
      mockWallet.coco.quotes.melt.get.mockResolvedValue(expiry === null ? null : { expiry });
      const localPreviewId = live ? (await mockWallet.preview('onchain')).id : undefined;
      jest.setSystemTime(currentTime);
      const entry: MeltEntry = { ...historyEntry, localPreviewId };
      const renderer = await open(entry);
      const shown = ['pay', 'cancel'].filter((name) =>
        mockButtons.some(({ testID, disabled }) => testID === `onchain-send-${name}` && !disabled)
      );
      act(() => renderer.unmount());
      paysSomewhere ||= shown.includes('pay');
      if (shown.join() !== offered.join()) wrong.push(`${node.name}: ${shown} / ${offered}`);
    }
    expect(wrong).toEqual([]);
    expect(paysSomewhere).toBe(live);
    expect(space.nodes.length).toBeGreaterThan(40);
  });
});
