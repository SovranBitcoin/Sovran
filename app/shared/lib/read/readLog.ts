/**
 * `read.<surface>.<phase>` logs for the mint detail read in
 * `createSovranScreenActionsBridge`, their only caller.
 *
 * Never log a raw pubkey, mint URL, note id or query: cache keys embed all of
 * those, so they travel as `keyHash`.
 */
import { log, monotonicNow } from '@/shared/lib/logger';

const readLog = log.child({ module: 'read' });

let seq = 0;

/** Short, non-secret, unique per JS session, e.g. `r1k2-feed`; the surface suffix keeps a bare id readable. */
export function newReadId(surface: string): string {
  seq += 1;
  const t = (monotonicNow() | 0).toString(36);
  return `r${seq.toString(36)}${t.slice(-3)}-${surface}`;
}

/** FNV-1a 32-bit over the cache key — keys contain pubkeys/queries and must never be logged raw. */
export function readKeyHash(key: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `k_${h.toString(16).padStart(8, '0')}`;
}

type ReadParams = { readId: string; surface: string; keyHash: string } & Record<string, unknown>;

export const readEvents = {
  request: (p: ReadParams) => readLog.info(`read.${p.surface}.request`, { ...p }),
  done: (p: ReadParams) => readLog.info(`read.${p.surface}.done`, { ...p }),
  failed: (p: ReadParams) => readLog.warn(`read.${p.surface}.failed`, { ...p }),
};

/** Narrow an unknown failure to a loggable type name (never its message: that may carry user data). */
export function readErrorType(error: unknown): string {
  if (error instanceof Error) return error.name || 'Error';
  if (
    error &&
    typeof error === 'object' &&
    typeof (error as { type?: unknown }).type === 'string'
  ) {
    return (error as { type: string }).type;
  }
  return typeof error;
}
