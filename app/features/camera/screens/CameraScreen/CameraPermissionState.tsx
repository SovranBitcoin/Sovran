import React from 'react';
import { Pressable } from '@/shared/ui/primitives/Pressable';
import { Text } from '@/shared/ui/primitives/Text';
import { View } from '@/shared/ui/primitives/View/View';
import { E2EToastProbe } from '@/shared/lib/popup/E2EToastProbe';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { guardedRouter as router } from '@/shared/hooks/useGuardedRouter';
import type { CameraPermissionView } from '@/features/camera/hooks/useHandleCameraPermission';

/** What the camera screen shows until scanning is live. */
export function CameraPermissionState({
  view,
  requestPermission,
  refresh,
}: {
  view: Exclude<CameraPermissionView, 'camera'>;
  requestPermission: () => void;
  refresh: () => void;
}): React.ReactElement {
  const background = useThemeColor('background');
  if (view === 'starting') return <View className="flex-1 bg-black" testID="camera-starting" />;
  if (view === 'checking') {
    return (
      <View className="flex-1 items-center justify-center bg-black px-8" testID="camera-checking">
        <Text className="text-foreground/70 text-center" size={14}>
          Checking camera access…
        </Text>
      </View>
    );
  }
  const unavailable = view === 'unavailable';
  return (
    <View
      className="flex-1 items-center justify-center bg-black px-8"
      testID={unavailable ? 'camera-unavailable' : 'camera-required'}>
      {/* Grant access on a blocked permission fires the camera-permission
          HeroUI toast (FWO/AX-invisible) — mirror it for simulator plans. */}
      <E2EToastProbe />
      <Text className="text-foreground mb-2 text-center" size={20} weight="semibold">
        {unavailable ? 'Couldn’t check camera access' : 'Camera permission required'}
      </Text>
      <Text className="text-foreground/70 mb-6 text-center" size={14}>
        {unavailable
          ? 'Try again, or go back and paste the payment instead.'
          : 'Sovran needs camera access to scan QR codes for payments.'}
      </Text>
      <Pressable
        onPress={unavailable ? refresh : requestPermission}
        className="bg-foreground rounded-full px-6 py-3"
        accessibilityRole="button"
        accessibilityLabel={unavailable ? 'Check camera access again' : 'Grant camera permission'}>
        {/* The Text primitive's inline base style (color: foreground) beats
            any className color, so `text-background` rendered white-on-white
            here — pass the color prop, which the primitive applies last. */}
        <Text color={background} size={16} weight="semibold">
          {unavailable ? 'Try again' : 'Grant access'}
        </Text>
      </Pressable>
      <Pressable
        onPress={() => router.back()}
        className="mt-3 px-6 py-3"
        accessibilityRole="button"
        accessibilityLabel="Go back"
        testID="camera-permission-back">
        <Text className="text-foreground/70" size={16}>
          Go back
        </Text>
      </Pressable>
    </View>
  );
}
