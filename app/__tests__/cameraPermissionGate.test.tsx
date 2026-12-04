/**
 * @jest-environment node
 *
 * Callers open the camera without awaiting permission; the camera screen
 * shows black while the permission loads and while its one automatic ask is
 * open, and "permission required" only once that ask has been refused.
 */
const mockPermission: { current: { granted: boolean; canAskAgain: boolean } | null } = {
  current: null,
};
const mockRequest = jest.fn();
/** Reading the permission again stores what the system now says. */
const mockGet = jest.fn(async () => mockPermission.current);
jest.mock('expo-camera', () => ({
  useCameraPermissions: () => [mockPermission.current, mockRequest, mockGet],
}));
jest.mock('@/shared/lib/popup', () => ({ paramPopup: jest.fn() }));
jest.mock('@/shared/lib/logger', () => ({
  log: { info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

/* eslint-disable import/first */
import TestRenderer, { act } from 'react-test-renderer';
import { AppState, type AppStateStatus } from 'react-native';

import {
  CAMERA_CHECKING_AFTER_MS,
  cameraPermissionView,
  useCameraPermissionGate,
} from '@/features/camera/hooks/useHandleCameraPermission';
import { log } from '@/shared/lib/logger';
import { paramPopup } from '@/shared/lib/popup';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let gate: ReturnType<typeof useCameraPermissionGate>;
let askOnOpen = true;
function Probe() {
  gate = useCameraPermissionGate({ askOnOpen });
  return null;
}

function mount() {
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<Probe />);
  });
  return tree;
}

let appStateListeners: ((state: AppStateStatus) => void)[] = [];
beforeEach(() => {
  askOnOpen = true;
  mockPermission.current = null;
  mockRequest.mockReset();
  mockGet.mockReset().mockImplementation(async () => mockPermission.current);
  jest.mocked(paramPopup).mockReset();
  jest.mocked(log.warn).mockReset();
  appStateListeners = [];
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
    appStateListeners.push(listener as (state: AppStateStatus) => void);
    const subscription: ReturnType<typeof AppState.addEventListener> = { remove: jest.fn() };
    return subscription;
  });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('cameraPermissionView', () => {
  it('never shows "required" before the permission is known', () => {
    expect(cameraPermissionView(null, false)).toBe('starting');
    expect(cameraPermissionView(null, true)).toBe('starting');
  });

  it('shows black, not "required", until the automatic ask settles', () => {
    expect(cameraPermissionView({ granted: false }, false)).toBe('starting');
    expect(cameraPermissionView({ granted: false }, true)).toBe('required');
  });

  it('shows the camera once granted', () => {
    expect(cameraPermissionView({ granted: true }, false)).toBe('camera');
  });
});

describe('useCameraPermissionGate', () => {
  it('asks once on open and shows "required" only after a refusal', async () => {
    let refuse!: (value: { granted: boolean }) => void;
    mockRequest.mockReturnValue(new Promise((done) => (refuse = done)));
    const tree = mount();
    expect(gate.view).toBe('starting');

    mockPermission.current = { granted: false, canAskAgain: true };
    act(() => tree.update(<Probe />));
    expect(mockRequest).toHaveBeenCalledTimes(1);
    expect(gate.view).toBe('starting');

    await act(async () => refuse({ granted: false }));
    expect(gate.view).toBe('required');
    expect(paramPopup).toHaveBeenCalledWith('camera-permission', 'denied');

    act(() => tree.update(<Probe />));
    expect(mockRequest).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });

  it('does not ask when already granted', () => {
    mockPermission.current = { granted: true, canAskAgain: true };
    const tree = mount();
    expect(gate.view).toBe('camera');
    expect(mockRequest).not.toHaveBeenCalled();
    act(() => tree.unmount());
  });

  it('shows the blocked popup and "required" when the system will not ask again', async () => {
    mockPermission.current = { granted: false, canAskAgain: false };
    const tree = mount();
    await act(async () => Promise.resolve());
    expect(mockRequest).not.toHaveBeenCalled();
    expect(paramPopup).toHaveBeenCalledWith('camera-permission', 'blocked');
    expect(gate.view).toBe('required');
    act(() => tree.unmount());
  });
});

describe('a permission request that itself fails', () => {
  it('on open: says access was not given and settles on "required"', async () => {
    mockRequest.mockRejectedValue(new Error('permission module unavailable'));
    mockPermission.current = { granted: false, canAskAgain: true };
    const tree = mount();
    await act(async () => Promise.resolve());

    expect(mockRequest).toHaveBeenCalledTimes(1);
    expect(paramPopup).toHaveBeenCalledWith('camera-permission', 'denied');
    expect(log.warn).toHaveBeenCalledWith('camera.permission.request_failed', {
      error: 'permission module unavailable',
    });
    expect(gate.view).toBe('required');
    act(() => tree.unmount());
  });

  it('on a retry: says so again instead of doing nothing', async () => {
    askOnOpen = false;
    mockRequest.mockRejectedValue(new Error('permission module unavailable'));
    mockPermission.current = { granted: false, canAskAgain: true };
    const tree = mount();

    await act(async () => gate.requestPermission());

    expect(paramPopup).toHaveBeenCalledWith('camera-permission', 'denied');
    expect(gate.view).toBe('required');
    act(() => tree.unmount());
  });
});

describe('a permission that changes or cannot be read', () => {
  it('reads again on return to the foreground, so access granted in Settings opens the camera', async () => {
    mockPermission.current = { granted: false, canAskAgain: false };
    const tree = mount();
    await act(async () => Promise.resolve());
    expect(gate.view).toBe('required');

    mockPermission.current = { granted: true, canAskAgain: true };
    await act(async () => appStateListeners.forEach((listener) => listener('active')));
    expect(mockGet).toHaveBeenCalled();
    act(() => tree.update(<Probe />));
    expect(gate.view).toBe('camera');
    act(() => tree.unmount());
  });

  it('access revoked while open shows "required" again, never the camera', async () => {
    mockPermission.current = { granted: true, canAskAgain: true };
    mockRequest.mockResolvedValue({ granted: false });
    const tree = mount();
    expect(gate.view).toBe('camera');
    mockPermission.current = { granted: false, canAskAgain: true };
    await act(async () => tree.update(<Probe />));
    expect(gate.view).toBe('required');
    act(() => tree.unmount());
  });

  it('says it is checking once a read is slow, and offers a way on when the read fails', async () => {
    jest.useFakeTimers();
    let failRead!: (error: Error) => void;
    mockGet.mockImplementation(() => new Promise((_, reject) => (failRead = reject)));
    const tree = mount();
    expect(gate.view).toBe('starting');
    await act(async () => jest.advanceTimersByTime(CAMERA_CHECKING_AFTER_MS));
    expect(gate.view).toBe('checking');
    await act(async () => failRead(new Error('permission module unavailable')));
    expect(gate.view).toBe('unavailable');
    act(() => tree.unmount());
  });

  it('an NFC-only open never asks for the camera', async () => {
    askOnOpen = false;
    mockPermission.current = { granted: false, canAskAgain: true };
    const tree = mount();
    await act(async () => Promise.resolve());
    expect(mockRequest).not.toHaveBeenCalled();
    expect(paramPopup).not.toHaveBeenCalled();
    expect(gate.view).toBe('required');
    act(() => tree.unmount());
  });
});
