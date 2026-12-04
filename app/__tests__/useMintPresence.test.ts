/**
 * @jest-environment node
 *
 * `useMintPresence`, the liveness dot behind each mint row: the background
 * sweep asks each row's mint at the address the row has. The store keys a
 * verdict with `www.` dropped, so the sweep must not rebuild the address from
 * that key: `www.host` and `host` can be different servers.
 *
 * The real hook, sweep and metadata store run; `fetchMintInfo` (the app's own
 * /v1/info client) records which address it was asked for.
 */
import { act, renderHook } from '@testing-library/react-native';
import { err, ok } from 'neverthrow';
import type { GetInfoResponse } from '@cashu/cashu-ts';

import { useMintPresence } from '@/features/mint/hooks/useMintPresence';
import { fetchMintInfo } from '@/shared/lib/apiClient';
import { useMintMetadataStore } from '@/shared/stores/global/mintMetadataStore';

jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(() => Promise.resolve(null)),
  setItem: jest.fn(() => Promise.resolve()),
  removeItem: jest.fn(() => Promise.resolve()),
  multiGet: jest.fn(() => Promise.resolve([])),
  multiRemove: jest.fn(() => Promise.resolve()),
}));
jest.mock('@/shared/lib/apiClient', () => ({
  ...jest.requireActual<typeof import('@/shared/lib/apiClient')>('@/shared/lib/apiClient'),
  fetchMintInfo: jest.fn(),
}));

const WWW = 'https://www.mint.example';
const APEX = 'https://mint.example';

/** Only the `www.` host is a mint; the bare host does not answer. */
function onlyWwwAnswers() {
  jest.mocked(fetchMintInfo).mockImplementation(async (url) => {
    const info = { name: 'm', pubkey: 'p', version: 'v' };
    return url === WWW ? ok(info as unknown as GetInfoResponse) : err(new Error('no answer'));
  });
}
const asked = () => jest.mocked(fetchMintInfo).mock.calls.map(([url]) => url);
const flush = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });

beforeEach(() => {
  jest.mocked(fetchMintInfo).mockReset();
  useMintMetadataStore.setState({ byMintUrl: {} });
});

it('asks a mint hosted on www at its own address and shows that answer', async () => {
  onlyWwwAnswers();
  const { result } = renderHook(() => useMintPresence([WWW]));
  await flush();

  expect(asked()).toEqual([WWW]);
  expect(result.current).toEqual({ 'mint.example': 'online' });
});

it('asks the address as the row has it, path and letter case included', async () => {
  jest.mocked(fetchMintInfo).mockResolvedValue(err(new Error('no answer')));
  renderHook(() => useMintPresence(['https://Mint.Example/Bitcoin']));
  await flush();

  expect(asked()).toEqual(['https://Mint.Example/Bitcoin']);
});

it('asks once for rows that are the same mint, and nothing for rows that are not mints', async () => {
  onlyWwwAnswers();
  renderHook(() => useMintPresence([APEX, `${APEX}/`, 'skeleton-0']));
  await flush();

  expect(asked()).toEqual([APEX]);
});

it('does not ask again when the same rows come back in another order', async () => {
  onlyWwwAnswers();
  const other = 'https://other.example';
  const { rerender } = renderHook(({ urls }: { urls: string[] }) => useMintPresence(urls), {
    initialProps: { urls: [WWW, other] },
  });
  await flush();
  rerender({ urls: [other, WWW] });
  await flush();

  expect(asked().sort()).toEqual([other, WWW]);
});
