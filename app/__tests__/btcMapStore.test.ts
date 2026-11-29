/* eslint-disable import/first */
/**
 * @jest-environment node
 */

const mockFileWrites: string[] = [];
let mockFile: string | null = null;
jest.mock('@/shared/lib/persist/fileCacheStorage', () => ({
  createFileCacheStorage: () => ({
    getItem: jest.fn(async () => mockFile),
    setItem: jest.fn(async (_key: string, value: string) => {
      mockFile = value;
      mockFileWrites.push(value);
    }),
    removeItem: jest.fn(async () => undefined),
  }),
}));

const mockFetchJson = jest.fn();
jest.mock('@/shared/lib/apiClient', () => ({
  ...jest.requireActual('@/shared/lib/apiClient'),
  fetchJson: (...args: unknown[]) => mockFetchJson(...args),
}));

import { BTCMAP_PLACES_URL, btcMapPlaceDetailsUrl } from '@/shared/stores/global/btcMapStore';

let useBTCMapStore: typeof import('@/shared/stores/global/btcMapStore').useBTCMapStore;

/** A cold start: a new store that has loaded whatever the file holds, and saved nothing yet. */
async function coldStart(file: string | null) {
  mockFile = file;
  jest.resetModules();
  ({ useBTCMapStore } =
    require('@/shared/stores/global/btcMapStore') as typeof import('@/shared/stores/global/btcMapStore'));
  while (!useBTCMapStore.persist.hasHydrated()) await new Promise((r) => setImmediate(r));
  expect(mockFileWrites).toHaveLength(0);
}

beforeEach(async () => {
  mockFetchJson.mockReset();
  mockFileWrites.length = 0;
  await coldStart(null);
});

describe('btcMapStore BTCMap v4 field queries', () => {
  it('requests required v4 fields (and omits deleted_at) when fetching places', async () => {
    const place = {
      id: 23143,
      lat: 42.2762511,
      lon: 42.7024218,
      icon: 'hotel',
      updated_at: '2025-09-18T05:36:26.232Z',
    };
    mockFetchJson.mockImplementationOnce(async (_url, parse) => parse([place]));

    const places = await useBTCMapStore.getState().fetchPlaces(true);

    expect(places).toEqual([place]);
    const [url] = mockFetchJson.mock.calls[0] as [string];
    expect(url).toBe(BTCMAP_PLACES_URL);
    const fields = new URL(url).searchParams.get('fields')?.split(',') ?? [];
    expect(fields).toEqual(expect.arrayContaining(['id', 'lat', 'lon', 'icon', 'updated_at']));
    expect(fields).not.toContain('deleted_at');
  });

  it('requests detail and osm:* payment/contact fields when fetching place details', async () => {
    const details = {
      id: 23143,
      lat: 42.2762511,
      lon: 42.7024218,
      icon: 'hotel',
      updated_at: '2025-09-18T05:36:26.232Z',
      name: 'Green Town',
      'osm:payment:lightning': 'yes',
      'osm:payment:onchain': 'yes',
    };
    mockFetchJson.mockImplementationOnce(async (_url, parse) => parse(details));

    const loaded = await useBTCMapStore.getState().fetchPlaceDetails(23143, true);

    expect(loaded).toEqual(details);
    const [url] = mockFetchJson.mock.calls[0] as [string];
    expect(url).toBe(btcMapPlaceDetailsUrl(23143));
    const fields = new URL(url).searchParams.get('fields')?.split(',') ?? [];
    expect(fields).toEqual(
      expect.arrayContaining([
        'id',
        'lat',
        'lon',
        'icon',
        'updated_at',
        'name',
        'verified_at',
        'osm:payment:lightning',
        'osm:payment:onchain',
        'osm:payment:lightning_contactless',
        'osm:contact:website',
        'osm:contact:phone',
      ])
    );
  });
});

describe('btcMapStore idle cost', () => {
  const place = (id: number) => ({
    id,
    lat: 51 + id / 1e6,
    lon: -0.1,
    icon: 'cafe',
    updated_at: '2025-09-18T05:36:26.232Z',
  });
  const rows = Array.from({ length: 5_000 }, (_, index) => place(index + 1));
  const serve = (body: unknown) =>
    mockFetchJson.mockImplementationOnce(async (_url, parse) => parse(body));

  it('writes the places file once per fetch, not on the loading flag', async () => {
    serve(rows);
    await useBTCMapStore.getState().fetchPlaces(true);
    // Before: one write for isLoading: true and one for the result.
    expect(mockFileWrites).toHaveLength(1);
    useBTCMapStore.getState().setError(null);
    useBTCMapStore.setState({ isLoading: false });
    expect(mockFileWrites).toHaveLength(1);
  });

  const savedFile = (data: unknown[]) =>
    JSON.stringify({
      state: { placesCache: { data, timestamp: 1 }, placeDetailsCache: {} },
      version: 1,
    });

  it('writes the file once for the first fetch after loading a saved one', async () => {
    await coldStart(savedFile(rows));
    expect(useBTCMapStore.getState().placesCache?.data).toHaveLength(5_000);
    serve(rows.slice(1));
    await useBTCMapStore.getState().fetchPlaces(true);
    expect(mockFileWrites).toHaveLength(1);
    expect(JSON.parse(mockFileWrites[0]).state.placesCache.data).toHaveLength(4_999);
  });

  it('does not write the file when a fetch after a cold start fails', async () => {
    await coldStart(savedFile(rows));
    serve([{ id: 'x' }]);
    await expect(useBTCMapStore.getState().fetchPlaces(true)).resolves.toHaveLength(5_000);
    expect(mockFileWrites).toHaveLength(0);
  });

  it('replaces a saved file it cannot read at the next fetch', async () => {
    await coldStart(JSON.stringify({ state: { placesCache: 'bad' }, version: 1 }));
    serve(rows);
    await useBTCMapStore.getState().fetchPlaces(true);
    expect(JSON.parse(mockFile!).state.placesCache.data).toHaveLength(5_000);
  });

  it.each([
    ['null', null],
    ['a number', 7],
    ['a string', 'cafe'],
    ['an array', []],
    ['an object with other fields', { foo: 1 }],
  ])('replaces a saved row that is %s with the fetched places', async (_name, row) => {
    await coldStart(savedFile([row]));
    serve([place(1)]);
    await expect(useBTCMapStore.getState().fetchPlaces(true)).resolves.toEqual([place(1)]);
    expect(useBTCMapStore.getState()).toMatchObject({
      placesCache: { data: [place(1)] },
      isLoading: false,
      error: null,
    });
  });

  it('hands readers only the saved rows they can use', async () => {
    const good = place(1);
    mockFile = JSON.stringify({
      state: {
        placesCache: { data: [null, good, { id: 2 }, 'x'], timestamp: Date.now() - 2 * 3_600_000 },
        placeDetailsCache: {},
      },
      version: 1,
    });
    jest.resetModules();
    ({ useBTCMapStore } =
      require('@/shared/stores/global/btcMapStore') as typeof import('@/shared/stores/global/btcMapStore'));
    while (!useBTCMapStore.persist.hasHydrated()) await new Promise((r) => setImmediate(r));
    // The saved cache is still fresh, so it is served as loaded: only the row
    // the map can read, and no request.
    expect(useBTCMapStore.getState().getCachedPlaces()).toEqual([good]);
    expect(await useBTCMapStore.getState().fetchPlaces()).toEqual([good]);
    expect(mockFetchJson).not.toHaveBeenCalled();
  });

  it('stops loading, and can fetch again, when a fetch throws', async () => {
    mockFetchJson.mockRejectedValueOnce(new Error('unexpected'));
    await expect(useBTCMapStore.getState().fetchPlaces(true)).rejects.toThrow('unexpected');
    expect(useBTCMapStore.getState().isLoading).toBe(false);
    serve(rows);
    await expect(useBTCMapStore.getState().fetchPlaces(true)).resolves.toHaveLength(5_000);
  });

  it('keeps the same array when a refetch returns the same places', async () => {
    serve(rows);
    const first = await useBTCMapStore.getState().fetchPlaces(true);
    serve(rows.map((row) => ({ ...row })));
    const second = await useBTCMapStore.getState().fetchPlaces(true);
    expect(second).toBe(first);
    // The new timestamp is still saved, once.
    expect(mockFileWrites).toHaveLength(2);
    serve(rows.map((row, index) => (index === 4_999 ? { ...row, icon: 'shop' } : row)));
    const third = await useBTCMapStore.getState().fetchPlaces(true);
    expect(third).not.toBe(first);
    expect(third[4_999].icon).toBe('shop');
  });

  it('serves the cache for 24 hours', async () => {
    serve(rows);
    await useBTCMapStore.getState().fetchPlaces(true);
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 23 * 60 * 60 * 1000);
    try {
      await useBTCMapStore.getState().fetchPlaces();
      expect(mockFetchJson).toHaveBeenCalledTimes(1);
      now.mockReturnValue(Date.now() + 25 * 60 * 60 * 1000);
      serve(rows);
      await useBTCMapStore.getState().fetchPlaces();
      expect(mockFetchJson).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('parses rows in chunks, yielding between them, with the same result and refusals', async () => {
    const timeout = jest.spyOn(global, 'setTimeout');
    serve([...rows, { id: 'x' }]);
    await expect(useBTCMapStore.getState().fetchPlaces(true)).rejects.toThrow('schema issue');
    serve([{ ...place(1), extra: 'dropped' }, ...rows.slice(1)]);
    const places = await useBTCMapStore.getState().fetchPlaces(true);
    expect(places).toHaveLength(5_000);
    expect(places[0]).toEqual(place(1));
    // 5 000 rows: two yields between three chunks, per fetch.
    expect(timeout.mock.calls.filter(([, ms]) => ms === 0).length).toBeGreaterThanOrEqual(4);
    timeout.mockRestore();
  });
});

it('keeps deduping a new fetch after an old parse is discarded following reset', async () => {
  const store = useBTCMapStore.getState();
  const sample = { lat: 51, lon: -0.1, icon: 'cafe', updated_at: '2025-09-18T05:36:26.232Z' };
  const rows = Array.from({ length: 2_001 }, (_, index) => ({ ...sample, id: index + 1 }));
  mockFetchJson.mockImplementationOnce(async (_url, parse) => parse(rows));
  const earlier = store.fetchPlaces(true);
  const observed = earlier.catch((error: Error) => error.message);
  await new Promise<void>((resolve) => setImmediate(resolve));
  store.reset();
  let finish!: () => void;
  mockFetchJson.mockImplementationOnce(
    (_url, parse) =>
      new Promise((resolve) => {
        finish = () => resolve(parse([{ ...sample, id: 4000 }]));
      })
  );
  const newer = store.fetchPlaces(true);
  const oldResult = await observed;
  if (typeof oldResult === 'string') expect(oldResult).toMatch(/discarded after reset/);
  mockFetchJson.mockImplementationOnce(async (_url, parse) => parse([{ ...sample, id: 5000 }]));
  const sibling = store.fetchPlaces(true);
  finish();
  const [, deduped] = await Promise.all([newer, sibling]);
  expect(deduped[0].id).toBe(4000);
  expect(mockFetchJson).toHaveBeenCalledTimes(2);
});
