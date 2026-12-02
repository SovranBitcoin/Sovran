/**
 * Inline notice for the BLE mesh surfaces (Nut Drop, network sheet, BLE DMs)
 * when Bluetooth isn't ready. One component for every not-ready state so the
 * wording and recovery affordances stay consistent:
 *
 * - poweredOff   → Android: [Turn On Bluetooth] (system ACTION_REQUEST_ENABLE
 *                  dialog); iOS: instruction + [Open Settings] (no public
 *                  enable API).
 * - unauthorized → Android: [Allow Bluetooth] (runtime permission dialog);
 *                  falls back to [Open Settings] when the dialog can't be shown
 *                  again ("don't ask again"). iOS: [Open Settings] (iOS reports
 *                  unauthorized only after a denial and never asks again).
 * - unsupported  → text only (emulators / BLE-less hardware).
 * - startFailed  → text only: the discovery owner keeps trying by itself.
 */
import { useCallback, type ReactNode } from 'react';
import { Platform } from 'react-native';
import type { UseBluetoothStateResult } from '../hooks/useBluetoothState';
import { Button } from '@/shared/ui/primitives/Button';
import { EmptyState } from '@/shared/ui/composed/EmptyState';
import { Notice } from '@/shared/ui/composed/Notice';

interface BluetoothNoticeProps {
  /** The surrounding screen's `useBluetoothState()` result. */
  bluetooth: UseBluetoothStateResult;
}

function openSettingsAction(bluetooth: UseBluetoothStateResult) {
  return {
    label: 'Open Settings',
    testID: 'bluetooth-notice-open-settings',
    onPress: () => void bluetooth.openSettings(),
  };
}

function noticeAction(
  bluetooth: UseBluetoothStateResult
): { label: string; testID: string; onPress: () => void } | null {
  switch (bluetooth.status) {
    case 'poweredOff':
      return Platform.OS === 'android'
        ? {
            label: 'Turn On Bluetooth',
            testID: 'bluetooth-notice-enable',
            onPress: () => void bluetooth.enableBluetooth(),
          }
        : openSettingsAction(bluetooth);
    case 'unauthorized':
      if (Platform.OS !== 'android') return openSettingsAction(bluetooth);
      return {
        label: 'Allow Bluetooth',
        testID: 'bluetooth-notice-allow',
        onPress: () =>
          void bluetooth.requestPermissions().then((granted) => {
            // "Don't ask again" → the dialog never shows; settings is the only
            // remaining path.
            if (!granted) void bluetooth.openSettings();
          }),
      };
    default:
      return null;
  }
}

type NoticeCopy = { title: string; subtitle: string };

const COPY: Record<UseBluetoothStateResult['status'], NoticeCopy | null> = {
  ready: null,
  unknown: null,
  poweredOff: {
    title: 'Bluetooth is off',
    subtitle:
      Platform.OS === 'android'
        ? 'Nearby payments and chat need Bluetooth to find people around you.'
        : 'Enable Bluetooth in Control Center or Settings so Sovran can find people around you.',
  },
  unauthorized: {
    title: 'Bluetooth permission needed',
    subtitle: 'Sovran uses Bluetooth to pay and chat with people nearby — no internet required.',
  },
  unsupported: {
    title: 'Bluetooth unavailable',
    subtitle: "This device doesn't support Bluetooth LE, so nearby features stay quiet here.",
  },
  startFailed: {
    title: 'Bluetooth unavailable',
    subtitle: 'Nearby payments and chat need Bluetooth to find people around you.',
  },
};

export function BluetoothNotice({ bluetooth }: BluetoothNoticeProps) {
  const copy = COPY[bluetooth.status];
  const action = noticeAction(bluetooth);
  const handlePress = useCallback(() => action?.onPress(), [action]);

  if (!copy) return null;

  return (
    <EmptyState
      icon="mdi:bluetooth-off"
      title={copy.title}
      subtitle={copy.subtitle}
      action={
        action ? (
          <Button
            text={action.label}
            testID={action.testID}
            onPress={handlePress}
            variant="primary"
            size="compact"
          />
        ) : undefined
      }
    />
  );
}

/**
 * One-line banner variant for surfaces that keep their content visible while
 * Bluetooth is unavailable (e.g. a BLE DM thread with history). Shares
 * `ChatStatusStrip` with GeohashChatScreen's peer-reachability banners.
 */
export function BluetoothInlineNotice({ bluetooth }: BluetoothNoticeProps) {
  const copy = COPY[bluetooth.status];
  const action = noticeAction(bluetooth);
  const handlePress = useCallback(() => action?.onPress(), [action]);

  if (!copy) return null;

  return (
    <ChatStatusStrip
      icon="mdi:bluetooth-off"
      text={copy.title}
      action={
        action ? (
          <Button
            text={action.label}
            testID={`${action.testID}-inline`}
            onPress={handlePress}
            variant="secondary"
            size="compact"
          />
        ) : undefined
      }
    />
  );
}

/**
 * The full-bleed status strip above a chat composer: an `info` Notice squared
 * off and pinned to the screen's edges, since it sits against the thread
 * rather than inside a padded card. GeohashChatScreen's reachability banners
 * use it too — they and the Bluetooth strip must stay identical.
 */
export function ChatStatusStrip({
  icon,
  text,
  action,
}: {
  icon: string;
  text: string;
  action?: ReactNode;
}) {
  return (
    <Notice
      status="info"
      size="compact"
      icon={icon}
      description={text}
      action={action}
      className="items-center rounded-none px-4 py-2.5"
    />
  );
}
