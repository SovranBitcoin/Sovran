/**
 * Shared draft state across the three theme modals. The user edits a local
 * draft in Preview / Background / Gallery; only **Apply** commits to the
 * store. **Cancel** discards. **Reset** reverts draft to committed state.
 *
 * Stored as a plain Zustand store (NOT persisted) so all three screens —
 * which each mount/unmount as separate routes — share the same pending
 * selection.
 */

import { defineStore as create } from '@/shared/lib/persist/defineStore';
import type { UnitId, ThemeMode } from '@/shared/stores/profile/themeStore';
import { useThemeStore } from '@/shared/stores/profile/themeStore';
import {
  BUILTIN_COLORS_ALBUM_SLUG,
  PROFILE_PRIMARY_UNIT_ID,
} from '@/shared/lib/theme/builtinAlbums';
import {
  FALLBACK_THEME,
  getCatalogThemesForAlbum,
  resolveUnitWallpaper,
} from '@/shared/lib/theme/resolveUnitWallpaper';
import { useWallpaperStore } from '@/shared/stores/global/wallpaperStore';
import { isThemeRegistered } from '@/shared/lib/downloadedThemeRegistry';
import { log } from '@/shared/lib/logger';
import { popup } from '@/shared/lib/popup/popups/engine';

/** What one Apply saves, fixed when it was tapped. */
type ThemeSnapshot = Pick<ThemeDraftState, 'activeAlbumSlug' | 'unitWallpapers' | 'mode'>;

interface ThemeDraftState {
  active: boolean;
  activeAlbumSlug: string | null;
  unitWallpapers: Record<UnitId, string>;
  mode: ThemeMode;
  /** The newest Apply still downloading its primary wallpaper, if any. */
  pendingApply: ThemeSnapshot | null;
}

interface ThemeDraftActions {
  /** Start a draft from the theme being applied, else the saved theme. */
  beginDraft: () => void;
  /** Replace the album and re-randomise unit wallpapers from its pool. */
  setAlbum: (albumSlug: string, unitIds: UnitId[]) => void;
  /** Override a single unit in the draft. */
  setUnitWallpaper: (unitId: UnitId, theme: string) => void;
  /** Flip light/dark mode in the draft. */
  setMode: (mode: ThemeMode) => void;
  /**
   * Resolve the theme to render for `unitId`: draft override first, then
   * the main themeStore resolver (which walks album → fallback).
   */
  resolveUnitTheme: (unitId: UnitId) => string;
  /** Drop the draft entirely. */
  discard: () => void;
  /** Whether the current draft differs from the committed store state. */
  isDirty: () => boolean;
  /**
   * Apply the draft: it ends now and the theme it held is saved once the
   * primary wallpaper is on the phone (the others download after). Only the
   * newest Apply saves; one that finishes after a newer one, or whose
   * download failed, saves nothing and resolves `false`. With no draft (a
   * second tap: the first ended it) nothing is applied, and the Apply still
   * downloading, if any, answers.
   */
  commit: () => Promise<boolean>;
}

type ThemeDraftStore = ThemeDraftState & ThemeDraftActions;

function snapshotFromStore(): ThemeSnapshot {
  const s = useThemeStore.getState();
  return {
    activeAlbumSlug: s.activeAlbumSlug,
    unitWallpapers: { ...s.unitWallpapers },
    mode: s.mode,
  };
}

function distributeFromAlbum(albumSlug: string, unitIds: UnitId[]): Record<UnitId, string> {
  // The built-in solid-colour album is "no wallpaper": applying it puts every
  // unit on the default 'dark' palette instead of spreading the colour pool
  // across units. Individual units can still be recoloured afterwards via the
  // Background picker.
  if (albumSlug === BUILTIN_COLORS_ALBUM_SLUG) {
    const assigned: Record<UnitId, string> = {};
    for (const unitId of unitIds) assigned[unitId] = FALLBACK_THEME;
    log.info('theme.draft.album_distribute', {
      albumSlug,
      poolSize: 1,
      unitCount: unitIds.length,
      assigned,
    });
    return assigned;
  }

  const catalog = useWallpaperStore.getState().catalog;
  const pool = getCatalogThemesForAlbum(catalog, albumSlug);

  if (pool.length === 0 || unitIds.length === 0) {
    log.warn('theme.draft.album_empty', { albumSlug, poolSize: pool.length });
    return {};
  }

  // Take the first N wallpapers (newest-first) and hand one to each unit
  // in order. If the pool is smaller than the unit count, cycle. This is
  // deterministic — same album always produces the same assignment.
  const assigned: Record<UnitId, string> = {};
  for (let i = 0; i < unitIds.length; i++) {
    assigned[unitIds[i]] = pool[i % pool.length];
  }
  log.info('theme.draft.album_distribute', {
    albumSlug,
    poolSize: pool.length,
    unitCount: unitIds.length,
    assigned,
  });
  return assigned;
}

// Bumped by every Apply: one still downloading saves only while it is newest.
let applyToken = 0;
/** The newest Apply; still running while the draft's `pendingApply` is set. */
let applying = Promise.resolve(false);
const NO_DRAFT = {
  active: false,
  activeAlbumSlug: null,
  unitWallpapers: {},
  mode: 'dark',
} as const;

function equalRecords(a: Record<string, string>, b: Record<string, string>): boolean {
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  return ak.every((k) => a[k] === b[k]);
}

export const useThemeDraft = create<ThemeDraftStore>({ name: 'useThemeDraft', scope: 'session' })(
  (set, get) => ({
    active: false,
    activeAlbumSlug: null,
    unitWallpapers: {},
    mode: 'dark',
    pendingApply: null,

    beginDraft: () => {
      // Snapshot verbatim from the store. Do NOT pre-fill resolved defaults
      // for unassigned units — that would immediately mark the draft as dirty
      // (every unit would differ from the store's empty map). Instead, the
      // renderer falls back to the resolver for unset units, and only actual
      // user edits populate the draft.
      // Reopened while an Apply downloads: edit on top of what it will save.
      const pending = get().pendingApply;
      const snap = pending
        ? { ...pending, unitWallpapers: { ...pending.unitWallpapers } }
        : snapshotFromStore();
      set({
        active: true,
        activeAlbumSlug: snap.activeAlbumSlug,
        unitWallpapers: snap.unitWallpapers,
        mode: snap.mode,
      });
    },

    setAlbum: (albumSlug, unitIds) => {
      log.info('theme.draft.set_album', { albumSlug, unitIds });
      const assigned = distributeFromAlbum(albumSlug, unitIds);
      set({ activeAlbumSlug: albumSlug, unitWallpapers: assigned });
    },

    setUnitWallpaper: (unitId, theme) => {
      log.info('theme.draft.set_unit', { unitId, theme });
      set((state) => ({
        unitWallpapers: { ...state.unitWallpapers, [unitId]: theme },
      }));
    },

    setMode: (mode) => {
      log.info('theme.draft.set_mode', { mode });
      set({ mode });
    },

    resolveUnitTheme: (unitId) => {
      const { unitWallpapers } = get();
      if (unitWallpapers[unitId]) return unitWallpapers[unitId];
      const themeState = useThemeStore.getState();
      const catalog = useWallpaperStore.getState().catalog;
      return resolveUnitWallpaper(unitId, themeState, catalog);
    },

    discard: () => set(NO_DRAFT),

    isDirty: () => {
      const snap = get().pendingApply ?? snapshotFromStore();
      const { activeAlbumSlug, unitWallpapers, mode } = get();
      return (
        activeAlbumSlug !== snap.activeAlbumSlug ||
        mode !== snap.mode ||
        !equalRecords(unitWallpapers, snap.unitWallpapers)
      );
    },

    commit: () => {
      const { active, pendingApply, activeAlbumSlug, unitWallpapers, mode } = get();
      if (!active) return pendingApply ? applying : Promise.resolve(false);
      // The draft ends with the tap; nothing below touches a later one.
      set(NO_DRAFT);
      applying = applyTheme({ activeAlbumSlug, unitWallpapers: { ...unitWallpapers }, mode });
      return applying;
    },
  })
);

async function applyTheme(snapshot: ThemeSnapshot): Promise<boolean> {
  const token = ++applyToken;
  const current = () => token === applyToken;
  const wallpaperState = useWallpaperStore.getState();
  const { unitWallpapers } = snapshot;
  const primary = unitWallpapers[PROFILE_PRIMARY_UNIT_ID];

  // Await the primary wallpaper download BEFORE writing to themeStore.
  // ThemeProvider's `applyCSSVars` effect keys off `currentTheme` (the
  // string), and bails if `THEMES[currentTheme]` isn't registered yet.
  // If we flip themeStore first, the effect fires against an
  // unregistered name, bails, and never re-runs once the download
  // registers the theme — leaving the chrome on the previous palette.
  // A saved entry the engine turned down (a partial palette) is not ready.
  const entry =
    primary && !(wallpaperState.downloaded[primary] && isThemeRegistered(primary))
      ? wallpaperState.catalog.find((w) => w.themeName === primary)
      : undefined;
  // The newest Apply is what a reopened editor starts from.
  useThemeDraft.setState({ pendingApply: entry ? snapshot : null });
  if (entry) {
    // The editor has closed: say the change is on its way.
    popup({ message: 'Applying your theme', text: 'Downloading the wallpaper…', type: 'info' });
    log.info('theme.commit.primary_download_start', { theme: primary });
    const downloaded = await wallpaperState.downloadWallpaper(entry);
    log.info('theme.commit.primary_download_done', { theme: primary, downloaded });
    if (current()) useThemeDraft.setState({ pendingApply: null });
    if (!downloaded) {
      // Saving now would point the theme at a wallpaper never registered.
      if (current()) reportApplyFailed(token, snapshot);
      return false;
    }
  }
  if (!current()) {
    log.info('theme.commit.superseded', { theme: primary });
    return false;
  }

  useThemeStore.setState(snapshot);

  // Fire-and-forget downloads for the other unit wallpapers — they
  // show via the catalog thumb URL until their local files are ready.
  const enqueued = new Set<string>();
  for (const theme of Object.values(unitWallpapers)) {
    if (!theme || theme === primary || enqueued.has(theme)) continue;
    if (wallpaperState.downloaded[theme] && isThemeRegistered(theme)) continue;
    const other = wallpaperState.catalog.find((w) => w.themeName === theme);
    if (!other) continue;
    enqueued.add(theme);
    void wallpaperState.downloadWallpaper(other);
  }
  if (enqueued.size > 0) {
    log.info('theme.commit.downloads_enqueued', { count: enqueued.size, themes: [...enqueued] });
  }
  return true;
}

/** The theme stayed as it was; Try again applies the same choice, unless a
 *  newer Apply has been made since. */
function reportApplyFailed(token: number, snapshot: ThemeSnapshot) {
  popup({
    message: 'Couldn’t apply your theme',
    text: 'The wallpaper didn’t download, so your theme stayed as it was.',
    icon: 'icon:mdi:alert-circle',
    type: 'error',
    buttons: [
      {
        text: 'Try again',
        testID: 'theme-apply-retry',
        onPress: () => {
          if (token === applyToken) applying = applyTheme(snapshot);
        },
      },
      { text: 'Not now', testID: 'theme-apply-later' },
    ],
  });
}
