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
/** The same, joined to the public Bitchat mesh, which wallet discovery never is. */
export const holdPublicMesh = () => hold(true);

export const isNearbyRadioHeld = () => holds.size > 0;
export const isPublicMeshHeld = () => [...holds].some((entry) => entry.publicMesh);

/** Tells the discovery owner that a hold was taken or released. */
export function subscribeNearbyRadio(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The mounted discovery owner's answer to `isVerifiedWalletNearby`. */
let walletCheck: ((peerID: string, nostrPubkeyHex: string) => boolean) | null = null;

/** Gives the owner's check until the returned release is called. */
export function provideWalletCheck(check: NonNullable<typeof walletCheck>): () => void {
  walletCheck = check;
  return () => {
    if (walletCheck === check) walletCheck = null;
  };
}

/** Whether the wallet mesh is up and, right now, this device on it is that wallet. */
export const isVerifiedWalletNearby = (peerID: string, nostrPubkeyHex: string): boolean =>
  !!walletCheck?.(peerID, nostrPubkeyHex);

/** Keeps nearby discovery running while the calling screen is in front and the app is active. */
export function useNearbyRadio(): void {
  useVisualActivityEffect(holdNearbyRadio);
}
