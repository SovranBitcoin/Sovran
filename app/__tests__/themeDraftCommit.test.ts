/**
 * @jest-environment node
 *
 * Characterization of the theme draft (`useThemeDraft`) behind the theme
 * Preview / Background / Gallery screens, and above all what Apply
 * (`commit`) does: when it saves to the profile theme store relative to the
 * primary wallpaper's download, which other wallpapers it downloads, and how
 * the draft ends. The real draft, theme store and wallpaper store run; only
 * the wallpaper file download (`wallpaperStorage`) and AsyncStorage are
 * replaced.
 */

import { useThemeDraft } from '@/features/theme/lib/themeDraft';
import {
  BUILTIN_COLORS_ALBUM_SLUG,
  PROFILE_PRIMARY_UNIT_ID,
} from '@/shared/lib/theme/builtinAlbums';
import { FALLBACK_THEME } from '@/shared/lib/theme/resolveUnitWallpaper';
import { downloadWallpaper as downloadWallpaperFile } from '@/shared/lib/wallpaperStorage';
import {
  useWallpaperStore,
  type WallpaperCatalogEntry,
} from '@/shared/stores/global/wallpaperStore';
import { useThemeStore } from '@/shared/stores/profile/themeStore';
import { popup } from '@/shared/lib/popup/popups/engine';

jest.mock('@/shared/lib/popup/popups/engine', () => ({ popup: jest.fn() }));
// The fixture palettes are empty; registering one is the wallpaper store's own concern.
jest.mock('@/shared/lib/downloadedThemeRegistry', () => ({
  canRegisterDownloadedTheme: jest.fn(() => true),
  isThemeRegistered: jest.fn(() => true),
  registerDownloadedTheme: jest.fn(() => true),
  unregisterDownloadedTheme: jest.fn(),
}));

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('@/shared/lib/wallpaperStorage', () => ({
  downloadWallpaper: jest.fn(
    async (_url: string, themeName: string) => `file:///wallpapers/${themeName}.jpg`
  ),
  isWallpaperDownloaded: jest.fn(async () => true),
  getWallpaperUri: (themeName: string) => `file:///wallpapers/${themeName}.jpg`,
  cleanupOrphanedFiles: jest.fn(async () => undefined),
}));

const mockedDownload = jest.mocked(downloadWallpaperFile);
const PRIMARY = PROFILE_PRIMARY_UNIT_ID;

function entry(themeName: string): WallpaperCatalogEntry {
  const raw: Record<string, unknown> = {
    themeName,
    displayName: themeName,
    blossomUrl: `https://blossom.example/${themeName}.jpg`,
    albumSlug: 'forest',
    palette: {},
    dominantColors: [],
    gradientColors: [],
  };
  return raw as unknown as WallpaperCatalogEntry;
}

function deferred() {
  let resolve: (value: string) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<string>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const draft = () => useThemeDraft.getState();
const theme = () => useThemeStore.getState();

beforeEach(() => {
  jest.mocked(popup).mockClear();
  useThemeDraft.setState({ pendingApply: null });
  mockedDownload.mockClear();
  mockedDownload.mockImplementation(
    async (_url, themeName) => `file:///wallpapers/${themeName}.jpg`
  );
  useWallpaperStore.setState({
    catalog: [entry('pine'), entry('oak'), entry('birch'), entry('elm')],
    downloaded: {},
    activeDownloads: {},
  });
  useThemeStore.setState({ activeAlbumSlug: null, unitWallpapers: {}, mode: 'dark' });
  draft().discard();
});

test('Apply waits for the primary wallpaper download before saving the theme', async () => {
  const pending = deferred();
  mockedDownload.mockImplementationOnce(() => pending.promise);
  draft().beginDraft();
  draft().setUnitWallpaper(PRIMARY, 'pine');

  const applying = draft().commit();
  await Promise.resolve();
  expect(mockedDownload).toHaveBeenCalledWith(
    'https://blossom.example/pine.jpg',
    'pine',
    expect.any(Function)
  );
  expect(theme().unitWallpapers).toEqual({});

  pending.resolve('file:///wallpapers/pine.jpg');
  await applying;
  expect(theme().unitWallpapers).toEqual({ [PRIMARY]: 'pine' });
});

test('Apply saves the album, every unit wallpaper and the mode, then ends the draft', async () => {
  draft().beginDraft();
  draft().setUnitWallpaper(PRIMARY, 'pine');
  draft().setUnitWallpaper('usd', 'oak');
  draft().setMode('light');
  useThemeDraft.setState({ activeAlbumSlug: 'forest' });

  await draft().commit();

  expect(theme()).toMatchObject({
    activeAlbumSlug: 'forest',
    unitWallpapers: { [PRIMARY]: 'pine', usd: 'oak' },
    mode: 'light',
  });
  expect(draft()).toMatchObject({
    active: false,
    activeAlbumSlug: null,
    unitWallpapers: {},
    mode: 'dark',
  });
});

test('the other units’ wallpapers are downloaded once each, skipping the primary and ones already on the phone', async () => {
  useWallpaperStore.setState({
    downloaded: {
      birch: { ...entry('birch'), localUri: 'file:///wallpapers/birch.jpg', downloadedAt: 1 },
    },
  });
  draft().beginDraft();
  draft().setUnitWallpaper(PRIMARY, 'pine');
  draft().setUnitWallpaper('usd', 'oak');
  draft().setUnitWallpaper('eur', 'oak');
  draft().setUnitWallpaper('gbp', 'birch');
  draft().setUnitWallpaper('jpy', 'pine');
  draft().setUnitWallpaper('chf', 'not-in-catalog');

  await draft().commit();
  await Promise.resolve();

  expect(mockedDownload.mock.calls.map(([, name]) => name).sort()).toEqual(['oak', 'pine']);
});

test('a primary already on the phone is not downloaded again', async () => {
  useWallpaperStore.setState({
    downloaded: {
      pine: { ...entry('pine'), localUri: 'file:///wallpapers/pine.jpg', downloadedAt: 1 },
    },
  });
  draft().beginDraft();
  draft().setUnitWallpaper(PRIMARY, 'pine');

  await draft().commit();

  expect(mockedDownload).not.toHaveBeenCalled();
  expect(theme().unitWallpapers).toEqual({ [PRIMARY]: 'pine' });
});

test('a failed primary download saves nothing, says so, and Try again applies the same theme', async () => {
  useThemeStore.setState({
    activeAlbumSlug: null,
    unitWallpapers: { [PRIMARY]: 'oak' },
    mode: 'dark',
  });
  mockedDownload.mockRejectedValueOnce(new Error('blossom unreachable'));
  draft().beginDraft();
  draft().setUnitWallpaper(PRIMARY, 'pine');
  draft().setMode('light');

  await expect(draft().commit()).resolves.toBe(false);

  // The theme never points at a wallpaper whose file and palette are missing.
  expect(theme()).toMatchObject({ unitWallpapers: { [PRIMARY]: 'oak' }, mode: 'dark' });
  expect(draft().pendingApply).toBeNull();
  const failed = jest.mocked(popup).mock.calls.at(-1)![0];
  expect(failed.message).toBe('Couldn’t apply your theme');
  failed.buttons!.find((button) => button.text === 'Try again')!.onPress!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(theme()).toMatchObject({ unitWallpapers: { [PRIMARY]: 'pine' }, mode: 'light' });
});

test('while the wallpaper downloads after the editor closed, a toast says the theme is coming', async () => {
  const pending = deferred();
  mockedDownload.mockImplementationOnce(() => pending.promise);
  draft().beginDraft();
  draft().setUnitWallpaper(PRIMARY, 'pine');
  const applying = draft().commit();
  expect(jest.mocked(popup).mock.calls.map(([config]) => config.message)).toEqual([
    'Applying your theme',
  ]);
  pending.resolve('file:///wallpapers/pine.jpg');
  await applying;
});

test('reopening the editor while an Apply downloads starts from what it will save, and the Apply leaves that draft alone', async () => {
  const pending = deferred();
  mockedDownload.mockImplementationOnce(() => pending.promise);
  draft().beginDraft();
  draft().setUnitWallpaper(PRIMARY, 'pine');
  draft().setMode('light');

  const applying = draft().commit();
  await Promise.resolve();
  expect(draft().active).toBe(false);
  draft().beginDraft();
  expect(draft()).toMatchObject({ unitWallpapers: { [PRIMARY]: 'pine' }, mode: 'light' });
  expect(draft().isDirty()).toBe(false);
  draft().setUnitWallpaper('usd', 'birch');
  pending.resolve('file:///wallpapers/pine.jpg');

  await expect(applying).resolves.toBe(true);
  expect(theme()).toMatchObject({ unitWallpapers: { [PRIMARY]: 'pine' }, mode: 'light' });
  expect(draft()).toMatchObject({
    active: true,
    unitWallpapers: { [PRIMARY]: 'pine', usd: 'birch' },
  });
  // Cancelling that newer draft does not undo the Apply before it.
  draft().discard();
  expect(theme().unitWallpapers).toEqual({ [PRIMARY]: 'pine' });
});

test('a second Apply while the wallpaper downloads is the first one: the chosen theme is saved once', async () => {
  useThemeStore.setState({
    activeAlbumSlug: 'forest',
    unitWallpapers: { [PRIMARY]: 'oak' },
    mode: 'dark',
  });
  const pending = deferred();
  mockedDownload.mockImplementationOnce(() => pending.promise);
  draft().beginDraft();
  draft().setUnitWallpaper(PRIMARY, 'pine');
  draft().setMode('light');
  const saved: unknown[] = [];
  const unsubscribe = useThemeStore.subscribe(({ unitWallpapers, mode }) =>
    saved.push({ unitWallpapers, mode })
  );

  const first = draft().commit();
  const second = draft().commit();
  await Promise.resolve();
  expect(saved).toEqual([]);

  pending.resolve('file:///wallpapers/pine.jpg');
  await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
  await expect(draft().commit()).resolves.toBe(false);
  unsubscribe();
  expect(saved).toEqual([{ unitWallpapers: { [PRIMARY]: 'pine' }, mode: 'light' }]);
  expect(mockedDownload).toHaveBeenCalledTimes(1);
});

test('a discarded draft cannot be applied', async () => {
  useThemeStore.setState({ unitWallpapers: { [PRIMARY]: 'oak' }, mode: 'light' });
  draft().beginDraft();
  draft().setUnitWallpaper(PRIMARY, 'pine');
  draft().discard();
  await expect(draft().commit()).resolves.toBe(false);
  expect(theme()).toMatchObject({ unitWallpapers: { [PRIMARY]: 'oak' }, mode: 'light' });
});

test('an older Apply that finishes after a newer one does not overwrite it', async () => {
  useWallpaperStore.setState({
    downloaded: {
      oak: { ...entry('oak'), localUri: 'file:///wallpapers/oak.jpg', downloadedAt: 1 },
    },
  });
  const pending = deferred();
  mockedDownload.mockImplementationOnce(() => pending.promise);
  draft().beginDraft();
  draft().setUnitWallpaper(PRIMARY, 'pine');
  const older = draft().commit();
  await Promise.resolve();

  draft().beginDraft();
  draft().setUnitWallpaper(PRIMARY, 'oak');
  await expect(draft().commit()).resolves.toBe(true);
  expect(theme().unitWallpapers).toEqual({ [PRIMARY]: 'oak' });

  pending.resolve('file:///wallpapers/pine.jpg');
  await expect(older).resolves.toBe(false);
  expect(theme().unitWallpapers).toEqual({ [PRIMARY]: 'oak' });
  expect(draft().pendingApply).toBeNull();
});

test('a primary wallpaper missing from the catalog is saved without a download', async () => {
  draft().beginDraft();
  draft().setUnitWallpaper(PRIMARY, 'gone');

  await draft().commit();

  expect(mockedDownload).not.toHaveBeenCalled();
  expect(theme().unitWallpapers).toEqual({ [PRIMARY]: 'gone' });
});

test('a draft starts as the saved theme and is dirty only after a change', () => {
  useThemeStore.setState({
    activeAlbumSlug: 'forest',
    unitWallpapers: { [PRIMARY]: 'pine' },
    mode: 'light',
  });
  draft().beginDraft();
  expect(draft()).toMatchObject({ active: true, activeAlbumSlug: 'forest', mode: 'light' });
  expect(draft().isDirty()).toBe(false);

  draft().setUnitWallpaper(PRIMARY, 'oak');
  expect(draft().isDirty()).toBe(true);
  expect(draft().resolveUnitTheme(PRIMARY)).toBe('oak');
});

test('choosing the solid-colour album puts every unit on the fallback palette', () => {
  draft().beginDraft();
  draft().setAlbum(BUILTIN_COLORS_ALBUM_SLUG, [PRIMARY, 'usd']);

  expect(draft().unitWallpapers).toEqual({ [PRIMARY]: FALLBACK_THEME, usd: FALLBACK_THEME });
});

test('discard leaves the saved theme as it was', () => {
  useThemeStore.setState({
    activeAlbumSlug: null,
    unitWallpapers: { [PRIMARY]: 'pine' },
    mode: 'dark',
  });
  draft().beginDraft();
  draft().setUnitWallpaper(PRIMARY, 'oak');
  draft().discard();

  expect(theme().unitWallpapers).toEqual({ [PRIMARY]: 'pine' });
  expect(draft().active).toBe(false);
});
