/** @jest-environment node */
import { overlayCachedProfile } from '@/features/search/hooks/useOverlaidContactSearch';
import type { NostrSearchResult } from '@/shared/lib/apiClient';

jest.mock('@/features/payments/hooks/useContactSearch', () => ({ useContactSearch: jest.fn() }));
jest.mock('@/shared/hooks/useNostrProfileMetadata', () => ({
  useNostrProfileMetadataMany: jest.fn(),
}));

// The row a person is picked from is where Send takes their address
// (SendScreen `handleSelectContact`). A search hit is the index's copy of the
// profile, which can be older than the kind-0 already verified and cached.

const hit: NostrSearchResult = {
  pubkey: 'a'.repeat(64),
  npub: 'npub1test',
  name: 'alice (index)',
  picture: 'https://index/a.png',
  nip05: 'alice@index.example',
  lud16: 'alice@old.example',
  about: 'old bio',
};

it('a verified kind-0 that has no Lightning address leaves the row without one', () => {
  const row = overlayCachedProfile(hit, {
    name: 'alice',
    fetchedAt: 1,
    createdAt: 1_700_000_500,
    verified: true,
  });
  expect(row.lud16).toBeUndefined();
  expect(row.nip05).toBeUndefined();
});

it('a verified kind-0 is the whole profile: no field of the hit fills a blank in it', () => {
  const row = overlayCachedProfile(hit, {
    name: 'alice',
    lud16: 'alice@new.example',
    fetchedAt: 1,
    createdAt: 1_700_000_500,
    verified: true,
  });
  expect(row).toMatchObject({ name: 'alice', lud16: 'alice@new.example' });
  expect(row.picture).toBeUndefined();
  expect(row.about).toBeUndefined();
  // What is not profile metadata stays the hit's.
  expect(row).toMatchObject({ pubkey: hit.pubkey, npub: hit.npub });
});

it('with only a hint cached, the hit fills the display fields and nobody supplies an address', () => {
  const row = overlayCachedProfile(hit, { name: 'alice (hint)', fetchedAt: 0 });
  expect(row).toMatchObject({
    name: 'alice (hint)',
    picture: 'https://index/a.png',
    about: 'old bio',
  });
  expect(row.lud16).toBeUndefined();
  expect(row.nip05).toBeUndefined();
});

it('with nothing cached, the hit paints, without an address or NIP-05 of its own', () => {
  const row = overlayCachedProfile(hit, undefined);
  expect(row).toMatchObject({ name: 'alice (index)', picture: 'https://index/a.png' });
  expect(row.lud16).toBeUndefined();
  expect(row.nip05).toBeUndefined();
});
