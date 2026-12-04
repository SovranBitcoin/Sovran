/**
 * @jest-environment node
 *
 * The amount screen's extra buttons (Paste, Scan QR) beside a split Next: a
 * failed action reaches the person as the error popup, and the press returns
 * the action's promise so the shared Button's single-flight guard holds it.
 */

import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import { AmountEntryView } from '@/shared/ui/composed/AmountEntryView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: jest.fn(() => ({ top: 0, bottom: 0, left: 0, right: 0 })),
}));
jest.mock('@/shared/lib/color', () => ({
  ...jest.requireActual('@/shared/lib/color'),
  withAlpha: (color: string) => color,
}));
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (tokens: string | string[]) =>
    Array.isArray(tokens) ? tokens.map(() => 'white') : 'white',
}));
const mockLogError = jest.fn();
jest.mock('@/shared/lib/logger', () => ({
  cashuLog: {
    debug: jest.fn(),
    info: jest.fn(),
    error: (...args: unknown[]) => mockLogError(...args),
  },
}));
const mockGeneralError = jest.fn();
jest.mock('@/shared/lib/popup/popups/generalError', () => ({
  generalErrorPopup: () => mockGeneralError(),
}));
jest.mock('@/shared/ui/composed/AmountFormatter', () => ({
  AMOUNT_FONT_FAMILY: { heavy: 'MonaSans-Black' },
  AmountFormatter: () => null,
}));
jest.mock('@/shared/ui/composed/CustomKeyboard', () => ({ __esModule: true, default: () => null }));
jest.mock('@/shared/ui/composed/BottomButtons', () => ({
  BottomButtons: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('@/shared/ui/composed/ButtonHandler', () => ({ ButtonHandler: () => null }));
jest.mock('@/shared/ui/composed/ActionMenuButton', () => ({ ActionMenuButton: () => null }));
jest.mock('@/shared/ui/composed/EcashNote', () => ({ EcashNote: () => null }));
jest.mock('@/shared/ui/primitives/Button', () => ({ Button: 'Button' }));
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: 'Text' }));
jest.mock('@/shared/ui/primitives/View/View', () => ({
  View: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) => (
    <view {...props}>{children}</view>
  ),
}));
jest.mock('@/shared/ui/primitives/View/HStack', () => ({
  HStack: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('@/shared/ui/primitives/View/VStack', () => ({
  VStack: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('@/shared/ui/primitives/Pressable', () => ({ Pressable: () => null }));
jest.mock('assets/icons', () => ({ __esModule: true, default: () => null }));

it.each([0, 1])(
  'shows the error popup when extra button %i fails, and returns its promise',
  async (index) => {
    const failing = jest.fn(() => Promise.reject(new Error('clipboard unavailable')));
    const buttons = [
      { testID: 'paste', text: 'Paste', variant: 'secondary' as const, onPress: jest.fn() },
      { testID: 'scan', text: 'Scan', variant: 'secondary' as const, onPress: jest.fn() },
    ];
    buttons[index] = { ...buttons[index]!, onPress: failing };
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <AmountEntryView
          rawInput="40"
          numericValue={40}
          unit="sat"
          keyboardUnit="sat"
          inputMode="unit"
          onKeyPress={jest.fn()}
          onNext={jest.fn()}
          nextVariants={[{ id: 'lightning', label: 'as Lightning', onPress: jest.fn() }]}
          extraButtons={buttons}
        />
      );
    });
    const button = renderer.root.findByProps({ testID: buttons[index]!.testID });
    let pressed: unknown;
    await act(async () => {
      pressed = button.props.onPress();
      await pressed;
    });
    expect(pressed).toBeInstanceOf(Promise);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(mockGeneralError).toHaveBeenCalledTimes(1);
    mockGeneralError.mockClear();
  }
);
