import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ok, type Result } from 'neverthrow';
import { createNostrDataLayer, createNostrEntityCache } from '../src/facade';
import type { NaggError } from '../src/errors';
import type { RawRelayEvent, RelayConnection } from '../src/facade/relay';
import { trustingVerifier } from './signedEvents';
import { createRelayTier } from './tiersWithVerifier';

// ---------------------------------------------------------------------------
// A profile no source had is not asked for again until its miss expires
// (1 min, 10 min, 1 h). A row that is on screen reads "is it still missed?"
// from the clock, and re-reads only when the cache tells it something changed.
// Nothing changed when the minute passed, so a row whose profile was briefly
// unavailable stayed blank for as long as it stayed mounted.
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('a miss that expires wakes whoever is watching it', () => {
  test('the row is told when its miss runs out, once', () => {
    const cache = createNostrEntityCache();
    let woken = 0;
    cache.recordProfileMisses(['alice'], 'answered');
    cache.profileMisses.subscribeKey('alice', () => (woken += 1));
    vi.advanceTimersByTime(59_999);
    expect(woken).toBe(0);
    expect(cache.isProfileMissed('alice')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(woken).toBe(1);
    expect(cache.isProfileMissed('alice')).toBe(false);
    vi.advanceTimersByTime(60 * 60_000);
    expect(woken).toBe(1);
  });

  test('one timer serves every miss, not one per row', () => {
    const cache = createNostrEntityCache();
    const pubkeys = Array.from({ length: 200 }, (_, index) => `pk-${index}`);
    cache.recordProfileMisses(pubkeys, 'answered');
    cache.recordProfileMisses(['failed-1', 'failed-2'], 'failed');
    expect(vi.getTimerCount()).toBe(1);
  });

  test('misses with different expiries are each woken at their own time, by the same timer', () => {
    const cache = createNostrEntityCache();
    const woken: string[] = [];
    cache.recordProfileMisses(['offline'], 'failed'); // 30 s
    cache.recordProfileMisses(['absent'], 'answered'); // 1 min
    for (const key of ['offline', 'absent']) {
      cache.profileMisses.subscribeKey(key, () => woken.push(key));
    }
    vi.advanceTimersByTime(30_000);
    expect(woken).toEqual(['offline']);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(30_000);
    expect(woken).toEqual(['offline', 'absent']);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('waking does not forget how many times the profile was missed: the next miss still waits longer', () => {
    const cache = createNostrEntityCache();
    cache.recordProfileMisses(['alice'], 'answered');
    vi.advanceTimersByTime(60_000);
    expect(cache.isProfileMissed('alice')).toBe(false);
    // Asked again, still nowhere: ten minutes this time, not one.
    cache.recordProfileMisses(['alice'], 'answered');
    vi.advanceTimersByTime(9 * 60_000);
    expect(cache.isProfileMissed('alice')).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(cache.isProfileMissed('alice')).toBe(false);
  });

  test('a profile that was found in the meantime is not woken for', () => {
    const cache = createNostrEntityCache();
    let woken = 0;
    cache.recordProfileMisses(['alice'], 'answered');
    cache.clearProfileMisses(['alice']);
    cache.profileMisses.subscribeKey('alice', () => (woken += 1));
    vi.advanceTimersByTime(60 * 60_000);
    expect(woken).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('clearing the cache (an account switch) leaves no timer behind', () => {
    const cache = createNostrEntityCache();
    cache.recordProfileMisses(['alice', 'bob'], 'answered');
    cache.clear();
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a read that answers after the account switch arms no timer on the discarded cache', async () => {
    let answer!: (result: Result<RawRelayEvent[], NaggError>) => void;
    const relay: RelayConnection = { request: () => new Promise((resolve) => (answer = resolve)) };
    const layer = createNostrDataLayer({ tiers: [createRelayTier({ connection: relay, verifier: trustingVerifier })] });
    const read = layer.getProfiles({ pubkeys: ['a'.repeat(64)] });
    await vi.advanceTimersByTimeAsync(0);
    layer.cache.dispose();
    answer(ok([]));
    await read;
    expect(vi.getTimerCount()).toBe(0);
  });
});
