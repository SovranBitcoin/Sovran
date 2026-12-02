import React from 'react';
import { StyleSheet, View } from 'react-native';
import { PressableFeedback } from '@/shared/ui/primitives/PressableFeedback';
import Animated from 'react-native-reanimated';

import { Log } from '@/shared/lib/logger';
import { DEFAULT_SIZE, useQRButtonAnchor, useQRButtonChrome } from './QRButton.shared';
import type { QRButtonProps } from './QRButton.shared';
import { QRButtonFace, QRButtonGlyph } from './QRButtonFace';

export function QRButton(props: QRButtonProps): React.ReactElement {
  const { onPress, size = DEFAULT_SIZE, testID = 'qr-scan-button' } = props;
  const {
    foreground,
    background,
    glass,
    borderRadius,
    containerStyle,
    pressableStyle,
    animatedRef,
    visibilityStyle,
    pressFeedback,
  } = useQRButtonChrome(size);

  const publishAnchor = useQRButtonAnchor(animatedRef, borderRadius);

  return (
    <Log name="QRButton">
      <Animated.View
        ref={animatedRef}
        onLayout={publishAnchor}
        collapsable={false}
        style={[{ width: size, height: size }, visibilityStyle]}>
        <Animated.View style={[{ width: size, height: size }, pressFeedback.animatedStyle]}>
          <PressableFeedback
            testID={testID}
            accessibilityLabel="Scan QR code"
            accessibilityRole="button"
            animation={false}
            onPress={onPress}
            onPressIn={pressFeedback.onPressIn}
            onPressOut={pressFeedback.onPressOut}
            style={[styles.pressable, pressableStyle]}>
            <PressableFeedback.Ripple />
            <View style={[styles.container, containerStyle]} pointerEvents="none">
              <QRButtonFace foreground={foreground} background={background} glass={glass} />
            </View>
            <QRButtonGlyph background={background} size={Math.round(size * 0.56)} />
          </PressableFeedback>
        </Animated.View>
      </Animated.View>
    </Log>
  );
}

const styles = StyleSheet.create({
  pressable: {
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  container: {
    overflow: 'hidden',
    position: 'absolute',
  },
});
