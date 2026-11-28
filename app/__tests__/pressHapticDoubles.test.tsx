/**
 * One haptic per press for controls whose action already fires its own: the
 * account drawer's switch, options, Add and Import tick (selection) once the
 * action is taken, and a copy fires the copy's success, so their Pressables
 * add no press-in tap. Presses go through the rendered host with RNTL.
 */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react-native';

import { AccountSwitcherDrawer } from '@/navigation/AccountSwitcherDrawer';
import { DetailsSheetContent, DetailsTable } from '@/shared/ui/composed/DetailsSheet';

const mockImpact = jest.fn(async (_style?: string) => {});
const mockSelection = jest.fn(async () => {});
const mockNotification = jest.fn(async (_type?: string) => {});
// eslint-disable-next-line no-restricted-syntax -- parseable theme fixture color
const mockHex = '#000000';
jest.mock('expo-haptics', () => ({
  impactAsync: (style?: string) => mockImpact(style),
  selectionAsync: () => mockSelection(),
  notificationAsync: (type?: string) => mockNotification(type),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning', Error: 'error' },
}));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }));
jest.mock('@/shared/ui/composed/Screen', () => ({
  Screen: ({ children, footer }: { children?: unknown; footer?: unknown }) => [children, footer],
  useScreenOptions: jest.fn(),
}));
jest.mock('@/shared/ui/composed/BottomButtons', () => ({
  BottomButtons: ({ children }: { children?: unknown }) => children,
}));
jest.mock('@/shared/ui/composed/CopyableValue', () => ({ CopyableValue: () => null }));

const mockState = {
  profiles: [
    { accountIndex: 0, pubkey: 'a'.repeat(64), addedAt: 1, cachedBalanceSats: 2100 },
    { accountIndex: 1, pubkey: 'b'.repeat(64), addedAt: 2, cachedDisplayName: 'Second' },
    {
      accountIndex: 77,
      pubkey: 'c'.repeat(64),
      addedAt: 3,
      source: 'imported',
      cachedBalanceSats: 0,
    },
  ],
  activeAccountIndex: 0,
};
jest.mock('@/shared/stores/global/profileStore', () => ({
  useProfileStore: Object.assign(
    (selector: (state: typeof mockState) => unknown) => selector(mockState),
    { getState: () => mockState }
  ),
}));
const mockSettings = { displayBtc: 2 };
jest.mock('@/shared/stores/global/settingsStore', () => ({
  useSettingsStore: Object.assign(
    (selector: (state: typeof mockSettings) => unknown) => selector(mockSettings),
    { getState: () => mockSettings }
  ),
}));

const mockSwitch = jest.fn();
const mockCreate = jest.fn();
const mockImport = jest.fn();
jest.mock('@/shared/lib/profile/profileSessionOrchestrator', () => ({
  switchToExistingProfile: (...args: unknown[]) => mockSwitch(...args),
  createAndSwitchProfile: (...args: unknown[]) => mockCreate(...args),
  importAndSwitchProfile: (...args: unknown[]) => mockImport(...args),
}));

const mockActionMenu = jest.fn();
const mockOpenImport = jest.fn();
const mockStaticPopup = jest.fn();
jest.mock('@/shared/lib/popup', () => ({
  actionMenuPopup: (...args: unknown[]) => mockActionMenu(...args),
  openProfileImportMenu: (...args: unknown[]) => mockOpenImport(...args),
  staticPopup: (...args: unknown[]) => mockStaticPopup(...args),
  copyPopup: jest.fn(),
}));

// The drawer reads as already closed, so a close-wait resolves at once.
jest.mock('expo-router/drawer', () => ({ useDrawerProgress: () => ({ get: () => 0 }) }));
jest.mock('react-native-reanimated', () => {
  const { createElement } = jest.requireActual<typeof import('react')>('react');
  return {
    __esModule: true,
    default: {
      View: ({ children, ...props }: { children?: import('react').ReactNode }) =>
        createElement('View', props, children),
      createAnimatedComponent: <T,>(component: T) => component,
    },
    createAnimatedComponent: <T,>(component: T) => component,
    interpolate: () => 0,
    interpolateColor: () => mockHex,
    withSpring: (value: number) => value,
    withSequence: (...values: number[]) => values[values.length - 1],
    ReduceMotion: { System: 'system' },
    Easing: { out: () => () => 0, ease: () => 0, bezier: () => () => 0 },
    useAnimatedReaction: () => undefined,
    useAnimatedStyle: () => ({}),
    useReducedMotion: () => true,
    useSharedValue: (value: number) => ({ get: () => value, set: () => undefined }),
    withTiming: (value: number) => value,
  };
});
jest.mock('react-native-worklets', () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
}));
jest.mock('@/shared/hooks/useGuardedRouter', () => ({
  guardedRouter: { navigate: jest.fn(), push: jest.fn() },
}));
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (token: unknown) => (Array.isArray(token) ? token.map(() => mockHex) : mockHex),
}));
const mockCachedMetadata: Record<string, { name?: string; picture?: string; nip05?: string }> = {};
jest.mock('@/shared/lib/nostr/useEntityCache', () => ({
  useCachedNostrProfile: (pubkey: string) => ({
    metadata: mockCachedMetadata[pubkey],
    isStale: false,
    isMissing: !mockCachedMetadata[pubkey],
  }),
}));
jest.mock('@/runtime/connectivity', () => ({
  useOfflineStatus: () => ({ isOffline: false }),
}));
jest.mock('@/shared/lib/identity', () => ({
  resolveIdentityName: ({
    pubkey,
    overrideName,
    nostrProfile,
  }: {
    pubkey: string;
    overrideName?: string;
    nostrProfile?: { name?: string };
  }) => overrideName ?? nostrProfile?.name ?? `name-${pubkey.slice(0, 1)}`,
}));
jest.mock('@/shared/ui/primitives/PressScale', () => ({
  PressScale: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/shared/ui/primitives/Avatar', () => {
  const { createElement } = jest.requireActual<typeof import('react')>('react');
  return {
    Avatar: ({ picture, seed }: { picture?: string; seed: string }) =>
      createElement('View', { testID: `avatar:${seed.slice(0, 1)}:${picture ?? 'none'}` }),
  };
});
// Plain host elements, so the test reads what the drawer decides: which rows,
// what words, what a tap does. The Pressable keeps its handlers and state.
jest.mock('@/shared/ui/primitives/Spinner', () => {
  const { createElement } = jest.requireActual<typeof import('react')>('react');
  return { Spinner: () => createElement('View', { testID: 'row-spinner' }) };
});
jest.mock('assets/icons', () => {
  const { createElement } = jest.requireActual<typeof import('react')>('react');
  return {
    __esModule: true,
    default: ({ name }: { name: string }) => createElement('View', { testID: `icon:${name}` }),
  };
});
jest.mock('@/shared/ui/primitives/Text', () => {
  const { createElement } = jest.requireActual<typeof import('react')>('react');
  return {
    Text: ({ children }: { children: import('react').ReactNode }) =>
      createElement('Text', null, children),
  };
});
jest.mock('@/shared/ui/primitives/View/View', () => {
  const { createElement } = jest.requireActual<typeof import('react')>('react');
  return {
    View: ({ children, ...props }: { children: import('react').ReactNode }) =>
      createElement('View', props, children),
  };
});

function haptics(): string[] {
  return [
    ...mockImpact.mock.calls.map((c, i) => [
      mockImpact.mock.invocationCallOrder[i]!,
      `impact:${c[0]}`,
    ]),
    ...mockSelection.mock.calls.map((_c, i) => [
      mockSelection.mock.invocationCallOrder[i]!,
      'selection',
    ]),
    ...mockNotification.mock.calls.map((c, i) => [
      mockNotification.mock.invocationCallOrder[i]!,
      `notification:${c[0]}`,
    ]),
  ]
    .sort((a, b) => (a[0] as number) - (b[0] as number))
    .map((entry) => entry[1] as string);
}

/** A whole tap: the finger lands, lifts, and the action settles. */
async function tap(label: string) {
  await act(async () => {
    fireEvent(screen.getByLabelText(label), 'pressIn');
    fireEvent.press(screen.getByLabelText(label));
  });
}

const navigation = { closeDrawer: jest.fn() };

beforeEach(() => {
  jest.clearAllMocks();
  mockState.activeAccountIndex = 0;
  mockSwitch.mockResolvedValue(true);
});

describe('account drawer', () => {
  it('switching account ticks once, with no press-in tap', async () => {
    render(<AccountSwitcherDrawer navigation={navigation as never} />);
    await tap('Second, balance unknown');
    expect(mockSwitch).toHaveBeenCalledWith({ accountIndex: 1 });
    expect(haptics()).toEqual(['selection']);
  });

  it('account options tick once', async () => {
    render(<AccountSwitcherDrawer navigation={navigation as never} />);
    await tap('Account options for Second');
    expect(mockActionMenu).toHaveBeenCalled();
    expect(haptics()).toEqual(['selection']);
  });

  it.each(['Add account', 'Import account'])('%s ticks once', async (label) => {
    mockCreate.mockResolvedValue(true);
    render(<AccountSwitcherDrawer navigation={navigation as never} />);
    await tap(label);
    expect(haptics()).toEqual(['selection']);
  });
});

describe('copy rows', () => {
  const ITEMS = [
    { title: 'State', value: 'PAID' },
    { title: 'Quote ID', value: 'quote-000021' },
  ];

  it('a copyable detail row fires only the copy success', async () => {
    render(<DetailsTable items={ITEMS} />);
    await tap('State: PAID');
    expect(haptics()).toEqual(['notification:success']);
  });

  it('Copy all fires only the copy success', async () => {
    render(<DetailsSheetContent onClose={jest.fn()} items={ITEMS} />);
    await tap('Copy all');
    expect(haptics()).toEqual(['notification:success']);
  });
});
