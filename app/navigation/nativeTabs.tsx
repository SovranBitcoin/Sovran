import { GRADIENT_HEADER_OPTIONS } from './headerOptions';
/**
 * Native tab bar and header components for Expo Router.
 * Uses expo-router/unstable-native-tabs and liquid glass on supported iOS devices.
 */

import React from 'react';
import { Platform } from 'react-native';
import { NativeTabs } from 'expo-router/unstable-native-tabs';
import type { NativeStackNavigationOptions } from 'expo-router';

import { supportsLiquidGlass } from '@/shared/lib/version';
import { withGlassHeaderItems } from '@/navigation/headerItems';

type ExpoRouterHeaderOptionsInput = {
  options?: NativeStackNavigationOptions;
  /** FOLLOWUP(F308): ignored; SearchLayout still passes it. */
  iconColor?: string;
  headerLeft?: NonNullable<NativeStackNavigationOptions['headerLeft']>;
  headerRight?: NonNullable<NativeStackNavigationOptions['headerRight']>;
};

/**
 * Build Stack.Screen options with Android-safe headerLeft/headerRight behavior.
 * Use this with a direct `<Stack.Screen options={...} />`.
 */
export function buildExpoRouterHeaderOptions({
  options,
  headerLeft,
  headerRight,
}: ExpoRouterHeaderOptionsInput): NativeStackNavigationOptions {
  const nextOptions: NativeStackNavigationOptions = {
    ...GRADIENT_HEADER_OPTIONS,
    ...(options || {}),
  };

  if (Platform.OS === 'android') {
    nextOptions.headerShadowVisible = nextOptions.headerShadowVisible ?? false;
    nextOptions.headerTitleAlign = nextOptions.headerTitleAlign ?? 'center';
    const headerStyle = nextOptions.headerStyle || {};
    nextOptions.headerStyle = {
      ...headerStyle,
      backgroundColor:
        'backgroundColor' in headerStyle ? headerStyle.backgroundColor : 'transparent',
    };
    if (!nextOptions.headerTitle && !nextOptions.title) {
      nextOptions.headerTitle = '';
    }
  }

  const providedHeaderLeft = nextOptions.headerLeft ?? headerLeft;
  const providedHeaderRight = nextOptions.headerRight ?? headerRight;

  if (providedHeaderLeft) {
    nextOptions.headerLeft = providedHeaderLeft;
  }

  if (providedHeaderRight) {
    nextOptions.headerRight = providedHeaderRight;
  }

  return withGlassHeaderItems(nextOptions);
}

/**
 * Encapsulates Expo 55 NativeTabs availability checks.
 * Keep this in one place so future SDK changes only require one update.
 */
export const isExpo55NativeTabsSupported = () => Platform.OS === 'ios' && supportsLiquidGlass();

type Expo55NativeTabsProps = React.ComponentProps<typeof NativeTabs>;

/**
 * Wrapper around expo-router/unstable-native-tabs for centralized usage.
 */
function Expo55NativeTabsRoot(props: Expo55NativeTabsProps) {
  return <NativeTabs {...props} />;
}

export const Expo55NativeTabs = Object.assign(Expo55NativeTabsRoot, {
  Trigger: NativeTabs.Trigger,
});
