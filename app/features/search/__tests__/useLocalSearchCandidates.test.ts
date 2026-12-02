/**
 * Native tabs mount every tab at launch, so the Search tab reads its candidates
 * while the wallet is the only thing on screen. The follow list (thousands of
 * keys, each one a profile-cache read) is for matching a query, so it is read
 * once the tab has been opened, and the rows are the same when it is.
 */
import { renderHook } from '@testing-library/react-native';

import { useLocalSearchCandidates } from '@/features/search/hooks/useLocalSearchCandidates';

const mockA = 'a'.repeat(64);
const mockB = 'b'.repeat(64);

let mockFocused = false;
const mockProfileReads: string[][] = [];

jest.mock('@/navigation/useHasBeenFocused', () => {
  const { useState } = jest.requireActual('react');
  return {
    useHasBeenFocused: () => {
      const [seen, setSeen] = useState(mockFocused);
      if (mockFocused && !seen) setSeen(true);
      return seen;
    },
  };
});
jest.mock('wallet', () => ({ accountMintUrls: () => [] }));
jest.mock('@/shared/lib/ownEntry', () => ({ ownEntry: () => undefined }));
jest.mock('@/features/send/hooks/useQuickPayPeople', () => ({ useQuickPayPeople: () => [] }));
jest.mock('@/shared/lib/nostr/useEntityCache', () => ({
  useProfileRecordsMany: (pubkeys: readonly string[]) => {
    mockProfileReads.push([...pubkeys]);
    return new Map(pubkeys.map((pubkey) => [pubkey, { displayName: `name-${pubkey[0]}` }]));
  },
}));
jest.mock('@/runtime/WalletProjection', () => ({ useWalletContext: () => ({}) }));
jest.mock('@/shared/stores/global/mintMetadataStore', () => ({
  useMintMetadataStore: (select: (state: { byMintUrl: object }) => unknown) =>
    select({ byMintUrl: {} }),
}));
jest.mock('@/shared/stores/profile/nostrSocialStore', () => ({
  useNostrSocialStore: (select: (state: { followingPubkeys: Record<string, true> }) => unknown) =>
    select({ followingPubkeys: { [mockA]: true, [mockB]: true } }),
}));

beforeEach(() => {
  mockFocused = true;
  mockProfileReads.length = 0;
});

it('lists the people it follows once the tab is open', () => {
  const { result } = renderHook(() => useLocalSearchCandidates());
  expect(result.current.people.map((person) => person.pubkey)).toEqual([mockA, mockB]);
  expect(mockProfileReads.at(-1)).toEqual([mockA, mockB]);
});

it('reads no follow profiles while the tab has never been opened', () => {
  mockFocused = false;
  const { result } = renderHook(() => useLocalSearchCandidates());
  expect(mockProfileReads.flat()).toEqual([]);
  expect(result.current.people).toEqual([]);
});

it('reads them when the tab opens, and keeps them when it closes again', () => {
  mockFocused = false;
  const { result, rerender } = renderHook(() => useLocalSearchCandidates());
  mockFocused = true;
  rerender({});
  expect(result.current.people.map((person) => person.pubkey)).toEqual([mockA, mockB]);
  mockFocused = false;
  rerender({});
  expect(result.current.people.map((person) => person.pubkey)).toEqual([mockA, mockB]);
});
