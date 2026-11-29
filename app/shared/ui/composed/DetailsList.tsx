import { Log } from '@/shared/lib/logger';
import { Text } from '@/shared/ui/primitives/Text';
import { VStack } from '@/shared/ui/primitives/View/VStack';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import { View } from '@/shared/ui/primitives/View/View';
import { Spacer } from '@/shared/ui/primitives/View/Spacer';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { withAlpha } from '@/shared/lib/color';

interface DetailsListItem {
  title: string;
  value: string;
}

export function DetailsList({ items }: { items: DetailsListItem[] }) {
  const foreground = useThemeColor('foreground');

  return (
    <Log name="DetailsList">
      <View className="overflow-hidden rounded-lg" style={{ marginHorizontal: 16 }}>
        <VStack className="bg-surface-secondary" style={{ borderRadius: 8, padding: 8 }}>
          {items.map(({ title, value }) => (
            <HStack key={title} justify="space-between" className="p-2">
              <Text heavy size={16} color={withAlpha(foreground, 0.9)}>
                {title}
              </Text>
              <Spacer size={8} />
              <View>
                <Text
                  weight="bold"
                  size={16}
                  color={foreground}
                  style={{ textAlign: 'right', flex: 1 }}>
                  {value}
                </Text>
              </View>
            </HStack>
          ))}
        </VStack>
      </View>
    </Log>
  );
}
