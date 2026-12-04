import { registerAccountScoped } from '@/shared/lib/account/accountRegistry';
import { useCallback, useEffect, useId, useRef, useState } from 'react';

import type { Mint } from '@cashu/coco-core';
import { useManager } from '@cashu/coco-react';
import { log, mintUrlLogFields } from '@/shared/lib/logger';
import { getCachedMintInfo } from '@/shared/stores/global/mintMetadataStore';
import { deferWhileRecovering, withdrawDeferred } from '@/shared/lib/cashu/recoverySuppression';

// Module-level in-flight dedupe. Multiple components that use this hook
// (ContactsScreen, settings recovery, mint screens) each kick off their
// own `getAllTrustedMints` on mount. When several of them mount in the
// same tick (boot + tab eager-mount), they used to issue concurrent SQL
// queries for identical data. Sharing the in-flight promise dedupes them
// down to one call; each consumer still gets its own React state, but
// reads from the shared result. Joined only by consumers of the same Manager:
// another account's read must never land in this one's list.
let inflightLoad: { manager: unknown; promise: Promise<Mint[]> } | null = null;

// Last successful trusted-mints load, kept so a freshly-mounted consumer
// (notably the mint selector opening) renders the known mints synchronously
// instead of flashing a loading state while the SQL query re-runs in the
// background. Keyed by the Manager it came from: a profile switch creates a
// new Manager instance, so the prior profile's mints can never bleed across.
let lastLoad: { manager: unknown; mints: Mint[] } | null = null;
// The Manager that asked last: an older Manager's read finishing later must not replace its cache.
let latestManager: unknown = null;
const NO_MINTS: Mint[] = [];

// Bodies live at module scope: their try/finally cannot be lowered by the
// React Compiler and made every consumer of this hook carry an uncompiled
// hook slot. Verbatim moves over the same module-level dedupe state.
async function loadMintsImpl(
  manager: ReturnType<typeof useManager>,
  reason: string,
  io: { setIsLoading: (value: boolean) => void; setMints: (value: Mint[]) => void }
): Promise<void> {
  log.debug('mint.list.load.request', { reason, hasInflight: !!inflightLoad });
  // Only surface a loading state when there is nothing cached to show for
  // this Manager — a warm re-open keeps the prior mints visible while the
  // refresh runs underneath.
  const hasCached = lastLoad?.manager === manager && lastLoad.mints.length > 0;
  io.setIsLoading(!hasCached);
  latestManager = manager;

  try {
    // Reuse an in-flight promise if another consumer is already loading.
    let promise = inflightLoad?.manager === manager ? inflightLoad.promise : null;
    if (promise) {
      log.debug('mint.list.load.join_inflight', { reason });
    } else {
      log.debug('mint.list.load.start', { reason });
      const read = Promise.resolve().then(() => manager.mint.getAllTrustedMints());
      const entry = { manager, promise: read };
      inflightLoad = entry;
      // Clears only its own entry: another Manager's read may have replaced it.
      const clear = () => {
        if (inflightLoad === entry) inflightLoad = null;
        log.debug('mint.list.load.clear_inflight', { reason });
      };
      read.then(clear, clear);
      promise = read;
    }
    const allMints = await promise;
    if (latestManager === manager) lastLoad = { manager, mints: allMints };
    io.setMints(allMints);
    log.info('mint.list.load.success', { reason, count: allMints.length });
  } catch (err) {
    log.error('mint.list.load.error', {
      reason,
      error: err instanceof Error ? err : new Error('Failed to load mints'),
    });
  } finally {
    log.debug('mint.list.load.done', { reason });
    io.setIsLoading(false);
  }
}

async function getMintInfoImpl(manager: ReturnType<typeof useManager>, mintUrl: string) {
  try {
    log.debug('mint.info.fetch.start', { ...mintUrlLogFields(mintUrl) });
    // SWR through `mintMetadataStore`: cached fresh resolves instantly, stale
    // resolves with the prior value and refreshes in the background, miss
    // awaits coco's `getMintInfo` (which itself blocks on HTTP only when
    // its own 5-minute window has expired).
    const info = await getCachedMintInfo((url) => manager.mint.getMintInfo(url), mintUrl);
    log.debug('mint.info.fetch.success', {
      ...mintUrlLogFields(mintUrl),
      hasName: typeof info.name === 'string' && info.name.length > 0,
      hasNuts: !!info.nuts,
    });
    return info;
  } catch (err) {
    const error = err instanceof Error ? err : new Error('Failed to get mint info');
    log.error('mint.info.fetch.error', { ...mintUrlLogFields(mintUrl), error });
    throw error;
  }
}

/**
 * Subscribes to the trusted-mints list and re-exposes `getMintInfo` behind
 * loading state. Stays reactive to coco's mint:* events so consumers see
 * mints added or refreshed by recovery / payment flows without re-mounting.
 */
export function useMintManagement() {
  const manager = useManager();
  // Seed from the last load for this Manager so the selector renders its mints
  // on first frame with no loading flash; a stale Manager (post profile-switch)
  // falls through to an empty list + a fresh load.
  const cachedMints = lastLoad?.manager === manager ? lastLoad.mints : null;
  // The list is kept with the Manager it came from, so a Manager changing in
  // place never shows the previous account's mints.
  const [loaded, setLoaded] = useState(() => ({ manager, mints: cachedMints ?? NO_MINTS }));
  const mints = loaded.manager === manager ? loaded.mints : (cachedMints ?? NO_MINTS);
  const [isLoading, setIsLoading] = useState(false);
  // Only this consumer's latest load may set its state: an older one finishing later is stale.
  const latestLoad = useRef(0);
  // One held reload per consumer: a shared key would keep only the last consumer's.
  const deferKey = `mint-management:${useId()}`;
  // A reload this consumer had deferred when its effect last ended.
  const owedReload = useRef(false);

  const loadMints = useCallback(
    (reason: string = 'manual') => {
      const load = ++latestLoad.current;
      const latest = () => latestLoad.current === load;
      return loadMintsImpl(manager, reason, {
        setIsLoading: (value) => latest() && setIsLoading(value),
        setMints: (value) => latest() && setLoaded({ manager, mints: value }),
      });
    },
    [manager]
  );

  const getMintInfo = useCallback(
    (mintUrl: string) => getMintInfoImpl(manager, mintUrl),
    [manager]
  );

  useEffect(() => {
    if (!manager) return;
    void loadMints('mount');
    if (owedReload.current) {
      deferWhileRecovering(deferKey, () => void loadMints('recovery-flush'));
    }
    owedReload.current = false;

    // Stay reactive to mint changes that happen outside this hook —
    // notably during recovery, where the coco patch refreshes mint info
    // (`mint:updated`), creates discovered mints (`mint:added`), and
    // auto-trusts mints that recovered funds (`mint:trusted`). Without
    // this subscription, `mints` is frozen to whatever was loaded on
    // first mount, so consumers like SettingsRecoveryScreen render
    // discovered-with-funds rows with `mint=undefined` (Avatar falls
    // through to the gradient placeholder, which reads as "icon
    // disappeared") and known mints keep stale mintInfo if it was
    // refreshed under them.
    const refresh = (reason: string) => {
      // A recovery run fires these continuously while trusting mints it
      // discovers; reloading the whole trusted-mint list per event is pure
      // waste on the thread restore is already saturating.
      if (deferWhileRecovering(deferKey, () => void loadMints('recovery-flush'))) return;
      log.debug('mint.list.event', { reason });
      void loadMints(reason);
    };
    const onAdded = () => refresh('mint:added');
    const onUpdated = () => refresh('mint:updated');
    const onTrusted = () => refresh('mint:trusted');
    const onUntrusted = () => refresh('mint:untrusted');
    log.debug('mint.list.subscribe');
    manager.on('mint:added', onAdded);
    manager.on('mint:updated', onUpdated);
    manager.on('mint:trusted', onTrusted);
    manager.on('mint:untrusted', onUntrusted);
    return () => {
      log.debug('mint.list.unsubscribe');
      owedReload.current = withdrawDeferred(deferKey);
      manager.off('mint:added', onAdded);
      manager.off('mint:updated', onUpdated);
      manager.off('mint:trusted', onTrusted);
      manager.off('mint:untrusted', onUntrusted);
    };
  }, [loadMints, manager, deferKey]);

  return {
    mints,
    isLoading,
    loadMints,
    getMintInfo,
  };
}

registerAccountScoped(
  'mint.management-cache',
  async () => {
    try {
      // A failed read is logged by its own consumers; it must not fail the switch.
      await inflightLoad?.promise.catch(() => undefined);
    } finally {
      inflightLoad = null;
      lastLoad = null;
      latestManager = null;
    }
  },
  () => inflightLoad === null && lastLoad === null && latestManager === null
);
