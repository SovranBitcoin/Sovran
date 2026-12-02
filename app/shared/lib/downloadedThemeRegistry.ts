// ---------------------------------------------------------------------------
// Downloaded Theme Registry
//
// Dynamically registers downloaded wallpaper themes into the theme engine's
// mutable registries (THEMES, themeVariables, backgroundImageThemes, etc.)
// at runtime. All registries are plain objects/arrays — mutations are valid.
// ---------------------------------------------------------------------------

import { THEMES, type ThemePalette } from '@/themes';
import { themeVariables, getThemeVariables } from '@/shared/lib/themeEngine';
import { backgroundImageThemes, BACKGROUND_THEME_NAMES } from '@/config/backgroundImageThemes';
import { log } from '@/shared/lib/logger';

// Capture bundled theme names at module load (before any dynamic registration)
const BUNDLED_THEME_NAMES = new Set(Object.keys(THEMES));

const THEME_SHADES: Record<keyof ThemePalette, true> = {
  0: true,
  50: true,
  100: true,
  200: true,
  300: true,
  400: true,
  500: true,
  600: true,
  700: true,
  800: true,
  900: true,
  950: true,
};

/** The theme engine reads every shade, so a palette must carry all of them. */
export function isCompletePalette(palette: unknown): palette is ThemePalette {
  return (
    typeof palette === 'object' &&
    palette !== null &&
    Object.keys(THEME_SHADES).every(
      (shade) => typeof (palette as Record<string, unknown>)[shade] === 'string'
    )
  );
}

interface DownloadedThemeData {
  themeName: string;
  localUri: string;
  palette: ThemePalette;
}

/**
 * Whether the engine would take a downloaded theme: a name no bundled theme
 * uses, and a palette (from the catalog or a stored entry) with every shade.
 */
export function canRegisterDownloadedTheme(themeName: string, palette: unknown): boolean {
  if (BUNDLED_THEME_NAMES.has(themeName)) {
    log.warn('theme.register.collision', { themeName });
    return false;
  }
  if (!isCompletePalette(palette)) {
    log.warn('theme.register.incomplete_palette', { themeName });
    return false;
  }
  return true;
}

/** Whether the engine can draw `themeName` now: bundled, or a downloaded theme it took. */
export function isThemeRegistered(themeName: string): boolean {
  return Object.hasOwn(THEMES, themeName);
}

/**
 * Register a downloaded wallpaper theme into all theme engine registries.
 * Returns false when canRegisterDownloadedTheme turns it down.
 */
export function registerDownloadedTheme(data: DownloadedThemeData): boolean {
  const { themeName, localUri, palette } = data;
  if (!canRegisterDownloadedTheme(themeName, palette)) return false;

  // 1. Add palette to THEMES
  (THEMES as Record<string, ThemePalette>)[themeName] = palette;

  // 2. Pre-compute and cache theme variables
  themeVariables[themeName] = getThemeVariables(themeName);

  // 3. Add to BACKGROUND_THEME_NAMES array
  if (!BACKGROUND_THEME_NAMES.includes(themeName)) {
    BACKGROUND_THEME_NAMES.push(themeName);
  }

  // 4. Set image source (file:// URI for downloaded images)
  (backgroundImageThemes as Record<string, any>)[themeName] = { uri: localUri };

  log.info('theme.register.downloaded', {
    themeName,
    localUri,
    hasImageSource: !!backgroundImageThemes[themeName],
    registeredBackgroundThemes: BACKGROUND_THEME_NAMES.length,
  });
  return true;
}

/**
 * Unregister a downloaded wallpaper theme from all theme engine registries.
 */
export function unregisterDownloadedTheme(themeName: string): void {
  // Guard: never unregister bundled themes
  if (BUNDLED_THEME_NAMES.has(themeName)) return;

  delete (THEMES as Record<string, ThemePalette>)[themeName];
  delete themeVariables[themeName];

  const idx = BACKGROUND_THEME_NAMES.indexOf(themeName);
  if (idx !== -1) BACKGROUND_THEME_NAMES.splice(idx, 1);

  delete (backgroundImageThemes as Record<string, any>)[themeName];

  log.info('theme.unregister.downloaded', {
    themeName,
    registeredBackgroundThemes: BACKGROUND_THEME_NAMES.length,
  });
}
