/**
 * Testnut verdict store: only a probed nagg row can set or clear a verdict,
 * a failed or skipped check keeps the previous one, the refresh is stale-gated
 * and never throws, and the account-scope helper keeps test and real records
 * apart.
 */
/* eslint-disable import/first */

const mockAsyncStore = new Map<string, string>();
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn((k: string) => Promise.resolve(mockAsyncStore.get(k) ?? null)),
  setItem: jest.fn((k: string, v: string) => {
    mockAsyncStore.set(k, v);
    return Promise.resolve();
  }),
  removeItem: jest.fn((k: string) => {
    mockAsyncStore.delete(k);
    return Promise.resolve();
  }),
}));

const mockFetchMintInfos = jest.fn();
jest.mock('@/shared/lib/apiClient', () => ({
  MINT_INFO_MAX_URLS: 50,
  fetchMintInfos: (...args: unknown[]) => mockFetchMintInfos(...args),
}));

import { err, ok } from 'neverthrow';

import { belongsToAccount } from '@/shared/lib/cashu/accountScope';
import { refreshMintTestnutVerdicts } from '@/shared/lib/mintTestnutRefresh';
import { isTestnutMint, useMintTestnutStore } from '@/shared/stores/global/mintTestnutStore';

const REAL = 'https://mint.minibits.cash/Bitcoin';
const TESTNUT = 'https://testnut.cashu.space';

// Each case starts a minute after the last, clear of the refresher's failure backoff.
let now = 1_800_000_000_000;
beforeEach(() => {
  now += 5 * 60 * 1000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  mockFetchMintInfos.mockReset();
  useMintTestnutStore.setState({ byMintUrl: {} });
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('applyMintInfos', () => {
  it('records probed verdicts, keyed independent of scheme and trailing slash', () => {
    useMintTestnutStore.getState().applyMintInfos([
      { mintUrl: `${TESTNUT}/`, testnut: true, probedAt: 1_790_000_000 },
      { mintUrl: REAL, testnut: false, probedAt: 1_790_000_000 },
    ]);
    expect(isTestnutMint(TESTNUT)).toBe(true);
    expect(isTestnutMint('HTTPS://testnut.cashu.space')).toBe(true);
    expect(isTestnutMint(REAL)).toBe(false);
  });

  it('does not let an unprobed row clear a standing verdict', () => {
    const store = useMintTestnutStore.getState();
    store.applyMintInfos([{ mintUrl: TESTNUT, testnut: true, probedAt: 1_790_000_000 }]);
    store.applyMintInfos([{ mintUrl: TESTNUT, testnut: false }]);
    expect(isTestnutMint(TESTNUT)).toBe(true);
  });

  it('lets a newer probed verdict clear the flag', () => {
    const store = useMintTestnutStore.getState();
    store.applyMintInfos([{ mintUrl: TESTNUT, testnut: true, probedAt: 1_790_000_000 }]);
    store.applyMintInfos([{ mintUrl: TESTNUT, testnut: false, probedAt: 1_790_600_000 }]);
    expect(isTestnutMint(TESTNUT)).toBe(false);
  });
});

describe('applyDiscover', () => {
  it('learns testnuts but treats a discover false as no verdict', () => {
    const store = useMintTestnutStore.getState();
    store.applyMintInfos([{ mintUrl: TESTNUT, testnut: true, probedAt: 1_790_000_000 }]);
    store.applyDiscover([
      { mintUrl: TESTNUT, testnut: false },
      { mintUrl: 'https://other.testnut.example', testnut: true },
      { mintUrl: REAL },
    ] as never);
    expect(isTestnutMint(TESTNUT)).toBe(true);
    expect(isTestnutMint('https://other.testnut.example')).toBe(true);
    expect(isTestnutMint(REAL)).toBe(false);
  });

  it('does not let a directory move a mint the probe found real into the test account', () => {
    const store = useMintTestnutStore.getState();
    store.applyMintInfos([{ mintUrl: REAL, testnut: false, probedAt: 1_790_000_000 }]);
    const probed = useMintTestnutStore.getState().byMintUrl;
    store.applyDiscover([{ mintUrl: REAL, testnut: true }] as never);
    expect(isTestnutMint(REAL)).toBe(false);
    expect(useMintTestnutStore.getState().byMintUrl).toEqual(probed);
  });

  it('still learns a testnut for a mint that was asked about but never probed', () => {
    const store = useMintTestnutStore.getState();
    store.applyMintInfos([{ mintUrl: REAL, testnut: false }]);
    store.applyDiscover([{ mintUrl: REAL, testnut: true }] as never);
    expect(isTestnutMint(REAL)).toBe(true);
  });
});

describe('refreshMintTestnutVerdicts', () => {
  it('asks nagg once for every mint, then stays quiet while verdicts are fresh', async () => {
    mockFetchMintInfos.mockResolvedValue(
      ok([
        { mintUrl: TESTNUT, testnut: true, probedAt: 1_790_000_000 },
        { mintUrl: REAL, testnut: false },
      ])
    );
    await refreshMintTestnutVerdicts([TESTNUT, REAL]);
    expect(mockFetchMintInfos).toHaveBeenCalledTimes(1);
    expect(mockFetchMintInfos.mock.calls[0][0]).toEqual([TESTNUT, REAL]);
    expect(isTestnutMint(TESTNUT)).toBe(true);

    // The unprobed mint was still answered for: no re-ask until it is stale.
    await refreshMintTestnutVerdicts([TESTNUT, REAL]);
    expect(mockFetchMintInfos).toHaveBeenCalledTimes(1);

    // A newly added mint has no entry, so the pass runs again.
    await refreshMintTestnutVerdicts([TESTNUT, REAL, 'https://new.example']);
    expect(mockFetchMintInfos).toHaveBeenCalledTimes(2);
  });

  it('gives a mint added while a pass is running its own check', async () => {
    let finishFirst!: (rows: unknown) => void;
    mockFetchMintInfos
      .mockReturnValueOnce(new Promise((resolve) => (finishFirst = resolve)))
      .mockResolvedValueOnce(
        ok([
          { mintUrl: REAL, testnut: false },
          { mintUrl: TESTNUT, testnut: true, probedAt: 1_790_000_000 },
        ])
      );
    const first = refreshMintTestnutVerdicts([REAL]);
    // Added mid-pass: the running request does not include it.
    const second = refreshMintTestnutVerdicts([REAL, TESTNUT]);
    finishFirst(ok([{ mintUrl: REAL, testnut: false }]));
    await Promise.all([first, second]);
    expect(mockFetchMintInfos).toHaveBeenCalledTimes(2);
    expect(mockFetchMintInfos.mock.calls[1][0]).toEqual([REAL, TESTNUT]);
    expect(isTestnutMint(TESTNUT)).toBe(true);
  });

  it('backs off for a minute after nagg fails, then tries again', async () => {
    mockFetchMintInfos.mockResolvedValue(err(new Error('offline')));
    await refreshMintTestnutVerdicts([REAL]);
    await refreshMintTestnutVerdicts([REAL]);
    expect(mockFetchMintInfos).toHaveBeenCalledTimes(1);
    now += 61 * 1000;
    await refreshMintTestnutVerdicts([REAL]);
    expect(mockFetchMintInfos).toHaveBeenCalledTimes(2);
  });

  it('keeps the previous verdict and resolves when nagg is unreachable', async () => {
    useMintTestnutStore
      .getState()
      .applyMintInfos([{ mintUrl: TESTNUT, testnut: true, probedAt: 1_790_000_000 }]);
    mockFetchMintInfos.mockResolvedValue(err(new Error('offline')));
    await expect(refreshMintTestnutVerdicts([TESTNUT, REAL])).resolves.toBeUndefined();
    expect(isTestnutMint(TESTNUT)).toBe(true);
    expect(isTestnutMint(REAL)).toBe(false);
  });
});

describe('belongsToAccount', () => {
  const isTestnut = (mintUrl: string) => mintUrl === TESTNUT;

  it('keeps a testnut mint out of the real account of the same unit', () => {
    expect(belongsToAccount('usd', { unit: 'usd', mintUrl: TESTNUT }, isTestnut)).toBe(false);
    expect(belongsToAccount('tusd', { unit: 'usd', mintUrl: TESTNUT }, isTestnut)).toBe(true);
    expect(belongsToAccount('usd', { unit: 'usd', mintUrl: REAL }, isTestnut)).toBe(true);
    expect(belongsToAccount('tusd', { unit: 'usd', mintUrl: REAL }, isTestnut)).toBe(false);
  });

  it('still matches on the unit, and lets "all" through', () => {
    expect(belongsToAccount('tusd', { unit: 'sat', mintUrl: TESTNUT }, isTestnut)).toBe(false);
    expect(belongsToAccount('sat', { mintUrl: REAL }, isTestnut)).toBe(true);
    expect(belongsToAccount('all', { unit: 'eur', mintUrl: TESTNUT }, isTestnut)).toBe(true);
  });
});

describe('prototype-named mint keys', () => {
  it.each(['https://constructor', 'https://toString'])(
    'treats %s as a new mint, not an inherited Object member',
    (mintUrl) => {
      const store = useMintTestnutStore.getState();
      store.applyMintInfos([{ mintUrl, testnut: false }]);
      const key = mintUrl.replace('https://', '').toLowerCase();
      expect(
        Object.getOwnPropertyDescriptor(useMintTestnutStore.getState().byMintUrl, key)?.value
      ).toEqual({ testnut: false, checkedAt: now });
      expect(isTestnutMint(mintUrl)).toBe(false);

      useMintTestnutStore.setState({ byMintUrl: {} });
      store.applyDiscover([{ mintUrl, testnut: true, averageScore: null, reviewCount: 0 }]);
      expect(
        Object.getOwnPropertyDescriptor(useMintTestnutStore.getState().byMintUrl, key)?.value
      ).toEqual({ testnut: true, checkedAt: 0 });
      expect(isTestnutMint(mintUrl)).toBe(true);
    }
  );
});
