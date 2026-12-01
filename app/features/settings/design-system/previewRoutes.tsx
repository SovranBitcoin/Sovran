import { Redirect, Stack, useLocalSearchParams } from 'expo-router';
import { AndroidSheetRoot } from '@/shared/ui/composed/AndroidSheetRoot';
import { findPromptEntry } from './prompts';
import {
  SettingsDesignSystemCtaSampleScreen,
  SettingsDesignSystemPromptPreviewScreen,
} from '../screens/SettingsDesignSystemPromptPreviewScreen';

export function DesignSystemPromptRoute() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const entry = typeof id === 'string' ? findPromptEntry(id) : undefined;
  if (entry?.kind !== 'screen') return <Redirect href="/(settings-flow)/design-system-prompts" />;
  return (
    <>
      {entry.header && <Stack.Screen options={{ headerShown: true, title: entry.header }} />}
      <SettingsDesignSystemPromptPreviewScreen key={entry.id} entry={entry} />
    </>
  );
}

/** A prompt on sample data, opened from the design system. It reads and records nothing. */
export function CtaSampleRoute() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const entry = typeof id === 'string' ? findPromptEntry(id) : undefined;
  if (entry?.kind !== 'cta') return <Redirect href="/" />;
  return (
    <AndroidSheetRoot>
      <Stack.Screen options={{ headerShown: false }} />
      <SettingsDesignSystemCtaSampleScreen key={entry.id} entry={entry} />
    </AndroidSheetRoot>
  );
}

export { SettingsDesignSystemEmptyStatesScreen } from '../screens/SettingsDesignSystemEmptyStatesScreen';
export { SettingsDesignSystemFadeStressScreen } from '../screens/SettingsDesignSystemFadeStressScreen';
export { SettingsDesignSystemFoundationsScreen } from '../screens/SettingsDesignSystemFoundationsScreen';
export { SettingsDesignSystemHeadersScreen } from '../screens/SettingsDesignSystemHeadersScreen';
export { SettingsDesignSystemLoadingScreen } from '../screens/SettingsDesignSystemLoadingScreen';
export { SettingsDesignSystemPromptsScreen } from '../screens/SettingsDesignSystemPromptsScreen';
export { SettingsDesignSystemScreensScreen } from '../screens/SettingsDesignSystemScreensScreen';
export { SettingsDesignSystemScrubberScreen } from '../screens/SettingsDesignSystemScrubberScreen';
export { SettingsDesignSystemSegmentedScreen } from '../screens/SettingsDesignSystemSegmentedScreen';
export { SettingsDesignSystemSkeletonCrossfadeScreen } from '../screens/SettingsDesignSystemSkeletonCrossfadeScreen';
export { SettingsDesignSystemTimelineMatrixScreen } from '../screens/SettingsDesignSystemTimelineMatrixScreen';
export { SettingsDesignSystemTimelineScreen } from '../screens/SettingsDesignSystemTimelineScreen';
export { SettingsDesignSystemUiKitScreen } from '../screens/SettingsDesignSystemUiKitScreen';
export { SettingsDesignSystemVariationsScreen } from '../screens/SettingsDesignSystemVariationsScreen';
export { SettingsDesignSystemWalletControlsScreen } from '../screens/SettingsDesignSystemWalletControlsScreen';
export { SettingsDesignSystemScreen } from '../screens/SettingsDesignSystemScreen';
