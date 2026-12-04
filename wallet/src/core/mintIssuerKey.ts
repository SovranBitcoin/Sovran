import { normalizeMintUrl } from '@cashu/coco-core';

// Discovery rows and records from older installs can contain unparseable URLs.
export function mintIssuerKey(url: string): string {
  try {
    return normalizeMintUrl(url);
  } catch {
    return url;
  }
}
