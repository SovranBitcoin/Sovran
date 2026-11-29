/**
 * @jest-environment jsdom
 *
 * Scan QR from Wallet or Send opens the camera at once, but a new scan only
 * replaces the payment in progress once the camera can be used: refusing
 * access and going back keeps the drafted amount and the send lock. The real
 * screens, camera gate and runtime stores run.
 */
const mockNavigate = jest.fn();
const mockRoute: { params: Record<string, string> } = { params: {} };
const mockPermission: { current: { granted: boolean; canAskAgain: boolean } } = {
  current: { granted: false, canAskAgain: false },
};
const mockMachine = { scan: jest.fn(), reset: jest.fn() };
const mockHome: { scan: (() => void) | null } = { scan: null };
// Hoisted: the mocks below read these while the screens are being imported.
function mockNothing() {
  return null;
}
function mockChildren({ children }: { children?: React.ReactNode }) {
  return children ?? null;
}

// The platform.
jest.mock('expo-camera', () => ({
  useCameraPermissions: () => [
    mockPermission.current,
    async () => mockPermission.current,
    async () => mockPermission.current,
  ],
}));
jest.mock('expo-router', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  return {
    useLocalSearchParams: () => mockRoute.params,
    usePathname: () => '/camera',
    useFocusEffect: (effect: () => void | (() => void)) => {
      ReactActual.useEffect(() => effect() ?? undefined, [effect]);
    },
  };
});
jest.mock('expo-router/react-navigation', () => ({ useHeaderHeight: () => 0 }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: mockChildren },
  Easing: { inOut: (fn: unknown) => fn, cubic: () => 0 },
  Extrapolation: { CLAMP: 'clamp' },
  interpolate: () => 0,
  useAnimatedStyle: () => ({}),
  useSharedValue: (value: number) => ({ value }),
  withTiming: (value: number) => value,
}));
jest.mock('@/shared/hooks/useGuardedRouter', () => ({
  guardedRouter: { navigate: (href: unknown) => mockNavigate(href), back: jest.fn() },
}));
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (tokens: string | string[]) =>
    // eslint-disable-next-line no-restricted-syntax -- fixture colours must parse as hex
    Array.isArray(tokens) ? tokens.map(() => '#000000') : '#000000',
}));
jest.mock('@/shared/lib/logger', () => {
  const logger = { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() };
  return {
    Log: ({ children }: { children: React.ReactNode }) => children,
    log: logger,
    storeLog: logger,
    paymentLog: logger,
    walletLog: logger,
    nostrLog: logger,
    redactError: (error: unknown) => error,
    useLifecycleLogger: jest.fn(),
  };
});
jest.mock('@/shared/lib/popup', () => ({ paramPopup: jest.fn() }));
jest.mock('wallet/react', () => ({ usePaymentFlowMachine: () => mockMachine }));
jest.mock('wallet', () => ({ toRealUnit: (unit: string) => unit }));
jest.mock('@/runtime/WalletProjection', () => ({
  useWalletContext: () => ({}),
  useWalletContextWithOverride: () => ({}),
}));
jest.mock('@/shared/lib/nostr/nutzapProfileDiscovery', () => ({
  clearNutzapProfileCache: jest.fn(),
}));

// The camera's own view.
jest.mock('@/shared/stores/profile/mintStore', () => ({ useMintStore: () => undefined }));
jest.mock('@/features/camera/screens/CameraScreen/CameraPermissionState', () => ({
  CameraPermissionState: mockNothing,
}));
jest.mock('@/features/camera/screens/CameraScreen/CameraLayout', () => ({
  CameraLayout: mockNothing,
}));
// Platform files only (.ios / .android), so Jest resolves no module here.
jest.mock(
  '../features/camera/screens/CameraScreen/CameraActionButtons',
  () => ({ CameraActionButtons: () => null }),
  { virtual: true }
);

// What Wallet and Send draw around their Scan QR button.
jest.mock('@/features/wallet/home/HomeLayouts', () => ({
  HomeTop: ({ actions }: { actions: { scan: { onPress: () => void } } }) => {
    mockHome.scan = actions.scan.onPress;
    return null;
  },
}));
jest.mock('@/shared/blocks/PullToAiRefreshControl', () => ({
  usePullToAiRefreshControl: () => ({ refreshControl: null }),
}));
jest.mock('@/features/transactions', () => ({
  useHistoryWithMelts: () => ({ history: [], refresh: jest.fn() }),
  ReceivedThisMonth: mockNothing,
  SpentThisMonth: mockNothing,
  Transactions: mockNothing,
}));
jest.mock('@/features/transactions/components/TransactionsFilterContext', () => ({
  transactionsRouteParams: jest.fn(),
}));
jest.mock('@/shared/lib/theme/backgroundBlur', () => ({ useBackgroundConfig: jest.fn() }));
jest.mock('@/features/wallet/components/Account', () => ({ Account: mockNothing }));
jest.mock('@/features/payments/components/MessageEcashToReview', () => ({
  MessageEcashToReview: mockNothing,
}));
jest.mock('@/features/wallet/components/BitcoinNearYou', () => ({ BitcoinNearYou: mockNothing }));
jest.mock('@/shared/ui/composed/BootEntrance', () => ({ BootEntrance: mockChildren }));
jest.mock('@/shared/ui/composed/LayoutDebugWrapper', () => ({ LayoutDebugWrapper: mockChildren }));
jest.mock('@/shared/ui/composed/LayoutShiftProbe', () => ({ LayoutShiftProbe: mockChildren }));
jest.mock('@/shared/ui/composed/BackgroundView', () => ({
  ScrollableGradientOverlay: mockNothing,
}));
jest.mock('@/shared/styles/appStyle', () => ({
  useAppStyle: () => ({ space: { group: 0, gutter: 0 } }),
}));
jest.mock('@/shared/stores/runtime/swapStatusStore', () => ({ useSwapStatusStore: () => false }));
jest.mock('@/features/wallet/hooks/useAmbientNfcArm', () => ({ useAmbientNfcArm: jest.fn() }));
jest.mock('@/features/wallet/hooks/useWalletTabFocusPublisher', () => ({
  useWalletTabFocusPublisher: jest.fn(),
}));
jest.mock('@/features/wallet/hooks/useActiveUnit', () => ({
  useActiveUnit: () => ({ unit: 'sat' }),
}));
jest.mock('@/shared/lib/popup/E2EActionMenuProbe', () => ({ E2EHerouiMenuProbe: mockNothing }));
jest.mock('@/shared/lib/popup/E2EToastProbe', () => ({ E2EToastProbe: mockNothing }));
jest.mock('@/features/wallet/components/E2EReadyProofProbe', () => ({
  E2EReadyProofProbe: mockNothing,
}));
jest.mock('@/features/wallet/components/WalletSelectedMintProbe', () => ({
  WalletSelectedMintProbe: mockNothing,
}));
jest.mock('@/features/wallet/components/WalletWallpaperProbe', () => ({
  WalletWallpaperProbe: mockNothing,
}));
jest.mock('@/shared/config/features', () => ({
  hasFeature: () => false,
  shipsSendMethod: () => true,
}));
jest.mock('@/shared/config/featureDetectors', () => ({ buildDetectors: () => ({}) }));
jest.mock('@/features/nearPay/hooks/useFreshNearbyPeers', () => ({
  useFreshNearbyPeers: () => [],
}));
jest.mock('@/features/nearPay/hooks/useStartNearbySend', () => ({
  useStartNearbySend: () => jest.fn(),
}));
jest.mock('@/features/nearPay/hooks/useRememberPeers', () => ({ useRememberPeers: jest.fn() }));
jest.mock('@/features/nearPay/components/NearbyPeerRow', () => ({ NearbyPeerRow: mockNothing }));
jest.mock('@/features/nearPay/lib/peerProfile', () => ({ peerNostrPubkey: () => null }));
jest.mock('@/features/search/hooks/useOverlaidContactSearch', () => ({
  useOverlaidContactSearch: () => ({ contactRows: [], loading: false }),
}));
jest.mock('@/features/send/hooks/useQuickPayPeople', () => ({ useQuickPayPeople: () => [] }));
jest.mock('@/features/send/lib/startContactSend', () => ({ startContactSend: jest.fn() }));
jest.mock('@/features/send/components/DetectedActionRow', () => ({
  DetectedActionRow: mockNothing,
}));
jest.mock('@/shared/lib/nfc', () => ({ useNfcSupported: () => false }));
jest.mock('@/shared/ui/composed/ListRow', () => ({ ListRow: mockNothing }));
jest.mock('@/shared/ui/composed/ContactRow', () => ({ ContactRow: mockNothing }));
jest.mock('@/shared/ui/composed/CircleActionButton', () => ({ CircleActionButton: mockNothing }));
jest.mock('@/shared/ui/composed/ScreenScrollView', () => ({ ScreenScrollView: mockChildren }));
jest.mock('@/shared/ui/composed/Screen', () => ({
  Screen: mockChildren,
  useScreenOptions: jest.fn(),
}));
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: mockNothing }));
jest.mock('@/shared/ui/primitives/View/View', () => ({ View: mockChildren }));
jest.mock('@/shared/ui/primitives/View/VStack', () => ({ VStack: mockChildren }));
jest.mock('assets/icons', () => ({ __esModule: true, default: mockNothing }));

/* eslint-disable import/first */
import React from 'react';
import { AppState } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';

import { rewriteSystemPath } from '@/app/+native-intent';
import { CameraScreen } from '@/features/camera/screens/CameraScreen/CameraScreen';
import { SendScreen } from '@/features/send/screens/SendScreen';
import { WalletScreen } from '@/features/wallet/screens/WalletScreen';
import { useAmountDraftStore } from '@/shared/stores/runtime/amountDraftStore';
import { useSendLockStore } from '@/shared/stores/runtime/sendLockStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DRAFT = { rawInput: '42', inputMode: 'unit', scope: 'sendEcash', unit: 'sat' } as const;
const LOCK = {
  lockKey: `02${'ab'.repeat(32)}`,
  recipientPubkey: 'a'.repeat(64),
  durationId: '7d',
  confirmed: true,
} as const;
const draft = () => useAmountDraftStore.getState().pending;
const lock = () => useSendLockStore.getState().draft;

async function mount(element: React.ReactElement) {
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(element);
  });
  return tree;
}
const screens = {
  Wallet: {
    element: <WalletScreen />,
    tap: (_tree: TestRenderer.ReactTestRenderer): void => mockHome.scan!(),
  },
  Send: {
    element: <SendScreen unit="sat" />,
    tap: (tree: TestRenderer.ReactTestRenderer): void =>
      tree.root.findByProps({ testID: 'send-method-qr' }).props.onPress(),
  },
};

/** Tap Scan QR on `from`, then open the camera on the route it asked for. */
async function scanFrom(from: keyof typeof screens) {
  const source = await mount(screens[from].element);
  act(() => screens[from].tap(source));
  // The transition starts in the tap.
  expect(mockNavigate).toHaveBeenCalledTimes(1);
  const href = mockNavigate.mock.calls[0][0];
  expect(href.pathname).toBe('/camera');
  mockRoute.params = href.params;
  const camera = await mount(<CameraScreen />);
  return {
    camera,
    close: () => act(() => (camera.unmount(), source.unmount())),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  // react-native-web's AppState hands back no subscription here.
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
  mockHome.scan = null;
  mockRoute.params = {};
  useAmountDraftStore.getState().stash(DRAFT);
  useSendLockStore.getState().set(LOCK);
});

describe.each(['Wallet', 'Send'] as const)('Scan QR from %s', (from) => {
  it('keeps the drafted amount and send lock when camera access is refused', async () => {
    mockPermission.current = { granted: false, canAskAgain: false };
    const { close } = await scanFrom(from);
    close();
    expect(draft()).toMatchObject(DRAFT);
    expect(lock()).toMatchObject(LOCK);
    expect(mockMachine.reset).not.toHaveBeenCalled();
  });

  it('clears them once the camera is usable', async () => {
    mockPermission.current = { granted: true, canAskAgain: true };
    const { close } = await scanFrom(from);
    expect(draft()).toBeNull();
    expect(lock()).toBeNull();
    expect(mockMachine.reset).toHaveBeenCalledTimes(1);
    close();
  });

  it('clears them when access is granted after the camera opened', async () => {
    mockPermission.current = { granted: false, canAskAgain: false };
    const { camera, close } = await scanFrom(from);
    expect(draft()).not.toBeNull();
    mockPermission.current = { granted: true, canAskAgain: true };
    await act(async () => camera.update(<CameraScreen />));
    expect(draft()).toBeNull();
    expect(lock()).toBeNull();
    close();
  });

  it('clears once per open: what a scan then sets up is left alone', async () => {
    mockPermission.current = { granted: true, canAskAgain: true };
    const { camera, close } = await scanFrom(from);
    useSendLockStore.getState().set(LOCK);
    await act(async () => camera.update(<CameraScreen />));
    expect(lock()).toMatchObject(LOCK);
    close();
  });
});

it.each(['wallet.scan_qr', 'send.scan_qr', '1', 'true', '', 'undefined'])(
  'a camera link with root=%j, even just after a scan from Wallet, clears nothing',
  async (root) => {
    mockPermission.current = { granted: true, canAskAgain: true };
    const { close } = await scanFrom('Wallet');
    close();
    useAmountDraftStore.getState().stash(DRAFT);
    useSendLockStore.getState().set(LOCK);
    const link = new URL(rewriteSystemPath(`sovran://camera?unit=sat&root=${root}`));
    mockRoute.params = Object.fromEntries(link.searchParams);
    const camera = await mount(<CameraScreen />);
    expect(mockMachine.reset).toHaveBeenCalledTimes(2);
    expect(draft()).toMatchObject(DRAFT);
    expect(lock()).toMatchObject(LOCK);
    act(() => camera.unmount());
  }
);

it('a camera link after a refused scan from Wallet clears nothing', async () => {
  mockPermission.current = { granted: false, canAskAgain: false };
  const { close } = await scanFrom('Wallet');
  close();
  mockPermission.current = { granted: true, canAskAgain: true };
  mockRoute.params = { root: 'wallet.scan_qr' };
  const camera = await mount(<CameraScreen />);
  expect(draft()).toMatchObject(DRAFT);
  expect(lock()).toMatchObject(LOCK);
  act(() => camera.unmount());
});

it('a camera opened mid-flow, as from the amount screen, keeps the payment context', async () => {
  mockPermission.current = { granted: true, canAskAgain: true };
  mockRoute.params = { unit: 'sat' };
  const camera = await mount(<CameraScreen />);
  expect(draft()).toMatchObject(DRAFT);
  expect(lock()).toMatchObject(LOCK);
  act(() => camera.unmount());
});
