/**
 * @jest-environment node
 *
 * The widget's `sovran://camera?action=nfc-pay` opens the camera route only
 * to start an NFC scan: it must not prompt for the camera. A plain open asks.
 */
const mockParams: { current: Record<string, string> } = { current: {} };
const mockCamera = jest.fn((_props: { askOnOpen?: boolean }) => null);
const mockScan = jest.fn(async (): Promise<unknown> => undefined);
const mockMachine: { current: { scan: typeof mockScan } } = { current: { scan: mockScan } };
const mockStaticPopup = jest.fn();
const mockLogError = jest.fn();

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
jest.mock('wallet/react', () => ({ useColadaContext: () => ({ machine: mockMachine.current }) }));
// The real reader and session, so a hold left behind or a tag request made
// after the screen closed shows; only the native NFC manager is faked.
jest.mock('react-native-nfc-manager', () => ({
  __esModule: true,
  default: {
    start: jest.fn(async () => undefined),
    isSupported: jest.fn(async () => true),
    isEnabled: jest.fn(async () => true),
    cancelTechnologyRequest: jest.fn(async () => undefined),
    requestTechnology: jest.fn(async () => 'IsoDep'),
  },
  NfcTech: { IsoDep: 'IsoDep' },
  NfcAdapter: { FLAG_READER_NFC_A: 1, FLAG_READER_NFC_B: 2 },
  NfcError: { UserCancel: class UserCancel extends Error {} },
}));
jest.mock('@/shared/lib/nfc', () => ({
  ...jest.requireActual('@/shared/lib/nfc/reader'),
  ...jest.requireActual('@/shared/lib/nfc/session'),
}));
jest.mock('@/shared/lib/popup', () => ({
  staticPopup: (...args: unknown[]) => mockStaticPopup(...args),
}));
jest.mock('@/shared/lib/logger', () => ({
  Log: ({ children }: { children: React.ReactNode }) => children,
  log: { info: jest.fn(), error: (...args: unknown[]) => mockLogError(...args) },
  nfcLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  useLifecycleLogger: jest.fn(),
}));

/* eslint-disable import/first */
import React from 'react';
import NfcManager from 'react-native-nfc-manager';
import TestRenderer, { act } from 'react-test-renderer';

import { StandaloneCameraScreen } from '@/features/camera/screens/StandaloneCameraScreen';
import { isUserCancelError } from '@/shared/lib/nfc/errors';
import { holdNfcReader, nfcReader, nfcTagRead } from '@/shared/lib/nfc/reader';
import { acquireSession } from '@/shared/lib/nfc/session';

const native = jest.mocked(NfcManager);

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

function mount(params: Record<string, string>) {
  mockParams.current = params;
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<StandaloneCameraScreen />);
  });
  return tree;
}

/** A scan still waiting for a tag. */
const waitingScan = () => new Promise<unknown>(() => {});

beforeEach(() => {
  jest.clearAllMocks();
  mockMachine.current = { scan: mockScan };
  holdNfcReader('explicit')();
});

it('starts the NFC scan without asking for the camera', () => {
  expect(open({ action: 'nfc-pay' })).toEqual({ askOnOpen: false });
  expect(mockScan).toHaveBeenCalledWith(undefined, { source: 'nfc' });
});

it('a plain camera open asks for the camera', () => {
  expect(open({})).toEqual({ askOnOpen: true });
});

describe('leaving the screen during the NFC scan', () => {
  it('lets go of the reader and stops waiting for a tag', () => {
    mockScan.mockImplementationOnce(waitingScan);
    const tree = mount({ action: 'nfc-pay' });
    expect(nfcReader().holder).toBe('explicit');
    expect(native.cancelTechnologyRequest).not.toHaveBeenCalled();

    act(() => tree.unmount());

    expect(nfcReader().holder).toBe('idle');
    expect(native.cancelTechnologyRequest).toHaveBeenCalledTimes(1);
  });

  it('leaves the tag session alone once the tag is read: the payment needs it to write back', () => {
    mockScan.mockImplementationOnce(waitingScan);
    const tree = mount({ action: 'nfc-pay' });
    nfcTagRead();

    act(() => tree.unmount());

    expect(nfcReader().holder).toBe('idle');
    expect(native.cancelTechnologyRequest).not.toHaveBeenCalled();
  });

  it('does not cancel a wait that another flow has taken the reader for', () => {
    mockScan.mockImplementationOnce(waitingScan);
    const tree = mount({ action: 'nfc-pay' });
    holdNfcReader('ambient');

    act(() => tree.unmount());

    expect(nfcReader().holder).toBe('ambient');
    expect(native.cancelTechnologyRequest).not.toHaveBeenCalled();
  });

  // Tap to pay is 'explicit' too: the kind of hold cannot say whose wait it is.
  it('does not cancel the wait of a newer explicit flow, such as Tap to pay', () => {
    mockScan.mockImplementationOnce(waitingScan);
    const tree = mount({ action: 'nfc-pay' });
    const releaseTapToPay = holdNfcReader('explicit');

    act(() => tree.unmount());

    expect(native.cancelTechnologyRequest).not.toHaveBeenCalled();
    expect(nfcReader().holder).toBe('explicit');
    releaseTapToPay();
  });

  // The session asks the system whether NFC is there and on before it asks
  // for a tag. Closed in that time, there is no tag request to cancel yet.
  it('never asks for a tag when it closes while the NFC checks are still running', async () => {
    let answerSupported!: (supported: boolean) => void;
    native.isSupported.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (answerSupported = resolve))
    );
    let scanned!: Promise<unknown>;
    // As the NFC scan source ends a read: a cancelled wait is a quiet stop.
    mockScan.mockImplementationOnce(
      () =>
        (scanned = acquireSession().catch((error: unknown) => {
          if (!isUserCancelError(error)) throw error;
        }))
    );
    const tree = mount({ action: 'nfc-pay' });

    act(() => tree.unmount());
    answerSupported(true);
    await act(async () => {
      await scanned;
    });

    expect(native.requestTechnology).not.toHaveBeenCalled();
    expect(mockStaticPopup).not.toHaveBeenCalled();
    expect(nfcReader().holder).toBe('idle');
  });

  it('cancels nothing when the scan had already ended', async () => {
    const tree = mount({ action: 'nfc-pay' });
    await act(async () => {});
    expect(nfcReader().holder).toBe('idle');

    act(() => tree.unmount());

    expect(native.cancelTechnologyRequest).not.toHaveBeenCalled();
  });
});

it('keeps one scan running when the payment machine is rebuilt under the screen', () => {
  mockScan.mockImplementation(waitingScan);
  const tree = mount({ action: 'nfc-pay' });

  mockMachine.current = { scan: mockScan };
  act(() => tree.update(<StandaloneCameraScreen />));

  expect(mockScan).toHaveBeenCalledTimes(1);
  expect(nfcReader().holder).toBe('explicit');
  expect(native.cancelTechnologyRequest).not.toHaveBeenCalled();
  act(() => tree.unmount());
  mockScan.mockImplementation(async () => undefined);
});

it('a scan that throws is logged, told to the person, and lets go of the reader', async () => {
  const failure = new Error('scan blew up');
  mockScan.mockImplementationOnce(async () => {
    throw failure;
  });
  const tree = mount({ action: 'nfc-pay' });
  await act(async () => {});

  expect(mockLogError).toHaveBeenCalledWith('camera.nfc.auto_start_failed', { error: failure });
  expect(mockStaticPopup).toHaveBeenCalledWith('general-error', {
    failure: { service: 'app', error: failure },
  });
  expect(nfcReader().holder).toBe('idle');
  act(() => tree.unmount());
});
