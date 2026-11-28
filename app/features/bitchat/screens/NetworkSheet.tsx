import { useVisualActivityEffect } from '@/shared/hooks/useVisualActivityEffect';
import { acquirePublicBLEMesh } from 'bitchat-module';
import { Screen } from '@/shared/ui/composed/Screen';
/**
 * @fileoverview Bluetooth mesh network / peer list
 *
 * Upstream bitchat's equivalent is `MeshPeerList` (`bitchat/Views/MeshPeerList.swift`)
 * — a sheet showing everyone visible on the current mesh. We mirror the
 * same info density: nickname, connection state, last-seen, antenna icon.
 */

import { StyleSheet } from 'react-native';
import { Stack } from 'expo-router';
import { guardedRouter as router } from '@/shared/hooks/useGuardedRouter';

import { ScreenHeaderAction } from '@/shared/ui/composed/ScreenHeaderAction';
import { withGlassHeaderItems } from '@/navigation/headerItems';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { useLifecycleLogger, bitchatLog } from '@/shared/lib/logger';
import { Text } from '@/shared/ui/primitives/Text';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import { VStack } from '@/shared/ui/primitives/View/VStack';
import Icon from 'assets/icons';
import { withAlpha } from '@/shared/lib/color';
import type { BLEPeer } from 'bitchat-module';

import { NearbyPeerRow } from '@/features/nearPay/components/NearbyPeerRow';
import { List } from '@/shared/ui/composed/List';
import { resolveIdentityName } from '@/shared/lib/identity';
import { BLUETOOTH_ACCENT } from '@/shared/lib/brandColors';
import { useBLEPeers } from '../hooks/useBLEPeers';
import { useNearbyRadio } from '@/features/nearPay/lib/nearbyRadio';
import { useBluetoothState } from '../hooks/useBluetoothState';
import { BluetoothNotice } from '../components/BluetoothNotice';

interface PeerRowProps {
  peer: BLEPeer;
}

function PeerRow({ peer }: PeerRowProps) {
  const displayName = resolveIdentityName({
    pubkey: peer.peerID,
    bleNickname: peer.nickname,
  });

  const openDM = () => {
    // Replace the Network sheet with the DM screen. `replace` (not `push`)
    // so back from DM returns to the chat, not to the peer list — matches
    // upstream bitchat's UX where the peer list is a sidebar that dismisses
    // on tap.
    router.replace({
      pathname: '/bitchatDM',
      params: {
        transport: 'ble-dm',
        peerID: peer.peerID,
        nickname: displayName,
      },
    });
  };

  return <NearbyPeerRow peer={peer} onPress={openDM} testID={`contact-row:ble:${peer.peerID}`} />;
}

const keyExtractor = (peer: BLEPeer) => peer.peerID;
const renderPeerItem = ({ item }: { item: BLEPeer }) => <PeerRow peer={item} />;

function networkSubtitle(
  bluetoothBlocked: boolean,
  peerCount: number,
  connectedCount: number,
  directLinkCount: number
): string {
  if (bluetoothBlocked) return 'Bluetooth unavailable';
  if (peerCount === 0) return 'Scanning for devices…';
  if (connectedCount === 0) return `${peerCount} nearby · 0 connected`;
  if (directLinkCount === connectedCount) {
    return `${connectedCount} connected · ${peerCount} nearby`;
  }
  // Some peers are reachable only via mesh relay — call it out so users
  // know not every "connected" peer is good for a DM.
  return `${directLinkCount} direct · ${connectedCount - directLinkCount} mesh · ${peerCount} nearby`;
}

export default function NetworkSheet() {
  useLifecycleLogger('BitchatNetworkSheet', bitchatLog);
  const [foreground, surfaceSecondary] = useThemeColor([
    'foreground',
    'surface-secondary',
  ] as const);

  // The lease first, so the hold starts the mesh once, already public.
  useVisualActivityEffect(acquirePublicBLEMesh);
  useNearbyRadio();
  const { peers, connectedCount } = useBLEPeers();
  const bluetooth = useBluetoothState();
  const bluetoothBlocked = bluetooth.status !== 'ready' && bluetooth.status !== 'unknown';

  // Direct-link peers are the ones DMs can actually reach without bouncing
  // through the mesh-flood spool (which expires after 15s). Surface this
  // distinction in both the sort order and the header count so users don't
  // think "5 connected" means "5 reachable for DM".
  const directLinkCount = peers.filter((p) => p.hasDirectLink).length;

  // Sort: direct-link first, then mesh-reachable, then offline; ties broken
  // by lastSeen desc. Matches upstream's MeshPeerList preference for "best
  // reachability first".
  const sortedPeers = [...peers].sort((a, b) => {
    if (a.hasDirectLink !== b.hasDirectLink) return a.hasDirectLink ? -1 : 1;
    if (a.isConnected !== b.isConnected) return a.isConnected ? -1 : 1;
    return b.lastSeen - a.lastSeen;
  });

  const handleClose = () => {
    router.back();
  };

  const subtitleText = networkSubtitle(
    bluetoothBlocked,
    peers.length,
    connectedCount,
    directLinkCount
  );

  return (
    <Screen name="BitchatNetworkSheet" scroll="custom" safeArea="scroll" bgColor={surfaceSecondary}>
      <Stack.Screen
        options={withGlassHeaderItems({
          headerShown: true,
          headerTransparent: true,
          headerStyle: { backgroundColor: 'transparent' },
          headerShadowVisible: false,
          headerBackVisible: false,
          headerTintColor: foreground,
          title: 'Network',
          headerLeft: () => (
            <ScreenHeaderAction
              icon="material-symbols:close-rounded"
              onPress={handleClose}
              testID="network-close"
              accessibilityLabel="Close network"
            />
          ),
        })}
      />

      <List
        ListHeaderComponent={
          <HStack
            align="center"
            gap={8}
            style={{
              paddingHorizontal: 20,
              paddingVertical: 10,
              borderBottomWidth: StyleSheet.hairlineWidth,
              borderBottomColor: withAlpha(foreground, 0.08),
            }}>
            <Icon name="mdi:bluetooth" size={18} color={BLUETOOTH_ACCENT} />
            <Text size={13} style={{ color: withAlpha(foreground, 0.6) }}>
              {subtitleText}
            </Text>
          </HStack>
        }
        screen
        data={sortedPeers}
        keyExtractor={keyExtractor}
        renderItem={renderPeerItem}
        keyboardDismissMode="on-drag"
        // The list needs an explicit flex:1 — the Screen wrapper only makes
        // itself flex:1, children still need to claim remaining height.
        style={{ flex: 1 }}
        contentContainerStyle={
          peers.length === 0
            ? { flexGrow: 1, justifyContent: 'center', alignItems: 'center' }
            : undefined
        }
        ListEmptyComponent={
          bluetoothBlocked ? (
            <BluetoothNotice bluetooth={bluetooth} />
          ) : (
            <VStack align="center" gap={12} style={{ paddingHorizontal: 40, alignItems: 'center' }}>
              <Icon name="mdi:bluetooth" size={32} color={withAlpha(foreground, 0.3)} />
              <Text size={16} style={{ color: withAlpha(foreground, 0.5) }}>
                No devices found yet
              </Text>
              <Text size={13} style={{ color: withAlpha(foreground, 0.35) }}>
                Keep Sovran open; nearby bitchat users will appear as they connect.
              </Text>
            </VStack>
          )
        }
      />
    </Screen>
  );
}
