import React, { ReactNode } from 'react';
import {
  Platform,
  RefreshControlProps,
  ScrollView,
  StyleProp,
  StyleSheet,
  ViewStyle,
} from 'react-native';
import { useHeaderHeight } from 'expo-router/react-navigation';

import { AnimatedBackgroundView } from '@/shared/ui/composed/BackgroundView';
import { Log } from '@/shared/lib/logger';
import { useScreenInsets } from '@/shared/hooks/useScreenInsets';
import { spacing } from '@/shared/styles/tokens';

interface LayoutDebugWrapperProps {
  children: ReactNode;
  contentContainerStyle: StyleProp<ViewStyle>;
  /** Callback when content size changes (useful for ScrollableGradientOverlay). */
  onContentSizeChange: (width: number, height: number) => void;
  refreshControl?: React.ReactElement<RefreshControlProps>;
}

export function LayoutDebugWrapper({
  children,
  contentContainerStyle,
  onContentSizeChange,
  refreshControl,
}: LayoutDebugWrapperProps) {
  const headerHeight = useHeaderHeight();
  const { bottom } = useScreenInsets();

  const flattenedContentStyle = StyleSheet.flatten(contentContainerStyle) ?? {};
  const baseTopPadding =
    typeof flattenedContentStyle.paddingTop === 'number'
      ? flattenedContentStyle.paddingTop
      : typeof flattenedContentStyle.paddingVertical === 'number'
        ? flattenedContentStyle.paddingVertical
        : typeof flattenedContentStyle.padding === 'number'
          ? flattenedContentStyle.padding
          : 0;
  const scrollContentStyle =
    Platform.OS === 'android' && headerHeight > 0
      ? [contentContainerStyle, { paddingTop: baseTopPadding + headerHeight }]
      : contentContainerStyle;

  return (
    <Log name="LayoutDebugWrapper">
      <AnimatedBackgroundView>
        <ScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          onContentSizeChange={onContentSizeChange}
          contentContainerStyle={[
            scrollContentStyle,
            { paddingBottom: spacing.lg + (Platform.OS === 'ios' ? 0 : bottom) },
          ]}
          refreshControl={refreshControl}>
          {children}
        </ScrollView>
      </AnimatedBackgroundView>
    </Log>
  );
}
