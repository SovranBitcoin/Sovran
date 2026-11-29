import { memo, useEffect, useRef } from 'react';
import { ScrollView, type LayoutChangeEvent } from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';
import { Text } from '@/shared/ui/primitives/Text';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import { View } from '@/shared/ui/primitives/View/View';
import { withAlpha } from '@/shared/lib/color';
import { Pressable } from '@/shared/ui/primitives/Pressable';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { log, Log } from '@/shared/lib/logger';
import type { MonthItem } from '@/features/transactions/lib/months';
import { ScrollHapticsBoundary } from '@/shared/ui/primitives/Haptics';

interface MonthTabProps {
  item: MonthItem;
  isSelected: boolean;
  onPress: (monthKey: string) => void;
  showYear: boolean;
}

const MonthTab = memo(function MonthTab({ item, isSelected, onPress, showYear }: MonthTabProps) {
  const [foreground, surfaceSecondary] = useThemeColor([
    'foreground',
    'surface-secondary',
  ] as const);

  const handlePress = () => {
    log.info('transaction.month.select', { monthKey: item.key, label: item.label });
    onPress(item.key);
  };

  return (
    <Pressable
      onPress={handlePress}
      testID={`transactions-month-${item.key}`}
      accessibilityRole="tab"
      accessibilityLabel={item.fullLabel}
      accessibilityState={{ selected: isSelected }}>
      <View
        className="mr-2 shrink-0 flex-row items-center justify-center rounded-2xl px-4 py-2"
        style={{ backgroundColor: isSelected ? surfaceSecondary : 'transparent' }}>
        <Text
          className="text-center"
          size={15}
          bold
          color={isSelected ? foreground : withAlpha(foreground, 0.4)}>
          {showYear ? item.fullLabel : item.label}
        </Text>
      </View>
    </Pressable>
  );
});

interface MonthSelectorProps {
  months: MonthItem[];
  selectedMonth: string | null;
  onMonthChange: (monthKey: string) => void;
}

export function MonthSelector({ months, selectedMonth, onMonthChange }: MonthSelectorProps) {
  const reducedMotion = useReducedMotion();
  const scrollViewRef = useRef<ScrollView>(null);
  const itemPositions = useRef<Map<string, number>>(new Map());

  const handleItemLayout = (monthKey: string, event: LayoutChangeEvent) => {
    const { x } = event.nativeEvent.layout;
    itemPositions.current.set(monthKey, x);
    if (monthKey !== selectedMonth) return;
    scrollViewRef.current?.scrollTo({ x: Math.max(0, x - 100), animated: false });
  };

  useEffect(() => {
    const x = selectedMonth ? itemPositions.current.get(selectedMonth) : undefined;
    if (x === undefined) return;
    scrollViewRef.current?.scrollTo({ x: Math.max(0, x - 100), animated: !reducedMotion });
  }, [selectedMonth, reducedMotion]);

  if (months.length === 0) return null;

  return (
    <Log name="MonthSelector">
      <View className="px-4 py-2">
        <ScrollHapticsBoundary>
          <ScrollView
            ref={scrollViewRef}
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerClassName="pr-4">
            <HStack align="center" accessibilityRole="tablist">
              {months.map((item) => (
                <View key={item.key} onLayout={(event) => handleItemLayout(item.key, event)}>
                  <MonthTab
                    item={item}
                    isSelected={selectedMonth === item.key}
                    onPress={onMonthChange}
                    // Decided per month: an older year arriving must not
                    // widen, and so move, the pills already there.
                    showYear={item.year !== months[0].year}
                  />
                </View>
              ))}
            </HStack>
          </ScrollView>
        </ScrollHapticsBoundary>
      </View>
    </Log>
  );
}
