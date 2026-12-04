/**
 * Fetches Nostr profile data (followers, reputation) for mint operators.
 *
 * Extracts the Nostr pubkey from each mint's NUT-06 contact info, then calls
 * the Sovran API to get follower count and reputation score. Results are
 * cached in the mint-metadata store so enrichment callbacks can read them
 * synchronously.
 */

import { useEffect, useRef } from 'react';
import { fetchNostrProfile } from '@/shared/lib/apiClient';
import {
  extractMintNostrPubkey,
  type MintInfoForNostr,
} from '@/shared/lib/nostr/extractMintNostrPubkey';
import { useMintMetadataStore } from '@/shared/stores/global/mintMetadataStore';
import { normalizeMintUrlKey } from '@/shared/lib/url';
import { cashuLog, mintUrlLogFields } from '@/shared/lib/logger';

interface MintWithInfo {
  url: string;
  mintInfo?: MintInfoForNostr;
}

/**
 * For a list of mints with their NUT-06 info, fetch Nostr profiles for any
 * mint operator that has a Nostr pubkey in their contacts. Populates
 * the mint-metadata store so the data is available to enrichment callbacks.
 */
export function useMintProfiles(mints: MintWithInfo[]): void {
  // One fetch per mint, kept across list changes while the mint is still
  // listed with the same operator: a list change used to cancel it and then
  // skip the mint as in flight.
  const inflightRef = useRef(new Map<string, { pubkey: string; controller: AbortController }>());

  useEffect(() => {
    const inflight = inflightRef.current;
    const { isStale } = useMintMetadataStore.getState();
    const listed = new Set<string>();
    for (const mint of mints) {
      const pubkey = extractMintNostrPubkey(mint.mintInfo);
      if (!pubkey) continue;

      const key = normalizeMintUrlKey(mint.url);
      if (listed.has(key)) continue;
      listed.add(key);
      const running = inflight.get(key);
      if (running?.pubkey === pubkey) continue;
      // The mint now names another operator: the old one's answer is not this mint's.
      running?.controller.abort();
      inflight.delete(key);
      if (!isStale(key, 'social')) continue;

      const controller = new AbortController();
      inflight.set(key, { pubkey, controller });
      const done = () => {
        if (inflight.get(key)?.controller === controller) inflight.delete(key);
      };
      fetchNostrProfile(pubkey, { signal: controller.signal }).then((result) => {
        done();
        if (controller.signal.aborted) return;
        if (result.isOk()) {
          const { followers, score } = result.value;
          cashuLog.debug('mint.profile.resolved', {
            ...mintUrlLogFields(key),
            pubkeyLength: pubkey.length,
            followers,
            reputation: typeof score === 'number' ? Math.round(score) : null,
          });
          useMintMetadataStore.getState().setSocial(mint.url, followers, score);
        }
      }, done);
    }
    // A mint no longer listed: its answer is no longer wanted.
    for (const [key, running] of inflight) {
      if (listed.has(key)) continue;
      running.controller.abort();
      inflight.delete(key);
    }
  }, [mints]);

  useEffect(() => {
    const inflight = inflightRef.current;
    return () => {
      for (const running of inflight.values()) running.controller.abort();
      inflight.clear();
    };
  }, []);
}
