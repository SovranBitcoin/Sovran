import { withAlpha } from '@/shared/lib/color';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { Pressable } from '@/shared/ui/primitives/Pressable';
import { Text } from '@/shared/ui/primitives/Text';
import { fontSize } from '@/shared/styles/tokens';

/**
 * A page of history could not be read, so what belongs here is not all known:
 * says what is missing instead of showing part of it as the whole, and reads
 * again on a tap.
 */
export function HistoryLoadRetry({
  title,
  onRetry,
  testID,
}: {
  title: string;
  onRetry: () => void;
  testID: string;
}) {
  const foreground = useThemeColor('foreground');
  const color = withAlpha(foreground, 0.66);
  return (
    <Pressable
      onPress={onRetry}
      accessibilityRole="button"
      testID={testID}
      className="items-center gap-1 p-4">
      <Text bold color={color}>
        {title}
      </Text>
      <Text size={fontSize.sm} color={color}>
        Tap to try again
      </Text>
    </Pressable>
  );
}
