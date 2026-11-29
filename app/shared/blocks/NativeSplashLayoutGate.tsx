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
import { Image, StyleSheet, View, useWindowDimensions } from 'react-native';
import Animated from 'react-native-reanimated';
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
  requestQRButtonRemeasure,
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
// Generous wait for the QR anchor to publish. The morph overlay covers the
// screen for the entire window, so the user sees a continuous splash — this
// budget just bounds how long we hold before falling back to a plain fade
// when the wallet home never arrives and nothing said so (the pages AppGate
// shows in its place do say so, and fade at once). Sized to comfortably cover cold-start init on a
// first launch (legacy migration + global migration + nostr + coco) plus
// WalletScreen mount.
const MORPH_FALLBACK_TIMEOUT_MS = 8000;
// The morph starts once the QR button has not moved for this long. The timer is
// re-armed whenever the anchor changes, and the button is measured throughout
// (below), so a late layout shift (iOS `contentInsetAdjustmentBehavior`,
// safe-area updates, wallpaper image load) is waited for.
const LAYOUT_STILL_MS = 150;
// A button that keeps moving is not waited for longer than this: the morph
// follows it from there (`dockTarget`).
const LAYOUT_SETTLE_CAP_MS = 500;
// Hard wall-clock cap on the overlay's life, measured from `await_anchor`
// entry (native splash hidden). Anchor republishes restart the morph
// tween/timer by design; the cap guarantees restarts can only ever SHORTEN
// the remaining overlay life, never extend it indefinitely.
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

/**
 * Splash container geometry: a square (longest screen edge on each side),
 * centered, so width spills off-screen and it's invariant under uniform scale.
 * Frozen at first mount — the rectangle is the morph's source, so a viewport
 * change mid-animation must not move it.
 */
function useSplashGeometry() {
  const window = useWindowDimensions();
  const [geometry] = useState(() => {
    const square = Math.max(window.width, window.height);
    return {
      screenWidth: window.width,
      screenHeight: window.height,
      square,
      initialLeft: (window.width - square) / 2,
      initialTop: (window.height - square) / 2,
    };
  });
  return geometry;
}

// Linear phase machine for the boot splash → QR-button handoff.
//   await_init    — splash visible; waiting for our root view to lay out
//   await_anchor  — native splash hidden; waiting for the QR-button anchor
//                   (or MORPH_FALLBACK_TIMEOUT_MS, whichever comes first)
//   morphing      — animating the overlay to the QR-button position
//   fading        — animating the overlay to opacity 0 (no anchor available)
//   unmounted     — overlay fully gone; real QR button takes over
//
// Each phase owns exactly one effect that drives its own forward transition,
// so there is no way to wedge: every phase either advances on a condition or
// on a fixed timer.
//
// IMPORTANT: we do NOT gate `await_init` on `useInitializationState`'s
// `isInitializing`. The startup gate chain registers stages one-at-a-
// time as each prior gate completes, so `isInitializing` flickers true→false
// between every gate handoff. Watching for the first false would have us
// hide the native splash before WalletScreen has even mounted, leaving the
// morph overlay to fade out over a black screen while the rest of the gate
// chain unrolls. The overlay covers the viewport for the whole `await_*`
// window, so it is always safe to hide the native splash once our own
// layout is ready — the QR anchor IS the "WalletScreen ready" signal we
// want to wait on.
type SplashPhase = 'await_init' | 'await_anchor' | 'morphing' | 'fading' | 'unmounted';

export function NativeSplashLayoutGate({ children }: { children: React.ReactNode }) {
  useInitMount('NativeSplashLayoutGate');
  const { isInitializing, hasFailedStage, profileSwitchHeld } = useInitializationState();
  const pageInsteadOfWallet = usePageInsteadOfWallet();
  const splash = useSplashGeometry();
  const [surfaceTertiary] = useThemeColor(['surface-tertiary'] as const);
  const rootViewRef = useRef<View>(null);
  const splashOverlayRef = useRef<View>(null);

  const [phase, setPhase] = useState<SplashPhase>('await_init');
  const [anchor, setAnchor] = useState<QRButtonAnchor | null>(getQRButtonAnchor());
  // Absolute deadline for the overlay's current cycle; armed on await_anchor
  // entry, consulted by the (restartable) morphing timer.
  const overlayDeadlineRef = useRef<number | null>(null);
  // How the overlay left, for the log: shrinking into the QR button, or fading.
  const leavingBy = useRef<'morph' | 'fade'>('fade');
  const [hasRootLaidOut, setHasRootLaidOut] = useState(false);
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
  useEffect(() => {
    if ((phase !== 'await_anchor' && phase !== 'morphing') || profileSwitchHeld) return;
    const poll = setInterval(requestQRButtonRemeasure, LAYOUT_POLL_INTERVAL_MS);
    return () => clearInterval(poll);
  }, [phase, profileSwitchHeld]);

  const onLayoutRootView = useCallback(() => {
    setHasRootLaidOut(true);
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

  // Phase 1 — await_init: hide the native splash as soon as our root view
  // has laid out. The morph overlay is rendered the same frame, covering the
  // viewport, so the visual transition from native splash → overlay is
  // seamless. Do NOT gate on `isInitializing` here — see the SplashPhase
  // type comment for why; the QR anchor in await_anchor is the real
  // "WalletScreen ready" signal.
  useEffect(() => {
    if (phase !== 'await_init') return;
    if (!hasRootLaidOut) return;
    initLog('SplashMorph', 'root laid out — hiding native splash');
    void SplashScreen.hideAsync();
    overlayDeadlineRef.current = Date.now() + OVERLAY_LIFETIME_CAP_MS;
    setPhase('await_anchor');
  }, [phase, hasRootLaidOut]);

  // A blocking stage failed: its recovery screen is what the app has to show,
  // and the wallet screen's anchor will never be published. Waiting out the
  // anchor fallback would keep that screen behind the splash for eight seconds.
  useEffect(() => {
    if (phase !== 'await_anchor' || profileSwitchHeld || !hasFailedStage) return;
    initLog('SplashMorph', 'a blocking stage failed — fading out');
    setPhase('fading');
  }, [phase, hasFailedStage, profileSwitchHeld]);

  // The same for a page the app shows in place of the wallet home: Terms on a
  // first launch, onboarding, key recovery, the restore prompt. On a first
  // launch the Terms page was ready after two seconds and stayed behind the
  // splash for nine.
  useEffect(() => {
    if (phase !== 'await_anchor' || profileSwitchHeld || !pageInsteadOfWallet) return;
    initLog('SplashMorph', 'a page is shown in place of the wallet home — fading out');
    setPhase('fading');
  }, [phase, pageInsteadOfWallet, profileSwitchHeld]);

  // Phase 2 — await_anchor: wait for the QR button to publish a stable
  // anchor. We poll `measureInWindow` until it has been still for
  // `LAYOUT_STILL_MS` because ancestor layout (safe-area, wallpaper image load)
  // can shift the button's window position without firing a fresh `onLayout` on
  // the button itself.
  // If we still have no anchor after `MORPH_FALLBACK_TIMEOUT_MS`, fall back to
  // a plain fade so we never strand the user on the splash.
  useEffect(() => {
    if (phase !== 'await_anchor' || profileSwitchHeld) return;

    let cancelled = false;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;

    const clearSettleTimer = () => {
      if (!settleTimer) return;
      clearTimeout(settleTimer);
      settleTimer = null;
    };

    let settleDeadline: number | null = null;
    const settleAnchor = () => {
      if (cancelled || !getQRButtonAnchor()) return;
      if (settleDeadline === null) {
        settleDeadline = Date.now() + LAYOUT_SETTLE_CAP_MS;
        requestQRButtonRemeasure();
        initLog('SplashMorph', 'anchor published — morph once it is still');
      }
      clearSettleTimer();
      settleTimer = setTimeout(
        () => {
          if (cancelled) return;
          const latest = getQRButtonAnchor();
          if (latest) {
            initLog(
              'SplashMorph',
              `morph start — target=${JSON.stringify(latest)} screen=${splash.screenWidth}x${splash.screenHeight}`
            );
            setAnchor(latest);
            setPhase('morphing');
            return;
          }
          initLog('SplashMorph', 'anchor disappeared during settle — fading out');
          setPhase('fading');
        },
        Math.min(LAYOUT_STILL_MS, Math.max(0, settleDeadline - Date.now()))
      );
    };

    const unsubscribe = subscribeQRButtonAnchor(settleAnchor);
    settleAnchor();
    if (!getQRButtonAnchor()) {
      initLog(
        'SplashMorph',
        `init done but no anchor yet — waiting up to ${MORPH_FALLBACK_TIMEOUT_MS}ms`
      );
    }

    const fallback = setTimeout(() => {
      if (cancelled || settleTimer) return;
      initLog('SplashMorph', 'no anchor — fading out');
      setPhase('fading');
    }, MORPH_FALLBACK_TIMEOUT_MS);

    return () => {
      cancelled = true;
      unsubscribe();
      clearTimeout(fallback);
      clearSettleTimer();
    };
  }, [phase, splash, profileSwitchHeld]);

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
    const remaining = overlayDeadlineRef.current
      ? Math.max(0, overlayDeadlineRef.current - Date.now())
      : MORPH_DURATION_MS + 30;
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
    const id = setTimeout(() => {
      setBootMorphCompleted(true);
      setPhase('unmounted');
    }, MORPH_DURATION_MS + 30);
    return () => clearTimeout(id);
  }, [phase]);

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
      transitionDuration: `${MORPH_DURATION_MS}ms`,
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
    return {
      ...base,
      top: splash.initialTop - parentOffset.y,
      left: splash.initialLeft - parentOffset.x,
      width: splash.square,
      height: splash.square,
      borderRadius: 0,
      opacity: isFading ? 0 : 1,
    };
  }, [isMorphing, isFading, anchor, parentOffset, splash]);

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
