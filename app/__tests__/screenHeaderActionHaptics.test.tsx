/**
 * Header back and close are navigation chrome and stay silent, as the system
 * back button is; other header actions tap lightly on press-in.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native';

import { ScreenHeaderAction } from '@/shared/ui/composed/ScreenHeaderAction';

const mockImpact = jest.fn(async (_style?: string) => {});
// eslint-disable-next-line no-restricted-syntax -- parseable theme fixture color
const mockHex = '#000000';
jest.mock('expo-haptics', () => ({
  impactAsync: (style?: string) => mockImpact(style),
  selectionAsync: jest.fn(async () => {}),
  notificationAsync: jest.fn(async () => {}),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning', Error: 'error' },
}));
jest.mock('@/shared/lib/version', () => ({ supportsLiquidGlass: () => false }));
jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: () => mockHex }));
jest.mock('@/shared/styles/appStyle', () => ({
  useControlChrome: () => ({ background: mockHex, border: mockHex }),
}));
jest.mock('assets/icons', () => ({ __esModule: true, default: () => null }), { virtual: true });

beforeEach(() => mockImpact.mockClear());

function touch(label: string) {
  act(() => {
    fireEvent(screen.getByLabelText(label), 'pressIn');
  });
}

it.each(['material-symbols:arrow-back-rounded', 'material-symbols:close-rounded'])(
  '%s is silent',
  (icon) => {
    render(<ScreenHeaderAction icon={icon} accessibilityLabel="Nav" onPress={jest.fn()} />);
    touch('Nav');
    expect(mockImpact).not.toHaveBeenCalled();
  }
);

it('another header action taps lightly', () => {
  render(
    <ScreenHeaderAction icon="fluent:add-24-filled" accessibilityLabel="Add" onPress={jest.fn()} />
  );
  touch('Add');
  expect(mockImpact.mock.calls).toEqual([['light']]);
});

it('an explicit haptics prop still wins on a close glyph', () => {
  render(
    <ScreenHeaderAction
      icon="material-symbols:close-rounded"
      accessibilityLabel="Close"
      haptics
      onPress={jest.fn()}
    />
  );
  touch('Close');
  expect(mockImpact.mock.calls).toEqual([['light']]);
});
