/**
 * The wallet's map card names a count only when it knows it: "nearby" around
 * the person's own place, the worldwide total otherwise, and no made-up figure
 * while places are loading or after they failed to load.
 */
import React from 'react';
import { act, render, screen } from '@testing-library/react-native';
import * as Location from 'expo-location';

import { setBootMorphCompleted } from '@/shared/lib/qrButtonAnchor';

// The test renderer runs as neither iOS nor Android: the key selects the native map.
process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY = 'test-key';
const { BitcoinNearYou } =
  require('@/features/wallet/components/BitcoinNearYou') as typeof import('@/features/wallet/components/BitcoinNearYou');

/** A partial fixture where only the read fields matter. */
const loose = (value: unknown): never => value as never;

const place = (id: number, lat: number, lon: number) => ({
  id,
  lat,
  lon,
  icon: 'cafe',
  updated_at: '2025-09-18T05:36:26.232Z',
});
const LONDON_PLACES = [place(1, 51.5074, -0.1278), place(2, 51.508, -0.128)];
const NEW_YORK_PLACES = [place(3, 40.758, -73.9855)];

let mockPlacesCache: { data: unknown[]; timestamp: number } | null = null;
const mockFetchPlaces = jest.fn<Promise<unknown[]>, []>(async () => []);
jest.mock('@/shared/stores/global/btcMapStore', () => ({
  useBTCMapStore: (select: (state: unknown) => unknown) =>
    select({ placesCache: mockPlacesCache, fetchPlaces: mockFetchPlaces }),
}));
jest.mock('@/shared/stores/global/settingsStore', () => ({
  useSettingsStore: jest.requireActual('zustand').create(() => ({ mockMode: false })),
}));
const setMockMode = (mockMode: boolean) =>
  (
    jest.requireMock('@/shared/stores/global/settingsStore') as {
      useSettingsStore: { setState: (state: { mockMode: boolean }) => void };
    }
  ).useSettingsStore.setState({ mockMode });
jest.mock('zustand/react/shallow', () => ({ useShallow: (select: unknown) => select }));
const mockMapProps = jest.fn();
jest.mock('expo-maps', () => {
  const View = (props: unknown) => {
    mockMapProps(props);
    return null;
  };
  return { AppleMaps: { View }, GoogleMaps: { View, MapColorScheme: {} } };
});
jest.mock('expo-location', () => ({
  Accuracy: { Balanced: 3 },
  getForegroundPermissionsAsync: jest.fn(),
  getLastKnownPositionAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
}));
jest.mock('@/shared/lib/map/locationPrivacy', () => ({
  applySafetyOffset: (coords: { latitude: number; longitude: number }) => ({
    latitude: coords.latitude,
    longitude: coords.longitude,
  }),
}));
const mockFocusEffects = new Set<() => unknown>();
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual<typeof import('react')>('react');
  return {
    useFocusEffect: (effect: () => void | (() => void)) =>
      useEffect(() => {
        mockFocusEffects.add(effect);
        const cleanup = effect();
        return () => {
          mockFocusEffects.delete(effect);
          cleanup?.();
        };
      }, [effect]),
  };
});
jest.mock('@/shared/hooks/useGuardedRouter', () => ({ guardedRouter: { navigate: jest.fn() } }));
jest.mock('@/shared/hooks/useThemeColor', () => {
  const { INVARIANT_WHITE } = jest.requireActual('@/shared/lib/brandColors');
  return { useThemeColor: () => INVARIANT_WHITE };
});
jest.mock('@/shared/hooks/useColorScheme', () => ({ useColorScheme: () => 'dark' }));
jest.mock('@/shared/ui/composed/MapVignette', () => ({ MapVignette: () => null }));
jest.mock('@/shared/ui/composed/Surface', () => ({
  Surface: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/shared/ui/primitives/Text', () => ({
  Text: ({ children }: { children: React.ReactNode }) =>
    jest.requireActual<typeof import('react')>('react').createElement('span', null, children),
}));
jest.mock('@/shared/ui/primitives/Pressable', () => ({
  Pressable: ({ children, testID }: { children: React.ReactNode; testID: string }) =>
    jest
      .requireActual<typeof import('react')>('react')
      .createElement('div', { 'data-testid': testID }, children),
}));
jest.mock('assets/icons', () => ({ __esModule: true, default: () => null }));

const permission = (status: string, canAskAgain: boolean) =>
  jest
    .mocked(Location.getForegroundPermissionsAsync)
    .mockResolvedValue(loose({ status, canAskAgain }));

const lastMap = () =>
  mockMapProps.mock.calls.at(-1)?.[0] as {
    cameraPosition: { coordinates: { latitude: number; longitude: number } };
    markers: unknown[];
  };

const texts = () =>
  screen.UNSAFE_root.findAll((node) => node.type === 'span').map((node) =>
    [node.props.children].flat().join('')
  );
const permStatusShown = () =>
  screen.UNSAFE_root.find((node) =>
    String(node.props['data-testid']).startsWith('wallet-location:')
  ).props['data-testid'];

async function showCard() {
  setBootMorphCompleted(true);
  const view = render(<BitcoinNearYou />);
  await act(async () => {});
  return view;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPlacesCache = null;
  setMockMode(false);
  mockFetchPlaces.mockImplementation(async () => []);
});
afterEach(() => setBootMorphCompleted(false));

it('drops the mock place, and does not claim nearby, when mock mode ends without location', async () => {
  mockPlacesCache = { data: NEW_YORK_PLACES, timestamp: 1 };
  setMockMode(true);
  permission('denied', false);
  await showCard();
  expect(texts()).toContain('1 nearby');

  await act(async () => setMockMode(false));
  expect(lastMap().cameraPosition.coordinates).toEqual({ latitude: 51.5074, longitude: -0.1278 });
  expect(texts()).toContain('1 worldwide');
  expect(permStatusShown()).toBe('wallet-location:denied');
});

it('shows the worldwide total, not a count around London, when location is unknown', async () => {
  mockPlacesCache = { data: LONDON_PLACES, timestamp: 1 };
  permission('undetermined', true);
  await showCard();
  expect(texts()).toContain('2 worldwide');
  expect(texts()).not.toContain('2 nearby');
});

it('says nearby around a known place', async () => {
  mockPlacesCache = { data: LONDON_PLACES, timestamp: 1 };
  permission('granted', false);
  jest
    .mocked(Location.getLastKnownPositionAsync)
    .mockResolvedValue(loose({ coords: { latitude: 51.5075, longitude: -0.1279 } }));
  await showCard();
  expect(texts()).toContain('2 nearby');
});

it('shows a loading label, then an unavailable label when places fail to load', async () => {
  permission('denied', false);
  let fail!: () => void;
  mockFetchPlaces.mockImplementation(
    () => new Promise((_resolve, reject) => (fail = () => reject(new Error('offline'))))
  );
  await showCard();
  expect(texts()).toContain('Loading places');
  await act(async () => fail());
  expect(texts()).toContain('Places unavailable');
  expect(texts()).not.toContain('30,000+ locations');
});

it('keeps the same markers when mock mode returns to the wallet', async () => {
  mockPlacesCache = { data: NEW_YORK_PLACES, timestamp: 1 };
  setMockMode(true);
  await showCard();
  const before = lastMap().markers;
  await act(async () => {
    for (const effect of mockFocusEffects) effect();
  });
  expect(lastMap().markers).toBe(before);
});

it('drops the mock place when mock mode ends with location granted but no fix', async () => {
  mockPlacesCache = { data: NEW_YORK_PLACES, timestamp: 1 };
  setMockMode(true);
  permission('granted', false);
  jest.mocked(Location.getLastKnownPositionAsync).mockResolvedValue(null);
  jest.mocked(Location.getCurrentPositionAsync).mockRejectedValue(new Error('no fix'));
  await showCard();
  expect(texts()).toContain('1 nearby');

  await act(async () => setMockMode(false));
  expect(lastMap().cameraPosition.coordinates).toEqual({ latitude: 51.5074, longitude: -0.1278 });
  expect(texts()).toContain('1 worldwide');
});

it('says no places were found, not loading, when places load empty', async () => {
  permission('denied', false);
  mockFetchPlaces.mockImplementation(async () => {
    mockPlacesCache = { data: [], timestamp: 1 };
    return [];
  });
  await showCard();
  expect(texts()).not.toContain('Loading places');
  expect(texts()).toContain('No places found');
});
