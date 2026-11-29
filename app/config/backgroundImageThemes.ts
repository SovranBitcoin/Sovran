import { ImageSource } from 'expo-image';

/**
 * Background image source registry, keyed by theme name.
 *
 * Wallpapers ship via the remote catalog now: `downloadedThemeRegistry` mutates
 * this object with `{ uri: localUri }` entries as wallpapers are downloaded, and
 * `SpriteView`/`UnitPreviewCard` fall back to the catalog thumb or palette
 * gradient when a theme has no entry yet. The legacy bundled PNGs were removed
 * to drop ~20MB from the app binary, so this starts empty and is populated at
 * runtime.
 */
export const backgroundImageThemes: Record<string, ImageSource> = {};

/**
 * Array of all background image theme names.
 */
export const BACKGROUND_THEME_NAMES = [
  'cosmicpurple',
  'deepocean',
  'mountainpeaks',
  'mountainsky',
  'mysticblue',
  'royalpurple',
];

/**
 * Check if a theme is a background image theme.
 */
export const isBackgroundImageTheme = (themeName: string): boolean => {
  return BACKGROUND_THEME_NAMES.includes(themeName);
};
