import { buildMintChangeListItems } from '@/features/mint/lib/mintChanges/groupEntries';

type MintChangeListItem = ReturnType<typeof buildMintChangeListItems>[number];

/** One thing one mint did, at one moment. */
type MintChangeUpdate = Pick<MintChangeListItem, 'id' | 'mintUrl' | 'name' | 'host'> & {
  at: number;
  phrase: MintChangeListItem['revisions'][number]['phrases'][number];
};

/** Every phrase from every revision as its own row, newest first. */
export function flattenMintChangeUpdates(items: readonly MintChangeListItem[]): MintChangeUpdate[] {
  const updates: MintChangeUpdate[] = [];
  for (const item of items) {
    for (const revision of item.revisions) {
      revision.phrases.forEach((phrase, index) => {
        updates.push({
          id: `${revision.entry.hash}:${index}`,
          mintUrl: item.mintUrl,
          name: item.name,
          host: item.host,
          at: revision.entry.at,
          phrase,
        });
      });
    }
  }
  // Within one revision the ranked order stands, so a rail change still reads
  // above the version bump it shipped with.
  return updates.sort((a, b) => b.at - a.at || a.phrase.rank - b.phrase.rank);
}
