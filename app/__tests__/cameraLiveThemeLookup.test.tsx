/**
 * @jest-environment node
 *
 * The live camera screen draws no themed colour of its own (the overlay and the
 * permission state read theirs), so it must not subscribe to the theme.
 */

/* eslint-disable import/first */

const mockLayout: { current: Record<string, unknown> | null } = { current: null };
const mockThemeColor = jest.fn((..._args: unknown[]) => 'white');

jest.mock('wallet/react', () => ({
  usePaymentFlowMachine: () => ({ scan: jest.fn(), reset: jest.fn() }),
}));
jest.mock('expo-router', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  return {
    useLocalSearchParams: () => ({}),
    usePathname: () => '',
    useFocusEffect: (effect: () => void | (() => void)) => {
      ReactActual.useEffect(() => effect() ?? undefined, [effect]);
    },
  };
});
jest.mock('@/shared/hooks/useGuardedRouter', () => ({ guardedRouter: { back: jest.fn() } }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (...args: unknown[]) => mockThemeColor(...args),
}));
jest.mock('@/shared/stores/profile/mintStore', () => ({
  useMintStore: (select: (state: { selectedMint?: string }) => unknown) => select({}),
}));
jest.mock('@/runtime/WalletProjection', () => ({
  useWalletContextWithOverride: () => ({ trustedMintUrls: [], mintBalances: {} }),
}));
jest.mock('@/features/camera/hooks/useHandleCameraPermission', () => ({
  useCameraPermissionGate: () => ({
    view: 'camera',
    requestPermission: jest.fn(),
    refresh: jest.fn(),
  }),
}));
jest.mock('@/features/camera/screens/CameraScreen/CameraPermissionState', () => ({
  CameraPermissionState: () => null,
}));
jest.mock('@/features/camera/screens/CameraScreen/CameraLayout', () => ({
  CameraLayout: ({ children, ...props }: { children: React.ReactNode }) => {
    mockLayout.current = props;
    return children;
  },
}));
jest.mock(
  '../features/camera/screens/CameraScreen/CameraActionButtons',
  () => ({ CameraActionButtons: () => null }),
  { virtual: true }
);
jest.mock('@/shared/lib/popup', () => ({ popup: jest.fn() }));
jest.mock('@/shared/lib/logger', () => ({
  Log: ({ children }: { children: React.ReactNode }) => children,
  log: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
  useLifecycleLogger: jest.fn(),
}));

import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import { CameraScreen } from '@/features/camera/screens/CameraScreen/CameraScreen';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let renderer: TestRenderer.ReactTestRenderer;

beforeEach(() => {
  jest.clearAllMocks();
  act(() => {
    renderer = TestRenderer.create(<CameraScreen />);
  });
});

afterEach(() => act(() => renderer.unmount()));

it('hands the layout its overlay state and handlers', () => {
  expect(mockLayout.current).toMatchObject({
    insets: { top: 0, bottom: 0, left: 0, right: 0 },
    progress: 0,
    loading: false,
    flashlightOn: null,
    handleScan: expect.any(Function),
    handleCameraReady: expect.any(Function),
  });
});

it('does not look up a theme colour it never draws', () => {
  expect(mockThemeColor).not.toHaveBeenCalled();
});
