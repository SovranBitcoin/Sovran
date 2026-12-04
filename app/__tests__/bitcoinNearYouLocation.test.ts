/** @jest-environment node */
import * as Location from 'expo-location';

import { resolveNearbyCoords } from '@/features/wallet/components/BitcoinNearYou';

/** A partial fixture where only the read fields matter. */
const loose = (value: unknown): never => value as never;

jest.mock('expo-location', () => ({
  Accuracy: { Balanced: 3 },
  getForegroundPermissionsAsync: jest.fn(),
  getLastKnownPositionAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
}));
jest.mock('expo-maps', () => ({ AppleMaps: {}, GoogleMaps: {} }));
jest.mock('@/shared/lib/map/locationPrivacy', () => ({
  applySafetyOffset: (coords: { latitude: number; longitude: number }) => ({
    latitude: coords.latitude + 0.01,
    longitude: coords.longitude,
  }),
}));

const focus = async () => {
  const setCoords = jest.fn();
  const setPermStatus = jest.fn();
  await resolveNearbyCoords({ isCancelled: () => false, setCoords, setPermStatus });
  return { setCoords, setPermStatus };
};

it('checks permission on every focus but asks for a fix at most once per 10 minutes', async () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  jest
    .mocked(Location.getForegroundPermissionsAsync)
    .mockResolvedValue(loose({ status: 'granted', canAskAgain: true }));
  jest.mocked(Location.getLastKnownPositionAsync).mockResolvedValue(null);
  jest
    .mocked(Location.getCurrentPositionAsync)
    .mockResolvedValue(loose({ coords: { latitude: 51, longitude: 0 } }));
  try {
    const first = await focus();
    expect(first.setCoords).toHaveBeenCalledWith({ latitude: 51.01, longitude: 0 });
    // Ten tab switches in the next minutes: no location request.
    for (let i = 1; i <= 10; i++) {
      now.mockReturnValue(1_800_000_000_000 + i * 50_000);
      const again = await focus();
      expect(again.setCoords).toHaveBeenCalledWith({ latitude: 51.01, longitude: 0 });
      expect(again.setPermStatus).toHaveBeenCalledWith('granted');
    }
    expect(Location.getForegroundPermissionsAsync).toHaveBeenCalledTimes(11);
    expect(Location.getCurrentPositionAsync).toHaveBeenCalledTimes(1);
    expect(Location.getLastKnownPositionAsync).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_800_000_000_000 + 11 * 60_000);
    await focus();
    expect(Location.getLastKnownPositionAsync).toHaveBeenCalledTimes(2);
    // Revoked: nothing is read, the card reports it and drops the old place.
    jest
      .mocked(Location.getForegroundPermissionsAsync)
      .mockResolvedValue(loose({ status: 'denied', canAskAgain: false }));
    const denied = await focus();
    expect(denied.setPermStatus).toHaveBeenCalledWith('denied');
    expect(denied.setCoords).toHaveBeenCalledWith(null);
    expect(Location.getLastKnownPositionAsync).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
  }
});

describe('a reused fix follows the permission it was taken under', () => {
  const granted = (extra: Record<string, unknown> = {}) =>
    jest
      .mocked(Location.getForegroundPermissionsAsync)
      .mockResolvedValue(loose({ status: 'granted', canAskAgain: true, ...extra }));

  beforeEach(async () => {
    jest.clearAllMocks();
    // Retire whatever an earlier test cached.
    jest
      .mocked(Location.getForegroundPermissionsAsync)
      .mockResolvedValue(loose({ status: 'denied', canAskAgain: false }));
    await focus();
    jest.clearAllMocks();
    jest.mocked(Location.getLastKnownPositionAsync).mockResolvedValue(null);
    jest
      .mocked(Location.getCurrentPositionAsync)
      .mockResolvedValue(loose({ coords: { latitude: 51, longitude: 0 } }));
  });

  it('asks again when precision changes from fine to coarse', async () => {
    granted({ android: { accuracy: 'fine' } });
    await focus();
    await focus();
    expect(Location.getCurrentPositionAsync).toHaveBeenCalledTimes(1);
    granted({ android: { accuracy: 'coarse' } });
    await focus();
    expect(Location.getCurrentPositionAsync).toHaveBeenCalledTimes(2);
  });

  it('asks again after permission was withdrawn and granted back', async () => {
    granted();
    await focus();
    jest
      .mocked(Location.getForegroundPermissionsAsync)
      .mockResolvedValue(loose({ status: 'denied', canAskAgain: false }));
    await focus();
    granted();
    await focus();
    expect(Location.getCurrentPositionAsync).toHaveBeenCalledTimes(2);
  });

  it('does not keep a fix whose request was abandoned', async () => {
    granted();
    const setCoords = jest.fn();
    await resolveNearbyCoords({ isCancelled: () => true, setCoords, setPermStatus: jest.fn() });
    expect(setCoords).not.toHaveBeenCalled();
    await focus();
    // The abandoned request cached nothing, so this focus asks for its own fix.
    expect(Location.getLastKnownPositionAsync).toHaveBeenCalledTimes(2);
  });
});

it('drops the last place when permission is withdrawn but can be asked again', async () => {
  jest
    .mocked(Location.getForegroundPermissionsAsync)
    .mockResolvedValue(loose({ status: 'denied', canAskAgain: true }));
  const withdrawn = await focus();
  expect(withdrawn.setPermStatus).toHaveBeenCalledWith('undetermined');
  expect(withdrawn.setCoords).toHaveBeenCalledWith(null);
});
