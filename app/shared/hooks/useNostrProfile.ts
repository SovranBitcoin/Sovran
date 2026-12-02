import { useNostrClient } from '@/runtime/nostrClient';
import { refreshVertex, isVertexProfileStale } from '@/shared/lib/nostr/vertex/refreshVertex';
import { useState, useEffect, useCallback, useRef } from 'react';
import { useLatestRef } from '@/shared/hooks/useLatestRef';
import { readKeyHash } from '@/shared/lib/read/readLog';

import { aggregateValue, type facade } from 'nostr';

import { parseNostrProfileFor, type NostrProfileFull } from '@/shared/lib/apiClient';
import { resolveIdentityName } from '@/shared/lib/identity';
import { npubToPubkey } from '@/shared/lib/nostr/client';
import { tryNpubEncode } from '@/shared/lib/nostr/nostrBech32';
import {
  cacheProfileStats,
  fetchFollowingCountViaFacade,
  fetchProfileStatsViaFacade,
  readCachedProfileStats,
} from '@/shared/lib/nostr/fetchProfiles';
import { log } from '@/shared/lib/logger';

export type TopFollower = NostrProfileFull['topFollowers'][number];

/**
 * Synthesize the screen's `NostrProfileFull` shape from a facade profile-stats
 * result (Primal `user_profile` / relay floor / the cache). Reputation comes
 * only from the cache — a nagg search hit, discovery row or an earlier open of
 * this profile wrote it there — so a score seen anywhere paints on the first
 * frame here. `topFollowers` has no equivalent and stays empty.
 */
function profileFullFromStats(
  pubkey: string,
  stats: facade.ResolvedProfileStats
): NostrProfileFull {
  const m = stats.metadata;
  return {
    pubkey,
    npub: tryNpubEncode(pubkey),
    rank: stats.rank ?? 0,
    score: stats.score ?? null,
    ...(stats.vertexFetchedAt !== undefined ? { vertexFetchedAt: stats.vertexFetchedAt } : {}),
    ...(stats.followersCount !== undefined ? { followers: stats.followersCount } : {}),
    ...(stats.followingCount !== undefined ? { follows: stats.followingCount } : {}),
    created_at: stats.joinedAtSec ?? null,
    topFollowers: [],
    fromCache: false,
    ...(m?.name ? { name: m.name } : {}),
    ...(m?.displayName ? { displayName: m.displayName } : {}),
    ...(m?.picture ? { picture: m.picture } : {}),
    ...(m?.banner ? { banner: m.banner } : {}),
    ...(m?.about ? { about: m.about } : {}),
    ...(m?.nip05 ? { nip05: m.nip05 } : {}),
    ...(m?.website ? { website: m.website } : {}),
    ...(m?.lud16 ? { lud16: m.lud16 } : {}),
    ...(m?.lud06 ? { lud06: m.lud06 } : {}),
  };
}

type ProfileCounts = Pick<NostrProfileFull, 'followers' | 'follows'> &
  Partial<Pick<NostrProfileFull, 'score'>>;

/** Newer profile data with any count it lacks carried over from the previous
 *  snapshot, so a Vertex-refreshed nagg envelope (no aggregates) cannot erase
 *  counts already completed from Primal or the contact list — and, the other
 *  way round, an answer without a score cannot erase one already shown. */
function keepCounts<T extends ProfileCounts>(next: T, previous: ProfileCounts | null): T {
  return {
    ...next,
    ...(next.followers === undefined && previous?.followers !== undefined
      ? { followers: previous.followers }
      : {}),
    ...(next.follows === undefined && previous?.follows !== undefined
      ? { follows: previous.follows }
      : {}),
    ...(typeof next.score !== 'number' && typeof previous?.score === 'number'
      ? { score: previous.score }
      : {}),
  };
}

/** A Vertex answer laid over the shown header. The direct answer has no
 *  events, follower references or verification, and the parser fills those with
 *  defaults: only its reputation (when it lists the person) and counts are taken. */
function withVertexAnswer(
  pubkey: string,
  known: NostrProfileFull | null,
  parsed: NostrProfileFull,
  aggregates: Parameters<typeof aggregateValue>[0]
): NostrProfileFull {
  const followers =
    aggregateValue(aggregates, pubkey, 'followers') ?? known?.followers ?? parsed.followers;
  const follows =
    aggregateValue(aggregates, pubkey, 'following') ?? known?.follows ?? parsed.follows;
  return {
    ...(known ?? parsed),
    ...(typeof parsed.score === 'number'
      ? { score: parsed.score, rank: parsed.rank, vertexFetchedAt: parsed.vertexFetchedAt }
      : {}),
    ...(followers !== undefined ? { followers } : {}),
    ...(follows !== undefined ? { follows } : {}),
  };
}

function countsMissing(profile: ProfileCounts): boolean {
  return profile.followers === undefined || profile.follows === undefined;
}

/**
 * Fill the counts nagg did not have from the other sources CONCURRENTLY —
 * Primal `user_profile` (followers + following) and the profile's own kind-3
 * (following) — applying each as it lands through `onCounts`, so the pills
 * fill one at a time instead of waiting for the slowest source. Resolves once
 * every source settled; a count no source could supply stays `undefined`.
 */
async function completeCounts(
  pubkey: string,
  profile: ProfileCounts,
  signal: AbortSignal,
  onCounts: (counts: ProfileCounts) => void,
  options: { skipStats?: boolean } = {}
): Promise<ProfileCounts> {
  let counts: ProfileCounts = { followers: profile.followers, follows: profile.follows };
  const apply = (next: ProfileCounts) => {
    counts = keepCounts(next, counts);
    onCounts(counts);
  };
  const tasks: Promise<void>[] = [];
  if (countsMissing(counts) && !options.skipStats) {
    // `refresh`: the nagg answer was just written to the entity cache WITHOUT
    // the missing count (nagg omits zero-valued aggregates, and has no
    // follower count for pubkeys outside its kind-3 corpus). Cache-first would
    // hand that same header straight back and Primal would never be asked.
    tasks.push(
      Promise.resolve(fetchProfileStatsViaFacade(pubkey, { signal, refresh: true })).then(
        (stats) => {
          if (signal.aborted || !stats) return;
          apply({
            ...(stats.followersCount !== undefined ? { followers: stats.followersCount } : {}),
            ...(stats.followingCount !== undefined ? { follows: stats.followingCount } : {}),
          });
        }
      )
    );
  }
  if (counts.follows === undefined) {
    tasks.push(
      Promise.resolve(fetchFollowingCountViaFacade(pubkey, { signal })).then((follows) => {
        if (signal.aborted || follows === undefined) return;
        apply({ follows });
      })
    );
  }
  await Promise.all(tasks);
  if (!signal.aborted && countsMissing(counts)) {
    log.info('feed.profile.counts.unavailable', { pubkey: readKeyHash(pubkey) });
  }
  return counts;
}

/** Seed the header from the single owner (a previous open, a feed page, or a nagg REST answer). */
function seedFromCache(pubkey: string | null): NostrProfileFull | null {
  if (!pubkey) return null;
  const stats = readCachedProfileStats(pubkey);
  if (!stats) return null;
  return profileFullFromStats(pubkey, { tier: 'cache', ...stats });
}

interface UseNostrProfileResult {
  data: NostrProfileFull | null;
  isLoading: boolean;
  /** True while follower/following counts are still being completed from
   *  fallback sources after the profile itself has rendered. */
  isCountsLoading: boolean;
  error: Error | null;
  refetch: () => void;
}

export function useNostrProfile(
  pubkey: string | null,
  refreshReputation = false
): UseNostrProfileResult {
  const { client } = useNostrClient();
  // Seeded from the single owner so a known profile paints its counts on the
  // first frame (status: revalidating); an unknown one starts with skeletons.
  const [state, setState] = useState<{
    pubkey: string | null;
    data: NostrProfileFull | null;
    isLoading: boolean;
    countsLoading: boolean;
    error: Error | null;
  }>(() => ({
    pubkey,
    data: seedFromCache(pubkey),
    isLoading: !!pubkey,
    countsLoading: false,
    error: null,
  }));
  const requestRef = useRef<AbortController | null>(null);
  // Focus is an input to the Vertex refresh only — never a reason to re-run
  // the whole ladder (a focus/blur cycle used to refetch everything).
  const refreshReputationRef = useLatestRef(refreshReputation);
  const dataRef = useLatestRef(state.pubkey === pubkey ? state.data : null);

  // Initial loads and manual refreshes share cancellation. Starting a newer
  // request, changing profile, or unmounting retires every prior completion.
  const fetchProfile = useCallback(async () => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    const { signal } = controller;
    if (!pubkey) {
      setState({ pubkey, data: null, isLoading: false, countsLoading: false, error: null });
      return;
    }

    const seeded = seedFromCache(pubkey);
    setState((previous) => ({
      pubkey,
      data: previous.pubkey === pubkey ? previous.data : seeded,
      isLoading: true,
      countsLoading: false,
      error: null,
    }));
    const settle = (data: NostrProfileFull | null, error: Error | null = null) =>
      setState((previous) => ({
        pubkey,
        data: data ? keepCounts(data, previous.pubkey === pubkey ? previous.data : null) : null,
        isLoading: false,
        countsLoading: previous.pubkey === pubkey ? previous.countsLoading : false,
        error,
      }));
    // Runs after the profile has painted: the header keeps its content while
    // each count pill fills as its source lands; the pills' loading state ends
    // once every source answered.
    const fillCounts = async (profile: ProfileCounts, options?: { skipStats?: boolean }) => {
      if (!countsMissing(profile)) return;
      setState((previous) => ({ ...previous, countsLoading: true }));
      const counts = await completeCounts(
        pubkey,
        profile,
        signal,
        (partial) => {
          if (signal.aborted) return;
          setState((previous) => ({
            ...previous,
            data: previous.data ? keepCounts(previous.data, partial) : previous.data,
          }));
        },
        options
      );
      if (signal.aborted) return;
      cacheProfileStats(pubkey, counts);
      setState((previous) => ({
        ...previous,
        countsLoading: false,
        data: previous.data ? keepCounts(previous.data, counts) : previous.data,
      }));
    };

    const stats = await fetchProfileStatsViaFacade(pubkey, { signal });
    if (signal.aborted) return;
    let counting: Promise<void> = Promise.resolve();
    const shown = stats ? profileFullFromStats(pubkey, stats) : seeded;
    if (stats && shown) {
      settle(shown);
      counting = fillCounts(shown, { skipStats: true });
    } else {
      // Keep a seeded header on screen; only an unknown profile is an error.
      if (seeded) settle(seeded);
      else settle(null, new Error('profile unavailable from all tiers'));
    }
    // A missing nagg profile does not imply that Vertex has no reputation for
    // this identity. Keep fallback content visible while the consent/budget
    // owner attempts the same signed refresh used for stale nagg profiles.
    // A reputation fetched within the week is not asked for again.
    const refreshing = refreshVertex({
      kind: 'profile',
      target: pubkey,
      stale: refreshReputationRef.current && isVertexProfileStale(shown?.vertexFetchedAt),
      client,
      signal,
    }).then((refreshed) => {
      if (signal.aborted || !refreshed) return;
      const parsed = parseNostrProfileFor(pubkey)(refreshed);
      if (!parsed.isOk()) return;
      setState((previous) => {
        const known = previous.pubkey === pubkey ? previous.data : null;
        return {
          pubkey,
          data: withVertexAnswer(pubkey, known, parsed.value, refreshed.aggregates),
          isLoading: false,
          countsLoading: known ? previous.countsLoading : false,
          error: null,
        };
      });
    });
    // Both are observed from the start: a failed count ends the load at once,
    // even while Vertex is still out, and neither can reject unhandled.
    await Promise.all([counting, refreshing]);
  }, [pubkey, client, refreshReputationRef]);

  // Every source is meant to resolve; one that throws must still end the loading state.
  const load = useCallback(() => {
    const loading = fetchProfile();
    // Set before fetchProfile's first await: this run's own request.
    const request = requestRef.current;
    loading.catch((error: unknown) => {
      if (request?.signal.aborted) return;
      log.warn('feed.profile.load_failed', { error });
      setState((previous) => ({
        ...previous,
        isLoading: false,
        countsLoading: false,
        error: previous.data ? null : error instanceof Error ? error : new Error(String(error)),
      }));
    });
  }, [fetchProfile]);

  useEffect(() => {
    load();
    return () => requestRef.current?.abort();
  }, [load]);

  // Focus regained: refresh reputation only (and only when stale) — the header
  // keeps everything it has; no ladder re-run, no request when fresh.
  useEffect(() => {
    if (!refreshReputation || !pubkey) return;
    const data = dataRef.current;
    if (!data || !isVertexProfileStale(data.vertexFetchedAt)) return;
    const controller = new AbortController();
    void refreshVertex({
      kind: 'profile',
      target: pubkey,
      stale: true,
      client,
      signal: controller.signal,
    }).then(
      (refreshed) => {
        if (controller.signal.aborted || !refreshed) return;
        const parsed = parseNostrProfileFor(pubkey)(refreshed);
        if (!parsed.isOk()) return;
        setState((previous) =>
          previous.pubkey === pubkey && previous.data
            ? {
                ...previous,
                data: withVertexAnswer(pubkey, previous.data, parsed.value, refreshed.aggregates),
              }
            : previous
        );
      },
      // The header keeps what it has; only the reputation refresh failed.
      (error: unknown) => {
        if (!controller.signal.aborted) log.warn('feed.profile.vertex_refresh_failed', { error });
      }
    );
    return () => controller.abort();
    // Runs when focus is gained (refreshReputation flips true) for this pubkey.
  }, [refreshReputation, pubkey, client, dataRef]);

  const refetch = load;
  // Hide the previous person's stats on the first render of a new route,
  // before the effect can reset request state.
  const current = state.pubkey === pubkey;

  return {
    data: current ? state.data : null,
    isLoading: current ? state.isLoading : !!pubkey,
    isCountsLoading: current ? state.countsLoading : false,
    error: current ? state.error : null,
    refetch,
  };
}

/**
 * Filter top followers that have profile information (name/picture).
 */
export function getFollowersWithProfiles(topFollowers: TopFollower[]): TopFollower[] {
  return topFollowers.filter((f) => f.name || f.displayName || f.picture || f.image);
}

/** Best available display name for a follower. Hierarchy matches the rest
 *  of the app: nostr metadata → deterministic word pair seeded by hex
 *  pubkey (decoded from the npub). */
export function getFollowerDisplayName(follower: TopFollower): string {
  return resolveIdentityName({
    pubkey: npubToPubkey(follower.npub) || follower.npub,
    nostrProfile: { displayName: follower.displayName, name: follower.name },
  });
}

/** Best available picture URL for a follower. */
export function getFollowerPicture(follower: TopFollower): string | undefined {
  return follower.picture || follower.image;
}
