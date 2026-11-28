import type { EventVerifier } from '../src/facade/verify';
import { createRelayTier as appRelayTier, type RelayTierConfig } from '../src/facade/relay';
import { createPrimalTier as appPrimalTier, type PrimalTierConfig } from '../src/facade/primal';
import { relayTierVerifiedBy } from '../src/facade/relay/tier';
import { primalTierVerifiedBy } from '../src/facade/primal/tier';

// ---------------------------------------------------------------------------
// Tiers for tests, which may hand one its own verifier (to count checks, or to
// script an answer by hand with `trustingVerifier`). The package's own
// `createRelayTier` / `createPrimalTier` take no verifier: these reach the
// test-only builders by file path. Without a verifier they are the app's.
// ---------------------------------------------------------------------------

export function createRelayTier({ verifier, ...config }: RelayTierConfig & { verifier?: EventVerifier }) {
  return verifier ? relayTierVerifiedBy(config, verifier) : appRelayTier(config);
}

export function createPrimalTier({ verifier, ...config }: PrimalTierConfig & { verifier?: EventVerifier }) {
  return verifier ? primalTierVerifiedBy(config, verifier) : appPrimalTier(config);
}
