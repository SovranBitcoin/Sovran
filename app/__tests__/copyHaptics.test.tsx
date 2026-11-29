/**
 * @jest-environment node
 *
 * A press whose outcome is a popup with its own haptic (a copy's success)
 * opts out of the press-in tap, so one copy buzzes once. Each control below
 * is a copy surface; the rest of the copy sites are checked at the source.
 */

import fs from 'fs';
import React from 'react';
import path from 'path';
import { act, fireEvent, render, screen } from '@testing-library/react-native';

import { CopyableValue } from '@/shared/ui/composed/CopyableValue';
import { PaymentInfo } from '@/shared/blocks/PaymentInfo';
import { CreqCustomizationCard } from '@/features/receive/components/CreqCustomizationCard';
import { outcomeHaptic } from '@/shared/ui/primitives/Haptics';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockImpact = jest.fn(async (_style?: string) => {});
const mockNotification = jest.fn(async (_type?: string) => {});
jest.mock('expo-haptics', () => ({
  impactAsync: (style?: string) => mockImpact(style),
  selectionAsync: jest.fn(async () => {}),
  notificationAsync: (type?: string) => mockNotification(type),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning', Error: 'error' },
}));
jest.mock('@/shared/lib/logger', () => {
  const quiet = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return {
    log: quiet,
    Log: ({ children }: { children?: React.ReactNode }) => children,
    paymentLog: quiet,
    popupLog: quiet,
    storeLog: quiet,
    redactError: (error: unknown) => error,
  };
});
// eslint-disable-next-line no-restricted-syntax -- parseable theme fixture color
const mockHex = '#000000';
const mockSetString = jest.fn(async (_text: string) => true);
jest.mock('expo-clipboard', () => ({ setStringAsync: (text: string) => mockSetString(text) }));
// The real toasts run; the engine only plays the haptic its severity earns.
jest.mock('@/shared/lib/popup/popups/engine', () => ({
  popup: ({ type }: { type?: 'success' | 'warning' | 'error' | 'info' }) =>
    (
      jest.requireActual('@/shared/ui/primitives/Haptics') as {
        outcomeHaptic: typeof outcomeHaptic;
      }
    ).outcomeHaptic(type),
}));
jest.mock('@/shared/lib/popup/popups/actionSheets', () => ({ openProfileImportMenu: jest.fn() }));
jest.mock('@/shared/lib/popup/popups/sendMemoSheet', () => ({ sendMemoPopup: jest.fn() }));
jest.mock('@/shared/lib/popup/popups/emojiPicker', () => ({ copyTokenAsEmoji: jest.fn() }));
jest.mock('@/shared/lib/popup/popups/actionMenu', () => ({
  actionMenuPopup: jest.fn(),
  replaceActionMenuPopup: jest.fn(),
}));
jest.mock('@/shared/lib/popup/popups/payment', () => ({}));
jest.mock('@/shared/lib/popup/popups/bridge', () => ({ showActionSheet: jest.fn() }));
jest.mock('@/shared/ui/composed/QRCode', () => ({
  // The touch lands on the QR; the press bubbles up to the control around it.
  AnimatedQRCode: () => {
    const { View } = jest.requireActual<typeof import('react-native')>('react-native');
    return jest.requireActual<typeof import('react')>('react').createElement(View, {
      accessibilityLabel: 'QR code',
    });
  },
  QRSpeedControls: () => null,
  SPEED_PRESETS: [{ label: 'x', intervalMs: 1 }],
  DENSITY_PRESETS: [{ label: 'x', fragmentSize: 1 }],
  DEFAULT_SPEED_INDEX: 0,
  DEFAULT_DENSITY_INDEX: 0,
}));
jest.mock('@/shared/ui/composed/QRCodeFrame', () => ({
  PAYMENT_QR_PADDING: 0,
  PaymentQRCodePlaceholder: () => null,
}));
jest.mock('@/shared/lib/qr', () => ({
  ANIMATE_THRESHOLD: 1_000_000,
  expectedQrPayloadLength: () => 10,
  rememberQrPayloadLength: jest.fn(),
}));
jest.mock('@/shared/ui/composed/Surface', () => ({
  Surface: ({ children }: { children?: React.ReactNode }) => children,
}));
jest.mock('@/shared/ui/composed/MintIcon', () => ({ MintIcon: () => null }));
jest.mock('@/shared/ui/primitives/Switch', () => ({ Switch: () => null }));
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (tokens: string | string[]) =>
    Array.isArray(tokens) ? tokens.map(() => mockHex) : mockHex,
}));
jest.mock('@/shared/lib/color', () => ({
  ...jest.requireActual('@/shared/lib/color'),
  withAlpha: (color: string) => color,
}));
jest.mock('assets/icons', () => ({ __esModule: true, default: () => null }));

beforeEach(() => {
  mockImpact.mockClear();
  mockNotification.mockClear();
  mockSetString.mockReset();
  mockSetString.mockResolvedValue(true);
});

const pressIn = (label: string) =>
  act(() => {
    fireEvent(screen.getByLabelText(label), 'pressIn');
  });
const press = (label: string) =>
  act(async () => {
    fireEvent.press(screen.getByLabelText(label));
  });

/** One copy control: tap, then exactly one outcome haptic and no press tap. */
async function expectOneOutcome(label: string) {
  pressIn(label);
  expect(mockImpact).not.toHaveBeenCalled();
  await press(label);
  expect(mockImpact).not.toHaveBeenCalled();
  expect(mockNotification.mock.calls).toEqual([['success']]);

  mockNotification.mockClear();
  mockSetString.mockRejectedValueOnce(new Error('clipboard unavailable'));
  await press(label);
  expect(mockImpact).not.toHaveBeenCalled();
  expect(mockNotification.mock.calls).toEqual([['error']]);
}

describe('copy surfaces end in exactly one outcome haptic', () => {
  it('CopyableValue: success, then a rejected clipboard', async () => {
    render(<CopyableValue value="npub1abc" copyTarget="npub" />);
    await expectOneOutcome('Copy npub');
  });

  it('the payment QR: success, then a rejected clipboard', async () => {
    render(<PaymentInfo unit="sat" data="lnbc1abc" copyTarget="lightningInvoice" />);
    await expectOneOutcome('QR code');
  });

  it('the creq Copy row: success, then a rejected clipboard', async () => {
    render(
      <CreqCustomizationCard
        encodedRequest="creqA1"
        muted={mockHex}
        mintSelection={
          {
            options: [],
            needsExclusionReset: false,
            hasP2pkCapableMint: false,
          } as unknown as React.ComponentProps<typeof CreqCustomizationCard>['mintSelection']
        }
        p2pkLockOn={false}
        onP2pkLockChange={jest.fn()}
        onMintToggle={jest.fn()}
      />
    );
    await expectOneOutcome('Copy payment request');
  });

  // Surfaces too heavy to render here: the press haptic must stay opted out.
  it.each([
    ['shared/ui/composed/CopyRequestCard.tsx', 'haptics={false}'],
    ['shared/blocks/PaymentInfo.tsx', 'haptics={false}'],
    ['features/settings/components/ProfileDetailsScreen.tsx', 'haptics={false}'],
    ['features/user/screens/UserProfileScreen.tsx', "item.key === 'website' ? undefined : false"],
    ['features/receive/screens/ReceiveScreen.tsx', 'haptics: false'],
    ['features/receive/screens/OnchainReceiveScreen.tsx', 'haptics: false'],
    ['features/receive/screens/LightningReceiveScreen.tsx', 'haptics: false'],
    ['features/settings/screens/SettingsKeyringScreen.tsx', 'haptics={false}'],
    ['features/receive/screens/ReceiveRailListScreen.tsx', 'haptics={railRowHaptics('],
  ])('%s opts its copy press out of the tap', (file, expected) => {
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    expect(source).toContain(expected);
  });
});
