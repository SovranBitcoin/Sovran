/**
 * @jest-environment node
 *
 * The widget's `sovran://camera?action=nfc-pay` opens the camera route only
 * to start an NFC scan: it must not prompt for the camera. A plain open asks.
 */
const mockParams: { current: Record<string, string> } = { current: {} };
const mockCamera = jest.fn((_props: { askOnOpen?: boolean }) => null);
const mockScan = jest.fn(async () => undefined);

jest.mock('expo-router', () => ({ Stack: { Screen: () => null } }));
jest.mock('@/shared/hooks/useGuardedRouter', () => ({ guardedRouter: { back: jest.fn() } }));
jest.mock('@/shared/lib/nav/useRouteParams', () => ({ useRouteParams: () => mockParams.current }));
jest.mock('@/features/camera', () => ({
  CameraScreen: (props: { askOnOpen?: boolean }) => mockCamera(props),
}));
jest.mock('@/features/camera/screens/CameraScreen/CameraScreen', () => ({
  cameraRouteParamsSchema: jest.requireActual('zod').z.object({}),
}));
jest.mock('@/shared/ui/composed/ScreenHeaderAction', () => ({ ScreenHeaderAction: () => null }));
jest.mock('@/navigation/headerItems', () => ({
  withGlassHeaderItems: (options: unknown) => options,
}));
jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: () => 'white' }));
jest.mock('wallet/react', () => ({ useColadaContext: () => ({ machine: { scan: mockScan } }) }));
jest.mock('@/shared/lib/nfc', () => ({ holdNfcReader: () => () => {} }));
jest.mock('@/shared/lib/logger', () => ({
  Log: ({ children }: { children: React.ReactNode }) => children,
  log: { info: jest.fn() },
  useLifecycleLogger: jest.fn(),
}));

/* eslint-disable import/first */
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import { StandaloneCameraScreen } from '@/features/camera/screens/StandaloneCameraScreen';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function open(params: Record<string, string>) {
  mockParams.current = params;
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<StandaloneCameraScreen />);
  });
  act(() => tree.unmount());
  return mockCamera.mock.calls.at(-1)![0];
}

beforeEach(() => jest.clearAllMocks());

it('starts the NFC scan without asking for the camera', () => {
  expect(open({ action: 'nfc-pay' })).toEqual({ askOnOpen: false });
  expect(mockScan).toHaveBeenCalledWith(undefined, { source: 'nfc' });
});

it('a plain camera open asks for the camera', () => {
  expect(open({})).toEqual({ askOnOpen: true });
});
