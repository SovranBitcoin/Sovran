/**
 * Pure leaf predicate for canonical testnut hosts (zero imports so stores like
 * `mintTestnutStore` never pull in `apiClient`, `nostr`, or `cashu-ts`).
 */

const KNOWN_TESTNUT_HOSTS = new Set(['testnut.cashu.space', 'fake.thesimplekid.dev']);

// Asked once per record by `belongsToAccount`, so a long history parses the same few mint URLs
// again and again. The answer depends on the string alone; the cap keeps typed junk from piling up.
const verdicts = new Map<string, boolean>();
const MAX_VERDICTS = 512;

export function isKnownTestnutHost(mintUrl: string): boolean {
  const known = verdicts.get(mintUrl);
  if (known !== undefined) return known;
  let verdict = false;
  try {
    const raw = /^[a-z][a-z0-9+.-]*:\/\//i.test(mintUrl) ? mintUrl : `https://${mintUrl}`;
    // A fully-qualified name ends in the DNS root dot; it is the same host.
    const host = new URL(raw).hostname.toLowerCase().replace(/\.$/, '');
    verdict = KNOWN_TESTNUT_HOSTS.has(host) || host.endsWith('.testnut.cashu.space');
  } catch {
    // Not a URL: not a testnut host.
  }
  if (verdicts.size >= MAX_VERDICTS) verdicts.clear();
  verdicts.set(mintUrl, verdict);
  return verdict;
}
