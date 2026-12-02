import { useCallback, useEffect, useRef } from 'react';
import { InteractionManager, Platform } from 'react-native';
import type { CameraPosition } from 'expo-maps';

type MapCamera = { lat: number; lon: number; zoom: number };

/**
 * How far the camera must be from its opening view to count as moved. The map
 * reports the opening view back a little off what was asked (iOS derives the
 * zoom from the region it fitted), so a difference that small is not a move.
 */
const OPENING_VIEW_ZOOM_SLACK = 0.5;
const OPENING_VIEW_SPAN_SLACK = 0.12;
/** After that first report, a centre shift past this share of the span is a pan (a few points). */
const LATER_PAN_SPAN_SHARE = 0.01;

/** Whether a map report `now`, after the report `last` (null for the first), is a move off `opening`. */
function leavesOpeningView(opening: MapCamera, last: MapCamera | null, now: MapCamera): boolean {
  const slack = (360 / Math.pow(2, Math.max(opening.zoom, 0))) * OPENING_VIEW_SPAN_SLACK;
  if (
    Math.abs(now.zoom - opening.zoom) >= OPENING_VIEW_ZOOM_SLACK ||
    Math.abs(now.lat - opening.lat) >= slack ||
    Math.abs(now.lon - opening.lon) >= slack
  ) {
    return true;
  }
  if (!last) return false;
  const nudge = (360 / Math.pow(2, Math.max(now.zoom, 0))) * LATER_PAN_SPAN_SHARE;
  return Math.abs(now.lat - last.lat) >= nudge || Math.abs(now.lon - last.lon) >= nudge;
}

type MapViewRef = {
  setCameraPosition: (config?: CameraPosition & { duration?: number }) => void;
};

type UseMapCameraOptions = {
  initial: MapCamera;
  aspectRatio: number;
  onCameraSettle: (lat: number, lon: number, zoom: number) => void;
};

type UseMapCamera = {
  mapRef: React.MutableRefObject<MapViewRef | null>;
  getCamera: () => MapCamera;
  /** Whether a pan, a zoom or a programmatic move has ever taken the camera off its opening view. */
  hasLeftOpeningView: () => boolean;
  setCamera: (next: MapCamera) => void;
  handleCameraChange: (event: {
    coordinates: { latitude?: number; longitude?: number };
    zoom: number;
  }) => void;
};

export function useMapCamera({
  initial,
  aspectRatio,
  onCameraSettle,
}: UseMapCameraOptions): UseMapCamera {
  const mapRef = useRef<MapViewRef | null>(null);
  const cameraRef = useRef<MapCamera>(initial);
  const openingRef = useRef<MapCamera>(initial);
  // Latched: the person owns the camera from their first move, even if they
  // pan back to the opening view. Events carry no gesture source, so the map's
  // first report (its echo of the opening view) is measured with slack, and
  // any later report that moves the centre is a pan.
  const leftOpeningRef = useRef(false);
  const lastReportRef = useRef<MapCamera | null>(null);
  const markerUpdateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastMarkerQueryRef = useRef<{ lat: number; lon: number; zoomFloor: number } | null>(null);
  const markerUpdateTaskRef = useRef<{ cancel: () => void } | null>(null);

  useEffect(() => {
    return () => {
      if (markerUpdateTimerRef.current) {
        clearTimeout(markerUpdateTimerRef.current);
        markerUpdateTimerRef.current = null;
      }
      if (markerUpdateTaskRef.current) {
        markerUpdateTaskRef.current.cancel();
        markerUpdateTaskRef.current = null;
      }
    };
  }, []);

  const setCamera = useCallback((next: MapCamera) => {
    cameraRef.current = next;
    leftOpeningRef.current = true;

    // Android's GoogleMaps.View.setCameraPosition accepts an optional `duration`
    // for animated camera moves; AppleMaps.View ignores duration on iOS, so we
    // branch the config rather than passing duration cross-platform.
    if (Platform.OS === 'android') {
      mapRef.current?.setCameraPosition?.({
        coordinates: { latitude: next.lat, longitude: next.lon },
        zoom: next.zoom,
        duration: 250,
      });
    } else {
      mapRef.current?.setCameraPosition?.({
        coordinates: { latitude: next.lat, longitude: next.lon },
        zoom: next.zoom,
      });
    }
  }, []);

  const getCamera = useCallback(() => cameraRef.current, []);

  const hasLeftOpeningView = useCallback(() => leftOpeningRef.current, []);

  const handleCameraChange = useCallback(
    (event: { coordinates: { latitude?: number; longitude?: number }; zoom: number }) => {
      const prev = cameraRef.current;
      const newLat = event.coordinates.latitude ?? prev.lat;
      const newLon = event.coordinates.longitude ?? prev.lon;
      const newZoom = event.zoom;

      const now = { lat: newLat, lon: newLon, zoom: newZoom };
      cameraRef.current = now;
      if (leavesOpeningView(openingRef.current, lastReportRef.current, now)) {
        leftOpeningRef.current = true;
      }
      lastReportRef.current = now;

      // Debounce marker queries and skip tiny movements within the current zoom bucket
      const zoomFloor = Math.floor(newZoom);
      const last = lastMarkerQueryRef.current;
      const span = 360 / Math.pow(2, Math.max(newZoom, 0));
      const latThreshold = span * 0.12;
      const lonThreshold = span * aspectRatio * 0.12;
      const shouldSkip =
        last &&
        last.zoomFloor === zoomFloor &&
        Math.abs(newLat - last.lat) < latThreshold &&
        Math.abs(newLon - last.lon) < lonThreshold;

      if (shouldSkip) return;

      if (markerUpdateTimerRef.current) {
        clearTimeout(markerUpdateTimerRef.current);
      }

      markerUpdateTimerRef.current = setTimeout(() => {
        // Ensure marker recalculation doesn't compete with gestures/animations
        if (markerUpdateTaskRef.current) markerUpdateTaskRef.current.cancel();
        markerUpdateTaskRef.current = InteractionManager.runAfterInteractions(() => {
          // The camera when the settle runs, not this event's: a later move
          // (skipped as small, or made while this waited) must not have its
          // pins worked out for a place already left behind.
          const { lat, lon, zoom } = cameraRef.current;
          lastMarkerQueryRef.current = { lat, lon, zoomFloor: Math.floor(zoom) };
          onCameraSettle(lat, lon, zoom);
        });
      }, 250);
    },
    [aspectRatio, onCameraSettle]
  );

  return { mapRef, getCamera, hasLeftOpeningView, setCamera, handleCameraChange };
}
