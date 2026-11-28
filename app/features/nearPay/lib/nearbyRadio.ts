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
