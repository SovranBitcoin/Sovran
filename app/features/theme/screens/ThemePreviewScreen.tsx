/**
 * Theme Preview — entry modal for theme customisation.
 *
 * Horizontally-scrollable carousel of unit cards, one per wallet unit
 * (Bitcoin / USD / EUR / GBP). Each card shows that unit's draft wallpaper
 * and tapping it opens the Background modal scoped to that unit. Footer
 * Theme action opens the Gallery. When the draft is dirty, Apply / Cancel
 * appear at the bottom and a reset button appears in the header.
 */

import { useCallback, useEffect } from 'react';
import { Platform, ScrollView, useWindowDimensions } from 'react-native';
import { Stack } from 'expo-router';
import { guardedRouter as router } from '@/shared/hooks/useGuardedRouter';
import { withAlpha } from '@/shared/lib/color';
import { VStack } from '@/shared/ui/primitives/View/VStack';
import { View } from '@/shared/ui/primitives/View/View';
import { Text } from '@/shared/ui/primitives/Text';
import { PressableFeedback } from '@/shared/ui/primitives/PressableFeedback';
import Icon from 'assets/icons';
import { Screen } from '@/shared/ui/composed/Screen';
import { BottomButtons } from '@/shared/ui/composed/BottomButtons';
import { ButtonHandler } from '@/shared/ui/composed/ButtonHandler';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { useLifecycleLogger, log, redactError } from '@/shared/lib/logger';
import { staticPopup } from '@/shared/lib/popup';
import { UnitPreviewCard } from '@/features/theme/components/UnitPreviewCard';
import { useThemeDraft } from '@/features/theme/lib/themeDraft';
import { useAlbumList } from '@/features/theme/lib/useAlbumList';
import {
  SWITCHABLE_UNITS,
  accountUnitLabel,
  unitDefinition,
  type SwitchableUnit,
} from 'wallet/units';
import { ScrollHapticsBoundary } from '@/shared/ui/primitives/Haptics';

// Preview unit list — broader than the wallet's live ACCOUNTS so users can
// theme units that don't exist yet.
interface PreviewUnit {
  id: SwitchableUnit;
  label: string;
  sublabel: string;
}

// Bitcoin reads by name and denomination; fiat accounts by their code.
const PREVIEW_UNITS: PreviewUnit[] = SWITCHABLE_UNITS.map((id) => ({
  id,
  label: id === 'sat' ? (unitDefinition(id)?.name ?? 'Bitcoin') : 'Personal',
  sublabel: id === 'sat' ? 'SATS' : accountUnitLabel(id),
}));

// Tighter card so the footer Theme button sits above the fold on standard
// phone heights without scrolling.
const CARD_RATIO = 1.82;
const CARD_GUTTER = 12;
const CARD_MAX_WIDTH = 200;
const CARD_SCREEN_RATIO = 0.56;

interface UnitPreviewSlotProps {
  unit: PreviewUnit;
  width: number;
  height: number;
  onPress: (unitId: string) => void;
}

// Subscribes per-unit so editing one unit's wallpaper only re-renders that
// card, not the parent screen or its siblings. `resolveUnitTheme` returns
// a primitive ThemeName, so Zustand only triggers a render when this
// specific unit's resolved theme actually changes.
function UnitPreviewSlot({ unit, width, height, onPress }: UnitPreviewSlotProps) {
  const theme = useThemeDraft((s) => s.resolveUnitTheme(unit.id));
  return (
    <UnitPreviewCard
      themeName={theme}
      label={unit.label}
      sublabel={unit.sublabel}
      width={width}
      height={height}
      onPress={() => onPress(unit.id)}
      testID={`unit-card-${unit.id}`}
    />
  );
}

export function ThemePreviewScreen() {
  useLifecycleLogger('ThemePreviewScreen');

  const { width: screenWidth } = useWindowDimensions();
  const [foreground, muted, surfaceSecondary] = useThemeColor([
    'foreground',
    'muted',
    'surface-secondary',
  ] as const);
  const themeButtonBackground = Platform.OS === 'android' ? surfaceSecondary : muted;

  const cardWidth = Math.min(CARD_MAX_WIDTH, screenWidth * CARD_SCREEN_RATIO);
  const cardHeight = cardWidth * CARD_RATIO;

  const activeAlbumSlug = useThemeDraft((s) => s.activeAlbumSlug);
  const beginDraft = useThemeDraft((s) => s.beginDraft);
  const discard = useThemeDraft((s) => s.discard);
  const commit = useThemeDraft((s) => s.commit);
  // Invoking the action inside the selector returns a primitive boolean —
  // re-renders only fire when the dirty status actually flips, regardless
  // of how many fields shift inside the draft or store underneath. Per-unit
  // wallpaper subscriptions live on each `<UnitPreviewSlot>`, so the screen
  // body itself does not re-render on individual unit edits.
  const isDirty = useThemeDraft((s) => s.isDirty());

  const { getAlbum } = useAlbumList();
  const album = activeAlbumSlug ? getAlbum(activeAlbumSlug) : undefined;

  // On open only: Apply and Cancel end the draft while this screen is still
  // closing, and that must not start another.
  useEffect(() => {
    if (!useThemeDraft.getState().active) beginDraft();
  }, [beginDraft]);

  const handleCancel = useCallback(async () => {
    log.info('theme.preview.cancel');
    discard();
    router.back();
  }, [discard]);

  // Close at once; the theme is saved once its primary wallpaper is on the
  // phone, and a failed download says so with a Try again.
  const handleApply = useCallback(() => {
    log.info('theme.preview.apply', { albumSlug: activeAlbumSlug });
    router.back();
    void commit().catch((error: unknown) => {
      log.error('theme.preview.apply_failed', { error: redactError(error) });
      staticPopup('general-error');
    });
  }, [commit, activeAlbumSlug]);

  const handleUnitPress = useCallback((unitId: string) => {
    router.push({
      pathname: '/background',
      params: { unitId },
    });
  }, []);

  const cards = PREVIEW_UNITS.map((unit) => (
    <UnitPreviewSlot
      key={unit.id}
      unit={unit}
      width={cardWidth}
      height={cardHeight}
      onPress={handleUnitPress}
    />
  ));

  return (
    <>
      <Stack.Screen options={{ title: 'Theme preview' }} />
      <Screen
        name="ThemePreviewScreen"
        contentPadding={0}
        footer={
          isDirty ? (
            <BottomButtons>
              <ButtonHandler
                buttons={[
                  {
                    text: 'Cancel',
                    variant: 'secondary',
                    testID: 'theme-cancel',
                    onPress: handleCancel,
                  },
                  {
                    text: 'Apply',
                    variant: 'primary',
                    testID: 'theme-apply',
                    onPress: handleApply,
                  },
                ]}
              />
            </BottomButtons>
          ) : null
        }>
        <ScrollHapticsBoundary>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            snapToInterval={cardWidth + CARD_GUTTER}
            decelerationRate="fast"
            contentContainerStyle={{
              paddingHorizontal: (screenWidth - cardWidth) / 2,
              gap: CARD_GUTTER,
              paddingVertical: 16,
            }}>
            {cards}
          </ScrollView>
        </ScrollHapticsBoundary>

        <Text
          size={14}
          medium
          className="mb-4 mt-1 text-center"
          style={{ color: album ? foreground : 'transparent' }}>
          {album?.displayName ?? '—'}
        </Text>

        <View className="mt-1 flex-row items-center justify-center gap-12">
          <PressableFeedback
            onPress={() => router.push('/gallery')}
            animation={false}
            testID="theme-preview-theme-button">
            <PressableFeedback.Scale>
              <VStack align="center" gap={6}>
                <View
                  className="h-12 w-12 items-center justify-center rounded-3xl"
                  style={{
                    backgroundColor: themeButtonBackground,
                    borderWidth: Platform.OS === 'android' ? 1 : 0,
                    borderColor: withAlpha(muted, 0.3),
                  }}>
                  <Icon name="mdi:palette" size={22} color={foreground} />
                </View>
                <Text size={12} medium style={{ color: foreground }}>
                  Theme
                </Text>
              </VStack>
            </PressableFeedback.Scale>
          </PressableFeedback>
        </View>
      </Screen>
    </>
  );
}
