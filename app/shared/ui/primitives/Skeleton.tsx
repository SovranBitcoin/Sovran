import React from 'react';
import { View } from 'react-native';

import { cn } from '@/shared/lib/classNames';

type SkeletonProps = React.ComponentPropsWithoutRef<typeof View> & {
  /** No pulse: for a frame held still (the design-system scrubber), where a
   *  pulsing bar would misstate the frame being inspected. */
  static?: boolean;
};

const Skeleton = React.forwardRef<View, SkeletonProps>(function Skeleton(
  { className, static: isStatic = false, ...props },
  forwardedRef
) {
  return (
    <View
      {...props}
      ref={forwardedRef}
      collapsable={false}
      className={cn('bg-skeleton rounded-md', !isStatic && 'animate-pulse', className)}
    />
  );
});

export { Skeleton };
