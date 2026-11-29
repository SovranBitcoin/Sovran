import { AppState } from 'react-native';

import { outcomeHaptic } from '@/shared/ui/primitives/Haptics';

/**
 * Which payment outcomes have been announced with a haptic this session.
 *
 * An outcome haptic belongs to the moment a payment ends, so it is keyed by
 * payment and fired by the payment toast machine, not by a toast's mount: a
 * remounted toast, or one that is never drawn, changes nothing. In memory only
 * and bounded.
 */

type Outcome = 'success' | 'warning' | 'error';

const LIMIT = 200;

/** `${key}:${outcome}` already announced, by a payment toast or by the Nut Drop ceremony. */
const announced = new Set<string>();
/** `${key}:${outcome}` held back for the ceremony that owns it. */
const held = new Set<string>();
/** Payments whose success or warning the Nut Drop ceremony announces itself. */
const ceremonyClaims = new Set<string>();

function remember(collection: Set<string>, key: string): void {
  // Re-insert so the newest entry is last; drop the oldest past the limit.
  collection.delete(key);
  collection.add(key);
  while (collection.size > LIMIT) collection.delete(collection.values().next().value as string);
}

/**
 * A payment ended: one haptic, once per payment and outcome. Spent silently
 * when the app is not in the foreground. A success or warning the ceremony
 * owns is left to it; it never plays an error, so a failure is always
 * announced here.
 */
export function announceOutcome(key: string, outcome: Outcome): void {
  const id = `${key}:${outcome}`;
  if (announced.has(id)) return;
  if (outcome !== 'error' && ceremonyClaims.has(key)) return remember(held, id);
  remember(announced, id);
  if (AppState.currentState === 'active') outcomeHaptic(outcome);
}

/** The ceremony takes the success and warning haptics of these payments. */
export function claimCeremonyOutcomes(keys: Iterable<string>): void {
  for (const key of keys) remember(ceremonyClaims, key);
}

/** The ceremony gives these back unannounced (it left, or the strike faded). */
export function releaseCeremonyOutcomes(keys: Iterable<string>): void {
  for (const key of keys) {
    if (!ceremonyClaims.delete(key)) continue;
    // Only where it stands now: a success outranks the wait before it.
    const waited = held.delete(`${key}:warning`);
    if (held.delete(`${key}:success`)) announceOutcome(key, 'success');
    else if (waited) announceOutcome(key, 'warning');
  }
}

/** The ceremony announced this outcome: nothing replays it. */
export function markOutcomesAnnounced(keys: Iterable<string>, outcome: Outcome): void {
  for (const key of keys) {
    held.delete(`${key}:warning`);
    held.delete(`${key}:success`);
    ceremonyClaims.delete(key);
    remember(announced, `${key}:${outcome}`);
  }
}

/** Test seam: forget everything recorded. */
export function resetOutcomeAnnouncementsForTests(): void {
  announced.clear();
  held.clear();
  ceremonyClaims.clear();
}
