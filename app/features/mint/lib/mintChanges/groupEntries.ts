/**
 * Decoded revisions → the two shapes the UI reads.
 *
 * `buildMintChangeListItems` groups by mint, phrasing each revision on its own —
 * that's what the detail screen walks. `flattenMintChangeUpdates` then spreads
 * every phrase back out into its own row for the Mints tab, so a revision that
 * did four things shows four updates rather than one plus a count.
 */
import type { Entry } from './decode';
import { interpretPatch, type NutsMap } from './interpret';
import { phraseFacts, type MintChangePhrase } from './phrase';

export type MintChangeRevision = {
  entry: Entry;
  phrases: MintChangePhrase[];
};

type MintChangeListItem = {
  id: string;
  mintUrl: string;
  name: string;
  host: string;
  latestAt: number;
  /** Newest first. */
  revisions: MintChangeRevision[];
};

/**
 * `nutsFor` supplies a mint's CURRENT capability map so a unit-less limit op can
 * still name its unit. Omit it and limits simply go unqualified.
 */
export function buildMintChangeListItems(
  entries: readonly Entry[],
  nutsFor?: (mintUrl: string) => NutsMap
): MintChangeListItem[] {
  const byMint = new Map<string, Entry[]>();
  for (const entry of entries) {
    const existing = byMint.get(entry.mintUrl);
    if (existing) existing.push(entry);
    else byMint.set(entry.mintUrl, [entry]);
  }

  const items: MintChangeListItem[] = [];
  for (const [mintUrl, mintEntries] of byMint) {
    const sorted = [...mintEntries].sort((a, b) => b.at - a.at);
    const newest = sorted[0]!;
    const nuts = nutsFor?.(mintUrl);

    items.push({
      id: `mint-change:${mintUrl}:${newest.hash}`,
      mintUrl,
      name: newest.name,
      host: newest.host,
      latestAt: newest.at,
      revisions: sorted.map((entry) => ({
        entry,
        phrases: phraseFacts(interpretPatch(entry.patch, nuts)),
      })),
    });
  }

  return items.sort((a, b) => b.latestAt - a.latestAt);
}
