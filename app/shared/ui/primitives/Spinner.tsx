import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { LoadingIndicator } from '@/shared/blocks/status';

interface SpinnerProps {
  size?: number;
  style?: StyleProp<ViewStyle>;
  color?: string;
}

export function Spinner({ size = 8, style, color }: SpinnerProps) {
  return (
    <View collapsable={false} testID="spinner-loading-indicator" style={[styles.container, style]}>
      <LoadingIndicator size={size} phase="loading" color={color} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});
