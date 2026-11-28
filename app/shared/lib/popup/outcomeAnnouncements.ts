import { useEffect, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';

import { outcomeHaptic } from '@/shared/ui/primitives/Haptics';

/**
 * Which payment outcomes have been announced with a haptic this session.
 *
 * An outcome haptic belongs to the moment a payment turns terminal, so it is
 * keyed by payment, not by the toast that shows it: a remounted toast, a
 * toast mounted already terminal (recovery, a profile switch, a result that
 * landed while the app was away) and a toast whose owner changes all leave a
 * payment's outcome announced at most once. In memory only and bounded; a
 * cold start begins with nothing recorded, so nothing it recovers buzzes.
 */

export type Outcome = 'success' | 'warning' | 'error';
type ObservedStatus = 'pending' | 'delivered' | 'confirmed' | 'failed' | 'warning';

const LIMIT = 200;

/** Last status observed per payment. */
const lastStatus = new Map<string, ObservedStatus>();
/** `${key}:${outcome}` reached by an observed transition, not yet announced. */
const due = new Set<string>();
/** `${key}:${outcome}` already announced, by a toast or by the Nut Drop ceremony. */
const announced = new Set<string>();
/** Payments whose success/warning the Nut Drop ceremony announces itself. */
const ceremonyClaims = new Set<string>();
const listeners = new Set<() => void>();

function remember<T>(collection: Set<T> | Map<T, unknown>, key: T): void {
  // Re-insert so the newest entry is last; drop the oldest past the limit.
  if (collection instanceof Map) {
    const value = collection.get(key);
    collection.delete(key);
    collection.set(key, value);
  } else {
    collection.delete(key);
    collection.add(key);
  }
  while (collection.size > LIMIT) {
    const oldest = collection.keys().next().value as T;
    collection.delete(oldest);
  }
}

function emit(): void {
  for (const listener of listeners) listener();
}

function outcomeOf(status: ObservedStatus): Outcome | null {
  if (status === 'confirmed') return 'success';
  if (status === 'failed') return 'error';
  if (status === 'warning') return 'warning';
  return null;
}

/**
 * Record a status seen for a payment. A terminal status is due for its haptic
 * only when this payment was already seen in a different status this session:
 * the first sighting of a terminal payment is a recovery, not an event.
 */
export function observeOutcomeStatus(key: string, status: ObservedStatus): void {
  const previous = lastStatus.get(key);
  lastStatus.set(key, status);
  remember(lastStatus, key);
  if (previous === undefined || previous === status) return;
  const outcome = outcomeOf(status);
  if (!outcome) return;
  const id = `${key}:${outcome}`;
  if (!announced.has(id)) remember(due, id);
}

/** Take the due haptic for this outcome: true once, then never again. */
export function takeDueOutcome(key: string, outcome: Outcome): boolean {
  const id = `${key}:${outcome}`;
  if (!due.has(id)) return false;
  due.delete(id);
  remember(announced, id);
  return true;
}

/** The ceremony takes the success/warning haptic of these payments. */
export function claimCeremonyOutcomes(keys: Iterable<string>): void {
  let changed = false;
  for (const key of keys) {
    if (ceremonyClaims.has(key)) continue;
    remember(ceremonyClaims, key);
    changed = true;
  }
  if (changed) emit();
}

/** The ceremony gives these back unannounced (it left, or the strike faded). */
export function releaseCeremonyOutcomes(keys: Iterable<string>): void {
  let changed = false;
  for (const key of keys) changed = ceremonyClaims.delete(key) || changed;
  if (changed) emit();
}

/** The ceremony announced this outcome: no toast replays it. */
export function markOutcomesAnnounced(keys: Iterable<string>, outcome: Outcome): void {
  const ids = [...keys];
  for (const key of ids) {
    due.delete(`${key}:${outcome}`);
    remember(announced, `${key}:${outcome}`);
  }
  releaseCeremonyOutcomes(ids);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whether the Nut Drop ceremony currently owns this payment's outcome haptic. */
export function useCeremonyOwnsOutcome(key: string | undefined): boolean {
  return useSyncExternalStore(
    subscribe,
    () => key !== undefined && ceremonyClaims.has(key),
    () => false
  );
}

/**
 * Fire a status surface's outcome haptic once per payment transition. Silent
 * on mount-as-terminal, on remount, while another owner (`deferred`) holds
 * it, and when the app is not in the foreground (that outcome is spent).
 */
export function useOutcomeHaptic({
  key,
  status,
  enabled,
  deferred,
}: {
  key: string;
  status: ObservedStatus;
  enabled: boolean;
  deferred: boolean;
}): void {
  useEffect(() => {
    observeOutcomeStatus(key, status);
  }, [key, status]);

  useEffect(() => {
    const outcome = outcomeOf(status);
    if (!outcome || !enabled) return;
    // The ceremony never plays an error, so a failure is always the toast's.
    if (deferred && outcome !== 'error') return;
    if (!takeDueOutcome(key, outcome)) return;
    if (AppState.currentState === 'active') outcomeHaptic(outcome);
  }, [deferred, enabled, key, status]);
}

/** Test seam: forget everything recorded. */
export function resetOutcomeAnnouncementsForTests(): void {
  lastStatus.clear();
  due.clear();
  announced.clear();
  ceremonyClaims.clear();
  emit();
}
