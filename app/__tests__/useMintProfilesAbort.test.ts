/**
 * @jest-environment node
 *
 * Operator-profile fetches across mint-list changes: a fetch for a mint still
 * listed keeps going, one for a mint that left is cancelled, and a mint that
 * comes back is asked for again instead of being skipped as still in flight.
 */
import { act, renderHook } from '@testing-library/react-native';
import { ok } from 'neverthrow';

import { useMintProfiles } from '@/features/mint/hooks/useMintProfiles';

const mockFetch = jest.fn();
jest.mock('@/shared/lib/apiClient', () => ({
  fetchNostrProfile: (...args: unknown[]) => mockFetch(...args),
}));
const mockSetSocial = jest.fn();
jest.mock('@/shared/stores/global/mintMetadataStore', () => ({
  useMintMetadataStore: { getState: () => ({ isStale: () => true, setSocial: mockSetSocial }) },
}));

// A NUT-06 contact naming the operator's Nostr key.
const mint = (url: string, operator = 'a'.repeat(64)) => ({
  url,
  mintInfo: { contact: [{ method: 'nostr', info: operator }] },
});
type Mints = ReturnType<typeof mint>[];
const signalOf = (call: number): AbortSignal => mockFetch.mock.calls[call][1].signal;

beforeEach(() => {
  mockFetch.mockReset().mockImplementation(() => new Promise(() => {}));
  mockSetSocial.mockReset();
});

it('keeps a fetch going when the list changes but its mint is still listed', () => {
  const { rerender } = renderHook(({ mints }: { mints: Mints }) => useMintProfiles(mints), {
    initialProps: { mints: [mint('https://a.example'), mint('https://b.example')] },
  });
  rerender({ mints: [mint('https://a.example'), mint('https://b.example')] });

  expect(mockFetch).toHaveBeenCalledTimes(2);
  expect(signalOf(0).aborted).toBe(false);
  expect(signalOf(1).aborted).toBe(false);
});

it('asks again for a mint whose fetch was cancelled when it left the list and came back', () => {
  const { rerender } = renderHook(({ mints }: { mints: Mints }) => useMintProfiles(mints), {
    initialProps: { mints: [mint('https://b.example')] },
  });
  rerender({ mints: [] });
  expect(signalOf(0).aborted).toBe(true);

  rerender({ mints: [mint('https://b.example')] });
  expect(mockFetch).toHaveBeenCalledTimes(2);
  expect(signalOf(1).aborted).toBe(false);
});

it('a mint listed twice is fetched once, and unmounting cancels it', () => {
  const { unmount } = renderHook(() =>
    useMintProfiles([mint('https://b.example'), mint('https://B.example/')])
  );
  expect(mockFetch).toHaveBeenCalledTimes(1);
  unmount();
  expect(signalOf(0).aborted).toBe(true);
});

it('asks the new operator when a mint names another one, and drops the old answer', async () => {
  const before = 'a'.repeat(64);
  const after = 'b'.repeat(64);
  let answerOld!: (value: unknown) => void;
  mockFetch.mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)));
  const { rerender } = renderHook(({ mints }: { mints: Mints }) => useMintProfiles(mints), {
    initialProps: { mints: [mint('https://a.example', before)] },
  });
  rerender({ mints: [mint('https://a.example', after)] });

  expect(signalOf(0).aborted).toBe(true);
  expect(mockFetch).toHaveBeenCalledTimes(2);
  expect(mockFetch.mock.calls[1][0]).toBe(after);
  await act(async () => answerOld(ok({ followers: 900, score: 99 })));
  expect(mockSetSocial).not.toHaveBeenCalled();
});
