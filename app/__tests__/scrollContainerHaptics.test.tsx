/**
 * @jest-environment node
 *
 * A press-in haptic fires before a scroll takes the touch, so every control
 * inside a scrolling surface taps on release. The shared containers provide
 * that through ScrollHapticsBoundary; a scroller that renders pressables
 * without it would buzz at the start of every scroll.
 */

import fs from 'fs';
import path from 'path';
import { act, fireEvent, render, screen } from '@testing-library/react-native';

import { ScreenScrollView } from '@/shared/ui/composed/ScreenScrollView';
import { Pressable } from '@/shared/ui/primitives/Pressable';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockImpact = jest.fn(async (_style?: string) => {});
jest.mock('expo-haptics', () => ({
  impactAsync: (style?: string) => mockImpact(style),
  selectionAsync: jest.fn(async () => {}),
  notificationAsync: jest.fn(async () => {}),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning', Error: 'error' },
}));
jest.mock('@/shared/lib/logger', () => {
  const quiet = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { log: quiet };
});
jest.mock('@/shared/hooks/useScreenInsets', () => ({
  useScreenContentPadding: () => ({ headerPadding: 0, contentPadding: { paddingBottom: 0 } }),
}));

beforeEach(() => mockImpact.mockClear());

describe('scroll containers', () => {
  it('ScreenScrollView holds its pressables back to the release', async () => {
    render(
      <ScreenScrollView>
        <Pressable accessibilityLabel="row" onPress={jest.fn()} />
      </ScreenScrollView>
    );
    act(() => {
      fireEvent(screen.getByLabelText('row'), 'pressIn');
    });
    expect(mockImpact).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.press(screen.getByLabelText('row'));
    });
    expect(mockImpact).toHaveBeenCalledTimes(1);
  });

  // Scrollers that cannot render under jest-node (FlashList, native sheets):
  // each must still wrap its scroller in the boundary.
  it.each([
    'shared/ui/composed/List.tsx',
    'shared/ui/composed/Sheet.tsx',
    'shared/ui/composed/ModalLayoutWrapper.tsx',
    'shared/ui/composed/PillTabs.tsx',
    'shared/ui/composed/SectionAnchorList.tsx',
    'shared/ui/composed/chat/ChatScreen.tsx',
    'shared/ui/composed/search/RecentPeopleSearchStrip.tsx',
    'navigation/AccountSwitcherDrawer.tsx',
    'features/transactions/components/Transactions.tsx',
    'features/transactions/components/MonthSelector.tsx',
    'features/transactions/screens/FiltersScreen.tsx',
    'features/mint/components/MintCurrencyTabs.tsx',
    'features/theme/components/AlbumPillTabs.tsx',
    'features/theme/screens/GalleryScreen.tsx',
    'features/theme/screens/ThemePreviewScreen.tsx',
  ])('%s wraps its scroller in ScrollHapticsBoundary', (file) => {
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    expect(source).toContain('<ScrollHapticsBoundary>');
  });
});
