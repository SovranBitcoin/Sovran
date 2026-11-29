import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { AppState } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { ProfileDetailsScreen } from '@/features/settings/components/ProfileDetailsScreen';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mockPush = jest.fn();
jest.mock('@/shared/hooks/useGuardedRouter', () => ({
  guardedRouter: { push: (...args: unknown[]) => mockPush(...args) },
}));
jest.mock('@/shared/ui/composed/ListRow', () => ({ ListRow: 'ListRow' }));
jest.mock('@/shared/ui/composed/Screen', () => ({ Screen: 'Screen' }));
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: 'Text' }));
jest.mock('@/shared/ui/primitives/View/View', () => ({ View: 'View' }));
jest.mock('@/shared/ui/primitives/Avatar', () => ({ Avatar: 'Avatar' }));
jest.mock('assets/icons', () => 'Icon');
jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: () => 'white' }));
jest.mock('@/shared/lib/color', () => ({
  ...jest.requireActual('@/shared/lib/color'),
  withAlpha: (value: string) => value,
}));
jest.mock('@/shared/lib/popup', () => {
  const copyPopup = jest.fn();
  return {
    copyPopup,
    copyToClipboard: async (text: string, target: string, overrides?: unknown) => {
      await jest
        .requireMock<{ setStringAsync: (value: string) => Promise<unknown> }>('expo-clipboard')
        .setStringAsync(text);
      if (overrides) copyPopup(target, overrides);
      else copyPopup(target);
      return true;
    },
  };
});
jest.mock('@/shared/lib/logger', () => ({ log: { info: jest.fn(), debug: jest.fn() } }));
jest.mock('@/shared/lib/nostr/keyDerivation', () => ({ pubkeyToAccountNumber: jest.fn() }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/shared/ui/primitives/Button', () => ({ Button: 'Button' }));
jest.mock('@/shared/ui/composed/Surface', () => ({ Surface: 'Surface' }));
jest.mock('@/shared/styles/appStyle', () => ({
  useStylePaint: () => ({
    text: { primary: 'white', secondary: 'white' },
    secondary: { content: 'white' },
    style: { space: { pad: 16, item: 12 } },
  }),
}));
jest.mock('@/shared/ui/primitives/PillButton', () => {
  const React = require('react');
  const host = (name: string) =>
    function MockHost(props: Record<string, unknown>) {
      return React.createElement(name, props);
    };
  return { PillButton: Object.assign(host('Button'), { Label: 'Label' }) };
});
jest.mock('@/shared/ui/primitives/Field', () => ({
  Input: 'Input',
  Label: 'Label',
  Description: 'Description',
  TextField: 'TextField',
}));

test('shared Settings recovery fields mask before reveal, hide on background, and preserve explicit copy', async () => {
  const listener = jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
  let screen!: TestRenderer.ReactTestRenderer;
  void act(() => {
    screen = TestRenderer.create(
      React.createElement(ProfileDetailsScreen, {
        mnemonic: 'test-root-placeholder',
        nostrKeys: null,
        cashuMnemonic: null,
        username: 'Root recovery phrase',
        rootOnly: true,
      })
    );
  });
  const input = () => screen.root.findAll((node) => String(node.type) === 'Input')[0];
  const reveal = () =>
    screen.root.findAll(
      (node) => String(node.type) === 'Button' && node.props.testID === 'profile-reveal-mnemonic'
    )[0];
  // Plain words, not protocol names.
  expect(screen.root.findAllByProps({ children: 'Recovery phrase' }).length).toBeGreaterThan(0);
  expect(screen.root.findAllByProps({ children: 'NIP06:' })).toHaveLength(0);
  expect(reveal().props.accessibilityLabel).toBe('Show Recovery phrase');
  expect(reveal().props.accessibilityRole).toBe('switch');
  expect(reveal().props.accessibilityState).toEqual({ checked: false });
  expect(input().props.value).not.toBe('test-root-placeholder');
  expect(input().props.testID).toBe('profile-secret-value-mnemonic');
  void act(() => reveal().props.onPress());
  expect(input().props.value).toBe('test-root-placeholder');
  void act(() => listener.mock.calls[0][1]('inactive'));
  expect(input().props.value).not.toBe('test-root-placeholder');
  void act(() => listener.mock.calls[0][1]('active'));
  expect(input().props.value).not.toBe('test-root-placeholder');
  const copy = screen.root
    .findAll((node) => String(node.type) === 'Button')
    .find((node) => node.props.text === 'Copy')!;
  await act(async () => copy.props.onPress());
  expect(Clipboard.setStringAsync).toHaveBeenCalledWith('test-root-placeholder');
  void act(() => reveal().props.onPress());
  expect(input().props.value).toBe('test-root-placeholder');
  void act(() => {
    screen.root.findByProps({ testID: 'settings-backup-row' }).props.onPress();
  });
  expect(mockPush).toHaveBeenCalledWith('/backup-intro');
  expect(input().props.value).not.toBe('test-root-placeholder');
  expect(screen.root.findAllByProps({ testID: 'profile-recovery-written' })).toHaveLength(0);
  void act(() => screen.unmount());
});
