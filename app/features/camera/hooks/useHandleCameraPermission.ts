import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useCameraPermissions, type PermissionResponse } from 'expo-camera';

import { paramPopup } from '@/shared/lib/popup';
import { log } from '@/shared/lib/logger';

function useHandleCameraPermission() {
  const [permission, requestPermission, getPermission] = useCameraPermissions();

  const handlePermission = async (): Promise<boolean> => {
    if (!permission) {
      log.debug('camera.permission.not_ready');
      return false;
    }
    if (permission.granted) {
      log.debug('camera.permission.already_granted');
      return true;
    }

    log.info('camera.permission.requesting', { canAskAgain: permission.canAskAgain });
    if (permission.canAskAgain) {
      // A request that throws gave no access either: it is told like a
      // refusal, since both callers drop this promise.
      const res = await requestPermission().catch((error: unknown) => {
        log.warn('camera.permission.request_failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      });
      if (res?.granted) {
        log.info('camera.permission.granted');
        paramPopup('camera-permission', 'granted');
        return true;
      }
    }

    log.warn('camera.permission.denied', { canAskAgain: permission.canAskAgain });
    // Denied/blocked feedback goes through the HeroUI toast popup (with its
    // Open-settings action), NOT actionMenuPopup: the heroui action menu
    // renders in the app window (its Menu.Portal must disable
    // FullWindowOverlay — see ActionMenuHost), so above a pushed native
    // screen like /camera it presents invisibly BEHIND the route and the
    // user gets a silent dead-end. The toast lives in a FullWindowOverlay
    // and is visible from every route.
    paramPopup('camera-permission', permission.canAskAgain ? 'denied' : 'blocked');
    return false;
  };

  return { permission, handlePermission, getPermission };
}

export type CameraPermissionView = 'starting' | 'checking' | 'unavailable' | 'camera' | 'required';

/** Past this, a permission still unknown shows "Checking camera access…". */
export const CAMERA_CHECKING_AFTER_MS = 600;

/** Black while the permission loads (briefly) and while the one ask on open
 *  is up: the hook starts at `null` on every mount, so `!granted` flashed
 *  "required". A read that is slow says so, and one that failed says that. */
export function cameraPermissionView(
  permission: Pick<PermissionResponse, 'granted'> | null,
  askSettled: boolean,
  read: { slow: boolean; failed: boolean } = { slow: false, failed: false }
): CameraPermissionView {
  if (permission?.granted) return 'camera';
  if (!permission) return read.failed ? 'unavailable' : read.slow ? 'checking' : 'starting';
  if (!askSettled) return 'starting';
  return 'required';
}

/**
 * Callers open the camera at once; the screen asks once when it opens
 * (unless `askOnOpen` is false, as for an NFC-only open) and reads the
 * permission again whenever the app returns to the foreground or the caller
 * calls `refresh` (on focus), so a change made in Settings shows.
 */
export function useCameraPermissionGate({ askOnOpen = true }: { askOnOpen?: boolean } = {}) {
  const { permission, handlePermission, getPermission } = useHandleCameraPermission();
  const asked = useRef(false);
  const [askSettled, setAskSettled] = useState(!askOnOpen);
  const [slow, setSlow] = useState(false);
  const [failed, setFailed] = useState(false);

  const refresh = useCallback(() => {
    getPermission().then(
      () => setFailed(false),
      (error: unknown) => {
        log.warn('camera.permission.read_failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        setFailed(true);
      }
    );
  }, [getPermission]);

  // The hook's own first read cannot be observed failing: read again once
  // it is slow, so a rejection becomes a message rather than black forever.
  useEffect(() => {
    if (permission) return;
    const id = setTimeout(() => {
      setSlow(true);
      refresh();
    }, CAMERA_CHECKING_AFTER_MS);
    return () => clearTimeout(id);
  }, [permission, refresh]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') refresh();
    });
    return () => sub.remove();
  }, [refresh]);

  useEffect(() => {
    if (!askOnOpen || !permission || permission.granted || asked.current) return;
    asked.current = true;
    void handlePermission().finally(() => setAskSettled(true));
  }, [askOnOpen, permission, handlePermission]);

  return {
    view: cameraPermissionView(permission, askSettled, { slow, failed }),
    requestPermission: () => void handlePermission(),
    refresh,
  };
}
