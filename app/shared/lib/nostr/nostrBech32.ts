import * as nip19 from 'nostr-tools/nip19';

const _npubCache = new Map<string, string>();

export function tryNpubEncode(hex: string): string {
  const cached = _npubCache.get(hex);
  if (cached) return cached;
  try {
    const encoded = nip19.npubEncode(hex);
    if (_npubCache.size > 600) _npubCache.clear();
    _npubCache.set(hex, encoded);
    return encoded;
  } catch {
    return '';
  }
}
