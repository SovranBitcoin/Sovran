/**
 * @fileoverview Settings Flow Layout
 *
 * Nested stack for the settings pages. The root Stack presents this group as a
 * pushed page (`slideFromRight('(settings-flow)')` in config/modalScreens.ts);
 * screens within push horizontally with a back header. Being a pushed page,
 * not a sheet, its first screen goes back with the arrow on iOS too.
 */

import { Stack } from 'expo-router';
import { FlowStack } from '../../config/flowLayoutOptions';

// Redirects to the Settings tab; no header flashes on the way.
const INDEX_OPTIONS = { headerShown: false };
const PROFILE_OPTIONS = { title: 'Profile' };
const ROUTING_OPTIONS = { title: 'Swap routing' };
const NETWORK_OPTIONS = { title: 'Network' };
const KEYRING_OPTIONS = { title: 'P2PK Keys' };
const STORAGE_OPTIONS = { title: 'Storage inventory' };
const RECOVERY_OPTIONS = { title: 'Recover wallet' };
const DELETE_OPTIONS = { title: 'Delete account' };

export default function SettingsFlowLayout() {
  return (
    <FlowStack pushed>
      <Stack.Screen name="index" options={INDEX_OPTIONS} />
      <Stack.Screen name="profile" options={PROFILE_OPTIONS} />
      <Stack.Screen name="edit-profile" options={{ title: 'Edit profile' }} />
      <Stack.Screen name="routing" options={ROUTING_OPTIONS} />
      <Stack.Screen name="network" options={NETWORK_OPTIONS} />
      <Stack.Screen name="keyring" options={KEYRING_OPTIONS} />
      <Stack.Screen name="storage" options={STORAGE_OPTIONS} />
      <Stack.Screen name="terms" options={{ title: 'Terms and Conditions' }} />
      <Stack.Screen name="privacy" options={{ title: 'Privacy Policy' }} />
      <Stack.Screen name="design-system-headers" options={{ title: 'Headers' }} />
      <Stack.Screen name="design-system" options={{ title: 'Design system' }} />
      <Stack.Screen name="design-system-foundations" options={{ title: 'Foundations' }} />
      <Stack.Screen name="design-system-wallet-controls" options={{ title: 'Wallet controls' }} />
      <Stack.Screen name="design-system-ui-kit" options={{ title: 'State-locked UI kit' }} />
      <Stack.Screen name="design-system-scrubber" options={{ title: 'Animation frame scrubber' }} />
      <Stack.Screen name="design-system-loading" options={{ title: 'Loading indicator' }} />
      <Stack.Screen name="design-system-segmented" options={{ title: 'Segmented progress' }} />
      <Stack.Screen name="design-system-timeline" options={{ title: 'Timeline' }} />
      <Stack.Screen name="design-system-timeline-matrix" options={{ title: 'Timeline states' }} />
      <Stack.Screen name="design-system-empty-states" options={{ title: 'Empty states' }} />
      <Stack.Screen
        name="design-system-skeleton-crossfade"
        options={{ title: 'Skeleton crossfade' }}
      />
      <Stack.Screen name="design-system-fade-stress" options={{ title: 'Fade-reveal stress' }} />
      <Stack.Screen name="design-system-screens" options={{ title: 'Screens' }} />
      <Stack.Screen name="design-system-variations" options={{ title: 'Variations' }} />
      <Stack.Screen name="design-system-prompts" options={{ title: 'Prompts' }} />
      {/* Blocking prompts have no header. The screen that has one sets its title. */}
      <Stack.Screen name="design-system-prompt" options={{ headerShown: false }} />
      <Stack.Screen name="recovery" options={RECOVERY_OPTIONS} />
      <Stack.Screen name="delete" options={DELETE_OPTIONS} />
    </FlowStack>
  );
}
