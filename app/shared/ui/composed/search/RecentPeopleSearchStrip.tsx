import { useCallback, useMemo } from 'react';
import { ScrollView, View } from 'react-native';
import * as nip19 from 'nostr-tools/nip19';

import { useRecentPeopleProfiles } from '@/shared/hooks/useRecentPeopleProfiles';
import { navigateToProfile } from '@/features/search/lib/navigateToProfile';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { resolveIdentityName } from '@/shared/lib/identity';
import { useRecentPeopleStore } from '@/shared/stores/profile/recentPeopleStore';
import { Pressable } from '@/shared/ui/primitives/Pressable';
import { Avatar } from '@/shared/ui/primitives/Avatar';
import { Text } from '@/shared/ui/primitives/Text';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import { ScrollHapticsBoundary } from '@/shared/ui/primitives/Haptics';

export function RecentPeopleSearchStrip({
  showClear = false,
  title = 'Recent searches',
}: {
  showClear?: boolean;
  title?: string;
}) {
  const entries = useRecentPeopleStore((state) => state.entries);
  const clearRecentPeople = useRecentPeopleStore((state) => state.clearRecentPeople);
  const pubkeys = useMemo(() => entries.map((entry) => entry.pubkey), [entries]);
  const rows = useRecentPeopleProfiles(pubkeys);
  const [foreground, muted, accent] = useThemeColor(['foreground', 'muted', 'accent'] as const);

  if (rows.length === 0) return null;

  return (
    <View collapsable={false} className="pb-2 pt-4">
      <HStack className="mb-2.5 items-center justify-between">
        <Text bold size={15} color={foreground}>
          {title}
        </Text>
        {showClear ? (
          <Pressable
            testID="recent-people-clear"
            onPress={clearRecentPeople}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            accessibilityRole="button"
            accessibilityLabel="Clear recent searches">
            <Text size={13} color={accent}>
              Clear
            </Text>
          </Pressable>
        ) : null}
      </HStack>
      <ScrollHapticsBoundary>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="always"
          contentContainerClassName="gap-2.5">
          {rows.map((row) => (
            <View key={row.pubkey} collapsable={false}>
              <RecentPersonCard
                pubkey={row.pubkey}
                displayName={resolveIdentityName({
                  pubkey: row.pubkey,
                  nostrProfile: row.metadata,
                })}
                picture={row.metadata?.picture}
                subtitle={row.metadata?.nip05 ?? safeNpub(row.pubkey)}
                subtitleEllipsizeMode={row.metadata?.nip05 ? 'tail' : 'middle'}
                isLoading={row.isLoading && !row.metadata}
                foreground={foreground}
                muted={muted}
              />
            </View>
          ))}
        </ScrollView>
      </ScrollHapticsBoundary>
    </View>
  );
}

function RecentPersonCard({
  pubkey,
  displayName,
  picture,
  subtitle,
  subtitleEllipsizeMode,
  isLoading,
  foreground,
  muted,
}: {
  pubkey: string;
  displayName: string;
  picture?: string;
  subtitle: string;
  subtitleEllipsizeMode: 'tail' | 'middle';
  isLoading: boolean;
  foreground: string;
  muted: string;
}) {
  const handlePress = useCallback(() => navigateToProfile(pubkey), [pubkey]);
  return (
    <Pressable
      testID={`recent-person-${pubkey}`}
      accessibilityRole="button"
      accessibilityLabel={`Open ${displayName}`}
      activeOpacity={0.72}
      onPress={handlePress}
      className="min-h-[88px] w-[82px] items-center justify-center">
      <Avatar
        state={isLoading ? 'loading' : picture ? 'image' : 'fallback'}
        picture={picture}
        size={52}
        name={displayName}
        seed={pubkey}
      />
      <Text
        bold
        size={13}
        color={foreground}
        numberOfLines={1}
        className="mt-2 self-stretch text-center">
        {displayName}
      </Text>
      <Text
        size={11}
        color={muted}
        numberOfLines={1}
        ellipsizeMode={subtitleEllipsizeMode}
        className="mt-[3px] self-stretch text-center">
        {subtitle}
      </Text>
    </Pressable>
  );
}

function safeNpub(pubkey: string): string {
  try {
    return nip19.npubEncode(pubkey);
  } catch {
    return pubkey;
  }
}
