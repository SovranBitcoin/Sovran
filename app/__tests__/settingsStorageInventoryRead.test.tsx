/**
 * @jest-environment node
 *
 * The storage inventory's read states: before the snapshot lands, and when it
 * fails, the sections do not claim that nothing is stored.
 */
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import { SettingsStorageScreen } from '@/features/settings/screens/SettingsStorageScreen';

const mockSnapshot = jest.fn();

function mockHost(name: string) {
  return (props: Record<string, unknown>) => {
    const R = jest.requireActual<typeof import('react')>('react');
    return R.createElement(name, props, props.children as React.ReactNode);
  };
}
jest.mock('@/shared/lib/debug/storageInventory', () => ({
  getFullAsyncStorageDump: jest.fn(),
  getStorageInventorySnapshot: (...args: unknown[]) => mockSnapshot(...args),
}));
jest.mock('@/shared/lib/cashu/cocoFeedback', () => ({ buildCocoFeedbackReport: jest.fn() }));
jest.mock('@/shared/lib/logger', () => ({
  log: { error: jest.fn(), info: jest.fn(), warn: jest.fn() },
  useLifecycleLogger: jest.fn(),
  exportLogFile: jest.fn(),
  clearLogFile: jest.fn(),
  getLogFileInfo: () => ({ exists: false, bytes: 0 }),
}));
// One profiles array: a new one each render would reload the snapshot forever.
const mockProfiles = { profiles: [] as unknown[] };
jest.mock('@/shared/stores/global/profileStore', () => ({
  useProfileStore: (select: (state: { profiles: unknown[] }) => unknown) => select(mockProfiles),
}));
jest.mock('@/shared/stores/global/settingsStore', () => ({
  useSettingsStore: (select: (state: Record<string, unknown>) => unknown) =>
    select({ fileLoggingEnabled: false, setFileLoggingEnabled: jest.fn() }),
}));
jest.mock('@/shared/styles/appStyle', () => ({
  useStylePaint: () => ({ style: { space: { pad: 16, item: 8 } } }),
}));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));
jest.mock('@/shared/ui/primitives/Haptics', () => ({ EnhancedHaptics: {} }));
jest.mock('@/shared/ui/composed/ScreenScrollView', () => ({
  ScreenScrollView: mockHost('ScrollView'),
}));
jest.mock('@/shared/ui/composed/Screen', () => ({ Screen: mockHost('Screen') }));
jest.mock('@/shared/ui/composed/Surface', () => ({ Surface: mockHost('Surface') }));
jest.mock('@/shared/ui/primitives/PillButton', () => ({
  PillButton: Object.assign(mockHost('PillButton'), { Label: mockHost('Label') }),
}));
jest.mock('@/shared/ui/primitives/Button', () => ({ Button: mockHost('Button') }));
jest.mock('@/shared/ui/primitives/Switch', () => ({ Switch: mockHost('Switch') }));
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: mockHost('Text') }));
jest.mock('@/shared/ui/primitives/View/View', () => ({ View: mockHost('View') }));

let renderer: TestRenderer.ReactTestRenderer;
afterEach(() => {
  act(() => renderer?.unmount());
});

// Every text on screen, joined (props hold elements, so no JSON of the tree).
const json = () =>
  renderer.root
    .findAll((node) => String(node.type) === 'Text')
    .map((node) => [node.props.children].flat().join(''))
    .join('\n');
const EMPTY_CLAIMS = [
  'No persisted Zustand keys found.',
  'No probed SecureStore keys currently exist.',
  'No coco database files currently exist.',
  '0 of 0 probed keys',
];

it('claims nothing is stored neither while the snapshot loads nor after it fails', async () => {
  let fail!: (error: Error) => void;
  mockSnapshot.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
  await act(async () => {
    renderer = TestRenderer.create(<SettingsStorageScreen />);
  });
  for (const claim of EMPTY_CLAIMS) expect(json()).not.toContain(claim);

  await act(async () => fail(new Error('storage unavailable')));
  expect(json()).toContain('storage unavailable');
  for (const claim of EMPTY_CLAIMS) expect(json()).not.toContain(claim);
});

it('shows the sections once the snapshot lands', async () => {
  mockSnapshot.mockResolvedValueOnce({
    zustand: {
      existingGlobalStoreKeys: [],
      existingProfileStoreKeys: [],
      existingLegacyBareProfileKeys: [],
      existingUncategorizedStoreKeys: [],
    },
    secureStore: [{ key: 'user_mnemonic', exists: true }],
    cocoDatabases: [],
    cocoBackups: [],
  });
  await act(async () => {
    renderer = TestRenderer.create(<SettingsStorageScreen />);
  });
  expect(json()).toContain('1 of 1 probed keys');
  expect(json()).toContain('No coco database files currently exist.');
});
