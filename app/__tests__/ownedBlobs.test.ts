/** Owned-blob extraction from upload descriptors. */
import { extractOwnedBlobsFromDescriptors } from '@/shared/lib/nostr/media/ownedBlobs';
import type { MediaDescriptor } from '@/shared/lib/nostr/media/types';

const SHA_A = 'a'.repeat(64);

describe('extractOwnedBlobsFromDescriptors', () => {
  it('maps descriptors to owned blobs, deduped by sha256', () => {
    const d: MediaDescriptor = {
      url: `https://b/${SHA_A}.jpg`,
      sha256: SHA_A,
      mimeType: 'image/jpeg',
    };
    const blobs = extractOwnedBlobsFromDescriptors([d, d]);
    expect(blobs).toHaveLength(1);
    expect(blobs[0]).toMatchObject({ sha256: SHA_A, host: 'https://b', mimeType: 'image/jpeg' });
  });
});
