/**
 * @jest-environment node
 *
 * Characterization of the Delete Account screen's handling of the deletion
 * result. The profile orchestrator that erases the device, the slider gesture,
 * the router and the UI kit are replaced; the screen's own handler runs as is.
 */

import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import { DeleteScreen } from '@/features/settings/screens/DeleteScreen';
import { guardedRouter } from '@/shared/hooks/useGuardedRouter';
import { log } from '@/shared/lib/logger';
import { deleteAllProfiles } from '@/shared/lib/profile/profileSessionOrchestrator';

jest.mock('@/shared/lib/profile/profileSessionOrchestrator', () => ({
  deleteAllProfiles: jest.fn(),
}));
jest.mock('@/shared/hooks/useGuardedRouter', () => ({ guardedRouter: { back: jest.fn() } }));
jest.mock('@/shared/lib/logger', () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  useLifecycleLogger: jest.fn(),
}));
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (tokens: string | readonly string[]) =>
    typeof tokens === 'string' ? 'white' : tokens.map(() => 'white'),
}));
jest.mock('@/shared/styles/appStyle', () => ({
  useStylePaint: () => ({
    style: { space: { pad: 16, related: 8 } },
    text: { primary: 'white', secondary: 'white' },
  }),
}));
jest.mock('@/shared/lib/color', () => ({ withAlpha: (color: string) => color }));
jest.mock('@/shared/ui/composed/SlideToConfirm', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  return {
    SlideToConfirm: (props: { onConfirm: () => unknown; testID?: string }) =>
      ReactActual.createElement('MockSlideToConfirm', props),
  };
});
jest.mock('@/shared/ui/primitives/Button', () => ({ Button: 'MockButton' }));
jest.mock('assets/icons', () => ({ __esModule: true, default: () => null }));
jest.mock('@/shared/ui/composed/Screen', () => ({
  Screen: ({ children }: React.PropsWithChildren) => children,
}));
jest.mock('@/shared/ui/composed/ScreenScrollView', () => ({
  ScreenScrollView: ({ children }: React.PropsWithChildren) => children,
}));
jest.mock('@/shared/ui/composed/Surface', () => ({
  Surface: ({ children }: React.PropsWithChildren) => children,
}));
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: 'MockText' }));
jest.mock('@/shared/ui/primitives/View/View', () => ({ View: 'MockView' }));
jest.mock('@/shared/ui/primitives/View/VStack', () => ({ VStack: 'MockVStack' }));

const mockedDelete = jest.mocked(deleteAllProfiles);
const mockedLogInfo = jest.mocked(log.info);

let renderer: TestRenderer.ReactTestRenderer;

async function mount(): Promise<void> {
  await act(async () => {
    renderer = TestRenderer.create(<DeleteScreen />);
  });
}

function confirmSlide(): Promise<void> {
  const slider = renderer.root.find((n) => n.props.testID === 'settings-delete-slider');
  return slider.props.onConfirm() as Promise<void>;
}

function completeLogged(): boolean {
  return mockedLogInfo.mock.calls.some(([event]) => event === 'settings.delete.complete');
}

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(() => {
  act(() => renderer?.unmount());
});

describe('DeleteScreen', () => {
  it('erases every profile once per confirmed slide and logs completion', async () => {
    mockedDelete.mockResolvedValueOnce('deleted');
    await mount();

    await act(async () => confirmSlide());

    expect(mockedDelete).toHaveBeenCalledTimes(1);
    expect(completeLogged()).toBe(true);
  });

  it('records the confirmation first and completion only once the deletion settles', async () => {
    let finish!: (value: 'deleted') => void;
    mockedDelete.mockReturnValueOnce(new Promise<'deleted'>((resolve) => (finish = resolve)));
    await mount();

    let pending!: Promise<void>;
    await act(async () => {
      pending = confirmSlide();
    });
    expect(log.warn).toHaveBeenCalledWith('settings.delete.confirmed', {
      reason: 'user_initiated_slide_to_delete',
    });
    expect(completeLogged()).toBe(false);

    await act(async () => {
      finish('deleted');
      await pending;
    });
    expect(completeLogged()).toBe(true);
  });

  it('says a refused deletion did not finish and offers the slider again', async () => {
    mockedDelete.mockResolvedValueOnce('failed');
    await mount();
    const sliderBefore = renderer.root.find((n) => n.props.testID === 'settings-delete-slider');

    await act(async () => confirmSlide());

    expect(mockedDelete).toHaveBeenCalledTimes(1);
    expect(completeLogged()).toBe(false);
    expect(log.error).toHaveBeenCalledWith('settings.delete.failed');
    expect(JSON.stringify(renderer.toJSON())).toContain('Delete could not finish');
    // A fresh slider: the spent one has no way back to the start.
    const sliderAfter = renderer.root.find((n) => n.props.testID === 'settings-delete-slider');
    expect(sliderAfter).not.toBe(sliderBefore);

    mockedDelete.mockResolvedValueOnce('deleted');
    await act(async () => confirmSlide());
    expect(mockedDelete).toHaveBeenCalledTimes(2);
    expect(completeLogged()).toBe(true);
  });

  it('offers no way past a deletion that failed for a passing reason', async () => {
    mockedDelete.mockResolvedValue('failed');
    await mount();

    await act(async () => confirmSlide());
    await act(async () => confirmSlide());

    expect(mockedDelete.mock.calls).toEqual([[undefined], [undefined]]);
    expect(JSON.stringify(renderer.toJSON())).not.toContain('damaged');
  });

  describe('when a damaged record stops the deletion', () => {
    const screenText = () => JSON.stringify(renderer.toJSON());

    it('says nothing was deleted and that Sovran cannot check everything', async () => {
      mockedDelete.mockResolvedValueOnce('damaged');
      await mount();

      await act(async () => confirmSlide());

      expect(mockedDelete).toHaveBeenCalledTimes(1);
      expect(mockedDelete).toHaveBeenCalledWith(undefined);
      expect(completeLogged()).toBe(false);
      expect(screenText()).toContain('Nothing was deleted');
      expect(screenText()).toContain('cannot check that it would delete everything');
      expect(screenText()).not.toContain('Try again');
    });

    it('says what may be left before the second slide, which deletes what can be found', async () => {
      mockedDelete.mockResolvedValueOnce('damaged');
      await mount();
      await act(async () => confirmSlide());

      expect(screenText()).toContain('may stay in this phone');
      const slider = renderer.root.find((n) => n.props.testID === 'settings-delete-slider');
      expect(slider.props.label).toBe('Swipe to delete anyway →');

      mockedDelete.mockResolvedValueOnce('deleted');
      await act(async () => confirmSlide());

      expect(mockedDelete).toHaveBeenLastCalledWith({ pastDamagedRecords: true });
      expect(completeLogged()).toBe(true);
    });
  });

  it('lets a failed deletion reject out of the slide handler without logging completion', async () => {
    mockedDelete.mockRejectedValueOnce(new Error('keychain unavailable'));
    await mount();

    await act(async () => {
      await expect(confirmSlide()).rejects.toThrow('keychain unavailable');
    });

    expect(completeLogged()).toBe(false);
  });

  it('goes back without deleting when Cancel is pressed', async () => {
    await mount();

    const cancel = renderer.root.find((n) => n.props.testID === 'settings-delete-cancel');
    await act(async () => {
      cancel.props.onPress();
    });

    expect(guardedRouter.back).toHaveBeenCalledTimes(1);
    expect(mockedDelete).not.toHaveBeenCalled();
  });
});
