/**
 * @fileoverview `useOverlaidContactSearch` — the canonical people-search assembly.
 *
 * Wraps `useContactSearch` (Nagg profile search via the facade) and overlays the
 * shared kind-0 metadata cache on top, so a search hit whose row carries
 * only a pubkey still renders with cached name/picture/nip05/lud16 instead of a
 * fallback gradient + abbreviated pubkey. A verified kind-0 in the cache is
 * the whole profile (see `overlayCachedProfile`).
 *
 * This is the SINGLE owner of that overlay. Both `useSearchAggregates` (the
 * Search tab) and the Send modal consume it, so their People
 * results and per-result metrics are identical — one implementation, two
 * consumers, no parallel copy.
 *
 * Unlike `useSearchAggregates`, it reads NO location (that hook also matches
 * places through `useLocationTiers`). So a payment surface like Send can reuse
 * the canonical people search without touching a location it never uses.
 */

import { useMemo } from 'react';

import { useContactSearch } from '@/features/payments/hooks/useContactSearch';
import { useNostrProfileMetadataMany } from '@/shared/hooks/useNostrProfileMetadata';
import type { NostrSearchResult } from '@/shared/lib/apiClient';
import type { NostrProfileMetadata } from '@/shared/stores/global/nostrMetadataCache';
import type { SearchStatus } from '@/shared/ui/composed/search/searchListState';

/** One overlaid contact-search row. */
interface ContactSearchRow {
  type: 'contact';
  id: string;
  pubkey: string;
  profile?: NostrSearchResult;
  isLoadingProfile: boolean;
  score: number;
}

/**
 * A search row with the cached kind-0 laid over it.
 *
 * - A verified kind-0 is the whole profile: every field shown is its own, and
 *   a field it lacks is ABSENT. The search hit may not put back a Lightning
 *   address or a NIP-05 the person has since removed: the row a person is
 *   picked from is where Send takes its address.
 * - With only a hint cached (or nothing), the hit fills in the display
 *   fields. The Lightning address and NIP-05 come from a verified kind-0 or
 *   not at all: an index row says nothing about where someone is paid.
 */
export function overlayCachedProfile(
  hit: NostrSearchResult,
  cached: NostrProfileMetadata | undefined
): NostrSearchResult {
  if (cached?.verified) {
    return {
      ...hit,
      displayName: cached.displayName,
      name: cached.name,
      picture: cached.picture,
      nip05: cached.nip05,
      banner: cached.banner,
      lud16: cached.lud16,
      about: cached.about,
      website: cached.website,
    };
  }
  return {
    ...hit,
    displayName: cached?.displayName ?? hit.displayName,
    name: cached?.name ?? hit.name,
    picture: cached?.picture ?? hit.picture,
    banner: cached?.banner ?? hit.banner,
    about: cached?.about ?? hit.about,
    website: cached?.website ?? hit.website,
    nip05: undefined,
    lud16: undefined,
  };
}

// Score base for contact rows: API order, best first.
const SCORE_CONTACT_BASE = 100;

export function useOverlaidContactSearch(query: string): {
  contactRows: ContactSearchRow[];
  loading: boolean;
  status: SearchStatus;
  retry: () => void;
} {
  const { results, searchLoading, status, retry } = useContactSearch(query);

  // The API row can be sparse (sometimes just a pubkey), so the shared kind-0
  // metadata cache is layered on top. Cache hits paint immediately; missing or
  // stale entries trigger a fetch.
  const pubkeys = useMemo(() => results.map((r) => r.pubkey), [results]);
  const { metadata: cachedMetadata, loadingPubkeys } = useNostrProfileMetadataMany(pubkeys);

  const contactRows = useMemo<ContactSearchRow[]>(() => {
    // `isLoadingProfile` lasts until *this row's* first fetch settles — not
    // whether *some* query is in flight. Prior results stay visible during a
    // refinement (stale-while-revalidate), so flagging every row loading on
    // every keystroke would re-skeleton real results.
    return results.map((r, i) => {
      const profile = overlayCachedProfile(r.profile, cachedMetadata.get(r.pubkey));
      return {
        type: 'contact' as const,
        id: `contact:${r.pubkey}`,
        pubkey: r.pubkey,
        profile,
        isLoadingProfile: !profile.picture && loadingPubkeys.has(r.pubkey),
        score: SCORE_CONTACT_BASE - i, // preserve order from API
      };
    });
  }, [results, cachedMetadata, loadingPubkeys]);

  return { contactRows, loading: searchLoading, status, retry };
}
