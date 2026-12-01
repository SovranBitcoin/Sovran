/**
 * Routes and navigators that only forward to another component are that
 * component: a wrapper is one more fiber mounted for the whole session (tabs,
 * drawer) or on every open (map).
 */
import { MapScreen } from '@/features/map';
import { NativeTabs } from 'expo-router/unstable-native-tabs';
import { Expo55NativeTabs } from '@/navigation/nativeTabs';
import MapRoute from '../app/map';

jest.mock('expo-router/unstable-native-tabs', () => ({
  NativeTabs: Object.assign(() => null, { Trigger: () => null }),
}));
jest.mock('@/features/map', () => ({ MapScreen: () => null }));

it('the map route is the map screen', () => {
  expect(MapRoute).toBe(MapScreen);
});

it('the tab navigator is the native one, with its triggers', () => {
  expect(Expo55NativeTabs).toBe(NativeTabs);
  expect(Expo55NativeTabs.Trigger).toBe(NativeTabs.Trigger);
});
