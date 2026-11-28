/** @jest-environment node */
import { popup } from '@/shared/lib/popup/popups/engine';

const mockNotification = jest.fn(async (_type?: string) => {});
jest.mock('expo-haptics', () => ({
  impactAsync: jest.fn(async () => {}),
  selectionAsync: jest.fn(async () => {}),
  notificationAsync: (type?: string) => mockNotification(type),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning', Error: 'error' },
}));
jest.mock('@/shared/lib/popup/popups/bridge', () => ({
  showToast: jest.fn(),
  showSheet: jest.fn(),
}));
jest.mock('@/shared/lib/popup/format', () => ({ flattenSegments: jest.fn() }));
jest.mock('@/shared/lib/logger', () => ({
  popupLog: { info: jest.fn() },
  log: { warn: jest.fn() },
}));

let now = 1_000_000;
beforeEach(() => {
  now += 60_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  mockNotification.mockClear();
});

const unsupported = () =>
  popup({
    message: 'Unsupported input',
    text: 'This input format is not supported.',
    type: 'error',
  });

describe('popup outcome haptics', () => {
  it('a QR held in view re-reporting "Unsupported input" buzzes once', () => {
    for (let frame = 0; frame < 6; frame += 1) {
      unsupported();
      now += 600;
    }
    expect(mockNotification.mock.calls).toEqual([['error']]);
  });

  it('buzzes again once the error has been quiet, and for a different error', () => {
    unsupported();
    now += 2500;
    unsupported();
    popup({ message: 'Balance too low', type: 'error' });
    expect(mockNotification.mock.calls).toEqual([['error'], ['error'], ['error']]);
  });

  it('every success still buzzes', () => {
    popup({ message: 'Copied', type: 'success' });
    popup({ message: 'Copied', type: 'success' });
    expect(mockNotification.mock.calls).toEqual([['success'], ['success']]);
  });
});
