import type { RequestControls } from 'wallet';

import { dataResetGeneration } from '@/shared/lib/account/dataResetFence';
import { discoverMint } from '@/shared/lib/apiClient';
import { cacheOperatorStats } from '@/shared/lib/nostr/fetchProfiles';
import { useMintTestnutStore } from '@/shared/stores/global/mintTestnutStore';
import { useMintMetadataStore } from '@/shared/stores/global/mintMetadataStore';
import { useSettingsStore } from '@/shared/stores/global/settingsStore';
import { whenLoaded } from '@/shared/lib/persist/hydrationOutcome';

/** How long a discovery answer waits for the stores it writes to load. */
const WRITE_LOAD_WAIT_MS = 10_000;

/**
 * Whether a discovery answer may be written: every store it touches has
 * loaded (a write before that is saved over), and Delete All has not run
 * since the read started (it would write the deleted install's data back).
 */
async function mayWriteDiscovery(generation: number): Promise<boolean> {
  const options = { orFailed: true, timeoutMs: WRITE_LOAD_WAIT_MS };
  const loaded = await Promise.all([
    whenLoaded(useSettingsStore, options),
    whenLoaded(useMintMetadataStore, options),
    whenLoaded(useMintTestnutStore, options),
  ]);
  return loaded.every(Boolean) && dataResetGeneration() === generation;
}

/**
 * Host-scoped display metadata for one mint (audit state + operation counts,
 * review aggregate, operator identity) from nagg's discovery row, written
 * through the unified mint-metadata store. Freshness never establishes
 * spendability or a route.
 *
 * A fresh `audit` group is served from the
 * store with no round-trip; a stale one is served AND refetched — the caller
 * gets the refreshed entry when the fetch lands, the cached one when it fails.
 */
export async function getDiscoveredMintMetadata(mintUrl: string, controls?: RequestControls) {
  const store = useMintMetadataStore.getState();
  const cached = store.getCached(mintUrl);
  const stale = store.isStale(mintUrl, 'audit');
  if (!stale || controls?.signal?.aborted) return cached;

  const generation = dataResetGeneration();
  // Wait for settings before querying auditors so disabled auditors are never called.
  await whenLoaded(useSettingsStore, { orFailed: true, timeoutMs: WRITE_LOAD_WAIT_MS });
  if (controls?.signal?.aborted || dataResetGeneration() !== generation) {
    return cached;
  }
  const result = await discoverMint(mintUrl, controls);
  if (controls?.signal?.aborted) {
    return cached;
  }
  if (result.isOk() && result.value) {
    if (!(await mayWriteDiscovery(generation)) || controls?.signal?.aborted) {
      return useMintMetadataStore.getState().getCached(mintUrl);
    }
    useMintMetadataStore.getState().upsertFromDiscover([result.value]);
    // The operator's reach and reputation go to the single owner as well, so
    // the profile page and any other row for the same person agree with this
    // list — and the person is linked to the mint they run.
    cacheOperatorStats(
      [result.value].map((m) => ({
        pubkey: m.operatorPubkey,
        followers: m.followers,
        follows: m.follows,
        score: m.vertexScore,
        rank: m.vertexRank,
        operatesMint: m.mintUrl,
      }))
    );
    useMintTestnutStore.getState().applyDiscover([result.value]);
    return useMintMetadataStore.getState().getCached(mintUrl);
  }
  return cached;
}
