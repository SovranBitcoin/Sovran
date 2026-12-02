/**
 * @jest-environment node
 *
 * A downloaded wallpaper theme joins the theme engine only with a complete
 * palette and a name no bundled theme uses; a download whose theme cannot be
 * registered fails instead of being recorded as installed.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

import { BACKGROUND_THEME_NAMES } from '@/config/backgroundImageThemes';
import { useThemeDraft } from '@/features/theme/lib/themeDraft';
import { PROFILE_PRIMARY_UNIT_ID } from '@/shared/lib/theme/builtinAlbums';
import {
  downloadWallpaper as downloadWallpaperFile,
  isWallpaperDownloaded,
} from '@/shared/lib/wallpaperStorage';
import {
  registerDownloadedTheme,
  unregisterDownloadedTheme,
} from '@/shared/lib/downloadedThemeRegistry';
import { useWallpaperStore } from '@/shared/stores/global/wallpaperStore';
import { useThemeStore } from '@/shared/stores/profile/themeStore';
import type { WallpaperCatalogEntry } from '@/shared/stores/global/wallpaperStore';
import { THEMES, type ThemePalette } from '@/themes';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('@/shared/lib/wallpaperStorage', () => ({
  downloadWallpaper: jest.fn(
    async (_url: string, themeName: string) => `file:///wallpapers/${themeName}.png`
  ),
  isWallpaperDownloaded: jest.fn(async () => true),
  // As the real one: no path for a name that is not a plain file name.
  getWallpaperUri: (themeName: string) =>
    /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(themeName) ? `file:///wallpapers/${themeName}.png` : null,
  cleanupOrphanedFiles: jest.fn(async () => undefined),
}));
jest.mock('@/shared/lib/popup/popups/engine', () => ({ popup: jest.fn() }));

const PALETTE: ThemePalette = { ...THEMES.dark };
const { 950: _dropped, ...PARTIAL } = PALETTE;

afterEach(() => unregisterDownloadedTheme('downloaded-fixture'));
beforeEach(() => {
  jest.mocked(downloadWallpaperFile).mockClear();
  jest.mocked(isWallpaperDownloaded).mockClear();
});

function catalogEntry(themeName: string, palette: unknown): WallpaperCatalogEntry {
  return {
    themeName,
    displayName: themeName,
    blossomUrl: `https://blossom.example/${themeName}.png`,
    albumSlug: 'fixture',
    palette,
    dominantColors: [],
    gradientColors: [],
    createdAt: 1,
  } as unknown as WallpaperCatalogEntry;
}

/** Load the store from a saved list and let the integrity check finish. */
async function launchWith(downloaded: Record<string, object>, catalog: object[] = []) {
  useWallpaperStore.setState(useWallpaperStore.getInitialState(), true);
  await new Promise((resolve) => setImmediate(resolve));
  await AsyncStorage.setItem(
    'wallpaper-store',
    JSON.stringify({
      version: 1,
      state: { catalog, albums: [], catalogLastFetched: 0, downloaded },
    })
  );
  await useWallpaperStore.persist.rehydrate();
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  expect(useWallpaperStore.getState()._hasHydrated).toBe(true);
}

it('registers a complete palette under a new name', () => {
  expect(
    registerDownloadedTheme({
      themeName: 'downloaded-fixture',
      localUri: 'file:///wallpapers/downloaded-fixture.png',
      palette: PALETTE,
    })
  ).toBe(true);
  expect(BACKGROUND_THEME_NAMES).toContain('downloaded-fixture');
});

it.each([
  ['a partial palette', PARTIAL],
  ['no palette', undefined],
])('turns down %s and leaves the engine as it was', (_case, palette) => {
  expect(
    registerDownloadedTheme({
      themeName: 'downloaded-fixture',
      localUri: 'file:///wallpapers/downloaded-fixture.png',
      palette: palette as unknown as ThemePalette,
    })
  ).toBe(false);
  expect(Object.keys(THEMES)).not.toContain('downloaded-fixture');
  expect(BACKGROUND_THEME_NAMES).not.toContain('downloaded-fixture');
});

it('fails a download whose name clashes with a bundled theme', async () => {
  const entry = {
    themeName: 'dark',
    displayName: 'Dark',
    blossomUrl: 'https://blossom.example/dark.png',
    albumSlug: 'fixture',
    palette: PALETTE,
    dominantColors: [],
    gradientColors: [],
  } as unknown as WallpaperCatalogEntry;
  await expect(useWallpaperStore.getState().downloadWallpaper(entry)).resolves.toBe(false);
  expect(useWallpaperStore.getState().downloaded.dark).toBeUndefined();
  expect(useWallpaperStore.getState().activeDownloads.dark).toBeUndefined();
});

it('checks a theme before touching its file, so a refused replacement leaves the installed one alone', async () => {
  const installed = {
    ...catalogEntry('downloaded-fixture', PALETTE),
    localUri: 'file:///wallpapers/downloaded-fixture.png',
    downloadedAt: 1,
  };
  useWallpaperStore.setState({ downloaded: { 'downloaded-fixture': installed } });
  const replacement = {
    ...catalogEntry('downloaded-fixture', PARTIAL),
    blossomUrl: 'https://blossom.example/other.png',
  };
  await expect(useWallpaperStore.getState().downloadWallpaper(replacement)).resolves.toBe(false);
  expect(downloadWallpaperFile).not.toHaveBeenCalled();
  expect(useWallpaperStore.getState().downloaded['downloaded-fixture']).toBe(installed);
  useWallpaperStore.setState({ downloaded: {} });
});

describe('a saved theme the engine turns down', () => {
  const saved = (palette: unknown) => ({
    ...catalogEntry('downloaded-fixture', palette),
    localUri: 'file:///wallpapers/downloaded-fixture.png',
    downloadedAt: 1,
  });
  const apply = () => {
    useThemeDraft.getState().beginDraft();
    useThemeDraft.getState().setUnitWallpaper(PROFILE_PRIMARY_UNIT_ID, 'downloaded-fixture');
    return useThemeDraft.getState().commit();
  };
  beforeEach(() => useThemeStore.setState({ unitWallpapers: {} }));

  it('is kept as saved, and Apply fails rather than saving a theme the engine lacks', async () => {
    await launchWith({ 'downloaded-fixture': saved(PARTIAL) }, [
      catalogEntry('downloaded-fixture', PARTIAL),
    ]);
    expect(useWallpaperStore.getState().downloaded['downloaded-fixture']?.palette).toEqual(PARTIAL);
    await expect(apply()).resolves.toBe(false);
    expect(useThemeStore.getState().unitWallpapers).toEqual({});
  });

  it('is fetched again on Apply once the catalog offers a complete palette', async () => {
    await launchWith({ 'downloaded-fixture': saved(PARTIAL) }, [
      catalogEntry('downloaded-fixture', PALETTE),
    ]);
    await expect(apply()).resolves.toBe(true);
    expect(downloadWallpaperFile).toHaveBeenCalledTimes(1);
    expect(BACKGROUND_THEME_NAMES).toContain('downloaded-fixture');
  });
});

it('keeps a saved entry whose name is not a plain file name, without building a path from it', async () => {
  const unsafe = {
    ...catalogEntry('../outside', PALETTE),
    localUri: 'file:///outside.png',
    downloadedAt: 1,
  };
  await launchWith({ '../outside': unsafe });
  expect(useWallpaperStore.getState().downloaded['../outside']).toEqual(unsafe);
  expect(Object.keys(THEMES)).not.toContain('../outside');
  expect(isWallpaperDownloaded).not.toHaveBeenCalled();
});
