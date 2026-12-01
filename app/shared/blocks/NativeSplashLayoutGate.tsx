/**
 * @fileoverview Boot splash → wallet QR-button handoff.
 *
 * Wraps the app below the outer providers: hides the native splash once the
 * root view lays out, then covers the viewport with an overlay that morphs
 * into the wallet tab's QR button (or fades when no button publishes an
 * anchor). Replays on a profile switch. Lives outside the root route file so
 * `app/_layout.tsx` only composes providers and configures navigation.
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Image, StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import Animated, { useReducedMotion } from 'react-native-reanimated';
import * as SplashScreen from 'expo-splash-screen';
import { LinearGradient } from 'expo-linear-gradient';

import Icon from 'assets/icons';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { INVARIANT_WHITE, SPLASH_QR_BASE } from '@/shared/lib/brandColors';
import { initLog, log, useInitMount } from '@/shared/lib/logger';
import { useInitializationState } from '@/runtime/initializationStages';
import {
  dockTarget,
  getQRButtonAnchor,
  getWalletTabFocused,
  useQRButtonRemeasure,
  setBootMorphCompleted,
  setBootSplashHandoff,
  shouldFastForwardBootOverlay,
  subscribeQRButtonAnchor,
  subscribeWalletTabFocused,
  usePageInsteadOfWallet,
  type QRButtonAnchor,
} from '@/shared/lib/qrButtonAnchor';

const IOS_SPLASH_IMAGE_WIDTH = 390;
const REINIT_SPLASH_IMAGE = require('../../assets/brand/generated/symbol/black-on-transparent/2048x2048.png');
const REINIT_SPLASH_IMAGE_SIZE = Image.resolveAssetSource(REINIT_SPLASH_IMAGE);
const PROFILE_SWITCH_SPLASH_BOX_SIZE =
  REINIT_SPLASH_IMAGE_SIZE?.width && REINIT_SPLASH_IMAGE_SIZE?.height
    ? IOS_SPLASH_IMAGE_WIDTH * (REINIT_SPLASH_IMAGE_SIZE.height / REINIT_SPLASH_IMAGE_SIZE.width)
    : IOS_SPLASH_IMAGE_WIDTH;

const MORPH_DURATION_MS = 750;
// Reanimated CSS transitions on Android only accept predefined timing names.
// `ease-out` keeps the splash → QR-button morph soft without tripping runtime validation.
const MORPH_TIMING = 'ease-out';
// Maximum wait for a missing QR measurement while the app can show content.
const MORPH_FALLBACK_TIMEOUT_MS = 8000;
// The morph starts once the QR button has not moved for this long. The timer is
// re-armed whenever the anchor changes, and the button is measured throughout
// (below), so a late layout shift (iOS `contentInsetAdjustmentBehavior`,
// safe-area updates, wallpaper image load) is waited for.
const LAYOUT_STILL_MS = 150;
// A button that keeps moving is not waited for longer than this: the morph
// follows it from there (`dockTarget`).
const LAYOUT_SETTLE_CAP_MS = 500;
// Cap retargeting across layout shifts. A wallet that opens late still gets
// its first full tween after its initial measurement settles.
const OVERLAY_LIFETIME_CAP_MS = 10_000;
// Poll cadence for `measureInWindow`, until the splash has docked. Cheap call —
// the store dedupes redundant anchor publishes via field-level equality.
const LAYOUT_POLL_INTERVAL_MS = 50;
// UI-thread self-fade of the overlay's content after the tween docks. The JS
// completion timer that unmounts the overlay routinely fires 0.3–1.3s late on
// a congested boot thread, so the overlay must make itself invisible on the
// UI thread (transitionDelay = MORPH_DURATION_MS + DOCK_FADE_DELAY_MS) — the
// late timer then only performs the invisible unmount. The real QR button is
// already opaque underneath (it reveals at handoff, covered by the overlay
// for the whole tween), so the fade crosses identical pixels.
const DOCK_FADE_DELAY_MS = 100;
const DOCK_FADE_MS = 150;

// Native splash hides once our root has size. The JS overlay then docks to
// the wallet's measured button or fades to expose the alternate destination.
type SplashPhase = 'await_init' | 'await_anchor' | 'morphing' | 'fading' | 'unmounted';

export function NativeSplashLayoutGate({ children }: { children: React.ReactNode }) {
  useInitMount('NativeSplashLayoutGate');
  const { isInitializing, hasPendingBlockingStage, hasFailedStage, profileSwitchHeld } =
    useInitializationState();
  const reducedMotion = useReducedMotion();
  const pageInsteadOfWallet = usePageInsteadOfWallet();
  const remeasure = useQRButtonRemeasure();
  const [surfaceTertiary] = useThemeColor(['surface-tertiary'] as const);
  const rootViewRef = useRef<View>(null);
  const splashOverlayRef = useRef<View>(null);

  const [phase, setPhase] = useState<SplashPhase>('await_init');
  const [anchor, setAnchor] = useState<QRButtonAnchor | null>(getQRButtonAnchor());
  const anchorWaitStarted = useRef(0);
  const dockDeadline = useRef(0);
  // How the overlay left, for the log: shrinking into the QR button, or fading.
  const leavingBy = useRef<'morph' | 'fade'>('fade');
  const [{ width, height }, setViewport] = useState({ width: 0, height: 0 });
  const hasRootLaidOut = width > 0 && height > 0;
  // Window-relative offset of the splash overlay's parent View. The QRButton
  // publishes its anchor in window coords (pageX/pageY); to position the
  // overlay at that exact spot we need to subtract our own window offset
  // (a parent View further up may not start at window (0,0)).
  const [parentOffset, setParentOffset] = useState({ x: 0, y: 0 });

  useLayoutEffect(() => {
    setBootMorphCompleted(false);
    setBootSplashHandoff(false);
  }, []);

  useEffect(() => {
    const unsub = subscribeQRButtonAnchor((next) => {
      initLog('SplashMorph', `anchor published — ${next ? JSON.stringify(next) : 'null'}`);
      setAnchor((target) => (phase === 'morphing' ? dockTarget(target, next) : next));
    });
    return unsub;
  }, [phase]);

  // Measured from the moment the button can appear until the splash has docked
  // on it: a late wallpaper or inset change moves the button without laying it
  // out again.
  const measuring = phase === 'morphing' || (phase === 'await_anchor' && !hasPendingBlockingStage);
  useEffect(() => {
    if (!measuring || !remeasure || profileSwitchHeld) return;
    const poll = setInterval(remeasure, LAYOUT_POLL_INTERVAL_MS);
    return () => clearInterval(poll);
  }, [measuring, remeasure, profileSwitchHeld]);

  const onLayoutRootView = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (!width || !height) return;
    setViewport((prev) =>
      prev.width === width && prev.height === height ? prev : { width, height }
    );
    rootViewRef.current?.measureInWindow((x, y) => {
      setParentOffset((prev) => (prev.x === x && prev.y === y ? prev : { x, y }));
      initLog('SplashMorph', `parent offset measured — x=${x} y=${y}`);
    });
  }, []);

  // Reset the machine on a profile switch. Only honored on an actual
  // `false → true` transition of `isInitializing` after we've unmounted from
  // a prior cycle — never when `phase` reaches `'unmounted'` via the fallback
  // timeout while `isInitializing` is STILL `true` (which would otherwise
  // loop the splash screen every 8 seconds whenever startup takes longer than
  // `MORPH_FALLBACK_TIMEOUT_MS`).
  const wasInitializingRef = useRef(isInitializing);
  useEffect(() => {
    const wasInitializing = wasInitializingRef.current;
    wasInitializingRef.current = isInitializing;
    if (!wasInitializing && isInitializing && (phase === 'unmounted' || profileSwitchHeld)) {
      setBootMorphCompleted(false);
      setBootSplashHandoff(false);
      setPhase('await_init');
    }
  }, [isInitializing, phase, profileSwitchHeld]);

  // Hide native only after the full-size JS overlay has committed.
  useEffect(() => {
    if (phase !== 'await_init') return;
    if (!hasRootLaidOut) return;
    initLog('SplashMorph', 'root laid out — hiding native splash');
    void SplashScreen.hideAsync();
    anchorWaitStarted.current = Date.now();
    setPhase('await_anchor');
  }, [phase, hasRootLaidOut]);

  // Phase 2 — await_anchor: wait for the QR button to publish a stable
  // anchor. We poll `measureInWindow` until it has been still for
  // `LAYOUT_STILL_MS` because ancestor layout (safe-area, wallpaper image load)
  // can shift the button's window position without firing a fresh `onLayout` on
  // the button itself.
  // A blocking migration or wallet open renders no destination yet. After it
  // releases, allow the QR button to lay out, then fade if it never measures.
  useEffect(() => {
    if (phase !== 'await_anchor' || profileSwitchHeld) return;
    // Terms, recovery and a failed startup have a visible destination immediately.
    if (hasFailedStage || pageInsteadOfWallet) {
      setPhase('fading');
      return;
    }

    // Cold migrations, key derivation and wallet open can render null past the
    // original deadline. Allow one layout budget after they release the tree.
    const fallbackAt = Math.max(
      anchorWaitStarted.current + MORPH_FALLBACK_TIMEOUT_MS,
      Date.now() + LAYOUT_SETTLE_CAP_MS
    );
    const fadeIfMissing = () => {
      if (!getQRButtonAnchor()) setPhase('fading');
    };
    const fallback = hasPendingBlockingStage
      ? undefined
      : setTimeout(fadeIfMissing, fallbackAt - Date.now());

    let cancelled = false;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;

    const clearSettleTimer = () => {
      if (!settleTimer) return;
      clearTimeout(settleTimer);
      settleTimer = null;
    };

    let settleDeadline: number | null = null;
    const settleAnchor = () => {
      if (cancelled) return;
      clearSettleTimer();
      if (!getQRButtonAnchor()) {
        settleDeadline = null;
        if (!hasPendingBlockingStage && Date.now() >= fallbackAt) setPhase('fading');
        return;
      }
      if (reducedMotion) {
        setPhase('fading');
        return;
      }
      if (settleDeadline === null) {
        settleDeadline = Date.now() + LAYOUT_SETTLE_CAP_MS;
        initLog('SplashMorph', 'anchor published — morph once it is still');
      }
      settleTimer = setTimeout(
        () => {
          if (cancelled) return;
          const latest = getQRButtonAnchor();
          if (latest) {
            initLog('SplashMorph', `morph start — target=${JSON.stringify(latest)}`);
            dockDeadline.current = Math.max(
              anchorWaitStarted.current + OVERLAY_LIFETIME_CAP_MS,
              Date.now() + MORPH_DURATION_MS + 30
            );
            setAnchor(latest);
            setPhase('morphing');
          }
        },
        Math.min(LAYOUT_STILL_MS, Math.max(0, settleDeadline - Date.now()))
      );
    };

    const unsubscribe = subscribeQRButtonAnchor(settleAnchor);
    settleAnchor();
    return () => {
      cancelled = true;
      unsubscribe();
      clearTimeout(fallback);
      clearSettleTimer();
    };
  }, [
    phase,
    profileSwitchHeld,
    hasPendingBlockingStage,
    hasFailedStage,
    pageInsteadOfWallet,
    reducedMotion,
  ]);

  // Phase 3 — morphing: signal the handoff (so destination screens can start
  // their own entrance animation), then advance to `done` after the CSS
  // transition's own duration. Reanimated 4 CSS Transitions don't fire a
  // completion callback, so we mirror the duration with a setTimeout.
  //
  // Deps include `anchor`/`parentOffset` ON PURPOSE: `overlayStyle` depends on
  // them, so a mid-morph anchor republish (wallpaper decode or safe-area
  // settle shifting the QR button) RESTARTS the CSS tween from scratch — the
  // completion timer must restart with it. With phase-only deps the original
  // timer yanked the overlay to done/unmounted while the restarted tween was
  // mid-flight, which is why the splash sometimes just vanished instead of
  // docking into the button.
  useEffect(() => {
    if (phase !== 'morphing') return;
    leavingBy.current = 'morph';
    setBootSplashHandoff(true);
    // Clamp the (restartable) completion timer to the overlay's absolute
    // deadline so anchor-republish restarts can't extend its life forever.
    const remaining = Math.max(0, dockDeadline.current - Date.now());
    const holdMs = Math.min(MORPH_DURATION_MS + 30, remaining);
    if (holdMs < MORPH_DURATION_MS + 30) {
      initLog('SplashMorph', `lifetime cap — clamping morph hold to ${holdMs}ms`);
    }
    initLog(
      'SplashMorph',
      `morph timer armed — ${holdMs}ms (restarts with the tween on anchor change)`
    );
    const id = setTimeout(() => {
      const node = splashOverlayRef.current as unknown as {
        measureInWindow?: (cb: (x: number, y: number, w: number, h: number) => void) => void;
      } | null;
      node?.measureInWindow?.((x, y, w, h) => {
        initLog(
          'SplashMorph',
          `final overlay rect (window) — x=${x} y=${y} width=${w} height=${h}`
        );
      });
      // Unmount directly — no hold. The real QR button revealed at handoff
      // (underneath the opaque overlay), so it is already fully opaque by the
      // time the tween docks; and if this timer fired late (congested JS
      // thread), the overlay's dock fade has already made it invisible on the
      // UI thread. Either way there is nothing left to show.
      setBootMorphCompleted(true);
      setPhase('unmounted');
    }, holdMs);
    return () => clearTimeout(id);
  }, [phase, anchor, parentOffset]);

  // Fast-forward: the overlay is anchored to the WALLET tab's QR button and
  // renders above the whole navigator; the moment the wallet tab stops being
  // what the user looks at, finish the handoff invisibly instead of ghosting
  // the QR look-alike over feed/notifications. The policy fn's anchor guard
  // keeps profile-switch remounts (blur echo with a nulled anchor) from
  // cutting the replayed morph.
  useEffect(() => {
    // Only these two phases can meaningfully fast-forward: await_init must
    // still run its hideAsync handoff, and fading/done are already exiting.
    if (profileSwitchHeld || (phase !== 'await_anchor' && phase !== 'morphing')) return;
    const check = () => {
      if (!shouldFastForwardBootOverlay(getWalletTabFocused(), getQRButtonAnchor())) return;
      initLog('SplashMorph', `wallet tab not focused (phase=${phase}) — fast-forwarding overlay`);
      if (phase === 'morphing') {
        // Mid-morph ghost on the wrong tab: cut immediately.
        setBootSplashHandoff(true);
        setBootMorphCompleted(true);
        setPhase('unmounted');
      } else {
        // Full-screen splash (await_anchor): reuse the fading path — it sets
        // handoff + morphCompleted on its own timer.
        setPhase('fading');
      }
    };
    check();
    return subscribeWalletTabFocused(check);
  }, [phase, anchor, profileSwitchHeld]);

  // Phase 3b — fading: same duration mirror, but the fade's target values
  // never depend on the anchor, so an anchor republish must NOT restart it.
  // The overlay is at opacity 0 when the timer fires, so unmount directly.
  // The moment the app is first seen without anything over it: the end of
  // start-up as a person experiences it, and what a test runner waits for
  // before it treats what is underneath as on screen.
  useEffect(() => {
    if (phase === 'unmounted') log.info('splash.gone', { by: leavingBy.current });
  }, [phase]);

  useEffect(() => {
    if (phase !== 'fading') return;
    leavingBy.current = 'fade';
    setBootSplashHandoff(true);
    const finish = () => {
      setBootMorphCompleted(true);
      setPhase('unmounted');
    };
    if (reducedMotion) {
      finish();
      return;
    }
    const id = setTimeout(finish, MORPH_DURATION_MS + 30);
    return () => clearTimeout(id);
  }, [phase, reducedMotion]);

  const showSplash = phase !== 'unmounted';
  const isMorphing = phase === 'morphing';
  const isFading = phase === 'fading';

  // Build the splash container style. Reanimated 4 CSS Transitions tween the
  // listed properties on the UI thread whenever their values change.
  // The container itself is transparent — the opaque white fill lives on the
  // content layer below so it can self-fade after docking without dragging
  // the geometry transition's timing along.
  const overlayStyle = useMemo(() => {
    const base = {
      position: 'absolute' as const,
      // Match the QRButton's `borderCurve: 'continuous'` (squircle) so the
      // morphed corners line up pixel-for-pixel with the real button at
      // handoff. iOS-only — Android falls back to standard arc which the
      // Android QRButton also uses.
      borderCurve: 'continuous' as const,
      overflow: 'hidden' as const,
      zIndex: 9999,
      transitionProperty: ['top', 'left', 'width', 'height', 'borderRadius', 'opacity'],
      transitionDuration: isMorphing || isFading ? `${MORPH_DURATION_MS}ms` : '0ms',
      transitionTimingFunction: MORPH_TIMING,
    };

    if (isMorphing && anchor) {
      const finalTop = anchor.y - parentOffset.y;
      const finalLeft = anchor.x - parentOffset.x;
      initLog(
        'SplashMorph',
        `target rect (parent-local) — top=${finalTop} left=${finalLeft} width=${anchor.width} height=${anchor.height} borderRadius=${anchor.borderRadius} | anchor(window)={x:${anchor.x},y:${anchor.y}} parentOffset={x:${parentOffset.x},y:${parentOffset.y}}`
      );
      return {
        ...base,
        top: finalTop,
        left: finalLeft,
        width: anchor.width,
        height: anchor.height,
        borderRadius: anchor.borderRadius,
        opacity: 1,
      };
    }
    const square = Math.max(width, height);
    return {
      ...base,
      top: (height - square) / 2,
      left: (width - square) / 2,
      width: square,
      height: square,
      borderRadius: 0,
      opacity: isFading ? 0 : 1,
    };
  }, [isMorphing, isFading, anchor, parentOffset, width, height]);

  // Content layer: owns the opaque white fill, centering, and every visual
  // child. Once the morph starts, it schedules its own UI-thread fade-out
  // timed to land just after the geometry tween docks (delay = tween duration
  // + DOCK_FADE_DELAY_MS). This is the congestion insurance: the JS unmount
  // timer below can fire arbitrarily late, but the overlay stops being
  // visible on schedule regardless — and the real QR button underneath is
  // already opaque (revealed at handoff), so the fade is pixel-invisible.
  const contentFadeStyle = useMemo(
    () => ({
      ...StyleSheet.absoluteFill,
      backgroundColor: INVARIANT_WHITE,
      justifyContent: 'center' as const,
      alignItems: 'center' as const,
      opacity: isMorphing ? 0 : 1,
      transitionProperty: ['opacity'],
      transitionDuration: `${DOCK_FADE_MS}ms`,
      transitionDelay: `${MORPH_DURATION_MS + DOCK_FADE_DELAY_MS}ms`,
      transitionTimingFunction: MORPH_TIMING,
    }),
    [isMorphing]
  );

  // Logo: fades + scales down during the morph so it doesn't bulge out of the
  // shrinking container. Lives inside the morph container, so it's already
  // riding the transition; we just dial opacity + scale via CSS transitions.
  const logoStyle = useMemo(
    () => ({
      width: PROFILE_SWITCH_SPLASH_BOX_SIZE,
      height: PROFILE_SWITCH_SPLASH_BOX_SIZE,
      opacity: isMorphing ? 0 : 1,
      transform: [{ scale: isMorphing ? 0.18 : 1 }],
      transitionProperty: ['opacity', 'transform'],
      transitionDuration: `${MORPH_DURATION_MS * 0.7}ms`,
      transitionTimingFunction: MORPH_TIMING,
    }),
    [isMorphing]
  );

  // Cross-fade layers — container stays solid white. A subtle white →
  // off-white gradient overlay fades in during the morph so the bottom of
  // the splash matches the QR button's slight downward shading. Logo fades
  // out and the QR icon fades in (delayed) so the swap to the real button
  // is invisible.
  const gradientLayerStyle = useMemo(
    () => ({
      ...StyleSheet.absoluteFill,
      opacity: isMorphing ? 1 : 0,
      transitionProperty: ['opacity'],
      transitionDuration: `${MORPH_DURATION_MS * 0.85}ms`,
      transitionTimingFunction: MORPH_TIMING,
    }),
    [isMorphing]
  );

  const qrIconLayerStyle = useMemo(
    () => ({
      ...StyleSheet.absoluteFill,
      justifyContent: 'center' as const,
      alignItems: 'center' as const,
      opacity: isMorphing ? 1 : 0,
      transitionProperty: ['opacity'],
      transitionDuration: `${MORPH_DURATION_MS * 0.6}ms`,
      transitionDelay: `${MORPH_DURATION_MS * 0.35}ms`,
      transitionTimingFunction: MORPH_TIMING,
    }),
    [isMorphing]
  );

  return (
    <View
      ref={rootViewRef}
      collapsable={false}
      className="flex-1 overflow-hidden"
      onLayout={onLayoutRootView}>
      {children}
      {showSplash ? (
        <Animated.View
          ref={splashOverlayRef}
          testID="boot-splash-overlay"
          pointerEvents="none"
          style={overlayStyle}>
          {/* Content layer — solid white fill + all visuals. Self-fades on the
              UI thread after the tween docks (see contentFadeStyle). */}
          <Animated.View pointerEvents="none" style={contentFadeStyle}>
            {/* QR-button look-alike layered background. Replicates the exact
              stack the real QRButton uses (dark base + white-overlay + white
              top-to-bottom gradient + faint white border) so when the splash
              docks at the QR position and unmounts, the pixel handoff to
              the real button is seamless.
              Boot state: opacity 0 (the container's solid white shows through);
              morph state: opacity 1 (matches the QR gradient). */}
            <Animated.View pointerEvents="none" style={gradientLayerStyle}>
              <View style={[StyleSheet.absoluteFill, { backgroundColor: SPLASH_QR_BASE }]} />
              <View
                style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(255,255,255,0.35)' }]}
              />
              <LinearGradient
                colors={[
                  INVARIANT_WHITE,
                  'rgba(255,255,255,0.8)',
                  'rgba(255,255,255,0.7)',
                  'rgba(255,255,255,0.6)',
                ]}
                locations={[0, 0.35, 0.6, 1]}
                start={{ x: 0.5, y: 0 }}
                end={{ x: 0.5, y: 1 }}
                style={StyleSheet.absoluteFill}
              />
              <View
                style={[
                  StyleSheet.absoluteFill,
                  { borderWidth: 1, borderColor: 'rgba(255,255,255,0.4)' },
                ]}
              />
            </Animated.View>
            {/* Splash logo. Fades + scales out during morph. */}
            <Animated.Image source={REINIT_SPLASH_IMAGE} resizeMode="contain" style={logoStyle} />
            {/* QR icon. Fades in (delayed) so it's visible by the time the
              swap happens to the real button. */}
            <Animated.View pointerEvents="none" style={qrIconLayerStyle}>
              <Icon name="stash:qr-code" size={38} color={surfaceTertiary} />
            </Animated.View>
          </Animated.View>
        </Animated.View>
      ) : null}
    </View>
  );
}
