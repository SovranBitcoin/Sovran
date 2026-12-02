/** @jest-environment node */
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { ReceiveReusableQuoteTab } from '@/features/receive/components/ReceiveReusableQuoteTab';
import { Spinner } from '@/shared/ui/primitives/Spinner';
import { ReceiveRailListScreen } from '@/features/receive/screens/ReceiveRailListScreen';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mockPush = jest.fn();
const mockNavigate = jest.fn();
const mockPaymentInfo = jest.fn();
const mockLoadItems = jest.fn();
const mockQuote = jest.fn<unknown, unknown[]>(() => ({
  quote: { request: 'lno-fixture', expiry: 10_000_000_000 },
  error: null,
  rotate: jest.fn(),
}));
let mockSupports = true;
let mockRail = 'bolt12';
let mockActiveUnit = 'sat';
// The saved account names a unit no mint serves any more, so the wallet shows real sats.
let mockSavedUnitRetired = false;
const mockTrustListeners = new Map<string, Set<() => void>>();
const mockIsTrustedMint = jest.fn(async (_mintUrl: string) => true);
const mockManager = {
  on: (event: string, handler: () => void) => {
    const handlers = mockTrustListeners.get(event) ?? new Set<() => void>();
    handlers.add(handler);
    mockTrustListeners.set(event, handlers);
    return () => handlers.delete(handler);
  },
  mint: { isTrustedMint: (mintUrl: string) => mockIsTrustedMint(mintUrl) },
};
const mockEmit = (event: string) => mockTrustListeners.get(event)?.forEach((handler) => handler());
// Each focus effect registers here; `mockRefocus` runs a blur + focus.
const mockFocusEffects = new Set<() => void>();
const mockRefocus = () => [...mockFocusEffects].forEach((refocus) => refocus());
jest.mock('@/features/receive/components/OnchainDepositLimitsCard', () => ({
  OnchainDepositLimitsCard: () => null,
}));
jest.mock('expo-router', () => ({
  router: {
    push: (...args: unknown[]) => mockPush(...args),
    navigate: (...args: unknown[]) => mockNavigate(...args),
  },
  Stack: { Screen: () => null },
  useFocusEffect: (effect: () => void | (() => void)) => {
    const { useEffect } = jest.requireActual<typeof import('react')>('react');
    useEffect(() => {
      let cleanup = effect();
      const refocus = () => {
        cleanup?.();
        cleanup = effect();
      };
      mockFocusEffects.add(refocus);
      return () => {
        mockFocusEffects.delete(refocus);
        cleanup?.();
      };
    }, [effect]);
  },
}));
jest.mock('wallet/react', () => ({
  useReusableMintQuote: (...args: unknown[]) => mockQuote(...args),
  useColadaManager: () => mockManager,
}));
jest.mock('wallet', () => ({
  buildBip321OnchainUri: (value: string) => value,
  standingPaymentRequestKey: (unit: string) => unit,
  isTestnutUnit: (unit: string) => unit.startsWith('t'),
  toAccountUnit: (unit: string, testnut: boolean) => (testnut ? `t${unit}` : unit),
}));
jest.mock('@/shared/stores/global/mintTestnutStore', () => ({
  isTestnutMint: (mintUrl: string) => mintUrl.includes('testnut'),
}));
jest.mock('@/features/wallet/hooks/useActiveUnit', () => ({
  useActiveUnit: () => ({ testnut: !mockSavedUnitRetired && mockActiveUnit.startsWith('t') }),
}));
jest.mock('@/features/receive/hooks/useReceiveMethodMint', () => ({
  useReceiveMethodMint: () => ({
    mintUrl: 'https://mint.example',
    anyMintSupports: mockSupports,
    supported: true,
  }),
}));
jest.mock('@/shared/hooks/useMintInfo', () => ({ useMintInfo: () => null }));
// Each poll of the standing address hands the tab a fresh summary object; a
// test publishes one with `mockReportMempool` and the tab re-renders on it.
let mockMempoolSummary: { totalReceivedSats: number } | null = null;
const mockMempoolCalls: unknown[][] = [];
const mockMempoolListeners = new Set<() => void>();
const mockReportMempool = (summary: { totalReceivedSats: number } | null) => {
  mockMempoolSummary = summary;
  mockMempoolListeners.forEach((listener) => listener());
};
jest.mock('@/shared/hooks/useMempoolAddressSummary', () => {
  const { useSyncExternalStore } = jest.requireActual<typeof import('react')>('react');
  const subscribe = (listener: () => void) => {
    mockMempoolListeners.add(listener);
    return () => mockMempoolListeners.delete(listener);
  };
  return {
    useMempoolAddressSummary: (...args: unknown[]) => {
      mockMempoolCalls.push(args);
      return { summary: useSyncExternalStore(subscribe, () => mockMempoolSummary) };
    },
  };
});
jest.mock('@/features/receive/lib/standingQuoteIdentityStore', () => ({
  standingQuoteIdentityStore: {},
}));
jest.mock('@/shared/blocks/PaymentInfo', () => ({
  PaymentInfo: (props: unknown) => {
    mockPaymentInfo(props);
    return null;
  },
}));
jest.mock('@/shared/lib/logger', () => ({
  paymentLog: { info: jest.fn(), debug: jest.fn(), warn: jest.fn() },
}));
jest.mock('@/shared/lib/popup', () => ({
  copyPopup: jest.fn(),
  staticPopup: jest.fn(),
  paramPopup: jest.fn(),
}));
jest.mock('@/shared/lib/nav/transactionDetailRoutes', () => ({
  navigateToTransactionDetail: jest.fn(),
}));
jest.mock('@/shared/lib/strings', () => ({ truncateMiddle: (value: string) => value }));
jest.mock('@/shared/lib/currency', () => ({ formatAmount: () => '1 sat' }));
jest.mock('@/shared/lib/date', () => ({ formatRelative: () => 'Just now' }));
jest.mock('@/shared/lib/nav/useRouteParams', () => ({
  useRouteParams: () => ({ rail: mockRail, unit: 'sat' }),
}));
jest.mock('@/shared/hooks/useThemeColor', () => ({
  // eslint-disable-next-line no-restricted-syntax -- fixture theme colors must parse as hex
  useThemeColor: (tokens: string[]) => tokens.map(() => '#ffffff'),
}));
jest.mock('@/shared/stores/profile/mintStore', () => ({
  useMintStore: { getState: () => ({ standingQuotes: {}, activeUnit: mockActiveUnit }) },
}));
jest.mock('@/features/receive/lib/receiveRailItems', () => ({
  isExpiryElapsed: () => false,
  buildBolt12Items: (...args: unknown[]) => mockLoadItems(...args),
  buildOnchainItems: (...args: unknown[]) => mockLoadItems(...args),
  buildPaymentRequestItems: (...args: unknown[]) => mockLoadItems(...args),
  isRailItemCopyable: (status: string) => status === 'reusable' || status === 'awaiting',
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));
jest.mock('@/shared/ui/primitives/Haptics', () => ({
  ...jest.requireActual<typeof import('@/shared/ui/primitives/Haptics')>(
    '@/shared/ui/primitives/Haptics'
  ),
  EnhancedHaptics: { copyHaptic: jest.fn() },
}));
jest.mock('@/shared/ui/primitives/View/View', () => ({
  View: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) => (
    <view {...props}>{children}</view>
  ),
}));
jest.mock('@/shared/ui/primitives/View/HStack', () => ({
  HStack: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('@/shared/ui/primitives/Text', () => ({
  Text: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('@/shared/ui/primitives/Button', () => ({
  Button: (props: Record<string, unknown>) => <button {...props} />,
}));
jest.mock('@/shared/ui/composed/EmptyState', () => ({
  EmptyState: ({ action }: { action?: React.ReactNode }) => <>{action}</>,
}));
jest.mock('@/shared/ui/primitives/Pressable', () => ({
  Pressable: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('@/shared/ui/primitives/Badge', () => ({
  Badge: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('@/shared/ui/primitives/Spinner', () => ({
  Spinner: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) => (
    <view {...props}>{children}</view>
  ),
}));
jest.mock('@/shared/ui/composed/Surface', () => ({
  Surface: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('@/shared/ui/composed/MintIcon', () => ({ MintIcon: () => null }));
jest.mock('@/shared/ui/composed/CopyRequestCard', () => ({ CopyRequestCard: () => null }));
jest.mock('@/shared/ui/composed/ActionSegmentsCard', () => ({ ActionSegmentsCard: () => null }));
jest.mock('@/features/transactions', () => ({ HistoryEntryRefresh: () => null }));
jest.mock('@/features/receive/components/ReceiveRailPlaceholder', () => ({
  ReceiveRailPlaceholder: () => null,
}));
jest.mock('@/shared/ui/composed/ListGroup', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  const host =
    (name: string) =>
    ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
      ReactActual.createElement(name, props, children);
  return {
    ListGroup: Object.assign(host('ListGroup'), {
      Item: host('Item'),
      ItemPrefix: host('Prefix'),
      ItemContent: host('Content'),
      ItemSuffix: host('Suffix'),
      ItemTitle: host('Title'),
      ItemDescription: host('Description'),
    }),
    Separator: () => null,
  };
});
jest.mock('@/shared/ui/primitives/PressableFeedback', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  const host =
    (name: string) =>
    ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
      ReactActual.createElement(name, props, children);
  return {
    PressableFeedback: Object.assign(host('Pressable'), {
      Scale: host('Scale'),
      Ripple: () => null,
      Highlight: () => null,
    }),
  };
});
jest.mock('assets/icons', () => ({ __esModule: true, default: () => null }));

const action = () => ({ available: true, loading: false, execute: jest.fn() });
const actions = {
  back: action(),
  copy: action(),
  share: action(),
  changeNpcMint: action(),
  changeBolt12Mint: action(),
  changeOnchainMint: action(),
};
const props = {
  method: 'bolt12' as const,
  unit: 'sat',
  actions,
  muted: 'white',
};

describe('receive rail presentation', () => {
  beforeEach(() => {
    mockSupports = true;
    mockPaymentInfo.mockClear();
    mockQuote.mockClear();
    mockPush.mockClear();
    mockNavigate.mockClear();
  });
  it('keeps the standing quote subscribed while its hidden QR is unmounted', () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(<ReceiveReusableQuoteTab {...props} active={false} />);
    });
    expect(mockQuote).toHaveBeenCalledWith(
      { mintUrl: 'https://mint.example', method: 'bolt12', unit: 'sat' },
      {}
    );
    expect(mockPaymentInfo).not.toHaveBeenCalled();
    act(() => renderer.update(<ReceiveReusableQuoteTab {...props} active />));
    expect(mockPaymentInfo).toHaveBeenCalledTimes(1);
    act(() => renderer.update(<ReceiveReusableQuoteTab {...props} active={false} />));
    expect(mockPaymentInfo).toHaveBeenCalledTimes(1);
    act(() => renderer.unmount());
  });
  it('does not request a quote from a hidden tab when its Unified method is excluded', () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        <ReceiveReusableQuoteTab {...props} active={false} enabled={false} />
      );
    });
    expect(mockQuote).toHaveBeenLastCalledWith(null, {});
    act(() => renderer.update(<ReceiveReusableQuoteTab {...props} active enabled />));
    expect(mockQuote).toHaveBeenLastCalledWith(
      { mintUrl: 'https://mint.example', method: 'bolt12', unit: 'sat' },
      {}
    );
    act(() => renderer.unmount());
  });
  it('tries the automatic address rotation again on the next report after one fails', async () => {
    let finishFirst!: (rotated: boolean) => void;
    const rotate = jest
      .fn<Promise<boolean>, unknown[]>()
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            finishFirst = done;
          })
      )
      .mockResolvedValue(true);
    mockQuote.mockImplementation(() => ({
      quote: { request: 'bc1qpaid', expiry: 10_000_000_000 },
      error: null,
      rotate,
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(<ReceiveReusableQuoteTab {...props} method="onchain" />);
      });
      await act(async () => mockReportMempool({ totalReceivedSats: 1000 }));
      expect(rotate).toHaveBeenCalledTimes(1);
      expect(rotate).toHaveBeenLastCalledWith('deposit_received');

      // A report while the first rotation is still running does not start a second.
      await act(async () => mockReportMempool({ totalReceivedSats: 1000 }));
      expect(rotate).toHaveBeenCalledTimes(1);

      // The mint refused the replacement: the paid address is still on screen.
      await act(async () => finishFirst(false));
      await act(async () => mockReportMempool({ totalReceivedSats: 1000 }));
      expect(rotate).toHaveBeenCalledTimes(2);
      expect(rotate).toHaveBeenLastCalledWith('deposit_received');
    } finally {
      act(() => renderer?.unmount());
      mockReportMempool(null);
      mockQuote.mockReset();
      mockQuote.mockImplementation(() => ({
        quote: { request: 'lno-fixture', expiry: 10_000_000_000 },
        error: null,
        rotate: jest.fn(),
      }));
    }
  });
  it('asks mempool.space about the standing address only while it is on screen', () => {
    mockQuote.mockImplementation(() => ({
      quote: { request: 'bc1qstanding', expiry: 10_000_000_000 },
      error: null,
      rotate: jest.fn(),
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      act(() => {
        renderer = TestRenderer.create(
          <ReceiveReusableQuoteTab {...props} method="onchain" active={false} />
        );
      });
      expect(mockMempoolCalls.at(-1)).toEqual(['bc1qstanding', { enabled: false }]);
      act(() => renderer.update(<ReceiveReusableQuoteTab {...props} method="onchain" active />));
      expect(mockMempoolCalls.at(-1)).toEqual(['bc1qstanding', { enabled: true }]);
      // Unified shows the address while this tab is hidden.
      act(() =>
        renderer.update(
          <ReceiveReusableQuoteTab {...props} method="onchain" active={false} watchDeposits />
        )
      );
      expect(mockMempoolCalls.at(-1)).toEqual(['bc1qstanding', { enabled: true }]);
    } finally {
      act(() => renderer?.unmount());
      mockQuote.mockReset();
      mockQuote.mockImplementation(() => ({
        quote: { request: 'lno-fixture', expiry: 10_000_000_000 },
        error: null,
        rotate: jest.fn(),
      }));
    }
  });
  it('opens Discover only once on a rapid double tap', () => {
    mockSupports = false;
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(<ReceiveReusableQuoteTab {...props} />);
    });
    const button = renderer.root.findByProps({ testID: 'receive-bolt12-find-mints' });
    act(() => {
      button.props.onPress();
      button.props.onPress();
    });
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith({
      pathname: '/(mint-flow)/add',
      params: { method: 'bolt12', unit: 'sat' },
    });
    act(() => renderer.unmount());
  });
  it.each(['paymentRequest', 'bolt12'])(
    'shows one spinner until the %s list resolves',
    async (rail) => {
      mockRail = rail;
      let resolve!: (items: unknown[]) => void;
      mockLoadItems.mockReturnValue(
        new Promise((done) => {
          resolve = done;
        })
      );
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(<ReceiveRailListScreen />);
      });
      expect(
        renderer.root.findAllByProps({ testID: 'receive-rail-list-loading' }).length
      ).toBeGreaterThan(0);
      expect(renderer.root.findAllByType(Spinner)).toHaveLength(1);
      expect(renderer.root.findAll((node) => (node.type as unknown) === 'Title')).toHaveLength(0);
      await act(async () =>
        resolve([
          {
            key: 'fixture',
            rail,
            request: 'fixture',
            status: 'reusable',
            createdAt: 1,
            copyTarget: 'paymentRequest',
          },
        ])
      );
      expect(renderer.root.findAllByProps({ testID: 'receive-rail-list-loading' })).toHaveLength(0);
      expect(
        renderer.root.findAll((node) => (node.type as unknown) === 'Title')[0].props.numberOfLines
      ).toBe(1);
      expect(
        renderer.root.findAll((node) => (node.type as unknown) === 'Description')[0].props
          .numberOfLines
      ).toBe(1);
      act(() => renderer.unmount());
    }
  );
  it('shows a retryable failure instead of the empty list when loading rejects', async () => {
    mockRail = 'bolt12';
    mockLoadItems.mockRejectedValueOnce(new Error('db unavailable'));
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<ReceiveRailListScreen />);
    });
    const retry = () => renderer.root.findAllByProps({ testID: 'receive-rail-list-retry' });
    const emptyShown = () => JSON.stringify(renderer.toJSON()).includes('Nothing here yet.');
    expect(retry().length).toBeGreaterThan(0);
    expect(emptyShown()).toBe(false);
    mockLoadItems.mockResolvedValueOnce([]);
    await act(async () => {
      renderer.root.findByProps({ testID: 'receive-rail-list-retry' }).props.onPress();
    });
    expect(retry()).toHaveLength(0);
    expect(emptyShown()).toBe(true);
    act(() => renderer.unmount());
  });
  it.each(['sat', 'tsat'])(
    'asks for the payment requests on the %s account side of the testnut split',
    async (activeUnit) => {
      mockRail = 'paymentRequest';
      mockActiveUnit = activeUnit;
      mockLoadItems.mockClear();
      mockLoadItems.mockResolvedValue([]);
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(<ReceiveRailListScreen />);
      });
      const { includeMint } = mockLoadItems.mock.calls[0][1] as {
        includeMint?: (mintUrl: string) => boolean;
      };
      expect(includeMint?.('https://mint.example')).toBe(activeUnit === 'sat');
      expect(includeMint?.('https://testnut.example')).toBe(activeUnit === 'tsat');
      mockActiveUnit = 'sat';
      act(() => renderer.unmount());
    }
  );
  it('lists the side of the account Receive shows when the saved one is no longer served', async () => {
    mockRail = 'paymentRequest';
    mockActiveUnit = 'tsat';
    mockSavedUnitRetired = true;
    mockLoadItems.mockClear();
    mockLoadItems.mockResolvedValue([]);
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<ReceiveRailListScreen />);
    });
    const { includeMint } = mockLoadItems.mock.calls[0][1] as {
      includeMint: (mintUrl: string) => boolean;
    };
    expect(includeMint('https://mint.example')).toBe(true);
    expect(includeMint('https://testnut.example')).toBe(false);
    mockActiveUnit = 'sat';
    mockSavedUnitRetired = false;
    act(() => renderer.unmount());
  });
  it.each([
    ['sat', 'real-offer'],
    ['tsat', 'testnut-offer'],
  ])('lists only the %s account side of the testnut split', async (activeUnit, shown) => {
    mockRail = 'bolt12';
    mockActiveUnit = activeUnit;
    const item = (key: string, mintUrl: string) => ({
      key,
      rail: 'bolt12',
      request: key,
      status: 'reusable',
      createdAt: 1,
      copyTarget: 'bolt12Offer',
      mintUrl,
    });
    mockLoadItems.mockResolvedValue([
      item('real-offer', 'https://mint.example'),
      item('testnut-offer', 'https://testnut.example'),
    ]);
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<ReceiveRailListScreen />);
    });
    const rows = renderer.root.findAll(
      (node) =>
        typeof node.props.testID === 'string' && node.props.testID.startsWith('receive-rail-item-')
    );
    expect([...new Set(rows.map((row) => row.props.testID))]).toEqual([
      `receive-rail-item-${shown}`,
    ]);
    mockActiveUnit = 'sat';
    act(() => renderer.unmount());
  });
  it('says a row was copied only once the clipboard took it, and says so when it did not', async () => {
    const { setStringAsync } = jest.requireMock<{ setStringAsync: jest.Mock }>('expo-clipboard');
    const popup = jest.requireMock<{ copyPopup: jest.Mock; staticPopup: jest.Mock }>(
      '@/shared/lib/popup'
    );
    popup.copyPopup.mockClear();
    popup.staticPopup.mockClear();
    mockRail = 'bolt12';
    mockLoadItems.mockResolvedValue([
      {
        key: 'offer',
        rail: 'bolt12',
        request: 'lno-offer',
        status: 'reusable',
        createdAt: 1,
        copyTarget: 'bolt12Offer',
      },
    ]);
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<ReceiveRailListScreen />);
    });
    // The press guard holds the returned promise until the copy is done.
    const press = () => {
      void renderer.root.findAllByProps({ testID: 'receive-rail-item-offer' })[0].props.onPress();
    };

    let write!: { resolve: () => void; reject: (error: Error) => void };
    setStringAsync.mockImplementationOnce(
      () =>
        new Promise<void>((resolve, reject) => {
          write = { resolve, reject };
        })
    );
    await act(async () => press());
    expect(setStringAsync).toHaveBeenLastCalledWith('lno-offer');
    expect(popup.copyPopup).not.toHaveBeenCalled();
    await act(async () => write.resolve());
    expect(popup.copyPopup).toHaveBeenCalledWith('bolt12Offer');

    popup.copyPopup.mockClear();
    setStringAsync.mockRejectedValueOnce(new Error('clipboard unavailable'));
    await act(async () => press());
    expect(popup.copyPopup).not.toHaveBeenCalled();
    expect(popup.staticPopup).toHaveBeenCalledWith('copy-failed');
    act(() => renderer.unmount());
  });
  describe('trust while the list is open', () => {
    const offer = {
      key: 'offer',
      rail: 'bolt12',
      request: 'lno-offer',
      status: 'reusable',
      createdAt: 1,
      copyTarget: 'bolt12Offer',
      mintUrl: 'https://mint.example',
    };
    const loadingShown = (renderer: TestRenderer.ReactTestRenderer) =>
      renderer.root.findAllByProps({ testID: 'receive-rail-list-loading' }).length > 0;

    beforeEach(() => {
      mockRail = 'bolt12';
      mockLoadItems.mockReset();
      mockLoadItems.mockResolvedValue([offer]);
      mockIsTrustedMint.mockReset();
      mockIsTrustedMint.mockResolvedValue(true);
    });

    it.each(['mint:trusted', 'mint:untrusted'])(
      'reloads the list on %s, showing the spinner until it is known',
      async (event) => {
        let renderer!: TestRenderer.ReactTestRenderer;
        await act(async () => {
          renderer = TestRenderer.create(<ReceiveRailListScreen />);
        });
        expect(mockLoadItems).toHaveBeenCalledTimes(1);

        let resolve!: (items: unknown[]) => void;
        mockLoadItems.mockReturnValueOnce(
          new Promise((done) => {
            resolve = done;
          })
        );
        await act(async () => mockEmit(event));
        expect(mockLoadItems).toHaveBeenCalledTimes(2);
        expect(loadingShown(renderer)).toBe(true);
        await act(async () => resolve([{ ...offer, status: 'inactive' }]));
        expect(loadingShown(renderer)).toBe(false);
        act(() => renderer.unmount());
        expect(mockTrustListeners.get(event)?.size ?? 0).toBe(0);
      }
    );

    it('reloads the list each time the screen is focused again', async () => {
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(<ReceiveRailListScreen />);
      });
      expect(mockLoadItems).toHaveBeenCalledTimes(1);
      await act(async () => mockRefocus());
      expect(mockLoadItems).toHaveBeenCalledTimes(2);
      act(() => renderer.unmount());
    });

    it('keeps the rows on screen while a refocus reloads them', async () => {
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(<ReceiveRailListScreen />);
      });
      expect(loadingShown(renderer)).toBe(false);
      // Refocus without letting the reload resolve: no spinner in between.
      act(() => mockRefocus());
      expect(mockLoadItems).toHaveBeenCalledTimes(2);
      expect(loadingShown(renderer)).toBe(false);
      await act(async () => undefined);
      expect(loadingShown(renderer)).toBe(false);
      act(() => renderer.unmount());
    });

    describe('a refocus reload in flight', () => {
      const popupMock = () =>
        jest.requireMock<{
          copyPopup: jest.Mock;
          paramPopup: jest.Mock;
          staticPopup: jest.Mock;
        }>('@/shared/lib/popup');
      const clipboard = () => jest.requireMock<{ setStringAsync: jest.Mock }>('expo-clipboard');
      const row = (renderer: TestRenderer.ReactTestRenderer) =>
        renderer.root.findAllByProps({ testID: 'receive-rail-item-offer' })[0];
      const mountThenRefocus = async () => {
        let renderer!: TestRenderer.ReactTestRenderer;
        await act(async () => {
          renderer = TestRenderer.create(<ReceiveRailListScreen />);
        });
        let settle!: { resolve: (items: unknown[]) => void; reject: (error: Error) => void };
        mockLoadItems.mockReturnValueOnce(
          new Promise((resolve, reject) => {
            settle = { resolve, reject };
          })
        );
        act(() => mockRefocus());
        return { renderer, settle };
      };

      beforeEach(() => {
        clipboard().setStringAsync.mockReset();
        popupMock().copyPopup.mockClear();
        popupMock().paramPopup.mockClear();
        popupMock().staticPopup.mockClear();
      });

      it('keeps the rows in place but disables them until it settles', async () => {
        const { renderer, settle } = await mountThenRefocus();
        expect(row(renderer).props.isDisabled).toBe(true);
        expect(row(renderer).props.accessibilityState).toMatchObject({ disabled: true });
        expect(row(renderer).props.onPress).toBeUndefined();
        expect(loadingShown(renderer)).toBe(false);
        await act(async () => settle.resolve([offer]));
        expect(row(renderer).props.isDisabled).toBe(false);
        expect(row(renderer).props.accessibilityState).toMatchObject({ disabled: false });
        act(() => renderer.unmount());
      });

      it('blocks a request that completed meanwhile by the normal rule', async () => {
        const { renderer, settle } = await mountThenRefocus();
        await act(async () => settle.resolve([{ ...offer, status: 'paid' }]));
        await act(async () => row(renderer).props.onPress());
        expect(clipboard().setStringAsync).not.toHaveBeenCalled();
        expect(popupMock().copyPopup).not.toHaveBeenCalled();
        expect(popupMock().paramPopup).toHaveBeenCalledWith(
          'action-unavailable',
          expect.objectContaining({ title: 'Already paid' })
        );
        act(() => renderer.unmount());
      });

      it('copies once when the reload returns the row copyable', async () => {
        const { renderer, settle } = await mountThenRefocus();
        await act(async () => settle.resolve([offer]));
        await act(async () => row(renderer).props.onPress());
        expect(clipboard().setStringAsync).toHaveBeenCalledTimes(1);
        expect(clipboard().setStringAsync).toHaveBeenCalledWith('lno-offer');
        act(() => renderer.unmount());
      });

      it('re-enables the rows as they were when the reload fails', async () => {
        const { renderer, settle } = await mountThenRefocus();
        await act(async () => settle.reject(new Error('db unavailable')));
        expect(row(renderer).props.isDisabled).toBe(false);
        await act(async () => row(renderer).props.onPress());
        expect(clipboard().setStringAsync).toHaveBeenCalledWith('lno-offer');
        act(() => renderer.unmount());
      });

      it('does nothing once the screen is left mid-reload', async () => {
        const { renderer, settle } = await mountThenRefocus();
        act(() => renderer.unmount());
        await act(async () => settle.resolve([offer]));
        expect(clipboard().setStringAsync).not.toHaveBeenCalled();
        expect(popupMock().copyPopup).not.toHaveBeenCalled();
        expect(popupMock().paramPopup).not.toHaveBeenCalled();
      });
    });

    it('ignores a second tap while a copy is still in progress', async () => {
      const clipboard = jest.requireMock<{ setStringAsync: jest.Mock }>('expo-clipboard');
      clipboard.setStringAsync.mockReset();
      let finish!: () => void;
      clipboard.setStringAsync.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          })
      );
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(<ReceiveRailListScreen />);
      });
      const press = () =>
        renderer.root.findAllByProps({ testID: 'receive-rail-item-offer' })[0].props.onPress();
      await act(async () => {
        void press();
        void press();
      });
      await act(async () => finish());
      expect(clipboard.setStringAsync).toHaveBeenCalledTimes(1);
      // The guard releases once the copy is done.
      await act(async () => press());
      expect(clipboard.setStringAsync).toHaveBeenCalledTimes(2);
      act(() => renderer.unmount());
    });

    it('does not copy an offer whose mint is no longer trusted when tapped', async () => {
      const { setStringAsync } = jest.requireMock<{ setStringAsync: jest.Mock }>('expo-clipboard');
      const popup = jest.requireMock<{ copyPopup: jest.Mock; paramPopup: jest.Mock }>(
        '@/shared/lib/popup'
      );
      setStringAsync.mockClear();
      popup.copyPopup.mockClear();
      popup.paramPopup.mockClear();
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(<ReceiveRailListScreen />);
      });
      const press = () =>
        renderer.root.findAllByProps({ testID: 'receive-rail-item-offer' })[0].props.onPress();

      mockIsTrustedMint.mockResolvedValueOnce(false);
      await act(async () => press());
      expect(mockIsTrustedMint).toHaveBeenLastCalledWith('https://mint.example');
      expect(setStringAsync).not.toHaveBeenCalled();
      expect(popup.copyPopup).not.toHaveBeenCalled();
      expect(popup.paramPopup).toHaveBeenCalledWith(
        'action-unavailable',
        expect.objectContaining({ title: expect.any(String) })
      );
      // The stale row is replaced by a fresh read.
      expect(mockLoadItems).toHaveBeenCalledTimes(2);

      mockIsTrustedMint.mockRejectedValueOnce(new Error('db unavailable'));
      await act(async () => press());
      expect(setStringAsync).not.toHaveBeenCalled();

      await act(async () => press());
      expect(setStringAsync).toHaveBeenCalledWith('lno-offer');
      act(() => renderer.unmount());
    });
  });
});
