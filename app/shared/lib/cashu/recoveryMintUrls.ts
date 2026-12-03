// Discovery is untrusted input: never admit local hosts or literal IPs to
// recovery, which sends blinded messages to every admitted mint.
export function isAllowedMintHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.onion')) {
    return false;
  }
  if (host.includes(':') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
  return host.includes('.');
}

/**
 * The identity two spellings of one mint share: scheme and host compared
 * without case, the path as written (`/Cashu` and `/cashu` are different
 * mints on a case-sensitive server), one trailing slash ignored.
 */
function normalizeMintUrl(url: string): string {
  const trimmed = url.replace(/\/$/, '');
  const match = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)(.*)$/i.exec(trimmed);
  return match ? match[1]!.toLowerCase() + match[2] : trimmed;
}

/**
 * The URL recovery may probe for `raw`, or null. Only plain `https://` hosts
 * on the public internet: no explicit port (including :443, which URL parsing
 * would hide), no credentials, query or fragment.
 */
function admitMintUrl(raw: string): string | null {
  if (!raw.startsWith('https://')) return null;
  const authority = raw.slice('https://'.length).split(/[/?#]/, 1)[0]!;
  if (authority.includes(':') || authority.includes('@')) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  // The parsed URL is checked too: `https:///user@host:444` has an empty raw
  // authority, and URL parsing still finds the credentials and port in it.
  if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') return null;
  if (!isAllowedMintHost(parsed.hostname) || parsed.search || parsed.hash) return null;
  return parsed.href.replace(/\/$/, '');
}

/** Null for a nonempty list with no usable addresses. A known-only or intentionally empty list is valid. */
export function admitRecoveryMints(
  candidates: readonly unknown[],
  knownUrls: readonly string[],
  limit: number
): string[] | null {
  const seen = new Set(knownUrls.map(normalizeMintUrl));
  const admitted: string[] = [];
  let hasUsableAddress = false;
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const url = admitMintUrl(raw);
    if (!url) continue;
    hasUsableAddress = true;
    const normalized = normalizeMintUrl(url);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    admitted.push(url);
    if (admitted.length === limit) break;
  }
  return candidates.length > 0 && !hasUsableAddress ? null : admitted;
}
