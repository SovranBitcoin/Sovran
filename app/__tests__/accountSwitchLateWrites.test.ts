/**
 * @jest-environment node
 *
 * Work started under one account that finishes after a switch to another must
 * not be saved into the account that is active by then: a location fix that
 * lands late and a receive-mint change on the NPC server.
 */
import * as Location from 'expo-location';

import { registerActiveAccount } from '@/shared/lib/account/accountRegistry';
import { captureAndStoreLocation } from '@/shared/hooks/useTransactionLocation';
import { useSettingsStore } from '@/shared/stores/global/settingsStore';
import { useNpcMintStore } from '@/shared/stores/profile/npcMintStore';
import { setTransactionAnnotation } from '@/shared/stores/profile/transactionAnnotationStore';
import { useTransactionLocationStore } from '@/shared/stores/profile/transactionLocationStore';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('expo-location', () => ({
  Accuracy: { Balanced: 3 },
  requestForegroundPermissionsAsync: jest.fn(async () => ({ status: 'granted' })),
  getCurrentPositionAsync: jest.fn(),
}));
jest.mock('@/shared/stores/profile/transactionAnnotationStore', () => ({
  setTransactionAnnotation: jest.fn(),
}));
const mockSetMintUrl = jest.fn();
jest.mock('@/shared/lib/cashu/npc', () => ({
  createNpcClient: () => ({ settings: { setMintUrl: mockSetMintUrl } }),
}));

let account: string | undefined;
const at = (latitude: number, longitude: number): Location.LocationObject => ({
  timestamp: 0,
  coords: {
    latitude,
    longitude,
    altitude: null,
    accuracy: null,
    altitudeAccuracy: null,
    heading: null,
    speed: null,
  },
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

beforeEach(() => {
  account = 'A';
  registerActiveAccount(() => account);
  jest.mocked(setTransactionAnnotation).mockClear();
});

describe('a location fix that lands after a switch', () => {
  beforeEach(() => useSettingsStore.setState({ sendLocationEnabled: true }));

  it('is saved for the account that took the payment', async () => {
    jest.mocked(Location.getCurrentPositionAsync).mockResolvedValueOnce(at(1, 2));
    await expect(captureAndStoreLocation('tx-a')).resolves.toBe(true);
    expect(useTransactionLocationStore.getState().locations['tx-a']).toMatchObject({
      latitude: 1,
      longitude: 2,
    });
  });

  it('is dropped once another account is active', async () => {
    const fix = deferred<Location.LocationObject>();
    jest.mocked(Location.getCurrentPositionAsync).mockReturnValueOnce(fix.promise);
    const capturing = captureAndStoreLocation('tx-late');
    account = 'B';
    fix.resolve(at(3, 4));

    await expect(capturing).resolves.toBe(false);
    expect(useTransactionLocationStore.getState().locations['tx-late']).toBeUndefined();
    expect(setTransactionAnnotation).not.toHaveBeenCalled();
  });

  it('is dropped once location stamping is turned off', async () => {
    const fix = deferred<Location.LocationObject>();
    jest.mocked(Location.getCurrentPositionAsync).mockReturnValueOnce(fix.promise);
    const capturing = captureAndStoreLocation('tx-off');
    useSettingsStore.setState({ sendLocationEnabled: false });
    fix.resolve(at(5, 6));

    await expect(capturing).resolves.toBe(false);
    expect(useTransactionLocationStore.getState().locations['tx-off']).toBeUndefined();
    expect(setTransactionAnnotation).not.toHaveBeenCalled();
  });
});

describe('a receive-mint change that finishes after a switch', () => {
  beforeEach(() => useNpcMintStore.setState({ mintUrl: undefined, isUpdating: false }));

  it('is not written into the account active by then', async () => {
    const call = deferred<void>();
    mockSetMintUrl.mockReturnValueOnce(call.promise);
    const updating = useNpcMintStore
      .getState()
      .updateServerMint('https://a.example', new Uint8Array(32).fill(1));
    account = 'B';
    useNpcMintStore.setState({ mintUrl: 'https://b.example', isUpdating: false });
    call.resolve();

    await updating;
    expect(useNpcMintStore.getState().mintUrl).toBe('https://b.example');
  });
});
