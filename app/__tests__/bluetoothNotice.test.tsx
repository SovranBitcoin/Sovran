import { act, create } from 'react-test-renderer';
import { Platform } from 'react-native';
import { BluetoothNotice } from '@/features/bitchat/components/BluetoothNotice';
import type { UseBluetoothStateResult } from '@/features/bitchat/hooks/useBluetoothState';

jest.mock('@/shared/ui/primitives/Button', () => ({ Button: 'Button' }));
jest.mock('@/shared/ui/composed/EmptyState', () => ({
  EmptyState: ({ action }: { action?: unknown }) => action ?? null,
}));
jest.mock('@/shared/ui/composed/Notice', () => ({ Notice: 'Notice' }));

beforeAll(() => Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }));

const originalOS = Platform.OS;
afterEach(() => Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true }));

function bluetoothState(granted: boolean): UseBluetoothStateResult {
  return {
    status: 'unauthorized',
    requestPermissions: jest.fn(async () => granted),
    enableBluetooth: jest.fn(async () => false),
    openSettings: jest.fn(async () => {}),
  } as unknown as UseBluetoothStateResult;
}

async function pressAction(bluetooth: UseBluetoothStateResult) {
  let renderer!: ReturnType<typeof create>;
  await act(async () => {
    renderer = create(<BluetoothNotice bluetooth={bluetooth} />);
  });
  const button = renderer.root.findByType('Button' as never);
  await act(async () => button.props.onPress());
  return button.props as { text: string };
}

it('sends an iOS person who denied Bluetooth to Settings, the only place to allow it', async () => {
  Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
  const bluetooth = bluetoothState(true);
  const button = await pressAction(bluetooth);
  expect(button.text).toBe('Open Settings');
  expect(bluetooth.openSettings).toHaveBeenCalledTimes(1);
});

it('asks for the Android permission and opens Settings only when it is refused', async () => {
  Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
  const granted = bluetoothState(true);
  expect((await pressAction(granted)).text).toBe('Allow Bluetooth');
  expect(granted.requestPermissions).toHaveBeenCalledTimes(1);
  expect(granted.openSettings).not.toHaveBeenCalled();

  const refused = bluetoothState(false);
  await pressAction(refused);
  expect(refused.openSettings).toHaveBeenCalledTimes(1);
});
