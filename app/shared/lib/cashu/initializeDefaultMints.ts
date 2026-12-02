import { useMintStore } from '@/shared/stores/profile/mintStore';
import { useDefaultMintSetupStore } from '@/shared/stores/runtime/defaultMintSetupStore';
import { log, mintUrlLogFields } from '@/shared/lib/logger';
import { whenLoaded } from '@/shared/lib/persist/hydrationOutcome';
import { ensureTrustedDefaultMint } from './defaultMintInitialization';
import { DEFAULT_MINT_URL, DEFAULT_MINT_URLS } from './defaultMints';

// How long the pick waits for the saved mint choice to load. Bounded like the
// trust checks, so a read that never finishes cannot hold up what starts after
// this (operation recovery).
const SAVED_CHOICE_TIMEOUT_MS = 10_000;

function defaultSelectedMintLogFields(mintUrl: string | null | undefined): Record<string, unknown> {
  return {
    hasDefaultSelectedMint: !!mintUrl,
    defaultSelectedMintLength: mintUrl?.length ?? 0,
  };
}

export async function initializeDefaultMints(
  manager: { mint: Parameters<typeof ensureTrustedDefaultMint>[0] },
  isLive: () => boolean
): Promise<void> {
  try {
    log.info('coco.init_default_mints', {
      defaultMintCount: DEFAULT_MINT_URLS.length,
      ...defaultSelectedMintLogFields(DEFAULT_MINT_URL),
    });

    // Which defaults this run saw trusted, in curated order. Selection reads
    // this instead of asking Coco again: each check is already bounded, and an
    // unbounded final lookup could keep the pill pending for good. The checks
    // run side by side (Coco queues their writes), so the wait is the slowest
    // default's, not the sum of them all.
    if (!isLive()) return;
    const checked = await Promise.all(
      DEFAULT_MINT_URLS.map(async (mintUrl) => {
        try {
          log.debug('coco.mint_trust_check.start', { ...mintUrlLogFields(mintUrl) });
          const result = await ensureTrustedDefaultMint(manager.mint, mintUrl);
          if (result.status === 'already-trusted') {
            log.debug('coco.mint_exists', { ...mintUrlLogFields(mintUrl) });
          } else {
            log.info('coco.mint_added', {
              ...mintUrlLogFields(mintUrl),
              attempts: result.attempts,
            });
          }
          return true;
        } catch (error) {
          log.warn('coco.mint_add_failed', { ...mintUrlLogFields(mintUrl), error });
          return false;
        }
      })
    );
    const trusted = DEFAULT_MINT_URLS.filter((_, index) => checked[index]);

    try {
      // The saved choice loads on its own schedule. Until it has, an empty
      // selection only means "not read yet", and picking now would write over
      // it; when it cannot be read, or in time, no pick is made here.
      const savedChoiceLoaded = await whenLoaded(useMintStore, {
        orFailed: true,
        timeoutMs: SAVED_CHOICE_TIMEOUT_MS,
      });
      const { selectedMint, setSelectedMint } = useMintStore.getState();
      log.debug('coco.default_mint_selection.check', {
        hasSelectedMint: !!selectedMint,
        savedChoiceLoaded,
        ...defaultSelectedMintLogFields(DEFAULT_MINT_URL),
      });
      if (isLive() && savedChoiceLoaded && !selectedMint) {
        // The first curated default that is trusted: the preferred one when it
        // answered, else the next, so a wallet with trusted mints always has
        // one selected. Never a mint this run could not trust.
        const pick = trusted[0];
        if (pick) {
          setSelectedMint(pick);
          log.info('coco.mint_selected', {
            ...mintUrlLogFields(pick),
            fallback: pick !== DEFAULT_MINT_URL,
          });
        } else {
          log.warn('coco.default_mint_not_trusted', { ...mintUrlLogFields(DEFAULT_MINT_URL) });
        }
      }
    } catch (error) {
      log.warn('coco.mint_select_failed', { error });
    }

    log.info('coco.init_default_mints_done');
  } catch (error) {
    log.error('coco.init_default_mints_failed', { error });
  } finally {
    // Done or given up: a wallet still without a mint now reads as one.
    if (isLive()) useDefaultMintSetupStore.getState().markSettled();
  }
}
