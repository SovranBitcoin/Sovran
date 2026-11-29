/**
 * The map card on the wallet home makes nothing until the boot splash has
 * gone: no native map, no places store (whose 3 MB cache is parsed when its
 * module is first used), no location request, no fetch.
 */
import React from 'react';
import { act, render, screen } from '@testing-library/react-native';
import * as Location from 'expo-location';

import { BitcoinNearYou } from '@/features/wallet/components/BitcoinNearYou';
import { setBootMorphCompleted } from '@/shared/lib/qrButtonAnchor';

const mockStoreReads = jest.fn();
const mockFetchPlaces = jest.fn(async () => []);
jest.mock('@/shared/stores/global/btcMapStore', () => ({
  useBTCMapStore: (select: (state: unknown) => unknown) => {
    mockStoreReads();
    return select({ placesCache: null, fetchPlaces: mockFetchPlaces });
  },
}));
jest.mock('zustand/react/shallow', () => ({ useShallow: (select: unknown) => select }));
jest.mock('expo-maps', () => {
  const { createElement } = jest.requireActual<typeof import('react')>('react');
  const View = () => createElement('div', { 'data-testid': 'native-map' });
  return { AppleMaps: { View }, GoogleMaps: { View } };
});
jest.mock('expo-location', () => ({
  Accuracy: { Balanced: 3 },
  getForegroundPermissionsAsync: jest.fn(async () => ({ status: 'denied', canAskAgain: false })),
}));
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual<typeof import('react')>('react');
  return { useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]) };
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
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: () => null }));
jest.mock('@/shared/ui/primitives/Pressable', () => ({
  Pressable: ({ children, testID }: { children: React.ReactNode; testID: string }) =>
    jest
      .requireActual<typeof import('react')>('react')
      .createElement('div', { 'data-testid': testID }, children),
}));
jest.mock('assets/icons', () => ({ __esModule: true, default: () => null }));

const cardShown = () =>
  screen.UNSAFE_root.findAll((node) =>
    String(node.props['data-testid']).startsWith('wallet-location:')
  ).length > 0;

afterEach(() => setBootMorphCompleted(false));

it('waits for the splash to go, then makes the card once', async () => {
  render(<BitcoinNearYou />);
  await act(async () => {});
  expect(cardShown()).toBe(false);
  expect(mockStoreReads).not.toHaveBeenCalled();
  expect(mockFetchPlaces).not.toHaveBeenCalled();
  expect(Location.getForegroundPermissionsAsync).not.toHaveBeenCalled();

  await act(async () => setBootMorphCompleted(true));
  expect(cardShown()).toBe(true);
  expect(mockFetchPlaces).toHaveBeenCalledTimes(1);
});
