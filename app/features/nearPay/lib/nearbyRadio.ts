import { AppState } from 'react-native';
import { BLE_COMMAND_DEADLINE_MS } from 'bitchat-module';
import { useBLEPeerDirectory } from '@/features/bitchat/hooks/useBLEPeers';
import { useVisualActivityEffect } from '@/shared/hooks/useVisualActivityEffect';

// Bluetooth is the largest constant radio cost the app owns, so nearby
// discovery runs only while a view that shows nearby people is in front
// (ADR 0023, amended 2026-11-28). Views hold the radio; the account's
// discovery owner starts it for the first hold and stops it after the last.

const holds = new Set<{ publicMesh: boolean }>();
const listeners = new Set<() => void>();

function hold(publicMesh: boolean): () => void {
  const entry = { publicMesh };
  const notify = () => listeners.forEach((listener) => listener());
  holds.add(entry);
  notify();
  return () => {
    if (holds.delete(entry)) notify();
  };
}

/** Ask for nearby discovery until the returned release is called. */
const holdNearbyRadio = () => hold(false);
/**
 * The same for one payment's first delivery, whatever is in front, until `end` or a
 * deadline that `renew` sets again. The background lets go, the foreground takes it up.
 */
export function holdForDelivery() {
  let due = 0;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let release: (() => void) | null = null;
  let interrupted = AppState.currentState !== 'active';
  const follow = (state: string) => {
    if (Date.now() >= due) return end();
    if (state !== 'background') return (release ??= holdNearbyRadio());
    interrupted = true;
    release?.();
    release = null;
  };
  const appState = AppState.addEventListener('change', follow);
  let over = () => {};
  const ended = new Promise<void>((resolve) => (over = resolve));
  const end = () => {
    due = 0;
    clearTimeout(deadline);
    appState.remove();
    release?.();
    over();
  };
  const start = () => {
    clearTimeout(deadline);
    due = Date.now() + BLE_COMMAND_DEADLINE_MS;
    deadline = setTimeout(end, BLE_COMMAND_DEADLINE_MS);
  };
  start();
  follow(AppState.currentState);
  /** Waits for `ready` after an interruption, no longer than the hold lasts. */
  const until = async (ready: () => boolean) => {
    if (!interrupted) return;
    let unwatch = () => {};
    const met = new Promise<void>((resolve) => {
      unwatch = useBLEPeerDirectory.subscribe(() => ready() && resolve());
    });
    await Promise.race([ended, met]).finally(unwatch);
  };
  return { end, until, renew: () => void (due && start()) };
}
/** A hold joined to the public Bitchat mesh, which wallet discovery never is. */
export const holdPublicMesh = () => hold(true);

export const isNearbyRadioHeld = () => holds.size > 0;
export const isPublicMeshHeld = () => [...holds].some((entry) => entry.publicMesh);

/** Tells the discovery owner that a hold was taken or released. */
export function subscribeNearbyRadio(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The last mounted discovery owner's answer to `isVerifiedWalletNearby`. */
let walletCheck: ((peerID: string, nostrPubkeyHex: string) => boolean) | null = null;

/** Gives the owner's check, which answers false once its run has ended. */
export const provideWalletCheck = (check: NonNullable<typeof walletCheck>) => {
  walletCheck = check;
};

/** Whether the wallet mesh is up and, right now, this device on it is that wallet. */
export const isVerifiedWalletNearby = (peerID: string, nostrPubkeyHex: string): boolean =>
  !!walletCheck?.(peerID, nostrPubkeyHex);

/** Keeps nearby discovery running while the calling screen is in front and the app is active. */
export function useNearbyRadio(enabled = true): void {
  useVisualActivityEffect(holdNearbyRadio, enabled);
}
