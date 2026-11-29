/**
 * @jest-environment node
 *
 * Scan QR from the amount screen opens the camera before permission is known.
 * Until access is granted the camera must not bind, reset or scan into the
 * payment flow, so refusing access or backing out keeps the entered amount.
 */
const mockGate: { view: string } = { view: 'starting' };
const mockRefresh = jest.fn();
const mockMachine = { scan: jest.fn(), reset: jest.fn() };
const mockUseMachine = jest.fn((_config: unknown) => mockMachine);
const mockState: { current: Record<string, unknown> | null } = { current: null };

jest.mock('wallet/react', () => ({
  usePaymentFlowMachine: (config: unknown) => mockUseMachine(config),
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
jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: () => 'white' }));
jest.mock('@/shared/stores/profile/mintStore', () => ({
  useMintStore: (select: (state: { selectedMint?: string }) => unknown) => select({}),
}));
jest.mock('@/runtime/WalletProjection', () => ({
  useWalletContextWithOverride: () => ({ trustedMintUrls: [], mintBalances: {} }),
}));
jest.mock('@/features/camera/hooks/useHandleCameraPermission', () => ({
  useCameraPermissionGate: () => ({
    view: mockGate.view,
    requestPermission: jest.fn(),
    refresh: mockRefresh,
  }),
}));
jest.mock('@/features/camera/screens/CameraScreen/CameraPermissionState', () => ({
  CameraPermissionState: (props: Record<string, unknown>) => {
    mockState.current = props;
    return null;
  },
}));
jest.mock('@/features/camera/screens/CameraScreen/CameraLayout', () => ({
  CameraLayout: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock(
  '../features/camera/screens/CameraScreen/CameraActionButtons',
  () => ({ CameraActionButtons: () => null }),
  { virtual: true }
);
jest.mock('@/shared/lib/logger', () => ({
  Log: ({ children }: { children: React.ReactNode }) => children,
  log: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
  useLifecycleLogger: jest.fn(),
}));

/* eslint-disable import/first */
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import { CameraScreen } from '@/features/camera/screens/CameraScreen/CameraScreen';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  jest.clearAllMocks();
  mockState.current = null;
});

it.each(['starting', 'checking', 'required', 'unavailable'])(
  'leaves the payment flow alone while the camera is %s, and resets it once scanning is live',
  (view) => {
    mockGate.view = view;
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<CameraScreen />);
    });
    expect(mockState.current?.view).toBe(view);
    expect(mockUseMachine).not.toHaveBeenCalled();
    expect(mockMachine.reset).not.toHaveBeenCalled();
    expect(mockRefresh).toHaveBeenCalledTimes(1);

    mockGate.view = 'camera';
    act(() => tree.update(<CameraScreen />));
    expect(mockUseMachine).toHaveBeenCalled();
    expect(mockMachine.reset).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  }
);

it('backing out of a refused camera never touched the flow', () => {
  mockGate.view = 'required';
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<CameraScreen />);
  });
  act(() => tree.unmount());
  expect(mockUseMachine).not.toHaveBeenCalled();
  expect(mockMachine.reset).not.toHaveBeenCalled();
  expect(mockMachine.scan).not.toHaveBeenCalled();
});
