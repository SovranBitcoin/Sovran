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
import { applyMintInfoPatch, invertPatch, type CanonicalMintInfo } from './localDiff';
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

const underNuts = (path: string) => path === '/nuts' || path.startsWith('/nuts/');

/**
 * The capability map as each revision left it, for revisions in the order they
 * were recorded, newest first (not by `at`: the phone's clock can go back):
 * the current one, then each older one by undoing the patch of the revision
 * after it. From the first revision that cannot be undone (too large to keep,
 * or a patch that does not fit) the map is unknown for everything older.
 */
function nutsAfterEach(revisions: readonly Entry[], current: NutsMap): NutsMap[] {
  let doc: CanonicalMintInfo | undefined = current ? { nuts: current as CanonicalMintInfo } : {};
  return revisions.map((entry) => {
    const nuts = doc?.nuts as NutsMap;
    if (doc && !entry.oversized) {
      try {
        doc = applyMintInfoPatch(doc, invertPatch(entry.patch.filter((op) => underNuts(op.path))));
      } catch {
        doc = undefined;
      }
    } else {
      doc = undefined;
    }
    return nuts;
  });
}

/**
 * `entries` come in the order they were recorded, newest first. `nutsFor`
 * supplies a mint's CURRENT capability map so a unit-less limit op can still
 * name its unit: each revision reads the map as that revision left it. Omit it
 * and limits simply go unqualified.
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
    const nutsAfter = nutsFor ? nutsAfterEach(mintEntries, nutsFor(mintUrl)) : [];
    const revisions = mintEntries
      .map((entry, i) => ({
        entry,
        phrases: phraseFacts(interpretPatch(entry.patch, nutsAfter[i])),
      }))
      .sort((a, b) => b.entry.at - a.entry.at);
    const newest = revisions[0]!.entry;

    items.push({
      id: `mint-change:${mintUrl}:${newest.hash}`,
      mintUrl,
      name: newest.name,
      host: newest.host,
      latestAt: newest.at,
      revisions,
    });
  }

  return items.sort((a, b) => b.latestAt - a.latestAt);
}
