/**
 * @jest-environment node
 */

// An expired Lightning quote cannot be paid. The screen's Pay button and its
// timeline read one model on one clock, so in no commit does the timeline say
// "Quote expired" over a live Pay button, nor hide Pay while the quote is good.

import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { buildTimelineModel } from 'wallet';
import { describeTimelineSurfaces, TIMELINE_SPACES } from 'wallet/timeline-space';
import { getAvailableActions } from '../../wallet/src/screen-actions/availability';

import { LightningSendScreen } from '@/features/send/screens/LightningSendScreen';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EXPIRY_SEC = 1_800_000_600;
const mockUseScreenActions = jest.fn();
const mockQuoteGet = jest.fn();
/** One row per commit: what the timeline concluded, and the footer it sat over. */
const mockCommits: {
  outcome: string | null;
  awaiting: boolean;
  pay: { text: string; description?: string; disabled?: boolean } | null;
}[] = [];
let mockButtons: { testID: string; text: string; description?: string; disabled?: boolean }[] = [];
const MockShell = ({
  footer,
  timeline,
}: {
  footer: React.ReactNode;
  timeline?: {
    model: { outcome: { kind: string } };
    awaitingInputs?: boolean;
  } | null;
}) => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  // The footer's buttons commit first; this then reads them for the same commit.
  ReactActual.useLayoutEffect(() => {
    const pay = mockButtons.find((button) => button.testID === 'melt-pay');
    mockCommits.push({
      outcome: timeline?.model.outcome.kind ?? null,
      awaiting: !!timeline?.awaitingInputs,
      pay: pay ? { text: pay.text, description: pay.description, disabled: pay.disabled } : null,
    });
  });
  return ReactActual.createElement(ReactActual.Fragment, null, footer);
};

jest.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  router: { push: jest.fn(), navigate: jest.fn(), back: jest.fn() },
}));
jest.mock('wallet/react', () => ({
  useScreenActions: (...args: unknown[]) => mockUseScreenActions(...args),
}));
jest.mock('@/features/wallet', () => ({ MintSelector: () => null }));
jest.mock('@/features/transactions', () => ({
  entryDetailItems: () => [],
  TransactionDetailShell: (props: {
    footer: React.ReactNode;
    timeline?: {
      model: { outcome: { kind: string } };
      awaitingInputs?: boolean;
    } | null;
  }) => MockShell(props),
  useTimelineModel: jest.requireActual(
    '@/features/transactions/components/detail/timeline/useTimelineModel'
  ).useTimelineModel,
  TransactionLocationSection: () => null,
  HistoryEntryRefresh: () => null,
  useBip321Info: jest.fn(() => ({ isBip321: false, optionKinds: null })),
  amountDetailItem: ({ amount, unit }: { amount: unknown; unit: string }) => ({
    title: 'Amount',
    value: `${String(amount)} ${unit}`,
  }),
  stateDetailItem: (state: string) => ({ title: 'State', value: state }),
  quoteIdDetailItem: (quoteId?: string) => (quoteId ? { title: 'Quote ID', value: quoteId } : null),
  mintDetailItem: (mintUrl?: string | null) => (mintUrl ? { title: 'Mint', value: mintUrl } : null),
  transactionLeadDetailItems: ({
    source,
    bip321,
    usedKind,
    createdAt,
  }: {
    source?: string | null;
    bip321: { isBip321: boolean; optionKinds: string[] | null };
    usedKind: string;
    createdAt: string;
  }) => [
    source ? { title: 'Source', value: source } : null,
    bip321.isBip321 ? { title: 'Format', value: 'BIP 321' } : null,
    bip321.optionKinds ? { title: 'Payment Methods', value: usedKind } : null,
    { title: 'Date', value: createdAt },
  ],
  useIsTransactionHistoryView: jest.fn(() => false),
}));
const mockManagerContext = {
  manager: { quotes: { melt: { get: (...args: unknown[]) => mockQuoteGet(...args) } } },
};
jest.mock('@cashu/coco-react', () => ({ useManagerContext: () => mockManagerContext }));
jest.mock('@/shared/lib/logger', () => ({
  log: { debug: jest.fn(), warn: jest.fn() },
  cashuLog: { debug: jest.fn(), warn: jest.fn() },
  // persistConfig's onRehydrateStorage error branch calls storeLog.warn; a
  // hand-listed logger factory that omits it turns a rehydrate warning into a
  // TypeError inside the store under test.
  storeLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  redactError: (error: unknown) => error,
  useLifecycleLogger: jest.fn(),
}));
jest.mock('@/shared/hooks/useMintInfo', () => ({ useMintInfo: jest.fn(() => null) }));
jest.mock('@/shared/hooks/useNostrProfileMetadata', () => ({
  useNostrProfileMetadata: jest.fn(() => ({ metadata: null })),
}));
jest.mock('@/shared/lib/identity', () => ({ resolveIdentityName: jest.fn(() => null) }));
jest.mock('@/shared/stores/profile/transactionAnnotationStore', () => ({
  setTransactionAnnotation: jest.fn(),
}));
jest.mock('@/features/send/components/RecipientHeader', () => ({ RecipientHeader: () => null }));
jest.mock('@/features/send/components/MeltDestinationFingerprintProbe', () => ({
  MeltDestinationFingerprintProbe: () => null,
}));
jest.mock('@/features/send/components/MeltSelectedMintProbe', () => ({
  MeltSelectedMintProbe: () => null,
}));
jest.mock('@/shared/lib/currency', () => ({ formatAmount: jest.fn(() => '40 sats') }));
jest.mock('@/shared/lib/strings', () => ({ truncateMiddle: (value: string) => value }));
jest.mock('@/shared/ui/composed/DetailsSection', () => ({ DetailsSection: () => null }));
jest.mock('@/shared/ui/composed/CopyableValue', () => ({ CopyableValue: () => null }));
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
      buttons: { testID: string; text: string; condition?: boolean; onPress: () => void }[];
    }) => {
      const shown = buttons.filter((button) => button.condition !== false);
      ReactActual.useLayoutEffect(() => {
        mockButtons = shown;
      });
      return ReactActual.createElement(
        ReactActual.Fragment,
        null,
        ...buttons
          .filter((button) => button.condition !== false)
          .map((button) =>
            ReactActual.createElement(
              'MockButton',
              {
                key: button.testID,
                testID: button.testID,
                onPress: button.onPress,
                description: (button as { description?: string }).description,
              },
              button.text
            )
          )
      );
    },
  };
});
jest.mock('@/shared/ui/primitives/View/HStack', () => ({
  HStack: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));

jest.mock('@/shared/hooks/useOurP2pkPubkeys', () => ({ useOurP2pkPubkeys: () => undefined }));
jest.mock('@/shared/hooks/useVisualActivityEffect', () => ({
  useVisualActivityEffect: (effect: () => void | (() => void)) => {
    const ReactActual = jest.requireActual<typeof import('react')>('react');
    ReactActual.useEffect(effect, [effect]);
  },
}));

function screenActions(quoteId: string, metadata: Record<string, string> = {}) {
  return {
    entry: {
      id: quoteId || 'melt-preview-1',
      type: 'melt',
      state: 'UNPAID',
      quoteId,
      amount: 40,
      unit: 'sat',
      mintUrl: 'https://mint.sovran.money',
      metadata,
      createdAt: { datetime: '13 July 2026' },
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

/** Mounts one second before the quote's expiry, then lets that second and one more run out. */
async function acrossTheBoundary(actions: ReturnType<typeof screenActions>) {
  mockUseScreenActions.mockReturnValue(actions);
  jest.setSystemTime(EXPIRY_SEC * 1000 - 1000);
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(<LightningSendScreen onCancel={jest.fn()} />);
  });
  const before = [...mockCommits];
  mockCommits.length = 0;
  // To the last millisecond the quote can be paid, then the expiry itself.
  await act(async () => {
    jest.advanceTimersByTime(999);
  });
  const during = [...mockCommits];
  mockCommits.length = 0;
  await act(async () => {
    jest.advanceTimersByTime(1);
  });
  const after = [...mockCommits];
  act(() => renderer.unmount());
  return { before, during, after };
}

describe('LightningSendScreen quote expiry', () => {
  beforeAll(() => jest.useFakeTimers());
  afterAll(() => jest.useRealTimers());
  beforeEach(() => {
    mockCommits.length = 0;
    mockButtons = [];
    mockUseScreenActions.mockReset();
    mockQuoteGet.mockReset();
    mockQuoteGet.mockResolvedValue({ quoteId: 'quote-1', expiry: EXPIRY_SEC });
  });

  it('withdraws Pay in the same commit the timeline says the quote expired', async () => {
    const { before, after } = await acrossTheBoundary(screenActions('quote-1'));
    const all = [...before, ...after];
    for (const commit of all) {
      expect(commit.pay?.text).toBe('Pay');
      if (commit.outcome === 'expired') expect(commit.pay?.disabled).toBe(true);
    }
    expect(before.at(-1)).toMatchObject({ outcome: 'pending', pay: { disabled: false } });
    expect(after.at(-1)).toMatchObject({ outcome: 'expired', pay: { disabled: true } });
  });

  it("keeps Pay to the last moment before the quote's expiry", async () => {
    const { before, during } = await acrossTheBoundary(screenActions('quote-1'));
    const held = [...before, ...during];
    expect(held.at(-1)?.pay?.text).toBe('Pay');
    for (const commit of held.filter(({ awaiting }) => !awaiting))
      expect(commit).toMatchObject({ outcome: 'pending' });
    for (const commit of held) expect(commit.pay).not.toBeNull();
  });

  it('turns Pay on an expired preview into the fresh-quote path it already runs', async () => {
    const { after } = await acrossTheBoundary(screenActions('', { meltQuoteId: 'quote-1' }));
    expect(after.at(-1)).toMatchObject({
      outcome: 'expired',
      pay: { text: 'Get new quote', description: expect.stringMatching(/expired/i) },
    });
  });

  it('never offers a live Pay on a reopened quote before its expiry is read', async () => {
    let resolveRead!: (quote: unknown) => void;
    mockQuoteGet.mockReturnValue(new Promise((resolve) => (resolveRead = resolve)));
    mockUseScreenActions.mockReturnValue(screenActions('quote-1'));
    // Long past the quote's expiry.
    jest.setSystemTime((EXPIRY_SEC + 3600) * 1000);
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<LightningSendScreen onCancel={jest.fn()} />);
    });
    const reading = [...mockCommits];
    mockCommits.length = 0;
    await act(async () => resolveRead({ quoteId: 'quote-1', expiry: EXPIRY_SEC }));
    const read = [...mockCommits];
    act(() => renderer.unmount());
    // The neutral state holds Pay's place, disabled, and names nothing.
    expect(reading.length).toBeGreaterThan(0);
    for (const commit of reading) {
      expect(commit).toMatchObject({ awaiting: true, pay: { text: 'Pay', disabled: true } });
    }
    // The answer is no: Pay stays in its place, so nothing beside it moves.
    expect(read.at(-1)).toMatchObject({
      outcome: 'expired',
      awaiting: false,
      pay: { text: 'Pay', disabled: true },
    });
    for (const commit of [...reading, ...read]) expect(commit.pay?.disabled).toBe(true);
  });

  it("knows a live preview's expiry on its first frame", async () => {
    mockUseScreenActions.mockReturnValue(
      screenActions('', { meltQuoteId: 'quote-1', meltQuoteExpiresAt: String(EXPIRY_SEC) })
    );
    jest.setSystemTime((EXPIRY_SEC + 60) * 1000);
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<LightningSendScreen onCancel={jest.fn()} />);
    });
    act(() => renderer.unmount());
    expect(mockCommits[0]).toMatchObject({
      outcome: 'expired',
      awaiting: false,
      pay: { text: 'Get new quote' },
    });
    expect(mockQuoteGet).not.toHaveBeenCalled();
  });

  it('does not judge a payment by a preview quote it no longer stands on', async () => {
    // The approved quote could not be used: the payment runs on another one.
    mockQuoteGet.mockResolvedValue({ quoteId: 'quote-2', expiry: EXPIRY_SEC + 3600 });
    mockUseScreenActions.mockReturnValue(
      screenActions('quote-2', { meltQuoteId: 'quote-1', meltQuoteExpiresAt: String(EXPIRY_SEC) })
    );
    jest.setSystemTime((EXPIRY_SEC + 60) * 1000);
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<LightningSendScreen onCancel={jest.fn()} />);
    });
    act(() => renderer.unmount());
    expect(mockQuoteGet).toHaveBeenCalledWith(expect.objectContaining({ quoteId: 'quote-2' }));
    expect(mockCommits.map((commit) => commit.outcome)).not.toContain('expired');
  });

  it('claims nothing before the wallet can be asked', async () => {
    const { manager } = mockManagerContext;
    mockManagerContext.manager = null as never;
    mockUseScreenActions.mockReturnValue(screenActions('quote-1'));
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<LightningSendScreen onCancel={jest.fn()} />);
    });
    act(() => renderer.unmount());
    mockManagerContext.manager = manager;
    for (const commit of mockCommits) {
      expect(commit).toMatchObject({ awaiting: true, pay: { disabled: true } });
    }
  });

  // The read is local, and still may never settle: the screen waits a second.
  describe('when the expiry cannot be read', () => {
    const never = () => new Promise(() => {});
    const { manager } = mockManagerContext;
    afterEach(() => {
      mockManagerContext.manager = manager;
    });

    async function openFor(actions: ReturnType<typeof screenActions>, ms: number) {
      mockUseScreenActions.mockReturnValue(actions);
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(<LightningSendScreen onCancel={jest.fn()} />);
      });
      await act(async () => {
        jest.advanceTimersByTime(ms);
      });
      return renderer;
    }

    it.each([
      ['never settles', () => mockQuoteGet.mockImplementation(never), 1000],
      ['has no wallet to ask', () => (mockManagerContext.manager = null as never), 1000],
      ['fails', () => mockQuoteGet.mockRejectedValue(new Error('locked')), 0],
      ['finds no row', () => mockQuoteGet.mockResolvedValue(null), 0],
    ])('a read that %s names the screen and leaves no live Pay', async (_name, arrange, ms) => {
      arrange();
      const renderer = await openFor(screenActions('quote-1'), ms);
      for (const commit of mockCommits) expect(commit.pay?.disabled).toBe(true);
      expect(mockCommits.at(-1)).toMatchObject({ awaiting: false, pay: { text: 'Pay' } });
      act(() => renderer.unmount());
    });

    it('offers a new quote where the flow can fetch one, and only that', async () => {
      mockQuoteGet.mockImplementation(never);
      const actions = screenActions('', { meltQuoteId: 'quote-1' });
      const renderer = await openFor(actions, 1000);
      expect(mockCommits.at(-1)).toMatchObject({
        awaiting: false,
        pay: { text: 'Get new quote', description: expect.stringMatching(/may have expired/) },
      });
      expect(mockCommits.at(-1)?.pay?.disabled).toBe(false);
      await act(async () => renderer.root.findByProps({ testID: 'melt-pay' }).props.onPress());
      // Never a plain Pay: the quote may still be good.
      expect(actions.actions.pay.execute.mock.calls).toEqual([[{ requote: true }]]);
      act(() => renderer.unmount());
    });

    it('waits no longer than a second, and takes a late answer', async () => {
      let land!: (quote: unknown) => void;
      mockQuoteGet.mockReturnValue(new Promise((resolve) => (land = resolve)));
      jest.setSystemTime((EXPIRY_SEC - 600) * 1000);
      const renderer = await openFor(screenActions('quote-1'), 999);
      expect(mockCommits.at(-1)?.awaiting).toBe(true);
      await act(async () => {
        jest.advanceTimersByTime(1);
      });
      expect(mockCommits.at(-1)).toMatchObject({ awaiting: false, pay: { disabled: true } });
      await act(async () => land({ quoteId: 'quote-1', expiry: EXPIRY_SEC }));
      expect(mockCommits.at(-1)).toMatchObject({ awaiting: false, pay: { disabled: false } });
      act(() => renderer.unmount());
    });
  });

  it('offers Pay and Cancel exactly where the state space says, in every lightning-melt state', async () => {
    const space = TIMELINE_SPACES.find(({ flow }) => flow === 'lightning-melt')!;
    const wrong: string[] = [];
    for (const node of space.nodes) {
      const model = buildTimelineModel({ ...node.input, doneRowKeys: [] });
      const { offered } = describeTimelineSurfaces({ node, model });
      const { historyEntry, currentTime, meltQuote } = node.input;
      const expiry = meltQuote?.expiry ?? null;
      mockQuoteGet.mockResolvedValue(expiry === null ? null : { expiry });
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
        renderer = TestRenderer.create(<LightningSendScreen onCancel={jest.fn()} />);
      });
      const shown = ['pay', 'cancel'].filter((name) =>
        mockButtons.some(({ testID, disabled }) => testID === `melt-${name}` && !disabled)
      );
      act(() => renderer.unmount());
      if (shown.join() !== offered.join()) wrong.push(`${node.name}: ${shown} / ${offered}`);
    }
    expect(wrong).toEqual([]);
    expect(space.nodes.length).toBeGreaterThan(40);
  });
});
