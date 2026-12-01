/**
 * Follow pill for people rows (search results, profile headers): "Following",
 * or "Following · syncing" for a follow no published list holds yet. Known
 * locally, so it is instant.
 */
import { StyleSheet } from 'react-native';
import { withAlpha } from '@/shared/lib/color';
import Icon from 'assets/icons';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { alpha, radius, spacing } from '@/shared/styles/tokens';
import { Text } from '@/shared/ui/primitives/Text';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import {
  selectIsFollowingPubkey,
  useNostrSocialStore,
} from '@/shared/stores/profile/nostrSocialStore';

interface FollowBadgeProps {
  pubkey: string;
}

export function FollowBadge({ pubkey }: FollowBadgeProps) {
  // One subscription, and a primitive result: a row that follows nobody (nearly
  // all of them) reads no theme colour. A follow no published list holds yet
  // says it is waiting to sync.
  const status = useNostrSocialStore((state) =>
    !selectIsFollowingPubkey(pubkey)(state)
      ? 'none'
      : state.optimisticFollowsByPubkey[pubkey]?.pending
        ? 'syncing'
        : 'following'
  );
  if (status === 'none') return null;
  return <FollowPill syncing={status === 'syncing'} />;
}

function FollowPill({ syncing }: { syncing: boolean }) {
  const [success, muted] = useThemeColor(['success', 'muted'] as const);
  const color = syncing ? muted : success;
  const icon = syncing ? 'mdi:clock-outline' : 'fluent:checkmark-16-filled';

  return (
    <HStack
      align="center"
      gap={spacing.xs}
      style={[styles.pill, { backgroundColor: withAlpha(color, alpha.faint) }]}>
      <Icon name={icon} size={12} color={color} />
      <Text size={11} bold style={{ color }}>
        {syncing ? 'Following · syncing' : 'Following'}
      </Text>
    </HStack>
  );
}

const styles = StyleSheet.create({
  pill: {
    borderRadius: radius.pill,
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
  },
});
