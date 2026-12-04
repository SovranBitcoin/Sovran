/* eslint-disable import/first */
/**
 * @jest-environment node
 *
 * `fetchMintInfos` through to the store: which source may write a verdict when
 * the local probe gets no answer. Only the probe and the auditor directories
 * are replaced.
 */
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(() => Promise.resolve(null)),
  setItem: jest.fn(() => Promise.resolve()),
  removeItem: jest.fn(() => Promise.resolve()),
}));

const mockProbe = jest.fn();
jest.mock('@/shared/lib/cashu/testnutProbe', () => ({
  probeMintTestnut: (...args: unknown[]) => mockProbe(...args),
}));

const mockDiscover = jest.fn();
jest.mock('@/shared/lib/cashu/auditors/discoverMints', () => ({
  discoverMintsFromAuditors: (...args: unknown[]) => mockDiscover(...args),
}));

import { ok } from 'neverthrow';

import { fetchMintInfos } from '@/shared/lib/apiClient';
import { isTestnutMint, useMintTestnutStore } from '@/shared/stores/global/mintTestnutStore';

const MINT = 'https://mint.example.com';
const KEY = 'mint.example.com';
const DAY = 24 * 60 * 60 * 1000;
const PROBED_AT = 1_790_000_000;

/** What the auditors say about the mint: audited, with their own verdict. */
const auditorsSay = (testnut: boolean) =>
  mockDiscover.mockResolvedValue(
    ok({ mints: [{ mintUrl: MINT, testnut, hasAudit: true, averageScore: null, reviewCount: 0 }] })
  );

/** A verdict the probe gave more than a day ago, so the next pass probes again. */
const probedLongAgo = (testnut: boolean) =>
  useMintTestnutStore.setState({
    byMintUrl: { [KEY]: { testnut, probedAt: PROBED_AT, checkedAt: Date.now() - 2 * DAY } },
  });

async function refresh() {
  const rows = await fetchMintInfos([MINT]);
  useMintTestnutStore.getState().applyMintInfos(rows._unsafeUnwrap());
  return useMintTestnutStore.getState().byMintUrl[KEY];
}

beforeEach(() => {
  for (const level of ['debug', 'info', 'warn', 'error', 'log'] as const) {
    jest.spyOn(console, level).mockImplementation(() => undefined);
  }
  mockProbe.mockReset();
  mockDiscover.mockReset();
  useMintTestnutStore.setState({ byMintUrl: {} });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('fetchMintInfos when the probe gets no answer', () => {
  it('keeps a mint the probe found real in the real account, whatever the auditors say', async () => {
    probedLongAgo(false);
    mockProbe.mockResolvedValue(null);
    auditorsSay(true);

    const entry = await refresh();

    expect(isTestnutMint(MINT)).toBe(false);
    expect(entry).toMatchObject({ testnut: false, probedAt: PROBED_AT });
    // Their answer could not be used, so they are not asked.
    expect(mockDiscover).not.toHaveBeenCalled();
  });

  it('keeps a mint the probe found to be a test mint in the test account', async () => {
    probedLongAgo(true);
    mockProbe.mockResolvedValue(null);
    auditorsSay(false);

    const entry = await refresh();

    expect(isTestnutMint(MINT)).toBe(true);
    expect(entry).toMatchObject({ testnut: true, probedAt: PROBED_AT });
  });

  it('takes the auditors’ verdict for a mint that has never been probed', async () => {
    mockProbe.mockResolvedValue(null);
    auditorsSay(true);

    await refresh();

    expect(isTestnutMint(MINT)).toBe(true);
  });
});

describe('fetchMintInfos when the probe answers', () => {
  it('lets a fresh probe move a mint it once found real into the test account', async () => {
    probedLongAgo(false);
    mockProbe.mockResolvedValue(true);

    const entry = await refresh();

    expect(isTestnutMint(MINT)).toBe(true);
    expect(entry.probedAt).toBeGreaterThan(PROBED_AT);
    expect(mockDiscover).not.toHaveBeenCalled();
  });
});
