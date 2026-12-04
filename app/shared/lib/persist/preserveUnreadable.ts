import type { StateStorage } from 'zustand/middleware';

import { redactError, storeLog } from '@/shared/lib/logger';

/**
 * Where a store's unreadable blobs are kept: two places, each written once and
 * never replaced. The second takes a blob rejected while the first still holds
 * an earlier one. Appended to the store's name before the storage adapter adds
 * its own scope, so a per-profile store's copies live at
 * `<store>:unreadable:profile:<pubkey>` and `<store>:unreadable:2:profile:<pubkey>`
 * and are owned by that profile.
 */
export function unreadableKeys(name: string): readonly [string, string] {
  return [`${name}:unreadable`, `${name}:unreadable:2`];
}

/**
 * Make sure these exact bytes are kept at one of the store's side keys.
 *
 * - `kept`: a copy holds them, one already there or one written now and read
 *   back. Only then may the original be written over.
 * - `taken`: both places hold other bytes. Nothing is replaced.
 * - `dropped`: the write did not read back. A write can be dropped without an
 *   error (the profile write barrier).
 */
export async function setAsideUnreadable(
  name: string,
  blob: string,
  storage: Pick<StateStorage, 'getItem' | 'setItem'>
): Promise<'kept' | 'taken' | 'dropped'> {
  const sides = unreadableKeys(name);
  const held = [await storage.getItem(sides[0]), await storage.getItem(sides[1])];
  if (held.includes(blob)) return 'kept';
  const free = sides[held.indexOf(null)];
  if (free === undefined) return 'taken';
  await storage.setItem(free, blob);
  return (await storage.getItem(free)) === blob ? 'kept' : 'dropped';
}

/**
 * Stops a store from destroying data it could not load.
 *
 * A store whose blob fails to load runs on defaults, and its next write would
 * replace the blob. Two cases, handled differently:
 *
 * - **The blob was read but rejected** (unparseable, or refused by `migrate`
 *   or the schema). Its bytes are copied to a side key before the first
 *   overwrite. The store then carries on; a later release can recover the copy.
 *   An existing copy is never replaced. A blob rejected while one is there
 *   goes to the second side key, and when both hold other bytes the overwrite
 *   is refused: the store then keeps nothing new until a copy is recovered.
 * - **The read itself failed.** There are no bytes to copy, so writes are
 *   refused until a read succeeds. Nothing is lost; the store forgets changes
 *   made in the meantime.
 *
 * Writes are also refused while a read is under way: until it answers, the
 * blob may be either. Loading lays the saved fields over whatever such a
 * write held, so it would only have put stale defaults on disk.
 *
 * A copy that cannot be written and read back also refuses the overwrite, and
 * the next write tries the copy again.
 *
 * Meant for data a person would miss. A cache that can be fetched again should
 * opt out (`preserveUnreadable: false`): for it, replacing a bad blob is the
 * right outcome, and refusing would leave it unable to save.
 *
 * Sits under `createJSONStorage`, so it sees the raw string before zustand
 * parses or migrates it. `reject` is called by the persist options when the
 * parsed blob is turned down.
 */
export function guardUnreadable(
  name: string,
  logKey: string,
  storage: StateStorage
): { storage: StateStorage; reject: () => void; foundRow: () => boolean } {
  /** What the last read returned. Undefined until a read has succeeded. */
  let raw: string | null | undefined;
  let readFailed = false;
  let reading = 0;
  let rejected = false;
  let preserving: Promise<'kept' | 'taken' | 'dropped'> | null = null;
  let refusalLogged = false;
  /** Bumped by every read, so a write that waited can tell the store has reloaded. */
  let generation = 0;

  const refuse = (reason: string) => {
    if (refusalLogged) return;
    refusalLogged = true;
    storeLog.warn(`store.${logKey}.write_refused`, { reason });
  };

  const preserve = async (blob: string): Promise<'kept' | 'taken' | 'dropped'> => {
    try {
      const outcome = await setAsideUnreadable(name, blob, storage);
      if (outcome === 'kept')
        storeLog.warn(`store.${logKey}.unreadable_preserved`, { bytes: blob.length });
      return outcome;
    } catch (error) {
      storeLog.warn(`store.${logKey}.preserve_failed`, { error: redactError(error) });
      return 'dropped';
    }
  };

  return {
    reject: () => {
      rejected = true;
    },
    /** Whether the last read found a saved row, however little it held. */
    foundRow: () => typeof raw === 'string',
    storage: {
      getItem: async (key) => {
        // A fresh read starts a fresh verdict: the store may be reloading
        // under another profile's key.
        generation += 1;
        rejected = false;
        preserving = null;
        refusalLogged = false;
        reading += 1;
        try {
          const value = await storage.getItem(key);
          raw = value;
          readFailed = false;
          return value;
        } catch (error) {
          readFailed = true;
          raw = undefined;
          throw error;
        } finally {
          reading -= 1;
        }
      },
      setItem: async (key, value) => {
        if (reading > 0) return refuse('loading');
        if (readFailed) return refuse('read_failed');
        if (rejected && typeof raw === 'string') {
          const startedAt = generation;
          preserving ??= preserve(raw);
          const attempt = preserving;
          const outcome = await attempt;
          // Remembered until the next load: neither copy changes under a
          // store that was turned down.
          if (outcome === 'taken') return refuse('copies_taken');
          if (outcome === 'dropped') {
            // Not remembered: a copy dropped by the profile write barrier or a
            // passing storage error must not stop this store saving for good.
            // The next write tries the copy again.
            if (preserving === attempt) preserving = null;
            return refuse('not_preserved');
          }
          // The store reloaded while this waited, possibly under another
          // profile's key. This write belongs to what was loaded before.
          if (startedAt !== generation) return;
        }
        // Reached without yielding in the ordinary case: a profile-scoped
        // adapter works out whose key to write when it is called.
        await storage.setItem(key, value);
      },
      removeItem: (key) => storage.removeItem(key),
    },
  };
}
