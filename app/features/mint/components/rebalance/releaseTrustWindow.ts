import type { Manager } from '@cashu/coco-core';
import { runTrustStorage } from '@/shared/lib/cashu/managerInternals';
import { releaseRecordedMint } from '@/shared/lib/cashu/releaseRunTrust';
import { mintIssuerKey } from 'wallet';
import { extractDomain } from '@/shared/lib/url';
import { amountToNumber, type AmountValue } from 'wallet/amount';
import { cashuLog, mintUrlLogFields } from '@/shared/lib/logger';

type BalanceMap = Record<string, { total?: AmountValue } | undefined>;

interface StrandedMint {
  url: string;
  balance: number;
}

interface ReleaseTrustWindowResult {
  stranded: StrandedMint[];
  untrustErrors: { url: string; error: unknown }[];
  /** The mints that were untrusted. The others are still trusted. */
  released: string[];
}

/** A completed run can release a funded mint if the stranded-balance notice
 * accounts for its proofs. The conditional release checks that amount and
 * unfinished operations in the same transaction as the trust change. */
export async function releaseTrustWindow(
  manager: Manager,
  temporarilyTrusted: readonly string[],
  sessionSignal?: AbortSignal
): Promise<ReleaseTrustWindowResult> {
  if (temporarilyTrusted.length === 0) {
    cashuLog.debug('mint.rebalance.trust_window.release.result', {
      reason: 'empty',
      temporarilyTrustedCount: 0,
      strandedCount: 0,
      untrustErrorCount: 0,
    });
    return { stranded: [], untrustErrors: [], released: [] };
  }
  cashuLog.info('mint.rebalance.trust_window.release.start', {
    temporarilyTrustedCount: temporarilyTrusted.length,
    mintDomains: temporarilyTrusted.map(extractDomain),
  });
  let balances: BalanceMap;
  try {
    balances = await manager.wallet.balances.byMint({ units: ['sat'] });
  } catch (error) {
    cashuLog.warn('mint.rebalance.trust_window.balance_failed', {
      temporarilyTrustedCount: temporarilyTrusted.length,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return { stranded: [], untrustErrors: [], released: [] };
  }
  const stranded: StrandedMint[] = [];
  const untrustErrors: { url: string; error: unknown }[] = [];
  const released: string[] = [];
  for (const url of temporarilyTrusted) {
    if (sessionSignal?.aborted) break;
    const key = mintIssuerKey(url);
    const balance = amountToNumber(balances[key]?.total);
    try {
      const releasedMint = await releaseRecordedMint(
        runTrustStorage(manager),
        key,
        () => !sessionSignal?.aborted,
        balance
      );
      if (!releasedMint) continue;
      if (balance > 0) stranded.push({ url, balance });
      released.push(url);
      cashuLog.info('mint.rebalance.trust_window.untrust_done', {
        ...mintUrlLogFields(url),
        mintDomain: extractDomain(url),
        hadStrandedBalance: balance > 0,
      });
    } catch (error) {
      cashuLog.warn('mint.rebalance.trust_window.untrust_failed', {
        ...mintUrlLogFields(url),
        mintDomain: extractDomain(url),
        hadStrandedBalance: balance > 0,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      untrustErrors.push({ url, error });
    }
  }
  cashuLog.info('mint.rebalance.trust_window.release.result', {
    temporarilyTrustedCount: temporarilyTrusted.length,
    strandedCount: stranded.length,
    strandedTotal: stranded.reduce((sum, item) => sum + item.balance, 0),
    untrustErrorCount: untrustErrors.length,
  });
  return { stranded, untrustErrors, released };
}

export function formatStrandedRoutingDetail(stranded: readonly StrandedMint[]): string {
  return `Funds remain on ${stranded
    .map((s) => `${extractDomain(s.url)} (${s.balance} sat)`)
    .join(', ')} — re-trust to recover.`;
}
