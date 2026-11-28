/**
 * @jest-environment node
 *
 * A press whose outcome is a popup with its own haptic (a copy's success)
 * opts out of the press-in tap, so one copy buzzes once. Each control below
 * is a copy surface; the rest of the copy sites are checked at the source.
 */

import fs from 'fs';
import path from 'path';
import { act, fireEvent, render, screen } from '@testing-library/react-native';

import { CopyableValue } from '@/shared/ui/composed/CopyableValue';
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
    paymentLog: quiet,
    popupLog: quiet,
    storeLog: quiet,
    redactError: (error: unknown) => error,
  };
});
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }));
// The real copyPopup raises a success toast whose haptic is outcomeHaptic.
jest.mock('@/shared/lib/popup', () => ({
  copyPopup: () =>
    (
      jest.requireActual('@/shared/ui/primitives/Haptics') as {
        outcomeHaptic: typeof outcomeHaptic;
      }
    ).outcomeHaptic('success'),
}));
jest.mock('@/shared/hooks/useThemeColor', () => ({
  // eslint-disable-next-line no-restricted-syntax -- parseable theme fixture color
  useThemeColor: () => '#000000',
}));
jest.mock('@/shared/lib/color', () => ({
  ...jest.requireActual('@/shared/lib/color'),
  withAlpha: (color: string) => color,
}));
jest.mock('assets/icons', () => ({ __esModule: true, default: () => null }));

beforeEach(() => {
  mockImpact.mockClear();
  mockNotification.mockClear();
});

describe('copy surfaces buzz once', () => {
  it('CopyableValue fires only the copy success, not a tap before it', async () => {
    render(<CopyableValue value="npub1abc" copyTarget="npub" testID="copy" />);
    act(() => {
      fireEvent(screen.getByLabelText('Copy npub'), 'pressIn');
    });
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Copy npub'));
    });
    expect(mockImpact).not.toHaveBeenCalled();
    expect(mockNotification.mock.calls).toEqual([['success']]);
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
