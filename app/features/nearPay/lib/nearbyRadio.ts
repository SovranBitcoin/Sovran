import { useSyncExternalStore } from 'react';
import { useVisualActivityEffect } from '@/shared/hooks/useVisualActivityEffect';

// Bluetooth is the largest constant radio cost the app owns, so nearby
// discovery runs only while a view that shows nearby people is in front
// (ADR 0023, amended 2026-11-28). Views hold the radio; the account's
// discovery owner starts it for the first holder and stops it after the last.

let holders = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** Ask for nearby discovery until the returned release is called. */
export function holdNearbyRadio(): () => void {
  holders += 1;
  if (holders === 1) notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders -= 1;
    if (holders === 0) notify();
  };
}

/** Whether any view in front wants nearby discovery. */
export function isNearbyRadioHeld(): boolean {
  return holders > 0;
}

/** Tells the discovery owner when the first hold is taken and the last released. */
export function subscribeNearbyRadio(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Keeps nearby discovery running while the calling screen is in front and the app is active. */
export function useNearbyRadio(): void {
  useVisualActivityEffect(holdNearbyRadio);
}

/** One native mesh that has started. A restart, for any reason, is a new session. */
export interface NearbyRadioSession {
  readonly publicMesh: boolean;
}

let session: NearbyRadioSession | null = null;
const sessionListeners = new Set<() => void>();

/** Called only by the discovery owner: the mesh that is up, or null. */
export function setNearbyRadioSession(next: NearbyRadioSession | null): void {
  if (session === next) return;
  session = next;
  for (const listener of sessionListeners) listener();
}

function subscribeSession(listener: () => void): () => void {
  sessionListeners.add(listener);
  return () => sessionListeners.delete(listener);
}

/** The mesh that is up, for views that act once it is (a chat's handshake). */
export function useNearbyRadioSession(): NearbyRadioSession | null {
  return useSyncExternalStore(
    subscribeSession,
    () => session,
    () => null
  );
}
