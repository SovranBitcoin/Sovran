/**
 * @fileoverview The Blossom blobs an upload declares as ours, identified by
 * their content address (sha256).
 */
import type { MediaDescriptor } from '@/shared/lib/nostr/media/types';

export interface OwnedBlob {
  /** Content address (lowercase hex), the store's key. */
  sha256: string;
  /** A URL the blob was seen at (used for the on-demand existence probe). */
  url: string;
  /** Origin of the server the blob was uploaded to (scheme+host) — delete/probe target. */
  host: string;
  mimeType?: string;
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** Dedup key matching `ownedMediaStore`: the same bytes on two hosts are two blobs. */
const blobKey = (host: string, sha256: string): string => `${host}|${sha256}`;

/**
 * Blobs from the descriptors of uploads to `server`. The host recorded is that
 * server's, the one a delete is sent to: the link may be on another host (a
 * CDN), and is the server's word either way.
 */
export function extractOwnedBlobsFromDescriptors(
  descriptors: readonly MediaDescriptor[],
  server: string
): OwnedBlob[] {
  const host = originOf(server);
  if (!host) return [];
  const byBlob = new Map<string, OwnedBlob>();
  for (const d of descriptors) {
    if (!d.sha256 || !d.url) continue;
    const sha = d.sha256.toLowerCase();
    byBlob.set(blobKey(host, sha), { sha256: sha, url: d.url, host, mimeType: d.mimeType });
  }
  return [...byBlob.values()];
}
