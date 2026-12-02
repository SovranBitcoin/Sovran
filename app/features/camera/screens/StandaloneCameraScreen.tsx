/**
 * Standalone camera screen orchestration for direct navigation.
 * Keeps route files thin while reusing the shared CameraScreen UI.
 */

import { useEffect } from 'react';
import { Stack } from 'expo-router';
import { guardedRouter as router } from '@/shared/hooks/useGuardedRouter';
import { z } from 'zod';

import { CameraScreen } from '@/features/camera';
import { cameraRouteParamsSchema } from './CameraScreen/CameraScreen';
import { ScreenHeaderAction } from '@/shared/ui/composed/ScreenHeaderAction';
import { withGlassHeaderItems } from '@/navigation/headerItems';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { useColadaContext } from 'wallet/react';
import { cancelSessionRequest, holdNfcReader, nfcReader } from '@/shared/lib/nfc';
import { staticPopup } from '@/shared/lib/popup';
import { useLatestRef } from '@/shared/hooks/useLatestRef';
import { Log, log, useLifecycleLogger } from '@/shared/lib/logger';
import { useRouteParams } from '@/shared/lib/nav/useRouteParams';

const ParamsSchema = cameraRouteParamsSchema.extend({
  /** `nfc-pay` auto-starts an NFC payment scan. */
  action: z.enum(['nfc-pay']).optional(),
});

export function StandaloneCameraScreen() {
  // Logger name distinguishes the wrapper from the inner CameraScreen so logged
  // mount sequences are unambiguous: shell mount → inner mount → inner unmount → shell unmount.
  useLifecycleLogger('StandaloneCameraShell');
  const params = useRouteParams(ParamsSchema, { where: 'camera.standalone' });
  const action = params?.action;
  const foreground = useThemeColor('foreground');
  const { machine } = useColadaContext();

  // The machine's identity changes across renders; the scan reads the latest
  // through a ref so only opening and leaving the screen start and stop it.
  const machineRef = useLatestRef(machine);
  const shouldAutoStartNfc = action === 'nfc-pay';

  useEffect(() => {
    if (!shouldAutoStartNfc) return;

    log.info('camera.nfc.auto_start');
    const releaseReader = holdNfcReader('explicit');
    let scanning = true;
    void Promise.resolve(machineRef.current.scan?.(undefined, { source: 'nfc' }))
      .catch((err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err));
        log.error('camera.nfc.auto_start_failed', { error });
        staticPopup('general-error', { failure: { service: 'app', error } });
      })
      .finally(() => {
        scanning = false;
        releaseReader();
      });

    return () => {
      if (!scanning) return;
      const reader = nfcReader();
      // Only this screen's own wait for a tag is cancelled. A flow that took
      // the reader since has its own wait; and once the tag is read the
      // session is the payment machine's, which needs it to write the ecash
      // back and ends it itself.
      const stillOurs = releaseReader();
      if (stillOurs && reader.holder !== 'idle' && !reader.read && !reader.writingBack) {
        void cancelSessionRequest();
      }
    };
  }, [shouldAutoStartNfc, machineRef]);

  return (
    <Log name="StandaloneCameraScreen">
      <>
        <Stack.Screen
          options={withGlassHeaderItems({
            title: 'Scan QR',
            headerTransparent: true,
            headerStyle: { backgroundColor: 'transparent' },
            headerTintColor: foreground,
            headerTitleStyle: { color: foreground },
            headerLeft: () => (
              <ScreenHeaderAction
                icon="material-symbols:close-rounded"
                onPress={() => {
                  if (router.canGoBack()) {
                    router.back();
                  } else {
                    router.replace('/');
                  }
                }}
              />
            ),
          })}
        />
        {/* An NFC payment open must not prompt for the camera. */}
        <CameraScreen askOnOpen={!shouldAutoStartNfc} />
      </>
    </Log>
  );
}
