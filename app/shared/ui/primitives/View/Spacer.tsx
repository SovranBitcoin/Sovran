import { View } from '@/shared/ui/primitives/View/View';

interface SpacerProps {
  /** Height of the spacer in pixels */
  size: number;
}

export const Spacer = ({ size }: SpacerProps) => {
  return (
    <View
      style={{
        height: size,
      }}
    />
  );
};
