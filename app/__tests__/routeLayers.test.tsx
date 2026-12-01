/**
 * Routes and navigators that only forward to another component are that
 * component: a wrapper is one more fiber mounted for the whole session (tabs,
 * drawer) or on every open (map).
 */
import { MapScreen } from '@/features/map';
import { render } from '@testing-library/react-native';
import { Drawer } from 'expo-router/drawer';
import { NativeTabs } from 'expo-router/unstable-native-tabs';
import { Expo55NativeTabs } from '@/navigation/nativeTabs';
import { AccountSwitcherDrawer } from '@/navigation/AccountSwitcherDrawer';
import DrawerLayout from '../app/(drawer)/_layout';
import MapRoute from '../app/map';

jest.mock('expo-router/unstable-native-tabs', () => ({
  NativeTabs: Object.assign(() => null, { Trigger: () => null }),
}));
jest.mock('expo-router/drawer', () => ({
  Drawer: Object.assign(
    jest.fn(() => null),
    { Screen: () => null }
  ),
}));
jest.mock('react-native-gesture-handler', () => ({
  GestureHandlerRootView: ({ children }: { children: unknown }) => children,
}));
jest.mock('@/navigation/AccountSwitcherDrawer', () => ({ AccountSwitcherDrawer: () => null }));
jest.mock('@/navigation/DrawerSceneOverlay', () => ({ computeDrawerWidth: () => 300 }));
jest.mock('@/shared/lib/screenCornerRadius', () => ({ getScreenCornerRadius: () => 0 }));
jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: () => 'black' }));
jest.mock('@/features/map', () => ({ MapScreen: () => null }));

it('the map route is the map screen', () => {
  expect(MapRoute).toBe(MapScreen);
});

it('the tab navigator is the native one, with its triggers', () => {
  expect(Expo55NativeTabs).toBe(NativeTabs);
  expect(Expo55NativeTabs.Trigger).toBe(NativeTabs.Trigger);
});

it('the drawer shows the account switcher itself', () => {
  render(<DrawerLayout />);
  const props = jest.mocked(Drawer).mock.calls[0][0] as unknown as {
    drawerContent: (args: { navigation: unknown }) => { type: unknown };
  };
  expect(props.drawerContent({ navigation: {} }).type).toBe(AccountSwitcherDrawer);
});
