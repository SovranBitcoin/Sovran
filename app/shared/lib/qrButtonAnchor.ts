import { useEffect, useSyncExternalStore } from 'react';

// Holds the QR button's screen rect so the boot splash overlay can morph
// into it on first paint. Module-level state + subscribe APIs — the QRButton
// publishes its measured rect after layout, the splash gate reads it.
//
// Also tracks whether the boot morph has completed, so the QRButton can stay
// invisible until the splash overlay has finished morphing into its position
// (making it look like the splash *became* the button).

export type QRButtonAnchor = {
  x: number;
  y: number;
  width: number;
  height: number;
  borderRadius: number;
};

let currentAnchor: QRButtonAnchor | null = null;
const anchorListeners = new Set<(anchor: QRButtonAnchor | null) => void>();

// Only a mounted QR button can measure. Notify the splash when its native
// measurement callback becomes available or goes away.
let remeasureCallback: (() => void) | null = null;
const remeasureListeners = new Set<() => void>();

export function registerQRButtonRemeasure(cb: () => void): () => void {
  remeasureCallback = cb;
  remeasureListeners.forEach((listener) => listener());
  return () => {
    if (remeasureCallback !== cb) return;
    remeasureCallback = null;
    remeasureListeners.forEach((listener) => listener());
  };
}

function subscribeRemeasure(listener: () => void) {
  remeasureListeners.add(listener);
  return () => remeasureListeners.delete(listener);
}

const getRemeasure = () => remeasureCallback;
export function useQRButtonRemeasure() {
  return useSyncExternalStore(subscribeRemeasure, getRemeasure, getRemeasure);
}

let bootMorphCompleted = false;
const morphListeners = new Set<() => void>();

// Flips to `true` the moment the splash overlay begins its morph (or fade)
// out — i.e., when the user is about to see the destination screen. The
// destination screen subscribes via `useBootSplashHandoff()` to time its
// own entrance animation (zoom-in, fade, etc.) so it plays *while* the
// splash is retreating, instead of completing behind the still-opaque
// splash and being invisible to the user.
let bootSplashHandoff = false;
const handoffListeners = new Set<() => void>();
const ANCHOR_EPSILON = 0.5;

export function setQRButtonAnchor(anchor: QRButtonAnchor | null): void {
  // The button is measured every 50 ms while the splash waits: an unchanged rect is no news.
  if (anchorsEqual(currentAnchor, anchor)) return;
  currentAnchor = anchor;
  anchorListeners.forEach((cb) => cb(anchor));
}

type Measured = (x: number, y: number, width: number, height: number) => void;
type Measurable = {
  measureInWindow(cb: Measured): void;
  measureLayout(to: never, cb: Measured): void;
};

/** A view at the top of the QR button's scroll content, and the header inset iOS rests it under. */
let frame: { node: Pick<Measurable, 'measureInWindow'>; insetTop: number | null } | null = null;
let frameOrigin: { x: number; y: number } | null = null;

export function setQRButtonFrame(next: typeof frame): void {
  if (next?.node !== frame?.node) frameOrigin = null;
  frame = next;
}

/** The scroll content's top at rest. Until React's layout hears of the header inset iOS applies
 *  natively, a window measurement reads a header too high; within 8 pt it is the system's own. */
export function restingTop(measured: number, insetTop: number | null): number {
  return insetTop === null || measured > insetTop - 8 ? measured : insetTop;
}

/** Publish where the QR button rests: its place in the scroll content (layout alone: no scroll
 *  state, no entrance scale) below the content's top, held from the handoff on while that scale applies. */
export function publishQRButtonAnchor(button: Measurable, borderRadius: number): void {
  const publish: Measured = (x, y, width, height) => {
    if (width && height) setQRButtonAnchor({ x, y, width, height, borderRadius });
  };
  const within = frame;
  if (!within) return button.measureInWindow(publish);
  const place = () =>
    button.measureLayout(within.node as never, (x, y, width, height) => {
      if (frameOrigin) publish(frameOrigin.x + x, frameOrigin.y + y, width, height);
    });
  if (bootSplashHandoff && frameOrigin) return place();
  within.node.measureInWindow((x, y) => {
    frameOrigin = { x, y: restingTop(y, within.insetTop) };
    place();
  });
}

function anchorsEqual(a: QRButtonAnchor | null, b: QRButtonAnchor | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    nearlyEqual(a.x, b.x) &&
    nearlyEqual(a.y, b.y) &&
    nearlyEqual(a.width, b.width) &&
    nearlyEqual(a.height, b.height) &&
    nearlyEqual(a.borderRadius, b.borderRadius)
  );
}

/** Growth a real move does not cause: 1 px of scale error over a 400 px screen. */
const SCALE_EPSILON = 0.1;

/**
 * Where a docking splash should head, given a new measurement. The wallet grows
 * in (`BootEntrance`, 1.08 → 1) while the splash docks, and `measureInWindow`
 * includes that scale, so a measurement whose size is not the button's own is
 * not its position either: it is left until the wallet has settled, which is
 * before the splash has docked. A button that has not moved keeps the same
 * target object, so the tween is not started again.
 */
export function dockTarget(
  target: QRButtonAnchor | null,
  measured: QRButtonAnchor | null
): QRButtonAnchor | null {
  if (!target || !measured) return measured;
  const scaled =
    Math.abs(measured.width - target.width) > SCALE_EPSILON ||
    Math.abs(measured.height - target.height) > SCALE_EPSILON;
  return scaled || anchorsEqual(target, measured) ? target : measured;
}

function nearlyEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= ANCHOR_EPSILON;
}

// Subscribe to boot-morph-completion transitions. Used by the wallet's
// QRButton (to fade in only after the morph finishes) and by Phase 2 work
// that wants to start as soon as the morph settles.
export function subscribeBootMorphCompleted(cb: (completed: boolean) => void): () => void {
  const wrapped = () => cb(bootMorphCompleted);
  morphListeners.add(wrapped);
  return () => {
    morphListeners.delete(wrapped);
  };
}

export function getQRButtonAnchor(): QRButtonAnchor | null {
  return currentAnchor;
}

export function subscribeQRButtonAnchor(cb: (anchor: QRButtonAnchor | null) => void): () => void {
  anchorListeners.add(cb);
  return () => {
    anchorListeners.delete(cb);
  };
}

export function setBootMorphCompleted(completed: boolean): void {
  if (bootMorphCompleted === completed) return;
  bootMorphCompleted = completed;
  morphListeners.forEach((cb) => cb());
}

export function getBootMorphCompleted(): boolean {
  return bootMorphCompleted;
}

function subscribeMorph(cb: () => void): () => void {
  morphListeners.add(cb);
  return () => {
    morphListeners.delete(cb);
  };
}

export function useBootMorphCompleted(): boolean {
  return useSyncExternalStore(subscribeMorph, getBootMorphCompleted, getBootMorphCompleted);
}

export function setBootSplashHandoff(handoff: boolean): void {
  if (bootSplashHandoff === handoff) return;
  bootSplashHandoff = handoff;
  handoffListeners.forEach((cb) => cb());
}

export function getBootSplashHandoff(): boolean {
  return bootSplashHandoff;
}

function subscribeHandoff(cb: () => void): () => void {
  handoffListeners.add(cb);
  return () => {
    handoffListeners.delete(cb);
  };
}

export function useBootSplashHandoff(): boolean {
  return useSyncExternalStore(subscribeHandoff, getBootSplashHandoff, getBootSplashHandoff);
}

// Whether the wallet tab is the focused tab. Tri-state: `null` = unknown (the
// wallet screen isn't mounted — cold boot before first mount, onboarding, or
// mid-profile-switch remount), `true`/`false` = the mounted wallet screen's
// focus. Published by useWalletTabFocusPublisher; the boot splash gate
// subscribes so it can fast-forward the morph overlay when the user switches
// tabs mid-boot instead of ghosting the QR look-alike over feed/notifications.
let walletTabFocused: boolean | null = null;
const focusListeners = new Set<() => void>();

export function setWalletTabFocused(focused: boolean | null): void {
  if (walletTabFocused === focused) return;
  walletTabFocused = focused;
  focusListeners.forEach((cb) => cb());
}

export function getWalletTabFocused(): boolean | null {
  return walletTabFocused;
}

export function subscribeWalletTabFocused(cb: () => void): () => void {
  focusListeners.add(cb);
  return () => {
    focusListeners.delete(cb);
  };
}

// Fast-forward policy for the boot morph overlay, pure so it can be unit
// tested. Keep the overlay unless the wallet tab is definitively blurred
// (`focused !== false` covers onboarding / pre-mount / profile switch, where
// there is no wallet tab to be blurred from). The anchor guard disambiguates
// a real tab switch from a profile-switch remount: on remount the
// WalletScreen's blur cleanup fires, but QRButton's child cleanup nulls the
// anchor FIRST (React runs child cleanups before parents), so a null anchor
// marks that blur as an unmount echo — the replayed morph must survive it.
export function shouldFastForwardBootOverlay(
  focused: boolean | null,
  anchor: QRButtonAnchor | null
): boolean {
  return focused === false && anchor !== null;
}

// Whether the app is showing a page in place of the wallet home: Terms, the
// onboarding carousel and the restore prompt (AppGate), key recovery and a
// stopped account (the keys provider). No QR button will be laid out while
// one of those is up, so the boot splash gate stops waiting for an anchor and
// fades to show the page.
let pagesInsteadOfWallet = 0;
const insteadOfWalletListeners = new Set<() => void>();

/** Call when such a page mounts; call the returned function when it unmounts. */
function showingPageInsteadOfWallet(): () => void {
  pagesInsteadOfWallet += 1;
  insteadOfWalletListeners.forEach((cb) => cb());
  let left = false;
  return () => {
    if (left) return;
    left = true;
    pagesInsteadOfWallet -= 1;
    insteadOfWalletListeners.forEach((cb) => cb());
  };
}

function getPageInsteadOfWallet(): boolean {
  return pagesInsteadOfWallet > 0;
}

function subscribePageInsteadOfWallet(cb: () => void): () => void {
  insteadOfWalletListeners.add(cb);
  return () => {
    insteadOfWalletListeners.delete(cb);
  };
}

export function usePageInsteadOfWallet(): boolean {
  return useSyncExternalStore(
    subscribePageInsteadOfWallet,
    getPageInsteadOfWallet,
    getPageInsteadOfWallet
  );
}

/** For a page shown in place of the app: says so for as long as it is mounted. */
export function useShownInsteadOfWallet(shown = true): void {
  useEffect(() => (shown ? showingPageInsteadOfWallet() : undefined), [shown]);
}
