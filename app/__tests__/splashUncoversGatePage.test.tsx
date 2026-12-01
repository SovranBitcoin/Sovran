/**
 * The boot splash and a page shown in place of the wallet home.
 *
 * The splash waits for the wallet home's QR button so it can morph into it.
 * On a first launch the app shows the Terms page instead, which was ready
 * after two seconds and stayed covered for nine while the splash waited out
 * its eight-second fallback. A page the gate shows in place of the wallet
 * says so, and the splash uncovers it at once.
 */
import { act, render, screen } from '@testing-library/react-native';
import { useLayoutEffect } from 'react';
import { useReducedMotion } from 'react-native-reanimated';
import { StyleSheet } from 'react-native';
import * as SplashScreen from 'expo-splash-screen';

import { NativeSplashLayoutGate } from '@/shared/blocks/NativeSplashLayoutGate';
import GlobalMigrationGate from '@/shared/blocks/GlobalMigrationGate';
import { migrateThenLoad } from '@/shared/lib/migrations/migrateThenLoad';
import { initializationStages } from '@/runtime/initializationStages';
import { log } from '@/shared/lib/logger';
import {
  getBootMorphCompleted,
  getBootSplashHandoff,
  registerQRButtonRemeasure,
  setQRButtonAnchor,
  useShownInsteadOfWallet,
} from '@/shared/lib/qrButtonAnchor';

jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  ...jest.requireActual('react-native-reanimated'),
  useReducedMotion: jest.fn(() => false),
}));
jest.mock('expo-splash-screen', () => ({ hideAsync: jest.fn(async () => true) }));
jest.mock('expo-linear-gradient', () => ({ LinearGradient: () => null }));
jest.mock('assets/icons', () => ({ __esModule: true, default: () => null }));
jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: () => ['black'] }));
// Under Jest the app's `Image` is the web one, which cannot size a bundled asset.
jest.mock('react-native-web/dist/exports/Image', () => {
  const actual = jest.requireActual('react-native-web/dist/exports/Image');
  actual.default.resolveAssetSource = () => ({ width: 2048, height: 2048 });
  return actual;
});

jest.mock('@/shared/lib/migrations/migrateThenLoad', () => ({ migrateThenLoad: jest.fn() }));
jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  signalMigrationsComplete: jest.fn(),
}));
jest.mock('@/shared/blocks/StartupFailedScreen', () => ({ StartupFailedScreen: () => null }));

function MeasuredButton() {
  useLayoutEffect(() => {
    setQRButtonAnchor({ x: 120, y: 350, width: 64, height: 64, borderRadius: 12 });
    return () => setQRButtonAnchor(null);
  }, []);
  return null;
}

function GatePage() {
  useShownInsteadOfWallet();
  return null;
}

/** The root view reporting its layout is what lets the native splash go. */
function layOutRoot(width = 390, height = 844) {
  const [root] = screen.UNSAFE_root.findAll((node) => typeof node.props.onLayout === 'function');
  act(() => {
    root.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width, height } } });
  });
}

describe('the boot splash over a page shown in place of the wallet home', () => {
  let info: jest.SpyInstance;
  const splashGone = () => info.mock.calls.some(([event]) => event === 'splash.gone');

  beforeEach(() => {
    jest.useFakeTimers();
    initializationStages.resetStages();
    initializationStages.cancelResetStages();
    jest.mocked(useReducedMotion).mockReturnValue(false);
    info = jest.spyOn(log, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    act(() => setQRButtonAnchor(null));
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('uses the laid-out viewport when dimensions were empty on the first render', () => {
    jest.mocked(SplashScreen.hideAsync).mockClear();
    render(<NativeSplashLayoutGate>{null}</NativeSplashLayoutGate>);
    layOutRoot(0, 0);
    expect(SplashScreen.hideAsync).not.toHaveBeenCalled();
    layOutRoot();
    expect(SplashScreen.hideAsync).toHaveBeenCalledTimes(1);
    const [overlay] = screen.UNSAFE_root.findAllByProps({ testID: 'boot-splash-overlay' });
    expect(StyleSheet.flatten(overlay.props.style).width).toBe(844);
    expect(StyleSheet.flatten(overlay.props.style).transitionDuration).toBe('0ms');
  });

  it('docks on cold start when a global migration outlasts the QR timeout', async () => {
    let finish!: () => void;
    jest.mocked(migrateThenLoad).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    render(
      <NativeSplashLayoutGate>
        <GlobalMigrationGate>
          <MeasuredButton />
        </GlobalMigrationGate>
      </NativeSplashLayoutGate>
    );
    layOutRoot();
    const remeasure = jest.fn();
    let off!: () => void;
    act(() => {
      off = registerQRButtonRemeasure(remeasure);
    });
    act(() => jest.advanceTimersByTime(11000));
    act(() => off());
    expect(remeasure).not.toHaveBeenCalled();
    await act(async () => finish());
    act(() => jest.advanceTimersByTime(150));
    expect(getBootSplashHandoff()).toBe(true);
    expect(getBootMorphCompleted()).toBe(false);
    act(() => jest.advanceTimersByTime(780));
    expect(info).toHaveBeenCalledWith('splash.gone', { by: 'morph' });
  });

  it.each(['deep link', 'recovery page', 'failed migration'] as const)(
    'uncovers a %s after slow storage startup without a wallet button',
    async (destination) => {
      let finish!: () => void;
      jest.mocked(migrateThenLoad).mockImplementationOnce(
        () =>
          new Promise<void>((resolve, reject) => {
            finish =
              destination === 'failed migration'
                ? () => reject(new Error('cannot read storage'))
                : resolve;
          })
      );
      render(
        <NativeSplashLayoutGate>
          <GlobalMigrationGate>
            {destination === 'recovery page' ? <GatePage /> : null}
          </GlobalMigrationGate>
        </NativeSplashLayoutGate>
      );
      layOutRoot();
      act(() => jest.advanceTimersByTime(11000));
      expect(getBootSplashHandoff()).toBe(false);
      await act(async () => finish());
      // An alternate screen / reported failure is actionable immediately.
      // A route without a button gets one final native layout opportunity.
      if (destination === 'deep link') act(() => jest.advanceTimersByTime(500));
      expect(getBootSplashHandoff()).toBe(true);
      act(() => jest.advanceTimersByTime(780));
      expect(info).toHaveBeenCalledWith('splash.gone', { by: 'fade' });
    }
  );

  it('hands off to a measured wallet immediately with reduced motion', () => {
    jest.mocked(useReducedMotion).mockReturnValue(true);
    render(
      <NativeSplashLayoutGate>
        <MeasuredButton />
      </NativeSplashLayoutGate>
    );
    layOutRoot();
    expect(getBootMorphCompleted()).toBe(true);
    expect(getBootSplashHandoff()).toBe(true);
  });

  it('uncovers the page within a second instead of waiting for a QR button', () => {
    render(
      <NativeSplashLayoutGate>
        <GatePage />
      </NativeSplashLayoutGate>
    );
    layOutRoot();

    act(() => {
      jest.advanceTimersByTime(1000);
    });

    expect(splashGone()).toBe(true);
  });

  it('exposes the currently covering overlay again after a completed cycle remounts', () => {
    // The node preset renders RN Web host elements, which translate testID to data-testid.
    const overlayMounted = () =>
      screen.UNSAFE_root.findAll(
        (node) => node.type === 'div' && node.props['data-testid'] === 'boot-splash-overlay'
      ).length > 0;
    const gate = (key: string) => (
      <NativeSplashLayoutGate key={key}>
        <GatePage />
      </NativeSplashLayoutGate>
    );
    render(gate('first'));
    expect(overlayMounted()).toBe(true);
    layOutRoot();
    act(() => jest.advanceTimersByTime(1000));
    expect(overlayMounted()).toBe(false);
    expect(splashGone()).toBe(true);

    screen.unmount();
    render(gate('second'));
    expect(overlayMounted()).toBe(true);
    expect(getBootMorphCompleted()).toBe(false);
    expect(getBootSplashHandoff()).toBe(false);
    layOutRoot();
    act(() => jest.advanceTimersByTime(1000));
    expect(overlayMounted()).toBe(false);
  });

  it('morphs once the wallet publishes its QR anchor and signals completion after docking', () => {
    render(<NativeSplashLayoutGate>{null}</NativeSplashLayoutGate>);
    layOutRoot();
    act(() => {
      setQRButtonAnchor({ x: 120, y: 350, width: 72, height: 72, borderRadius: 16 });
    });
    act(() => jest.advanceTimersByTime(600));

    expect(getBootSplashHandoff()).toBe(true);
    expect(getBootMorphCompleted()).toBe(false);
    expect(splashGone()).toBe(false);

    act(() => jest.advanceTimersByTime(800));
    expect(getBootMorphCompleted()).toBe(true);
    expect(info).toHaveBeenCalledWith('splash.gone', { by: 'morph' });
  });

  describe('once the wallet has laid out its QR button', () => {
    const at = (y: number) =>
      act(() => setQRButtonAnchor({ x: 120, y, width: 72, height: 72, borderRadius: 16 }));
    const wait = (ms: number) => act(() => void jest.advanceTimersByTime(ms));

    it('morphs when the button has been still for 150 ms', () => {
      render(<NativeSplashLayoutGate>{null}</NativeSplashLayoutGate>);
      layOutRoot();
      at(350);
      wait(149);
      expect(getBootSplashHandoff()).toBe(false);
      wait(1);
      expect(getBootSplashHandoff()).toBe(true);
    });

    it('waits for a button that moves, and no longer than 500 ms for one that never stops', () => {
      render(<NativeSplashLayoutGate>{null}</NativeSplashLayoutGate>);
      layOutRoot();
      at(350);
      wait(100);
      at(300);
      wait(140);
      expect(getBootSplashHandoff()).toBe(false);
      for (let moved = 0; moved < 5; moved++) {
        at(290 - moved * 10);
        wait(50);
      }
      expect(getBootSplashHandoff()).toBe(false);
      wait(10);
      expect(getBootSplashHandoff()).toBe(true);
    });

    describe('while it docks', () => {
      const TILE = { x: 120, width: 72, height: 72, borderRadius: 16 };
      /** Where the overlay is headed. */
      const dockedAt = () => {
        const [overlay] = screen.UNSAFE_root.findAll(
          (node) => node.type === 'div' && node.props['data-testid'] === 'boot-splash-overlay'
        );
        return overlay && parseFloat(StyleSheet.flatten(overlay.props.style).top);
      };
      let measured = { ...TILE, y: 350 };
      let measurements = 0;
      let unregister: () => void;
      beforeEach(() => {
        measured = { ...TILE, y: 350 };
        measurements = 0;
        unregister = registerQRButtonRemeasure(() => {
          measurements += 1;
          setQRButtonAnchor(measured);
        });
        at(350);
        render(<NativeSplashLayoutGate>{null}</NativeSplashLayoutGate>);
        layOutRoot();
        wait(150);
        expect(getBootSplashHandoff()).toBe(true);
      });
      afterEach(() => {
        act(() => unregister());
      });

      it('follows a button a late wallpaper or inset moves, though nothing is laid out again', () => {
        wait(300);
        measured = { ...TILE, y: 300 };
        wait(60);
        expect(dockedAt()).toBe(300);
        wait(760);
        // The tween and its timer started again together.
        expect(getBootMorphCompleted()).toBe(false);
        wait(60);
        expect(getBootMorphCompleted()).toBe(true);
      });

      it('is not led astray by the wallet growing in, which scales every measurement', () => {
        for (const scale of [1.08, 1.05, 1.01, 1.002]) {
          const edge = 72 * scale;
          measured = {
            x: 120 * scale,
            y: 350 * scale,
            width: edge,
            height: edge,
            borderRadius: 16,
          };
          wait(100);
          expect(dockedAt()).toBe(350);
        }
        measured = { ...TILE, y: 350 };
        wait(370);
        expect(dockedAt()).toBe(350);
        expect(getBootMorphCompleted()).toBe(false);
        // Not restarted: done 780 ms after it began.
        wait(20);
        expect(getBootMorphCompleted()).toBe(true);
      });

      it('measures until it has docked and not after', () => {
        const before = measurements;
        wait(700);
        expect(measurements - before).toBeGreaterThanOrEqual(13);
        wait(100);
        expect(getBootMorphCompleted()).toBe(true);
        const after = measurements;
        wait(1000);
        expect(measurements).toBe(after);
      });
    });

    it('continues waiting when the first layout disappears before it settles', () => {
      render(<NativeSplashLayoutGate>{null}</NativeSplashLayoutGate>);
      layOutRoot();
      at(350);
      wait(50);
      act(() => setQRButtonAnchor(null));
      wait(200);
      at(325);
      wait(150);
      wait(780);
      expect(info).toHaveBeenCalledWith('splash.gone', { by: 'morph' });
    });

    it('morphs to a button laid out before the splash began to wait', () => {
      at(350);
      render(<NativeSplashLayoutGate>{null}</NativeSplashLayoutGate>);
      layOutRoot();
      wait(150);
      expect(getBootSplashHandoff()).toBe(true);
    });
  });

  it('still waits for the wallet home when no such page is shown', () => {
    render(
      <NativeSplashLayoutGate>
        <></>
      </NativeSplashLayoutGate>
    );
    layOutRoot();

    act(() => {
      jest.advanceTimersByTime(7000);
    });
    expect(splashGone()).toBe(false);

    // The fallback for a wallet home that never arrives is unchanged: it gives
    // up at eight seconds, then fades.
    act(() => {
      jest.advanceTimersByTime(1500);
    });
    act(() => {
      jest.advanceTimersByTime(1000);
    });
    expect(splashGone()).toBe(true);
  });

  it('does not loop the splash when initialization is still running past the fallback timeout', () => {
    const overlayMounted = () =>
      screen.UNSAFE_root.findAll(
        (node) => node.type === 'div' && node.props['data-testid'] === 'boot-splash-overlay'
      ).length > 0;
    initializationStages.resetStages();
    try {
      render(
        <NativeSplashLayoutGate>
          <></>
        </NativeSplashLayoutGate>
      );
      layOutRoot();

      // Past the 8s fallback + fade: overlay unmounts and MUST NOT bounce back to await_init.
      act(() => jest.advanceTimersByTime(8_500));
      act(() => jest.advanceTimersByTime(1_000));
      expect(overlayMounted()).toBe(false);

      // Even after another full cycle, it stays unmounted while the same boot continues.
      act(() => jest.advanceTimersByTime(10_000));
      expect(overlayMounted()).toBe(false);

      // Once boot finishes (isInitializing -> false) and a profile switch resets stages
      // (isInitializing false -> true), the splash replays as expected.
      act(() => initializationStages.cancelResetStages());
      act(() => initializationStages.resetStages());
      expect(overlayMounted()).toBe(true);
    } finally {
      act(() => initializationStages.cancelResetStages());
    }
  });
});

it('keeps the splash over the outgoing wallet until the switch releases it', () => {
  jest.useFakeTimers();
  const anchor = { x: 120, y: 350, width: 72, height: 72, borderRadius: 16 };
  try {
    render(<NativeSplashLayoutGate>{null}</NativeSplashLayoutGate>);
    layOutRoot();
    act(() => setQRButtonAnchor(anchor));
    act(() => jest.advanceTimersByTime(600));
    act(() => jest.advanceTimersByTime(800));
    expect(getBootMorphCompleted()).toBe(true);

    act(() => initializationStages.holdForProfileSwitch());
    act(() => jest.advanceTimersByTime(9000));
    expect(getBootSplashHandoff()).toBe(false);
    expect(getBootMorphCompleted()).toBe(false);

    act(() => initializationStages.cancelResetStages());
    act(() => jest.advanceTimersByTime(600));
    act(() => jest.advanceTimersByTime(800));
    expect(getBootMorphCompleted()).toBe(true);
  } finally {
    act(() => initializationStages.cancelResetStages());
    act(() => setQRButtonAnchor(null));
    jest.useRealTimers();
  }
});
