/**
 * Last-seen mempool.space address stats.
 *
 * Address stats are public chain data, not profile-scoped wallet state. Kept
 * global so receive/history screens show the latest seen funding status at
 * once; `useMempoolAddressSummary` still asks afresh whenever an address is
 * shown, through `joinMempoolAddressRead` so every consumer shares one read.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { z } from 'zod';
import { defineStore as create } from '@/shared/lib/persist/defineStore';
import { persist } from 'zustand/middleware';

import { evictLruOverCap } from '@/shared/lib/cache/evictLruOverCap';
import { storeLog } from '@/shared/lib/logger';
import { persistConfig } from '@/shared/lib/persist/persistConfig';
import type { MempoolAddressStats } from 'wallet';

const MAX_ENTRIES = 100;
// A read that finished this recently, failed or not, is not repeated: its
// answer is current, or the server is struggling and a refocus must not hammer it.
const MIN_READ_SPACING_MS = 5_000;

interface MempoolAddressCacheEntry {
  stats: MempoolAddressStats;
  fetchedAt: number;
}

interface MempoolAddressCacheState {
  byAddress: Record<string, MempoolAddressCacheEntry>;
  setAddressStats: (address: string, stats: MempoolAddressStats) => void;
  clear: () => void;
}

const PersistedMempoolAddressCache = z.object({
  byAddress: z
    .record(
      z.string().max(256),
      z.looseObject({
        stats: z.unknown(),
        fetchedAt: z.number().int().nonnegative(),
      })
    )
    .default({}),
});

function normalizeAddressKey(address: string): string {
  return address.trim();
}

function summarizeAddress(address: string): Record<string, unknown> {
  return { addressLength: address.trim().length };
}

export const useMempoolAddressCache = create<MempoolAddressCacheState>({
  name: 'mempool-address-cache',
  scope: 'global',
})(
  persist(
    (set) => ({
      byAddress: {},

      setAddressStats: (address, stats) => {
        const key = normalizeAddressKey(address);
        if (!key) {
          storeLog.debug('store.mempool_address.set.skipped', { reason: 'empty_address' });
          return;
        }
        set((state) => {
          // Confirmation depth (`fundingTxs`) comes only from the enriched
          // `/txs` + tip-height calls. A periodic poll whose enrichment failed
          // returns base stats with NO `fundingTxs`, which would otherwise
          // overwrite a known count and collapse the onchain timeline from
          // "2/2 confirmations" back to a pulsing "confirming" segment. Carry
          // the last-known funding txs forward so the count never regresses to
          // "unknown" on a transient failure — a later successful poll (or a
          // genuinely unfunded address, tx_count 0) supersedes them.
          const prior = state.byAddress[key]?.stats;
          const priorFunding = prior?.fundingTxs;
          const carryForwardFunding =
            (!stats.fundingTxs || stats.fundingTxs.length === 0) &&
            !!priorFunding &&
            priorFunding.length > 0 &&
            stats.chain_stats.tx_count > 0;
          const mergedStats = carryForwardFunding ? { ...stats, fundingTxs: priorFunding } : stats;
          const next = {
            ...state.byAddress,
            [key]: { stats: mergedStats, fetchedAt: Date.now() },
          };
          const trimmed = evictLruOverCap(next, MAX_ENTRIES, (entry) => entry.fetchedAt);
          if (trimmed) storeLog.debug('store.mempool_address.evicted', trimmed);
          storeLog.debug('store.mempool_address.set', {
            ...summarizeAddress(address),
            confirmedTxCount: mergedStats.chain_stats.tx_count,
            mempoolTxCount: mergedStats.mempool_stats.tx_count,
            carriedForwardFundingTxs: carryForwardFunding,
            totalCached: Object.keys(next).length,
          });
          return { byAddress: next };
        });
      },

      clear: () => {
        storeLog.info('store.mempool_address.clear', {
          totalCached: Object.keys(useMempoolAddressCache.getState().byAddress).length,
        });
        abandonAllReads();
        set({ byAddress: {} });
      },
    }),
    persistConfig({
      name: 'mempool-address-cache',
      storage: AsyncStorage,
      schema: PersistedMempoolAddressCache,
      logKey: 'mempool_address',
      partialize: (state) => ({ byAddress: state.byAddress }),
    })
  )
);

interface SharedRead {
  seq: number;
  users: number;
  controller: AbortController;
  done: Promise<MempoolAddressStats>;
}

const inflightReads = new Map<string, SharedRead>();
// Bumped by every read started and every read abandoned: only the read whose
// number is still current may write its answer.
const readSeq = new Map<string, number>();
const lastRead = new Map<string, { at: number; failed: boolean }>();

function abandonRead(key: string, read: SharedRead): void {
  if (inflightReads.get(key) !== read) return;
  inflightReads.delete(key);
  readSeq.set(key, read.seq + 1);
  read.controller.abort();
}

function abandonAllReads(): void {
  inflightReads.forEach((read, key) => abandonRead(key, read));
  lastRead.clear();
}

/**
 * Join the one read of `address` in flight, or start it. Every consumer of an
 * address shares that read; the last to `leave` abandons it. Returns null when
 * a read finished less than a few seconds ago (see `mempoolReadRetryDelayMs`).
 * A read abandoned or replaced meanwhile never writes the cache.
 */
export function joinMempoolAddressRead(
  address: string,
  fetcher: (address: string, controls: { signal: AbortSignal }) => Promise<MempoolAddressStats>
): { done: Promise<MempoolAddressStats>; leave: () => void } | null {
  const key = normalizeAddressKey(address);
  let read = inflightReads.get(key);
  if (!read) {
    const finished = lastRead.get(key);
    if (finished && Date.now() - finished.at < MIN_READ_SPACING_MS) {
      storeLog.debug('store.mempool_address.read.spaced', summarizeAddress(address));
      return null;
    }
    const seq = (readSeq.get(key) ?? 0) + 1;
    readSeq.set(key, seq);
    const controller = new AbortController();
    let succeeded = false;
    const done = fetcher(key, { signal: controller.signal })
      .then((stats) => {
        if (readSeq.get(key) !== seq) {
          storeLog.debug('store.mempool_address.read.stale', summarizeAddress(address));
          throw new Error('mempool address read abandoned');
        }
        useMempoolAddressCache.getState().setAddressStats(key, stats);
        succeeded = true;
        return stats;
      })
      .finally(() => {
        if (inflightReads.get(key) !== started) return;
        inflightReads.delete(key);
        lastRead.set(key, { at: Date.now(), failed: !succeeded });
      });
    // Consumers that left no longer listen; the failure is theirs to report.
    done.catch(() => undefined);
    const started: SharedRead = { seq, users: 0, controller, done };
    inflightReads.set(key, started);
    read = started;
  }
  const joined = read;
  joined.users += 1;
  let left = false;
  return {
    done: joined.done,
    leave: () => {
      if (left) return;
      left = true;
      joined.users -= 1;
      if (joined.users === 0) abandonRead(key, joined);
    },
  };
}

/**
 * How long until a read skipped for spacing should be retried: the rest of the
 * window when the last read failed, else null (a successful read's answer is
 * already cached).
 */
export function mempoolReadRetryDelayMs(address: string): number | null {
  const finished = lastRead.get(normalizeAddressKey(address));
  if (!finished?.failed) return null;
  const remaining = MIN_READ_SPACING_MS - (Date.now() - finished.at);
  return remaining > 0 ? remaining : null;
}
