import { registerAccountScoped } from '@/shared/lib/account/accountRegistry';
/**
 * Two-tier cache (in-memory + AsyncStorage) keyed by an external "scope"
 * identifier — typically a Nostr recipient pubkey, but the factory is
 * agnostic. Powers `giftWrapCache` (NIP-17 unwraps) and `nip04Cache`
 * (NIP-04 plaintext); both used to be hand-rolled and drifted apart.
 *
 * Why this is NOT just a Zustand-persist store: callers (the picker, the
 * messages screen) need synchronous reads in a `useMemo` that runs before
 * profileStore hydration completes. Going through `createProfileScopedStorage`
 * would block hydration behind the migration gate, defeating the whole
 * "warm before first picker mount" goal. Scope is taken as an explicit
 * argument so callers control timing.
 *
 * The negative-cache (failed-key memoization) is a separate persisted
 * blob so a flood of malformed keys can't evict legitimate decryptions.
 * Disabled by omitting `storagePrefixNeg` from opts.
 *
 * An entry holding ecash anyone could spend stays in memory only, for every
 * cache built here: storage is plaintext and is copied into device backups.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import type { Logger } from '@/shared/lib/logger';

interface PubkeyScopedCacheOpts<T> {
  /** Storage prefix for the positive blob. Final key: `{prefix}:{scope}`. */
  storagePrefix: string;
  /** Storage prefix for the negative blob. Omit to disable negative cache. */
  storagePrefixNeg?: string;
  /** Soft cap on positive entries per scope. LRU-evicts oldest 10% on overflow. */
  maxEntries?: number;
  /** Soft cap on negative entries per scope. */
  maxNegEntries?: number;
  /** Coalesce writes within this many ms before flushing to AsyncStorage. */
  flushDebounceMs?: number;
  /** Logger to emit cache.* events on. */
  log: Logger;
  /**
   * Discard hydrated entries that fail this guard. Defensive — protects
   * against partial / corrupt blobs without wiping the whole cache.
   */
  validate: (value: unknown) => value is T;
}

/**
 * A `cashuA`/`cashuB` token (NUT-00) or a NUT-18 `proofs` payload. No word
 * boundary and any case, as `extractCashuToken` reads them: a miss here leaves
 * spendable money on disk, a false match only costs one more decryption.
 */
const BEARER_ECASH_RE = /cashu[ab][a-z0-9_-]{8,}|"proofs"/i;

/** Whether any string inside `value` (content, tags, any field) carries bearer ecash. */
function holdsBearerEcash(value: unknown): boolean {
  if (typeof value === 'string') {
    if (BEARER_ECASH_RE.test(value)) return true;
    if (!value.includes('\\')) return false;
    // JSON may spell any character as an escape (`pr\u006fofs`, `\"proofs\"`), which
    // the pattern cannot see: look at what a reader that parses it would get.
    try {
      return holdsBearerEcash(JSON.parse(value));
    } catch (error) {
      // Not JSON: no reader turns it into a token. Too deep to walk: keep it off storage.
      return !(error instanceof SyntaxError);
    }
  }
  if (value && typeof value === 'object') {
    return 'proofs' in value || Object.values(value).some(holdsBearerEcash);
  }
  return false;
}

interface PubkeyScopedCache<T> {
  hydrate(scope: string): Promise<void>;
  get(scope: string, key: string): T | undefined;
  put(scope: string, key: string, value: T): void;
  isKnownFailed(scope: string, key: string): boolean;
  markFailed(scope: string, key: string): void;
  clear(scope: string): Promise<void>;
}

interface CacheEntry<T> {
  value: T;
  cachedAt: number;
}

interface PerScopeCache<T> {
  scope: string;
  storageKey: string;
  storageKeyNeg: string | null;
  memory: Map<string, CacheEntry<T>>;
  negative: Map<string, number>;
  hydrated: boolean;
  hydratePromise: Promise<void> | null;
  dirty: boolean;
  dirtyNeg: boolean;
  flushTimer: ReturnType<typeof setTimeout> | null;
}

const scopedCacheRemovers: ((pubkey: string) => Promise<void>)[] = [];
export async function removePlaintextCaches(pubkey: string): Promise<void> {
  // Every cache gets its turn: one that fails must not leave the others' messages on disk.
  const results = await Promise.allSettled(scopedCacheRemovers.map((remove) => remove(pubkey)));
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
}

export function createPubkeyScopedCache<T>(opts: PubkeyScopedCacheOpts<T>): PubkeyScopedCache<T> {
  const maxEntries = opts.maxEntries ?? 1000;
  const maxNegEntries = opts.maxNegEntries ?? 200;
  const flushDebounceMs = opts.flushDebounceMs ?? 1000;
  const { log, validate } = opts;
  const negEnabled = !!opts.storagePrefixNeg;

  const scopes = new Map<string, PerScopeCache<T>>();
  const pendingFlushes = new Set<Promise<void>>();
  scopedCacheRemovers.push(async (pubkey) => {
    const state = scopes.get(pubkey);
    if (state?.flushTimer) clearTimeout(state.flushTimer);
    await state?.hydratePromise;
    await Promise.all([...pendingFlushes]);
    scopes.delete(pubkey);
    await AsyncStorage.removeItem(`${opts.storagePrefix}:${pubkey}`);
    if (opts.storagePrefixNeg) await AsyncStorage.removeItem(`${opts.storagePrefixNeg}:${pubkey}`);
  });
  registerAccountScoped(
    `plaintext-cache:${opts.storagePrefix}`,
    async () => {
      // Save the last debounce window first: each scope writes only its own key.
      for (const state of scopes.values()) {
        if (state.flushTimer) clearTimeout(state.flushTimer);
        state.flushTimer = null;
        if (state.dirty || state.dirtyNeg) await flush(state).catch(() => undefined);
      }
      for (const state of scopes.values()) {
        state.memory.clear();
        state.negative.clear();
        state.dirty = false;
        state.dirtyNeg = false;
      }
      scopes.clear();
    },
    () => scopes.size === 0
  );

  function getScope(scope: string): PerScopeCache<T> {
    let s = scopes.get(scope);
    if (!s) {
      s = {
        scope,
        storageKey: `${opts.storagePrefix}:${scope}`,
        storageKeyNeg: opts.storagePrefixNeg ? `${opts.storagePrefixNeg}:${scope}` : null,
        memory: new Map(),
        negative: new Map(),
        hydrated: false,
        hydratePromise: null,
        dirty: false,
        dirtyNeg: false,
        flushTimer: null,
      };
      scopes.set(scope, s);
    }
    return s;
  }

  function evictLRU<V>(map: Map<string, V>, max: number, sortKey: (v: V) => number): number {
    if (map.size <= max) return 0;
    const evictCount = Math.floor(max * 0.1);
    const sorted = Array.from(map.entries()).sort((a, b) => sortKey(a[1]) - sortKey(b[1]));
    for (let i = 0; i < evictCount; i++) map.delete(sorted[i][0]);
    return evictCount;
  }

  function scheduleFlush(s: PerScopeCache<T>): void {
    if (s.flushTimer) return;
    s.flushTimer = setTimeout(() => {
      s.flushTimer = null;
      const pending = flush(s);
      pendingFlushes.add(pending);
      void pending.finally(() => pendingFlushes.delete(pending));
    }, flushDebounceMs);
  }

  async function flush(s: PerScopeCache<T>): Promise<void> {
    // A save replaces the whole blob, so it waits until this scope has read what
    // is saved. While that read fails the entries stay dirty for the next save.
    await cache.hydrate(s.scope);
    if (!s.hydrated || (!s.dirty && !s.dirtyNeg)) return;
    const t0 = performance.now();
    // Snapshot up-front so a write landing during the await doesn't get
    // dropped. Failed writes restore the dirty flag for retry.
    const wasDirty = s.dirty;
    const wasDirtyNeg = s.dirtyNeg;
    s.dirty = false;
    s.dirtyNeg = false;

    const writes: Promise<unknown>[] = [];
    if (wasDirty) {
      const obj: Record<string, CacheEntry<T>> = {};
      for (const [k, v] of s.memory) {
        if (!holdsBearerEcash(v.value)) obj[k] = v;
      }
      writes.push(AsyncStorage.setItem(s.storageKey, JSON.stringify(obj)));
    }
    if (wasDirtyNeg && s.storageKeyNeg) {
      const obj: Record<string, number> = {};
      for (const [k, v] of s.negative) obj[k] = v;
      writes.push(AsyncStorage.setItem(s.storageKeyNeg, JSON.stringify(obj)));
    }

    const results = await Promise.allSettled(writes);
    if (results.some((r) => r.status === 'rejected')) {
      if (wasDirty) s.dirty = true;
      if (wasDirtyNeg) s.dirtyNeg = true;
      log.warn(`${opts.storagePrefix}.flush_failed`, { scope: s.scope.slice(0, 8) });
      return;
    }

    log.debug(`${opts.storagePrefix}.flushed`, {
      scope: s.scope.slice(0, 8),
      entries: s.memory.size,
      negativeEntries: s.negative.size,
      duration_ms: Math.round((performance.now() - t0) * 100) / 100,
    });
  }

  const cache: PubkeyScopedCache<T> = {
    async hydrate(scope: string): Promise<void> {
      const s = getScope(scope);
      if (s.hydrated) return;
      if (s.hydratePromise) return s.hydratePromise;

      s.hydratePromise = (async () => {
        const t0 = performance.now();
        const reads: Promise<string | null>[] = [AsyncStorage.getItem(s.storageKey)];
        if (s.storageKeyNeg) reads.push(AsyncStorage.getItem(s.storageKeyNeg));
        const [posRes, negRes] = await Promise.allSettled(reads);
        // A read that failed says nothing about what is saved: the next call reads again.
        if (posRes.status === 'rejected' || negRes?.status === 'rejected') {
          s.hydratePromise = null;
          log.warn(`${opts.storagePrefix}.hydrate_read_failed`, { scope: scope.slice(0, 8) });
          return;
        }

        if (posRes.value) {
          try {
            const parsed = JSON.parse(posRes.value) as Record<string, CacheEntry<unknown>>;
            for (const [key, entry] of Object.entries(parsed)) {
              if (
                entry &&
                typeof entry.cachedAt === 'number' &&
                validate(entry.value) &&
                !holdsBearerEcash(entry.value)
              ) {
                s.memory.set(key, { value: entry.value, cachedAt: entry.cachedAt });
              }
            }
          } catch (error) {
            log.warn(`${opts.storagePrefix}.hydrate_parse_failed`, {
              scope: scope.slice(0, 8),
              error,
            });
          }
        }

        if (negRes?.value) {
          try {
            const parsed = JSON.parse(negRes.value) as Record<string, number>;
            for (const [key, cachedAt] of Object.entries(parsed)) {
              if (typeof cachedAt === 'number') s.negative.set(key, cachedAt);
            }
          } catch (error) {
            log.warn(`${opts.storagePrefix}.hydrate_neg_parse_failed`, {
              scope: scope.slice(0, 8),
              error,
            });
          }
        }

        log.info(`${opts.storagePrefix}.hydrated`, {
          scope: scope.slice(0, 8),
          entries: s.memory.size,
          negativeEntries: s.negative.size,
          duration_ms: Math.round((performance.now() - t0) * 100) / 100,
        });
        s.hydrated = true;
      })();

      return s.hydratePromise;
    },

    get(scope, key) {
      return getScope(scope).memory.get(key)?.value;
    },

    put(scope, key, value) {
      const s = getScope(scope);
      s.memory.set(key, { value, cachedAt: Date.now() });
      const evicted = evictLRU(s.memory, maxEntries, (e) => e.cachedAt);
      if (evicted > 0) {
        log.debug(`${opts.storagePrefix}.evicted`, {
          scope: s.scope.slice(0, 8),
          evicted,
          remaining: s.memory.size,
        });
      }
      s.dirty = true;
      scheduleFlush(s);
    },

    isKnownFailed(scope, key) {
      if (!negEnabled) return false;
      return getScope(scope).negative.has(key);
    },

    markFailed(scope, key) {
      if (!negEnabled) return;
      const s = getScope(scope);
      s.negative.set(key, Date.now());
      evictLRU(s.negative, maxNegEntries, (v) => v);
      s.dirtyNeg = true;
      scheduleFlush(s);
    },

    async clear(scope) {
      const s = scopes.get(scope);
      if (s) {
        s.memory.clear();
        s.negative.clear();
        if (s.flushTimer) {
          clearTimeout(s.flushTimer);
          s.flushTimer = null;
        }
        s.dirty = false;
        s.dirtyNeg = false;
      }
      const removes: Promise<void>[] = [AsyncStorage.removeItem(`${opts.storagePrefix}:${scope}`)];
      if (opts.storagePrefixNeg) {
        removes.push(AsyncStorage.removeItem(`${opts.storagePrefixNeg}:${scope}`));
      }
      const results = await Promise.allSettled(removes);
      if (results.some((r) => r.status === 'rejected')) {
        log.warn(`${opts.storagePrefix}.clear_failed`, { scope: scope.slice(0, 8) });
      }
    },
  };
  return cache;
}
