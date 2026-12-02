import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import { Platform, StyleSheet, View as RNView } from 'react-native';
import { AppleMaps, GoogleMaps } from 'expo-maps';
import * as Location from 'expo-location';
import { guardedRouter as router } from '@/shared/hooks/useGuardedRouter';
import { Text } from '@/shared/ui/primitives/Text';
import { Pressable } from '@/shared/ui/primitives/Pressable';
import { Surface } from '@/shared/ui/composed/Surface';
import Icon from 'assets/icons';
import { withAlpha } from '@/shared/lib/color';
import { MapVignette } from '@/shared/ui/composed/MapVignette';
import { readablePlaces } from '@/shared/lib/map/readablePlaces';
import { useBTCMapStore } from '@/shared/stores/global/btcMapStore';
import { useSettingsStore } from '@/shared/stores/global/settingsStore';
import { applySafetyOffset } from '@/shared/lib/map/locationPrivacy';
import { useBootMorphCompleted } from '@/shared/lib/qrButtonAnchor';
import { useShallow } from 'zustand/react/shallow';
import { useColorScheme } from '@/shared/hooks/useColorScheme';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { log, Log } from '@/shared/lib/logger';

interface Coords {
  latitude: number;
  longitude: number;
}

/** Where the map rests while the person's place is unknown; nothing is counted as nearby it. */
const DEFAULT_COORDS: Coords = { latitude: 51.5074, longitude: -0.1278 };
/** One object, so a return to the wallet in mock mode is not a new place. */
const MOCK_COORDS: Coords = { latitude: 40.758, longitude: -73.9855 };

const MAP_ZOOM = 13;
const MAP_HEIGHT = 'h-[140px]';
const MAX_MARKERS = 25;

/** Rough bounding-box radius in degrees (~5 km). */
const NEARBY_RADIUS_DEG = 0.045;

const DISABLED_MAP_UI_SETTINGS = {
  compassEnabled: false,
  myLocationButtonEnabled: false,
  zoomControlsEnabled: false,
  scrollGesturesEnabled: false,
  zoomGesturesEnabled: false,
  tiltGesturesEnabled: false,
  rotationGesturesEnabled: false,
};

const GOOGLE_MAPS_NO_LABELS_STYLE = JSON.stringify([
  { featureType: 'all', elementType: 'labels', stylers: [{ visibility: 'off' }] },
  { featureType: 'poi', stylers: [{ visibility: 'off' }] },
  { featureType: 'transit', stylers: [{ visibility: 'off' }] },
]);
const HAS_ANDROID_GOOGLE_MAPS_KEY = !!process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY;

// Local type matching the AppleMaps / GoogleMaps `markers` prop shape
// (coordinates as a nested object). Distinct from the clustering-library
// MapMarker in shared/lib/map/mapClustering.ts which uses flat lat/lon.
interface NearbyMapMarker {
  id: string;
  coordinates: { latitude: number; longitude: number };
  tintColor: string;
  title: string;
}

function MapPreview({
  latitude,
  longitude,
  markers,
}: {
  latitude: number;
  longitude: number;
  markers: NearbyMapMarker[];
}) {
  const surfaceSecondary = useThemeColor('surface-secondary');
  const scheme = useColorScheme();
  // iOS gets the saturation / blend / gradient stack on both themes —
  // most layers are already theme-aware (they tint with `surfaceSecondary`,
  // and `overlay`/`color` blends lift dark Apple Maps pixels toward the
  // light surface). Android stays plain (Google Maps doesn't honour the
  // blend stack the same way and the result reads as a muddy smear).
  const useChrome = Platform.OS === 'ios';
  const isDark = scheme === 'dark';

  // Library boundary: expo-maps native views compare props by reference — a
  // fresh cameraPosition each render can re-apply the camera. Kept manual.
  // ast-grep-ignore: no-manual-memo-tsx
  const cameraPosition = useMemo(
    () => ({ coordinates: { latitude, longitude }, zoom: MAP_ZOOM }),
    [latitude, longitude]
  );

  return (
    <RNView className={`${MAP_HEIGHT} overflow-hidden`} pointerEvents="none">
      {Platform.OS === 'ios' ? (
        <AppleMaps.View
          style={StyleSheet.absoluteFill}
          cameraPosition={cameraPosition}
          properties={{ isMyLocationEnabled: false, pointsOfInterest: { including: [] } }}
          uiSettings={DISABLED_MAP_UI_SETTINGS}
          markers={markers}
        />
      ) : HAS_ANDROID_GOOGLE_MAPS_KEY ? (
        <GoogleMaps.View
          style={StyleSheet.absoluteFill}
          cameraPosition={cameraPosition}
          colorScheme={
            scheme === 'dark' ? GoogleMaps.MapColorScheme.DARK : GoogleMaps.MapColorScheme.LIGHT
          }
          properties={{
            isMyLocationEnabled: false,
            mapStyleOptions: { json: GOOGLE_MAPS_NO_LABELS_STYLE },
          }}
          uiSettings={DISABLED_MAP_UI_SETTINGS}
          markers={markers}
        />
      ) : (
        <RNView style={StyleSheet.absoluteFill} />
      )}

      {useChrome && (
        <>
          <RNView style={overlayStyles.grayscaleOverlay} pointerEvents="none" />
          {isDark ? (
            // Dark veil: a hair of black to deepen the already-dark Apple
            // Maps base before the surface tint kicks in.
            <RNView style={overlayStyles.darkVeilOverlay} pointerEvents="none" />
          ) : (
            // Light lift: `screen` blend with white at 0.55 brightens the
            // (still-dark) Apple Maps base so the `surfaceSecondary`
            // `overlay`+`color` blends below land on a mid-tone map instead
            // of a near-black one. Without this the chrome reads as a dark
            // wash on a light card.
            <RNView style={overlayStyles.lightLiftOverlay} pointerEvents="none" />
          )}
          <RNView
            style={[
              StyleSheet.absoluteFill,
              {
                backgroundColor: withAlpha(surfaceSecondary, 0.35),
                mixBlendMode: 'overlay',
              },
            ]}
            pointerEvents="none"
          />
          <RNView
            style={[
              StyleSheet.absoluteFill,
              {
                backgroundColor: withAlpha(surfaceSecondary, 1),
                mixBlendMode: 'color',
              },
            ]}
            pointerEvents="none"
          />

          <MapVignette color={surfaceSecondary} />
        </>
      )}
    </RNView>
  );
}

// Module-scope because the try/catch (value blocks inside it) would bail the
// React Compiler if it stayed in the effect's render-scoped closure. Verbatim
// former effect IIFE body; `cancelled` reads go through the getter.
/** A fix this recent is reused on a return to the wallet instead of asking the OS again. */
const NEARBY_FIX_REUSE_MS = 10 * 60 * 1000;
let recentNearbyFix: {
  coords: Coords;
  at: number;
  /** The permission the fix was taken under; a change of precision retires it. */
  grant: string;
} | null = null;

type NearbyPermission = 'undetermined' | 'granted' | 'denied';

export async function resolveNearbyCoords(ctx: {
  isCancelled: () => boolean;
  setPermStatus: (status: NearbyPermission) => void;
  /** `null`: the person's place is not known. */
  setCoords: (coords: Coords | null) => void;
}) {
  const { isCancelled, setPermStatus, setCoords } = ctx;
  try {
    // Check, never request. This card mounts with the wallet home, so a
    // request here put the system location dialog in front of a new user
    // before they had touched anything, and again on later launches. The map
    // screen asks when the user opens it, where the reason is on screen; once
    // granted there, this card picks the fix up on its next mount.
    const permission = await Location.getForegroundPermissionsAsync();
    const { status, canAskAgain } = permission;
    if (status !== 'granted') {
      // A fix taken under a permission since withdrawn is neither reused nor
      // left on screen.
      recentNearbyFix = null;
      if (!isCancelled()) {
        setPermStatus(canAskAgain ? 'undetermined' : 'denied');
        setCoords(null);
      }
      return;
    }
    if (!isCancelled()) setPermStatus('granted');
    const grant = JSON.stringify([permission.ios ?? null, permission.android ?? null]);
    if (recentNearbyFix && recentNearbyFix.grant !== grant) recentNearbyFix = null;

    // Every focus re-checks permission (above), but a fix from the last few
    // minutes is reused: the card shows a neighbourhood, not a live position.
    if (recentNearbyFix && Date.now() - recentNearbyFix.at < NEARBY_FIX_REUSE_MS) {
      if (!isCancelled()) setCoords(recentNearbyFix.coords);
      return;
    }

    // Last-known gives an instant first paint, but returns null when the OS
    // has no cached fix (fresh boot, no recent location use) — which was the
    // other path into the London fallback. Fall back to a live fix.
    let loc = await Location.getLastKnownPositionAsync();
    if (!loc && !isCancelled()) {
      loc = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.Balanced,
      });
    }
    // A request abandoned while it ran (the user left the wallet) is not kept.
    if (loc && !isCancelled()) {
      const safe = applySafetyOffset(loc.coords);
      recentNearbyFix = { coords: safe, at: Date.now(), grant };
      setCoords(safe);
    }
  } catch {
    // keep default
  }
}

/**
 * Below the fold, and the heaviest thing on the wallet home: a native map, and
 * the places store, whose 3 MB cache is read and parsed when its module is
 * first used. Nothing of it is made until the boot splash has gone; the same
 * surface at the same height holds its place.
 */
export function BitcoinNearYou() {
  if (useBootMorphCompleted()) return <NearYouCard />;
  return (
    <Surface media>
      <RNView className={MAP_HEIGHT} />
    </Surface>
  );
}

// Component-identity memo: the parent's compile state isn't verified, so this
// stays until a pass audits the consumer (removal only shifts re-render cost).
// ast-grep-ignore: no-manual-memo-tsx
const NearYouCard = React.memo(function NearYouCard() {
  const foreground = useThemeColor('foreground');
  const mockMode = useSettingsStore((s) => s.mockMode);

  const { placesCache, fetchPlaces } = useBTCMapStore(
    useShallow((s) => ({ placesCache: s.placesCache, fetchPlaces: s.fetchPlaces }))
  );

  const [placesLoad, setPlacesLoad] = useState<'loading' | 'loaded' | 'failed'>('loading');
  useEffect(() => {
    fetchPlaces().then(
      () => setPlacesLoad('loaded'),
      (err: unknown) => {
        log.warn('bitcoin.nearby.fetch.error', {
          error: err instanceof Error ? err : new Error(String(err)),
        });
        setPlacesLoad('failed');
      }
    );
  }, [fetchPlaces]);

  // Privacy: TRUE device coordinates never live in component state. The
  // location effect applies the session-stable safety offset before storing,
  // so both the camera and the marker bounding-box filter read the same
  // offset coords. Earlier this state held TRUE coords with a separate
  // `offsetCoords` derivation feeding only the camera — the markers were
  // filtered around the user's actual position, leaking it on screen.
  // Mock mode never writes this state, so leaving it shows the real place (or
  // none) even when no fix comes back.
  const [fixCoords, setCoords] = useState<Coords | null>(null);
  const coords = mockMode ? MOCK_COORDS : fixCoords;
  const shownCoords = coords ?? DEFAULT_COORDS;
  // Denial is otherwise silent (the card just rests on the default city), so
  // the outcome of the permission request must be AX-observable for e2e.
  const [permStatus, setPermStatus] = useState<NearbyPermission>('undetermined');

  // Runs on every return to the wallet, not once per mount: this card only
  // CHECKS permission, and the map screen is where it gets granted. The wallet
  // stays mounted underneath the map, so a mount-only effect would keep the
  // default city on screen after the user had just allowed location.
  useFocusEffect(
    useCallback(() => {
      if (mockMode) return;

      let cancelled = false;

      void resolveNearbyCoords({
        isCancelled: () => cancelled,
        setPermStatus,
        // The same place is the same object: the markers are filtered around
        // these coords and the native map compares its marker list by
        // reference, so a fresh object on every return reset the map.
        setCoords: (next) =>
          setCoords((prev) =>
            prev && next && prev.latitude === next.latitude && prev.longitude === next.longitude
              ? prev
              : next
          ),
      });

      return () => {
        cancelled = true;
      };
    }, [mockMode])
  );

  // Feeds expo-maps `markers` (reference-compared at the native boundary) and
  // does real per-place compute. Kept manual; see cameraPosition above.
  // ast-grep-ignore: no-manual-memo-tsx
  const nearbyMarkers = useMemo((): NearbyMapMarker[] => {
    const places = readablePlaces(placesCache?.data);
    if (!places?.length) return [];

    const { latitude, longitude } = shownCoords;
    const nearby: NearbyMapMarker[] = [];

    for (const place of places) {
      if (nearby.length >= MAX_MARKERS) break;
      const dLat = Math.abs(place.lat - latitude);
      const dLon = Math.abs(place.lon - longitude);
      if (dLat > NEARBY_RADIUS_DEG || dLon > NEARBY_RADIUS_DEG) continue;

      nearby.push({
        id: String(place.id),
        coordinates: { latitude: place.lat, longitude: place.lon },
        tintColor: '#FFFFFF',
        title: `Place #${place.id}`,
      });
    }

    return nearby;
  }, [placesCache?.data, shownCoords]);

  const nearbyCount = nearbyMarkers.length;
  const totalCount = readablePlaces(placesCache?.data).length;
  // "Nearby" only around the person's own place, and no figure before places load.
  const countLabel =
    coords && nearbyCount > 0
      ? `${nearbyCount} nearby`
      : totalCount > 0
        ? `${totalCount.toLocaleString()} worldwide`
        : placesLoad === 'failed'
          ? 'Places unavailable'
          : placesLoad === 'loaded'
            ? 'No places found'
            : 'Loading places';

  const titleColor = withAlpha(foreground, 0.66);

  return (
    <Log name="BitcoinNearYou">
      {/* The permission outcome rides the card's aggregated AX element (iOS
            flattens every descendant into this Pressable), so denial — which
            is otherwise silent — stays e2e-observable. */}
      <Pressable
        onPress={() => router.navigate('/map')}
        accessibilityRole="link"
        activeOpacity={0.85}
        testID={`wallet-location:${permStatus}`}>
        <Surface media>
          <RNView className="z-[1]">
            <MapPreview
              latitude={shownCoords.latitude}
              longitude={shownCoords.longitude}
              markers={nearbyMarkers}
            />

            <RNView className="absolute left-0 right-0 top-0 z-[2] flex-row items-center justify-between px-4 pt-3.5">
              <Text size={14} semibold color={titleColor}>
                Bitcoin near you
              </Text>
              <Icon name="mdi:chevron-right" size={18} color={titleColor} />
            </RNView>

            <RNView className="absolute bottom-2.5 left-3 z-[2]">
              <RNView
                className="flex-row items-center gap-1 rounded-full px-2 py-1"
                style={{
                  borderCurve: 'continuous',
                  backgroundColor: withAlpha(foreground, 0.1),
                }}>
                <Icon name="mdi:map-marker" size={12} color={titleColor} />
                <Text size={11} semibold color={titleColor}>
                  {countLabel}
                </Text>
              </RNView>
            </RNView>
          </RNView>
        </Surface>
      </Pressable>
    </Log>
  );
});

const overlayStyles = StyleSheet.create({
  grayscaleOverlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'black',
    opacity: 1,
    mixBlendMode: 'saturation',
  },
  darkVeilOverlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'rgba(0, 0, 0, 0.15)',
  },
  lightLiftOverlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'white',
    opacity: 0.55,
    mixBlendMode: 'screen',
  },
});
