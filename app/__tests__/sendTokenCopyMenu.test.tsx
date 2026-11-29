/**
 * @jest-environment node
 */

import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import { SendTokenScreen } from '@/features/send/screens/SendTokenScreen';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockCopy = jest.fn(async () => undefined);
const mockNfc = jest.fn(async () => undefined);
const mockActionMenuPopup = jest.fn();
const mockActionMenuSheet = jest.fn();
let mockCancelLoading = false;
let mockState = 'pending';
let mockDetailTitles: string[] = [];
let mockRedeemFee: number | undefined;
const mockFeeArgs: unknown[][] = [];

jest.mock('wallet', () => ({
  getSendTokenReachabilityWarning: jest.fn(() => null),
  isSendTokenCancelled: jest.requireActual('wallet').isSendTokenCancelled,
  isSendTokenComplete: jest.requireActual('wallet').isSendTokenComplete,
  canHandOverSendToken: jest.requireActual('wallet').canHandOverSendToken,
  // This suite's token is unlocked, so the conditions card renders nothing.
  describeSendLock: jest.fn(() => null),
}));

jest.mock('wallet/react', () => ({
  useColadaTransactionAnnotation: jest.fn(() => ({})),
  useScreenActions: jest.fn(() => ({
    entry: {
      id: 'send:1',
      type: 'send',
      state: mockState,
      amount: 63,
      unit: 'sat',
      mintUrl: 'https://mint.sovran.money',
      token: {},
      tokenString: {
        length: 600,
        toString: () => 'cashuA-token',
        truncate: () => 'cashuA…token',
      },
      createdAt: { datetime: '13 July 2026' },
    },
    error: null,
    source: null,
    mintUrl: 'https://mint.sovran.money',
    actions: {
      copy: {
        available: true,
        execute: mockCopy,
        variants: [
          { id: 'text', label: 'as Text', available: true },
          { id: 'emoji', label: 'as Emoji', available: true },
        ],
      },
      share: { available: true, execute: jest.fn() },
      nfc: { available: true, execute: mockNfc },
      checkStatus: { available: true, loading: false, execute: jest.fn() },
      cancel: { available: true, loading: mockCancelLoading, execute: jest.fn() },
    },
  })),
}));

jest.mock('@/features/transactions', () => ({
  TransactionDetailSkeleton: (props: object) =>
    jest.requireActual<typeof React>('react').createElement('TransactionDetailSkeleton', props),
  entryDetailItems: () => [],
  TransactionDetailShell: ({
    cancelling,
    timelineFocusKey,
    children,
    footer,
    beforeStatus,
  }: React.PropsWithChildren<{
    cancelling?: boolean;
    timelineFocusKey?: string;
    footer: React.ReactNode;
    beforeStatus: React.ReactNode;
  }>) => (
    <>
      {jest.requireActual<typeof React>('react').createElement('TimelineFeedbackMock', {
        testID: 'timeline-feedback',
        cancelling,
        focusKey: timelineFocusKey,
      })}
      {beforeStatus}
      {children}
      {footer}
    </>
  ),
  TransactionLocationSection: () => null,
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
}));

jest.mock('@/shared/lib/popup/popups/actionMenu', () => ({
  actionMenuPopup: (...args: unknown[]) => mockActionMenuPopup(...args),
}));
jest.mock('@/shared/lib/popup/popups/actionMenuSheet', () => ({
  actionMenuSheet: (...args: unknown[]) => mockActionMenuSheet(...args),
}));
jest.mock('@/shared/hooks/useMintInfo', () => ({ useMintInfo: jest.fn(() => null) }));
jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: jest.fn(() => 'black') }));
jest.mock('@/shared/lib/logger', () => ({
  log: { debug: jest.fn(), warn: jest.fn() },
  // The spending-conditions hook reports a keyring read it could not make,
  // and pulls in a persisted store whose rehydrate error branch needs storeLog.
  paymentLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  storeLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  redactError: (error: unknown) => error,
  useLifecycleLogger: jest.fn(),
}));
jest.mock('@/shared/lib/currency', () => ({
  formatAmount: jest.fn(() => '63 sats'),
  formatTokenAmount: jest.fn((amount: number, unit: string) => `${amount} ${unit}`),
}));
jest.mock('@/features/receive/hooks/useTokenReceiveFee', () => ({
  useTokenReceiveFee: (...args: unknown[]) => {
    mockFeeArgs.push(args);
    return mockRedeemFee;
  },
}));
jest.mock('@/shared/lib/strings', () => ({ truncateMiddle: (value: string) => value }));
jest.mock('@/shared/lib/apiClient', () => ({ fetchMintInfo: jest.fn() }));
jest.mock('@/runtime/connectivity', () => ({
  useOfflineStatus: jest.fn(() => ({ isOffline: false })),
}));
jest.mock('@/shared/stores/profile/sendReachabilityStore', () => ({
  useSendReachability: jest.fn(() => null),
  useSendReachabilityStore: { getState: jest.fn() },
}));
jest.mock('@/shared/hooks/useNostrProfileMetadata', () => ({
  useNostrProfileMetadataMany: jest.fn(() => ({ metadata: new Map() })),
}));
jest.mock('@/shared/lib/nostr/memoMentions', () => ({
  extractMemoNprofileReferences: jest.fn(() => []),
  formatMemoForDisplay: (memo: string) => memo,
}));
jest.mock('@/shared/lib/identity', () => ({ resolveIdentityName: jest.fn(() => '') }));
jest.mock('@/shared/blocks/PaymentInfo', () => {
  const ReactActual = jest.requireActual<typeof React>('react');
  return {
    PaymentInfo: (props: { active?: boolean }) =>
      ReactActual.createElement('MockPaymentInfo', { ...props, testID: 'mock-payment-info' }),
  };
});
jest.mock('@/shared/ui/composed/Notice', () => {
  const ReactActual = jest.requireActual<typeof React>('react');
  return {
    Notice: (props: { status: string; description?: string }) =>
      ReactActual.createElement('MockNotice', props),
  };
});
jest.mock('@/shared/ui/composed/DetailsSection', () => ({
  DetailsSection: ({ items }: { items: ({ title: string } | false | null | undefined)[] }) => {
    mockDetailTitles = items.flatMap((item) => (item ? [item.title] : []));
    return null;
  },
}));
jest.mock('@/shared/ui/composed/Surface', () => ({ Surface: () => null }));
jest.mock('@/shared/ui/composed/ScreenStates', () => ({
  ScreenErrorState: () => null,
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
    }) =>
      ReactActual.createElement(
        ReactActual.Fragment,
        null,
        ...buttons
          .filter((button) => button.condition !== false)
          .map((button) =>
            ReactActual.createElement('MockButton', { ...button, key: button.testID }, button.text)
          )
      ),
  };
});
jest.mock('@/shared/ui/primitives/View/View', () => {
  const ReactActual = jest.requireActual<typeof React>('react');
  return { View: (props: React.PropsWithChildren) => ReactActual.createElement('MockView', props) };
});
jest.mock('@/shared/ui/primitives/Spinner', () => ({ Spinner: () => null }));
jest.mock('@/shared/ui/primitives/View/HStack', () => ({
  HStack: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('@/shared/ui/primitives/Text', () => ({
  Text: (props: object) => jest.requireActual('react').createElement('MockText', props),
}));

describe('SendTokenScreen Copy menu', () => {
  beforeEach(() => {
    mockCancelLoading = false;
    mockState = 'pending';
    mockRedeemFee = undefined;
    mockActionMenuPopup.mockReset();
    mockActionMenuSheet.mockReset();
    mockCopy.mockClear();
  });

  it('keeps cancellation feedback visible after the overflow closes without changing financial state', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    mockCancelLoading = true;
    await act(async () => {
      renderer = TestRenderer.create(
        <SendTokenScreen sendHistoryEntry="send:1" onNavigateBack={jest.fn()} />
      );
    });
    expect(renderer.root.findAllByProps({ testID: 'send-token-cancelling' })).toHaveLength(0);
    // Coco still says `pending`; the timeline says "Cancelling", and the token
    // is no longer shown to scan or to copy.
    expect(renderer.root.findAllByType('MockPaymentInfo' as never)).toHaveLength(0);
    expect(mockDetailTitles).not.toContain('Token');
    expect(renderer.root.findByProps({ testID: 'timeline-feedback' }).props.cancelling).toBe(true);
    expect(renderer.root.findByProps({ testID: 'timeline-feedback' }).props.focusKey).toBeDefined();
    for (const id of ['cancel-transaction', 'copy', 'share', 'nfc', 'check-status']) {
      expect(renderer.root.findByProps({ testID: `send-token-${id}` }).props.disabled).toBe(true);
    }
    mockCancelLoading = false;
    await act(async () =>
      renderer.update(<SendTokenScreen sendHistoryEntry="send:1" onNavigateBack={jest.fn()} />)
    );
    expect(renderer.root.findAllByProps({ testID: 'send-token-cancelling' })).toHaveLength(0);
    // The cancel ended without taking it back: the token is there again.
    expect(renderer.root.findAllByType('MockPaymentInfo' as never)).toHaveLength(1);
    expect(mockDetailTitles).toContain('Token');
    expect(
      renderer.root.findByProps({ testID: 'send-token-cancel-transaction' }).props.disabled
    ).toBe(false);
  });

  // The same rule the footer's Copy, Share and NFC read: a token being taken
  // back, or taken back, is not something to hand over.
  it.each([
    ['pending', true, true],
    ['rolling_back', false, false],
    ['rolled_back', false, false],
    ['rolledBack', false, false],
    // Claimed: no QR, but the record of what was sent stays in Details.
    ['finalized', false, true],
  ])('presents the token of a %s send: QR %s, Details row %s', async (state, qr, row) => {
    mockState = state;
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <SendTokenScreen sendHistoryEntry="send:1" onNavigateBack={jest.fn()} />
      );
    });
    const cards = renderer.root.findAllByType('MockPaymentInfo' as never);
    expect(cards).toHaveLength(qr ? 1 : 0);
    expect(mockDetailTitles.includes('Token')).toBe(row);
  });

  it('draws the detail skeleton in its own screen frame until the entry resolves', async () => {
    const { useScreenActions } = jest.requireMock<{ useScreenActions: jest.Mock }>('wallet/react');
    const resolved = useScreenActions.getMockImplementation()!;
    useScreenActions.mockImplementation(() => ({ ...resolved(), entry: null }));
    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <SendTokenScreen sendHistoryEntry="send:1" onNavigateBack={jest.fn()} />
        );
      });
      expect(renderer.root.findByType('TransactionDetailSkeleton' as never).props).toEqual({
        screenName: 'SendTokenScreen',
        label: 'Loading transaction',
      });
    } finally {
      useScreenActions.mockImplementation(resolved);
    }
  });

  it('starts the NFC write in the same tick as the tap, with no fixed delay, and behind the dots only once the sheet has closed', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <SendTokenScreen sendHistoryEntry="send:1" onNavigateBack={jest.fn()} />
      );
    });
    mockNfc.mockClear();
    act(() => {
      void renderer.root.findByProps({ testID: 'send-token-nfc' }).props.onPress();
    });
    expect(mockNfc).toHaveBeenCalledTimes(1);
    // ButtonHandler hands this to the overflow sheet, which waits for its exit.
    expect(
      renderer.root.findByProps({ testID: 'send-token-nfc' }).props.startsAfterSheetCloses
    ).toBe(true);
  });

  it('opens its variants above the native transaction-flow modal', async () => {
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <SendTokenScreen sendHistoryEntry="send:1" onNavigateBack={jest.fn()} />
      );
    });

    act(() => {
      void renderer!.root.findByProps({ testID: 'send-token-copy' }).props.onPress();
    });

    expect(mockActionMenuPopup).not.toHaveBeenCalled();
    expect(mockActionMenuSheet).toHaveBeenCalledWith({
      title: 'Copy token',
      buttons: [
        expect.objectContaining({ text: 'as Text', testID: 'send-token-copy-menu-text' }),
        expect.objectContaining({ text: 'as Emoji', testID: 'send-token-copy-menu-emoji' }),
      ],
    });
  });
});

/**
 * A token of proofs sent as they are has the same face value for both sides,
 * so the mint's redemption fee comes out of what the recipient gets. The
 * sender is told before handing it over.
 */
describe('SendTokenScreen recipient fee', () => {
  beforeEach(() => {
    mockCancelLoading = false;
    mockRedeemFee = undefined;
    mockState = 'pending';
    mockFeeArgs.length = 0;
  });

  async function render() {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <SendTokenScreen sendHistoryEntry="send:1" onNavigateBack={jest.fn()} />
      );
    });
    return renderer;
  }

  it('says what the recipient receives after the mint fee, from the token and its mint', async () => {
    mockRedeemFee = 1;
    const renderer = await render();

    expect(mockFeeArgs.at(-1)).toEqual(['https://mint.sovran.money', 'cashuA-token']);
    expect(renderer.root.findByProps({ testID: 'send-token-recipient-fee' }).props.children).toBe(
      'Mint fee to redeem: -1 sat · Recipient receives 62 sat'
    );
  });

  it.each([
    ['the mint charges nothing', 0],
    ['the fee cannot be read', undefined],
    ['the fee would leave nothing', 63],
  ])('says nothing when %s', async (_name, fee) => {
    mockRedeemFee = fee;
    const renderer = await render();
    expect(renderer.root.findAllByProps({ testID: 'send-token-recipient-fee' })).toHaveLength(0);
  });

  it.each([
    ['is the whole token', 63],
    ['is more than the token', 64],
  ])('says the recipient cannot redeem it on its own when the fee %s', async (_name, fee) => {
    mockRedeemFee = fee;
    const renderer = await render();

    const warning = renderer.root.findByProps({ testID: 'send-token-fee-consumes' });
    expect(warning.props.title).toBe("The recipient can't redeem this on its own");
    expect(warning.props.description).toBe(
      `The mint's fee to redeem it is ${fee} sat, which is all of it. Take it back, or send a larger amount.`
    );
  });

  it.each([
    ['leaves something', 1],
    ['is nothing', 0],
    ['cannot be read', undefined],
  ])('gives no such warning when the fee %s', async (_name, fee) => {
    mockRedeemFee = fee;
    const renderer = await render();
    expect(renderer.root.findAllByProps({ testID: 'send-token-fee-consumes' })).toHaveLength(0);
  });

  it('does not look the fee up once the token has been redeemed', async () => {
    mockRedeemFee = 1;
    mockState = 'finalized';
    const renderer = await render();

    expect(mockFeeArgs.at(-1)?.[0]).toBeUndefined();
    expect(renderer.root.findAllByProps({ testID: 'send-token-recipient-fee' })).toHaveLength(0);
  });
});

// A token made for a payment request that names no transport: the payee is
// standing there, and nothing on the plain token screen says what to do.
describe('SendTokenScreen for a payment request’s token', () => {
  beforeEach(() => {
    mockState = 'pending';
    mockRedeemFee = undefined;
  });

  const notices = (renderer: TestRenderer.ReactTestRenderer) =>
    renderer.root.findAll((node) => (node.type as unknown) === 'MockNotice');

  it('says how the token reaches the payee', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <SendTokenScreen sendHistoryEntry="send:1" forPaymentRequest onNavigateBack={jest.fn()} />
      );
    });
    expect(notices(renderer).map((notice) => notice.props)).toEqual([
      {
        status: 'info',
        testID: 'send-token-hand-over',
        description: 'They scan the QR code or tap by NFC.',
      },
    ]);
  });

  it('says nothing more on an ordinary token', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <SendTokenScreen sendHistoryEntry="send:1" onNavigateBack={jest.fn()} />
      );
    });
    // Props, not instances: a failure then prints one line, not a React tree.
    expect(notices(renderer).map((notice) => notice.props)).toEqual([]);
  });
});
