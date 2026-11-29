/**
 * @jest-environment node
 *
 * iOS 26 liquid-glass tabs: opening Search collapses the bar to the tab it was
 * opened from. That button becomes the X that closes Search: pressing it is the
 * system selecting that tab again, so nothing here navigates. Any other tab
 * keeps its own icon, the header has no close button, and leaving Search resets it.
 */
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import TabLayout from '@/app/(drawer)/(tabs)/_layout';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Listeners = (args: { route: { name: string } }) => {
  focus: () => void;
  tabPress: () => void;
};
let mockListeners: Listeners | undefined;
const mockTriggers: Record<string, Record<string, unknown>> = {};
const mockIcons: Record<string, unknown> = {};
const mockRouterNavigate = jest.fn();
const mockRawNavigate = jest.fn();

function mockHost(name: string) {
  return (props: Record<string, unknown>) =>
    jest
      .requireActual<typeof import('react')>('react')
      .createElement(name, null, props.children as React.ReactNode);
}

let mockSearch: { close: object | null; closedCount: number } | undefined;
jest.mock('@/shared/ui/composed/SearchLayout', () => ({
  SearchCloseProvider: (props: {
    value: { close: object | null; closedCount: number };
    children: React.ReactNode;
  }) => {
    mockSearch = props.value;
    return props.children;
  },
}));
jest.mock('@/navigation/DrawerSceneOverlay', () => ({
  DrawerSceneOverlay: () => null,
}));
jest.mock('@/navigation/nativeTabs', () => {
  const Trigger = Object.assign(
    (props: {
      name: string;
      unstable_nativeProps: Record<string, unknown>;
      children: React.ReactNode;
    }) => {
      mockTriggers[props.name] = props.unstable_nativeProps;
      const children = jest
        .requireActual<typeof import('react')>('react')
        .Children.toArray(props.children) as React.ReactElement<{ sf?: unknown }>[];
      mockIcons[props.name] = children.find((child) => child.props.sf)?.props.sf;
      return null;
    },
    { Label: () => null, Icon: () => null }
  );
  const Expo55NativeTabs = Object.assign(
    (props: { screenListeners: Listeners; children: React.ReactNode }) => {
      mockListeners = props.screenListeners;
      return jest
        .requireActual<typeof import('react')>('react')
        .createElement('Tabs', null, props.children);
    },
    { Trigger }
  );
  return { Expo55NativeTabs, isExpo55NativeTabsSupported: () => true };
});
jest.mock('expo-router', () => ({ Tabs: () => null }));
jest.mock('@/shared/hooks/useScreenInsets', () => ({
  TabBarInsetsProvider: mockHost('Insets'),
}));
jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: () => ['fg', 'muted'] }));
jest.mock('@/shared/blocks/SovranTabBar', () => ({
  SearchTabIcon: () => null,
  SovranTabBar: () => null,
}));
jest.mock('@/shared/hooks/useGuardedRouter', () => ({
  guardedRouter: {
    navigate: (...args: unknown[]) => mockRouterNavigate(...args),
    raw: { navigate: (...args: unknown[]) => mockRawNavigate(...args) },
  },
}));
jest.mock('assets/icons', () => ({ __esModule: true, default: () => null }));
jest.mock('react-native', () => ({ View: mockHost('RNView') }));

function setup() {
  let r!: TestRenderer.ReactTestRenderer;
  act(() => {
    r = TestRenderer.create(<TabLayout />);
  });
  const focus = (name: string) => act(() => mockListeners!({ route: { name } }).focus());
  return { r, focus };
}

const WALLET = { default: 'wallet.bifold', selected: 'wallet.bifold' };
const SETTINGS = { default: 'gearshape', selected: 'gearshape.fill' };

it.each([
  ['index', 'Wallet', 'settings', 'Settings', SETTINGS, WALLET],
  ['settings', 'Settings', 'index', 'Wallet', WALLET, SETTINGS],
] as const)(
  'turns the %s button into the X while Search is open, and back',
  (from, name, other, otherName, otherIcon, ownIcon) => {
    const { r, focus } = setup();
    focus(from);
    expect(mockIcons[from]).toEqual(ownIcon);
    focus('search');
    expect(mockIcons[from]).toEqual('xmark');
    expect(mockTriggers[from]?.tabBarItemAccessibilityLabel).toBe(
      `Close search. Returns to ${name}`
    );
    expect(mockIcons[other]).toEqual(otherIcon);
    expect(mockTriggers[other]?.tabBarItemAccessibilityLabel).toBe(otherName);
    // Search keeps its magnifier: one X, on the button that closes.
    expect(mockIcons.search).toEqual({ default: 'magnifyingglass', selected: 'magnifyingglass' });
    expect(mockTriggers.search?.tabBarItemAccessibilityLabel).toBe('Search');

    focus(from);
    expect(mockIcons[from]).toEqual(ownIcon);
    expect(mockTriggers[from]?.tabBarItemAccessibilityLabel).toBe(name);
    act(() => r.unmount());
  }
);

it('leaves closing to the system: nothing navigates, and the header has no close button', () => {
  const { r, focus } = setup();
  focus('search');
  focus('index');
  expect(mockRawNavigate).not.toHaveBeenCalled();
  expect(mockRouterNavigate).not.toHaveBeenCalled();
  expect(mockSearch?.close).toBeNull();
  act(() => r.unmount());
});

it('counts each time Search is left, and nothing else', () => {
  const { r, focus } = setup();
  focus('settings');
  focus('index');
  expect(mockSearch?.closedCount).toBe(0);
  focus('search');
  focus('search');
  expect(mockSearch?.closedCount).toBe(0);
  focus('index');
  expect(mockSearch?.closedCount).toBe(1);
  focus('settings');
  expect(mockSearch?.closedCount).toBe(1);
  act(() => r.unmount());
});
