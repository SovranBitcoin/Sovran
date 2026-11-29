import { View } from '@/shared/ui/primitives/View/View';
import { Text } from '@/shared/ui/primitives/Text';
import { ButtonHandler } from '@/shared/ui/composed/ButtonHandler';
import { Screen } from '@/shared/ui/composed/Screen';
import { withAlpha } from '@/shared/lib/color';
import { useThemeColor } from '@/shared/hooks/useThemeColor';

interface ScreenErrorStateProps {
  message: string;
  onGoBack: () => void;
}

export function ScreenErrorState({ message, onGoBack }: ScreenErrorStateProps) {
  const foreground = useThemeColor('foreground');

  return (
    <Screen name="ScreenErrorState" scroll="none">
      <View style={{ flex: 1, padding: 20, alignItems: 'center', justifyContent: 'center' }}>
        {/* The alert groups only the text: an `accessible` container would
            swallow the Go Back button below into one non-actionable element. */}
        <View
          accessible
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          accessibilityLabel={message}>
          <Text color={withAlpha(foreground, 0.66)}>{message}</Text>
        </View>
        <ButtonHandler
          buttons={[
            {
              text: 'Go Back',
              icon: 'ri:arrow-left-line',
              variant: 'primary',
              testID: 'screen-error-go-back',
              onPress: async () => onGoBack(),
            },
          ]}
        />
      </View>
    </Screen>
  );
}
