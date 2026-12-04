/** @jest-environment node */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { cleanupOrphanedFiles } from '@/shared/lib/wallpaperStorage';
import { useWallpaperStore } from '@/shared/stores/global/wallpaperStore';
import { THEMES } from '@/themes';

/**
 * A wallpaper list the schema turns down loads as an empty list. The files it
 * named are still on disk, and only the copy set aside says what they are, so
 * they are not cleaned up as orphans.
 */
jest.mock('@react-native-async-storage/async-storage', () =>
  jest.requireActual('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('@/shared/lib/logger', () => {
  const log = { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { log, storeLog: log, apiLog: log, redactError: () => 'redacted' };
});
jest.mock('@/shared/lib/downloadedThemeRegistry', () => ({
  registerDownloadedTheme: jest.fn(),
  unregisterDownloadedTheme: jest.fn(),
}));
jest.mock('@/shared/lib/wallpaperStorage', () => ({
  cleanupOrphanedFiles: jest.fn(async () => []),
  downloadWallpaper: jest.fn(),
  getWallpaperUri: (themeName: string) => `file:///documents/wallpapers/${themeName}.png`,
  isWallpaperDownloaded: jest.fn(async () => true),
}));
jest.mock('@/shared/stores/profile/themeStore', () => ({}));

const downloaded = {
  eventId: 'b'.repeat(64),
  themeName: 'fixture',
  displayName: 'Fixture',
  blossomUrl: 'https://images.example.test/full.png',
  thumbUrl: 'https://images.example.test/thumb.png',
  sha256: 'c'.repeat(64),
  fileSize: 42,
  dimensions: '1080x1920',
  albumSlug: 'fixture',
  palette: THEMES['coral-sunrise'],
  dominantColors: [],
  gradientColors: [],
  createdAt: 1,
  localUri: 'file:///documents/wallpapers/fixture.png',
  downloadedAt: 2,
};
const saved = (entry: object) =>
  JSON.stringify({
    version: 1,
    state: { catalog: [], albums: [], catalogLastFetched: 0, downloaded: { fixture: entry } },
  });

/** Load the store and let the integrity check that follows finish. */
async function launch() {
  await useWallpaperStore.persist.rehydrate();
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  expect(useWallpaperStore.getState()._hasHydrated).toBe(true);
}

beforeEach(async () => {
  // As a launch starts: defaults in memory. Reset first, since a reset saves.
  useWallpaperStore.setState(useWallpaperStore.getInitialState(), true);
  await new Promise((resolve) => setImmediate(resolve));
  await AsyncStorage.clear();
  jest.mocked(cleanupOrphanedFiles).mockClear();
});

it('cleans up files the loaded list does not name', async () => {
  await AsyncStorage.setItem('wallpaper-store', saved(downloaded));
  await launch();

  expect(Object.keys(useWallpaperStore.getState().downloaded)).toEqual(['fixture']);
  expect(cleanupOrphanedFiles).toHaveBeenCalledWith(new Set(['fixture']));
});

it('deletes no file when the saved list is turned down, then or on later launches', async () => {
  const rejected = saved({ ...downloaded, downloadedAt: -1 });
  await AsyncStorage.setItem('wallpaper-store', rejected);
  await launch();

  expect(useWallpaperStore.getState().downloaded).toEqual({});
  expect(cleanupOrphanedFiles).not.toHaveBeenCalled();

  // The next save replaces the list with an empty one and sets the old one aside.
  useWallpaperStore.setState({ catalogLastFetched: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  expect(await AsyncStorage.getItem('wallpaper-store:unreadable')).toBe(rejected);

  await launch();
  expect(cleanupOrphanedFiles).not.toHaveBeenCalled();
});

it('deletes no file while only the second copy set aside is there', async () => {
  await AsyncStorage.setItem('wallpaper-store:unreadable:2', saved(downloaded));
  await launch();

  expect(cleanupOrphanedFiles).not.toHaveBeenCalled();
});

it.each([
  ['a null state', '{"version":1,"state":null}'],
  ['no state', '{"version":1}'],
])('deletes no file, and keeps the row, when it holds %s', async (_kind, row) => {
  await AsyncStorage.setItem('wallpaper-store', row);
  await launch();

  expect(cleanupOrphanedFiles).not.toHaveBeenCalled();
  useWallpaperStore.setState({ catalogLastFetched: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  expect(await AsyncStorage.getItem('wallpaper-store:unreadable')).toBe(row);

  await launch();
  expect(cleanupOrphanedFiles).not.toHaveBeenCalled();
});
