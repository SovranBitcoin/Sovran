import { ok, err, type Result } from 'neverthrow';
import { nostrLog } from '../log';
import type {
  TierCandidate,
  TierReadContext,
  TierResolution,
  TierResolutionError,
  TierAttemptLog,
} from './types';

// ---------------------------------------------------------------------------
// Tier-selection / fallback engine
//
// The single resilience primitive behind every facade read. Try each tier in
// order; the first that ANSWERS wins. A tier that reports `unsupported` (can't
// serve this read) or `failed` (tried and errored) is skipped and recorded.
// If every tier is exhausted, return an error carrying the full attempt trail
// so callers can see exactly why the read could not be served.
//
// Tiers are tried SEQUENTIALLY, not in parallel: the whole point is "use the
// best tier that works", so we don't spend a Primal/relay round-trip when nagg
// already answered. The per-tier timeout lives inside each attempt (via the
// existing RequestControls), not here.
// ---------------------------------------------------------------------------

export async function resolveAcrossTiers<T>(
  candidates: ReadonlyArray<TierCandidate<T>>,
  context: TierReadContext = {},
): Promise<Result<TierResolution<T>, TierResolutionError>> {
  const attempts: TierAttemptLog[] = [];
  // Correlation only: lets log-doctor join each tier attempt to its read.
  const ctx = { readId: context.readId ?? null, surface: context.surface ?? null };
  nostrLog.debug('nostr.tier.select.start', { ...ctx, tiers: candidates.map((c) => c.tier) });

  for (const candidate of candidates) {
    nostrLog.debug('nostr.tier.try', { ...ctx, tier: candidate.tier });
    const startedAt = Date.now();
    let outcome: Awaited<ReturnType<typeof candidate.attempt>>;
    try {
      outcome = await candidate.attempt();
    } catch (thrown) {
      // Engine boundary, as in the aggregate engine: a throwing attempt is a failed attempt.
      outcome = { kind: 'failed', error: { type: 'network', message: String(thrown), cause: thrown } };
    }
    const durationMs = Date.now() - startedAt;
    switch (outcome.kind) {
      case 'answered':
        nostrLog.info('nostr.tier.answered', { ...ctx, tier: candidate.tier, durationMs });
        return ok({ tier: candidate.tier, value: outcome.value });
      case 'unsupported':
        nostrLog.debug('nostr.tier.unsupported', { ...ctx, tier: candidate.tier, durationMs });
        attempts.push({ tier: candidate.tier, outcome: 'unsupported' });
        continue;
      case 'failed':
        nostrLog.warn('nostr.tier.failed', {
          ...ctx,
          tier: candidate.tier,
          durationMs,
          errorType: outcome.error.type,
          message: outcome.error.message,
        });
        attempts.push({ tier: candidate.tier, outcome: 'failed', error: outcome.error });
        continue;
    }
  }

  nostrLog.warn('nostr.tier.exhausted', {
    ...ctx,
    attempts: attempts.map((a) => `${a.tier}=${a.outcome}`),
  });
  return err({
    type: 'all_tiers_exhausted',
    message:
      candidates.length === 0
        ? 'no tiers were offered for this read'
        : `all ${candidates.length} tier(s) exhausted: ${attempts
            .map((a) => `${a.tier}=${a.outcome}`)
            .join(', ')}`,
    attempts,
  });
}
