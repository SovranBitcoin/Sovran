/**
 * @jest-environment node
 */

// An expired Lightning quote cannot be paid. The screen's Pay button and its
// timeline read one model on one clock, so in no commit does the timeline say
// "Quote expired" over a live Pay button, nor hide Pay while the quote is good.
// The actions are the real ones, over a real payment machine: only coco is not.

import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { buildTimelineModel } from 'wallet';
import { describeTimelineSurfaces, TIMELINE_SPACES } from 'wallet/timeline-space';

import { LightningSendScreen } from '@/features/send/screens/LightningSendScreen';

import { KEPT_PAID_MELTS } from '../../wallet/src/screen-actions/preparedMelts';
import {
  createMeltScreenWallet,
  MELT_MINT,
  takenOver,
  type MeltEntry,
  type MeltScreenWallet,
} from './helpers/meltScreenWallet';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EXPIRY_SEC = 1_800_000_600;
let mockWallet: MeltScreenWallet;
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
  useScreenActions: jest.requireActual('../../wallet/src/react/useScreenActions').useScreenActions,
}));
jest.mock('../../wallet/src/react/ColadaProvider', () => ({
  useColadaContext: () => mockWallet.colada,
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
let mockHasManager = true;
jest.mock('@cashu/coco-react', () => ({
  useManagerContext: () => ({ manager: mockHasManager ? mockWallet.coco : null }),
}));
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

async function open(entry: MeltEntry, onCancel: () => void = jest.fn()) {
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <LightningSendScreen meltHistoryEntry={entry as never} onCancel={onCancel} />
    );
  });
  return renderer;
}

const pass = (ms: number) =>
  act(async () => {
    jest.advanceTimersByTime(ms);
  });

/** The mint could not quote when the preview opened, so its quote came with coco's operation. */
async function unquotedThen(quoteId: string): Promise<MeltEntry> {
  mockWallet.coco.quotes.melt.create.mockRejectedValueOnce(new Error('mint down'));
  return takenOver(await mockWallet.preview(), quoteId);
}

/** A preview whose quote expires at `expiry`. */
async function quoted(expiry = EXPIRY_SEC): Promise<MeltEntry> {
  mockWallet.coco.quotes.melt.create.mockImplementationOnce(async () =>
    mockWallet.quote({ method: 'bolt12', expiry })
  );
  return mockWallet.preview();
}

/** Opens one second before the expiry, then lets that second run out. */
async function acrossTheBoundary(entry: MeltEntry) {
  jest.setSystemTime(EXPIRY_SEC * 1000 - 1000);
  const renderer = await open(entry);
  const before = [...mockCommits];
  mockCommits.length = 0;
  // To the last millisecond the quote can be paid, then the expiry itself.
  await pass(999);
  const during = [...mockCommits];
  mockCommits.length = 0;
  await pass(1);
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
    mockHasManager = true;
    jest.setSystemTime((EXPIRY_SEC - 600) * 1000);
    mockWallet = createMeltScreenWallet();
    mockWallet.coco.quotes.melt.get.mockResolvedValue({ expiry: EXPIRY_SEC });
  });

  const pressPay = (renderer: TestRenderer.ReactTestRenderer) =>
    act(async () => renderer.root.findByProps({ testID: 'melt-pay' }).props.onPress());
  const paid = () => mockWallet.coco.ops.melt.prepare.mock.calls.length;
  const quotes = () => mockWallet.coco.quotes.melt.create.mock.calls.length;

  it('turns Pay into Get new quote in the same commit the timeline says the quote expired', async () => {
    const { before, after } = await acrossTheBoundary(await unquotedThen('quote-1'));
    for (const commit of [...before, ...after]) {
      if (!commit.awaiting) {
        expect(commit.pay?.text).toBe(commit.outcome === 'expired' ? 'Get new quote' : 'Pay');
      }
    }
    expect(before.at(-1)).toMatchObject({ outcome: 'pending', pay: { disabled: false } });
    expect(after.at(-1)).toMatchObject({ outcome: 'expired', pay: { text: 'Get new quote' } });
  });

  it("keeps Pay to the last moment before the quote's expiry", async () => {
    const { before, during } = await acrossTheBoundary(await unquotedThen('quote-1'));
    const held = [...before, ...during];
    expect(held.at(-1)?.pay?.text).toBe('Pay');
    for (const commit of held.filter(({ awaiting }) => !awaiting))
      expect(commit).toMatchObject({ outcome: 'pending' });
    for (const commit of held) expect(commit.pay).not.toBeNull();
  });

  // The label says what the tap does, on the machine's own clock.
  it('a second before the expiry the button says Pay, and pays', async () => {
    const entry = await quoted();
    jest.setSystemTime(EXPIRY_SEC * 1000 - 1000);
    const renderer = await open(entry);
    expect(mockCommits.at(-1)?.pay).toMatchObject({ text: 'Pay', disabled: false });
    await pressPay(renderer);
    expect({ paid: paid(), quotes: quotes() }).toEqual({ paid: 1, quotes: 1 });
    act(() => renderer.unmount());
  });

  it('at the expiry the button says Get new quote, and fetches one without paying', async () => {
    const entry = await quoted();
    jest.setSystemTime(EXPIRY_SEC * 1000 - 1000);
    const renderer = await open(entry);
    await pass(1000);
    expect(Date.now()).toBe(EXPIRY_SEC * 1000);
    expect(mockCommits.at(-1)).toMatchObject({
      outcome: 'expired',
      pay: { text: 'Get new quote', description: expect.stringMatching(/expired/i) },
    });
    await pressPay(renderer);
    expect({ paid: paid(), quotes: quotes() }).toEqual({ paid: 0, quotes: 2 });
    // The new quote is a preview of its own: the old screen is left behind.
    expect(mockWallet.shown().id).not.toBe(entry.id);
    expect(mockCommits.at(-1)?.pay).toBeNull();
    act(() => renderer.unmount());
  });

  it('offers no Pay on a preview another payment of the same terms has replaced', async () => {
    const create = mockWallet.coco.quotes.melt.create;
    create.mockRejectedValue(new Error('mint down'));
    const stale = await mockWallet.preview();
    const renderer = await open(stale);
    expect(mockCommits.at(-1)?.pay).toMatchObject({ text: 'Pay', disabled: false });
    const press = renderer.root.findByProps({ testID: 'melt-pay' }).props.onPress;
    create.mockReset();
    create.mockRejectedValueOnce(new Error('mint down'));
    let current!: MeltEntry;
    await act(async () => {
      current = await mockWallet.preview();
    });
    expect({ ...current, id: '', legacyHistoryId: '' }).toEqual({
      ...stale,
      id: '',
      legacyHistoryId: '',
    });
    expect(mockCommits.at(-1)?.pay).toBeNull();
    // A tap that landed as it went is refused, and says why.
    await act(async () => press());
    expect(paid()).toBe(0);
    expect(mockWallet.notifications.onPaymentNotCurrent).toHaveBeenCalledTimes(1);
    act(() => renderer.unmount());
  });

  it('never offers a live Pay on a quote before its expiry is read', async () => {
    let resolveRead!: (quote: unknown) => void;
    mockWallet.coco.quotes.melt.get.mockReturnValue(
      new Promise((resolve) => (resolveRead = resolve))
    );
    const entry = await unquotedThen('quote-1');
    // Long past the quote's expiry.
    jest.setSystemTime((EXPIRY_SEC + 3600) * 1000);
    const renderer = await open(entry);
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
    // The answer is no: the button stays in its place, so nothing beside it moves.
    expect(read.at(-1)).toMatchObject({
      outcome: 'expired',
      awaiting: false,
      pay: { text: 'Get new quote' },
    });
    for (const commit of [...reading, ...read]) {
      if (commit.pay?.text === 'Pay') expect(commit.pay.disabled).toBe(true);
    }
  });

  it("knows a live preview's expiry on its first frame", async () => {
    const entry = await quoted();
    jest.setSystemTime((EXPIRY_SEC + 60) * 1000);
    const renderer = await open(entry);
    act(() => renderer.unmount());
    expect(mockCommits[0]).toMatchObject({
      outcome: 'expired',
      awaiting: false,
      pay: { text: 'Get new quote' },
    });
    expect(mockWallet.coco.quotes.melt.get).not.toHaveBeenCalled();
  });

  it('does not judge a payment by a preview quote it no longer stands on', async () => {
    // The approved quote could not be used: the payment runs on another one.
    mockWallet.coco.quotes.melt.get.mockResolvedValue({ expiry: EXPIRY_SEC + 3600 });
    const entry = takenOver(await quoted(), 'quote-2');
    jest.setSystemTime((EXPIRY_SEC + 60) * 1000);
    const renderer = await open(entry);
    act(() => renderer.unmount());
    expect(mockWallet.coco.quotes.melt.get).toHaveBeenCalledWith(
      expect.objectContaining({ quoteId: 'quote-2' })
    );
    expect(mockCommits.map((commit) => commit.outcome)).not.toContain('expired');
  });

  // Every melt's updates reach every melt screen; only its own may change it.
  describe('live updates', () => {
    const unquoted = async () => {
      mockWallet.coco.quotes.melt.create.mockRejectedValueOnce(new Error('mint down'));
      return mockWallet.preview();
    };
    const operation = (fields: Record<string, unknown> = {}) => ({
      id: 'op-B',
      type: 'melt',
      state: 'UNPAID',
      mintUrl: MELT_MINT,
      unit: 'sat',
      amount: 5_000,
      quoteId: 'quote-B',
      metadata: { operationId: 'op-B' },
      ...fields,
    });
    const deliver = (fields: Record<string, unknown>, type?: 'melt.updated' | 'history.updated') =>
      act(async () => mockWallet.deliver(operation(fields) as never, type));
    const own = { id: 'op-1', quoteId: 'quote-1', metadata: { operationId: 'op-1' } };
    /** Reopened from history. */
    const history = (fields: Record<string, unknown> = {}) => ({
      ...mockWallet.operation(),
      type: 'melt',
      state: 'UNPAID',
      id: 'op-9',
      quoteId: 'quote-9',
      ...fields,
      operationId: 'op-9',
    });
    const shows = (renderer: TestRenderer.ReactTestRenderer) => {
      const { entry } = renderer.root.findByProps({ screenName: 'LightningSendScreen' }).props;
      return { ...entry, mintUrl: String(entry.mintUrl) };
    };

    it('ignores the same quote id from another mint', async () => {
      const entry = await quoted();
      const quoteId = (entry.metadata as Record<string, string>).meltQuoteId;
      const renderer = await open(entry);
      await deliver({ quoteId, mintUrl: 'https://other.example.com' });
      expect(shows(renderer)).toMatchObject({ id: entry.id, quoteId: '', mintUrl: MELT_MINT });
      // Its own operation, on that quote at its own mint, is applied.
      await deliver({ id: 'op-A', metadata: { operationId: 'op-A' }, quoteId });
      expect(shows(renderer)).toMatchObject({ id: 'op-A', quoteId, localPreviewId: entry.id });
      // From then on by either identity, and by no other.
      await deliver({ quoteId, mintUrl: 'https://other.example.com', state: 'PAID' });
      expect(shows(renderer)).toMatchObject({ id: 'op-A', state: 'UNPAID' });
      await deliver({ id: 'op-A', metadata: { operationId: 'op-A' }, quoteId, state: 'PAID' });
      expect(shows(renderer)).toMatchObject({ id: 'op-A', state: 'PAID' });
      act(() => renderer.unmount());
    });

    it('keeps showing an unquoted preview when another payment of its terms moves', async () => {
      const entry = await unquoted();
      const renderer = await open(entry);
      await deliver({});
      expect(shows(renderer)).toMatchObject({ id: entry.id, quoteId: '' });
      // B's expiry is not read for A, and Pay is for A, which is what it shows.
      expect(mockWallet.coco.quotes.melt.get).not.toHaveBeenCalled();
      expect(paid()).toBe(0);
      await pressPay(renderer);
      expect(paid()).toBe(1);
      expect(shows(renderer)).toMatchObject({ id: 'op-1', localPreviewId: entry.id });
      act(() => renderer.unmount());
    });

    it('follows its own payment from Pay on, whatever that came to cost', async () => {
      const entry = await unquoted();
      const renderer = await open(entry);
      // The mint's quote is not the typed amount, so no term of it names the preview.
      mockWallet.coco.ops.melt.prepare.mockResolvedValueOnce(
        mockWallet.operation({ amount: 5_003 })
      );
      let finish!: () => void;
      mockWallet.coco.ops.melt.execute.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            finish = () => reject(new Error('Route not found'));
          })
      );
      await act(async () => {
        void renderer.root.findByProps({ testID: 'melt-pay' }).props.onPress();
      });
      expect(shows(renderer)).toMatchObject({
        id: 'op-1',
        quoteId: 'quote-1',
        localPreviewId: entry.id,
      });
      await deliver({ ...own, amount: 5_003, state: 'PENDING' });
      expect(shows(renderer).state).toBe('PENDING');
      await deliver({ state: 'PAID' });
      expect(shows(renderer)).toMatchObject({ id: 'op-1', state: 'PENDING' });
      await act(async () => finish());
      act(() => renderer.unmount());
    });

    it('follows the history row of its own payment, by operation or by quote', async () => {
      const entry = await unquoted();
      const renderer = await open(entry);
      await pressPay(renderer);
      expect(shows(renderer)).toMatchObject({ id: 'op-1', quoteId: 'quote-1' });
      const row = { id: 'melt:op-1', metadata: undefined, amount: 5_000 };
      await deliver({ ...row, operationId: 'op-9', state: 'PAID' }, 'history.updated');
      expect(shows(renderer).state).toBe('UNPAID');
      await deliver(
        { ...row, operationId: 'op-1', quoteId: 'quote-1', state: 'PENDING' },
        'history.updated'
      );
      expect(shows(renderer)).toMatchObject({ state: 'PENDING', localPreviewId: entry.id });
      await deliver({ ...row, id: 'row', quoteId: 'quote-1', state: 'PAID' }, 'history.updated');
      expect(shows(renderer).state).toBe('PAID');
      act(() => renderer.unmount());
    });

    it('a re-quote is paid on its own preview, and the old screen stays as it was', async () => {
      const first = await quoted();
      jest.setSystemTime(EXPIRY_SEC * 1000);
      const old = await open(first);
      mockWallet.coco.quotes.melt.create.mockImplementationOnce(async () =>
        mockWallet.quote({ method: 'bolt12', expiry: EXPIRY_SEC + 600 })
      );
      await pressPay(old);
      const second = mockWallet.shown();
      const renderer = await open(second);
      mockWallet.coco.ops.melt.prepare.mockResolvedValueOnce(
        mockWallet.operation({ quoteId: 'quote-2' })
      );
      await pressPay(renderer);
      expect(paid()).toBe(1);
      expect(shows(renderer)).toMatchObject({
        id: 'op-1',
        quoteId: 'quote-2',
        localPreviewId: second.id,
      });
      expect(shows(old)).toMatchObject({ id: first.id, quoteId: '' });
      act(() => renderer.unmount());
      act(() => old.unmount());
    });

    it.each([
      // Only another payment moved while no screen was there.
      ['while it is being sent', 'UNPAID', () => deliver({ state: 'PAID' })],
      [
        'once it was paid',
        'PAID',
        async () => {
          await deliver({ ...own, state: 'PENDING' });
          await deliver({ ...own, state: 'PAID' });
        },
      ],
    ])(
      'reopened from its first seed %s, still follows its own payment',
      async (_name, state, before) => {
        const entry = await unquoted();
        const first = await open(entry);
        let finish!: () => void;
        const result = mockWallet.operation({ state: 'finalized' });
        mockWallet.coco.ops.melt.execute.mockImplementationOnce(
          () => new Promise((resolve) => (finish = () => resolve(result as never)))
        );
        let paying!: Promise<void>;
        await act(async () => {
          paying = first.root.findByProps({ testID: 'melt-pay' }).props.onPress();
        });
        act(() => first.unmount());
        await before();
        mockCommits.length = 0;

        const renderer = await open(entry);
        expect(shows(renderer)).toMatchObject({ id: 'op-1', quoteId: 'quote-1' });
        expect(shows(renderer).localPreviewId).toBe(entry.id);
        expect(shows(renderer).state).toBe(state);
        // Another payment of the same mint and amount is still another payment.
        await deliver({ state: 'PAID' });
        expect(shows(renderer).id).toBe('op-1');
        await act(async () => {
          finish();
          await paying;
        });
        await deliver({ ...own, state: 'PENDING' });
        await deliver({ ...own, state: 'PAID' });
        expect(shows(renderer).state).toBe('PAID');
        for (const commit of mockCommits) expect(commit.pay).toBeNull();
        expect(paid()).toBe(1);
        act(() => renderer.unmount());
      }
    );

    it.each(['rolledBack', 'failed'])(
      'reopened after an attempt that ended unpaid (%s), it can be paid again',
      async (state) => {
        const entry = await unquoted();
        const first = await open(entry);
        mockWallet.coco.ops.melt.execute.mockImplementationOnce(async () => {
          mockWallet.deliver(operation({ ...own, state }) as never);
          throw new Error('Route not found');
        });
        await pressPay(first);
        act(() => first.unmount());
        expect(mockWallet.linked()).toBe(0);

        const renderer = await open(entry);
        expect(shows(renderer)).toMatchObject({ id: entry.id, quoteId: '', state: 'UNPAID' });
        expect(mockCommits.at(-1)?.pay).toMatchObject({ text: 'Pay', disabled: false });
        mockWallet.coco.ops.melt.prepare.mockResolvedValueOnce(
          mockWallet.operation({ id: 'op-2', quoteId: 'quote-2' })
        );
        await pressPay(renderer);
        expect(mockWallet.coco.ops.melt.execute).toHaveBeenLastCalledWith('op-2');
        expect(shows(renderer)).toMatchObject({ id: 'op-2', localPreviewId: entry.id });
        act(() => renderer.unmount());
      }
    );

    it.each([
      ['the machine still on it', () => {}],
      ['the machine on no payment', () => mockWallet.machine.reset()],
      ['the machine on another payment', () => unquoted()],
    ])('reopened after Pay said pending and coco said paid, with %s', async (_name, move) => {
      const entry = await unquoted();
      const first = await open(entry);
      mockWallet.coco.ops.melt.execute.mockResolvedValueOnce(
        mockWallet.operation({ state: 'pending' })
      );
      await pressPay(first);
      act(() => first.unmount());
      await deliver({ ...own, state: 'PENDING' });
      await deliver({ ...own, state: 'PAID' });
      await act(async () => void (await move()));
      mockCommits.length = 0;
      const renderer = await open(entry);
      expect(shows(renderer)).toMatchObject({ id: 'op-1', quoteId: 'quote-1', state: 'PAID' });
      expect(shows(renderer).localPreviewId).toBe(entry.id);
      for (const commit of mockCommits) expect(commit.pay).toBeNull();
      expect(paid()).toBe(1);
      act(() => renderer.unmount());
    });

    it('links every payment that is out, and only the newest of those paid', async () => {
      const count = KEPT_PAID_MELTS + 3;
      const entries: MeltEntry[] = [];
      for (let id = 0; id < count; id += 1) {
        const entry = await unquoted();
        entries.push(entry);
        const melt = { id: `op-${id}`, quoteId: `quote-${id}` };
        mockWallet.coco.ops.melt.prepare.mockResolvedValueOnce(mockWallet.operation(melt));
        mockWallet.coco.ops.melt.execute.mockResolvedValueOnce(
          mockWallet.operation({ ...melt, state: 'pending' })
        );
        await act(async () =>
          mockWallet.machine.confirmMelt({
            localPreviewId: entry.id,
            mintUrl: MELT_MINT,
            quoteIds: [],
          })
        );
      }
      expect(mockWallet.linked()).toBe(count);
      const update = (id: number, state: string) =>
        deliver({
          id: `op-${id}`,
          quoteId: `quote-${id}`,
          metadata: { operationId: `op-${id}` },
          state,
        });
      // Being reversed is not yet unpaid; unpaid is let go at once.
      await update(0, 'rolling_back');
      expect(mockWallet.linked()).toBe(count);
      await update(0, 'rolledBack');
      expect(mockWallet.linked()).toBe(count - 1);
      // The first one out is the last one paid.
      for (let id = count - 1; id > 0; id -= 1) {
        await update(id, 'PAID');
        expect(mockWallet.linked()).toBeLessThanOrEqual(count - 1);
      }
      expect(mockWallet.linked()).toBe(KEPT_PAID_MELTS);
      const newest = await open(entries[1]);
      expect(shows(newest)).toMatchObject({ id: 'op-1', state: 'PAID' });
      act(() => newest.unmount());
      // Forgotten, and still never offered for payment.
      const oldest = await open(entries[count - 1]);
      expect(mockCommits.at(-1)?.pay).toBeNull();
      act(() => oldest.unmount());
    });

    it('a preview that has not been paid is not given the payment of another', async () => {
      const other = await unquoted();
      const paying = await open(other);
      await pressPay(paying);
      const entry = await unquoted();
      const renderer = await open(entry);
      expect(shows(renderer)).toMatchObject({ id: entry.id, quoteId: '' });
      act(() => renderer.unmount());
      act(() => paying.unmount());
    });

    it.each([
      [
        'refused: it is in flight',
        "Cannot cancel operation in state 'pending'. Expected 'prepared'.",
        true,
      ],
      [
        'refused: the mint says so',
        'Cannot rollback pending operation: quote state is PENDING',
        true,
      ],
      ['not possible now', 'Network request failed', false],
    ])('a Cancel that was %s stays on the payment and says so', async (_name, message, held) => {
      const onCancel = jest.fn();
      const renderer = await open(history(), onCancel);
      mockWallet.coco.ops.melt.cancel.mockRejectedValueOnce(new Error(message));
      await act(async () => renderer.root.findByProps({ testID: 'melt-cancel' }).props.onPress());
      expect(onCancel).not.toHaveBeenCalled();
      expect(mockWallet.notifications.onMeltCancelFailed).toHaveBeenCalledTimes(1);
      expect(mockWallet.notifications.onMeltCancelFailed).toHaveBeenCalledWith(
        expect.objectContaining(
          held
            ? { authored: true, message: expect.stringMatching(/may still complete/) }
            : { authored: false, message }
        )
      );
      act(() => renderer.unmount());
    });

    it.each([
      ['cancelled', null],
      ['gone already', 'No melt operation found'],
    ])('a Cancel of a payment that is %s leaves the screen', async (_name, message) => {
      const onCancel = jest.fn();
      const renderer = await open(history(), onCancel);
      if (message) mockWallet.coco.ops.melt.cancel.mockRejectedValueOnce(new Error(message));
      await act(async () => renderer.root.findByProps({ testID: 'melt-cancel' }).props.onPress());
      expect(mockWallet.coco.ops.melt.cancel.mock.calls).toEqual([['op-9', 'User cancelled']]);
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(mockWallet.notifications.onMeltCancelFailed).not.toHaveBeenCalled();
      act(() => renderer.unmount());
    });

    it('offers no Cancel on a payment in flight at the mint', async () => {
      const renderer = await open(history({ state: 'PENDING' }));
      expect(mockButtons.map(({ testID }) => testID)).toEqual(['melt-details', 'melt-close']);
      act(() => renderer.unmount());
    });

    it('does not follow a payment made from another preview of the same terms', async () => {
      const stale = await unquoted();
      const renderer = await open(stale);
      await act(async () => {
        const current = await unquoted();
        await mockWallet.machine.confirmMelt({
          localPreviewId: current.id,
          mintUrl: MELT_MINT,
          quoteIds: [],
        });
      });
      expect(paid()).toBe(1);
      expect(shows(renderer)).toMatchObject({ id: stale.id, quoteId: '' });
      act(() => renderer.unmount());
    });
  });

  // The read is local, and still may never settle: the screen waits a second.
  describe('when the expiry cannot be read', () => {
    const never = () => new Promise(() => {});
    const get = () => mockWallet.coco.quotes.melt.get;

    it.each([
      ['never settles', () => get().mockImplementation(never), 1000],
      ['has no wallet to ask', () => (mockHasManager = false), 1000],
      ['fails', () => get().mockRejectedValue(new Error('locked')), 0],
      ['finds no row', () => get().mockResolvedValue(null), 0],
    ])('a read that %s leaves Pay on the payment being made', async (_name, arrange, ms) => {
      const entry = await unquotedThen('quote-1');
      arrange();
      const renderer = await open(entry);
      await pass(ms);
      for (const commit of mockCommits) {
        expect(commit.pay).toMatchObject({ text: 'Pay', disabled: commit.awaiting });
      }
      expect(mockCommits.at(-1)).toMatchObject({ awaiting: false, pay: { disabled: false } });
      await pressPay(renderer);
      expect(paid()).toBe(1);
      act(() => renderer.unmount());
    });

    it.each([
      ['still good', EXPIRY_SEC - 60, { paid: 1, quotes: 1 }],
      ['expired meanwhile', EXPIRY_SEC, { paid: 0, quotes: 2 }],
    ])('lets the tap through to the payment flow: a quote %s', async (_name, nowSec, done) => {
      const entry = await quoted();
      // A preview that lost its expiry on the way: only the flow knows it.
      delete (entry.metadata as Record<string, unknown>).meltQuoteExpiresAt;
      get().mockImplementation(never);
      jest.setSystemTime(nowSec * 1000);
      const renderer = await open(entry);
      await pass(1000);
      expect(mockCommits.at(-1)?.pay).toMatchObject({ text: 'Pay', disabled: false });
      await pressPay(renderer);
      expect({ paid: paid(), quotes: quotes() }).toEqual(done);
      if (done.paid === 0) {
        // The new quote is shown, and pays only on an approval of its own.
        await act(async () => renderer.unmount());
        const again = await open(mockWallet.shown());
        await pressPay(again);
        expect(paid()).toBe(1);
        act(() => again.unmount());
      } else {
        act(() => renderer.unmount());
      }
    });

    it('offers no Pay on a payment reopened from history, read or not', async () => {
      await mockWallet.preview();
      get().mockImplementation(never);
      const renderer = await open({
        ...mockWallet.operation(),
        type: 'melt',
        state: 'UNPAID',
        id: 'op-9',
        quoteId: 'quote-9',
      });
      expect(mockCommits.at(-1)?.awaiting).toBe(true);
      const footer = mockButtons.map(({ testID }) => testID);
      await pass(1000);
      expect(mockCommits.at(-1)?.awaiting).toBe(false);
      for (const commit of mockCommits) expect(commit.pay).toBeNull();
      // What does not pay is there, and stayed where it was.
      expect(footer).toEqual(['melt-details', 'melt-cancel']);
      expect(mockButtons.map(({ testID }) => testID)).toEqual(footer);
      act(() => renderer.unmount());
    });

    it('waits no longer than a second, and takes a late answer', async () => {
      let land!: (quote: unknown) => void;
      get().mockReturnValue(new Promise((resolve) => (land = resolve)));
      const renderer = await open(await unquotedThen('quote-1'));
      await pass(999);
      expect(mockCommits.at(-1)?.awaiting).toBe(true);
      await pass(1);
      expect(mockCommits.at(-1)).toMatchObject({ awaiting: false, pay: { text: 'Pay' } });
      await act(async () => land({ quoteId: 'quote-1', expiry: 1 }));
      expect(mockCommits.at(-1)).toMatchObject({
        outcome: 'expired',
        pay: { text: 'Get new quote', disabled: false },
      });
      act(() => renderer.unmount());
    });
  });

  it.each([
    ['reopened from history', false],
    ['on the payment being made', true],
  ])('%s, offers exactly what the state space says in every state', async (_name, live) => {
    const space = TIMELINE_SPACES.find(({ flow }) => flow === 'lightning-melt')!;
    const wrong: string[] = [];
    let paysSomewhere = false;
    for (const node of space.nodes) {
      const model = buildTimelineModel({ ...node.input, doneRowKeys: [] });
      const surfaces = describeTimelineSurfaces({ node, model });
      const offered = live ? surfaces.offeredLive : surfaces.offered;
      const { historyEntry, currentTime, meltQuote } = node.input;
      const expiry = meltQuote?.expiry ?? null;
      mockWallet = createMeltScreenWallet();
      mockWallet.coco.quotes.melt.get.mockResolvedValue(expiry === null ? null : { expiry });
      const localPreviewId = live ? (await unquotedThen('mq1')).localPreviewId : undefined;
      jest.setSystemTime(currentTime);
      const entry: MeltEntry = { ...historyEntry, localPreviewId };
      const renderer = await open(entry);
      const shown = ['pay', 'cancel'].filter((name) =>
        mockButtons.some(
          ({ testID, text, disabled }) =>
            // A tap for a new quote pays nothing.
            testID === `melt-${name}` && text !== 'Get new quote' && !disabled
        )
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
