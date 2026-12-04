// Lint fixture for eslintSharedValueAccessRule.test.ts: flagged.tsx autofixes to passes.tsx.
import {
  makeMutable,
  useDerivedValue,
  useSharedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';

const carouselX = makeMutable(0);

export function useFixture(scrollY: SharedValue<number> | undefined, event: { value: number }) {
  const bolt = useSharedValue(0);
  const energy = useSharedValue(1);
  const scaled = useDerivedValue(() => bolt.value * energy.value);
  const field = { value: 'a' };
  const onPress = () => {
    bolt.value = withTiming(1);
    carouselX.value = event.value;
    field.value = 'b';
  };
  return [scaled.value, scrollY?.value, field.value, onPress];
}
