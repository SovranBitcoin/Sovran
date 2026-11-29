import React, { useCallback } from 'react';
import { View, type LayoutChangeEvent } from 'react-native';

import {
  useVisualLayoutLogger,
  visualLayoutScopePart,
  type VisualLayoutConfig,
} from '@/shared/lib/contentShiftLog';
import { cn } from '@/shared/lib/classNames';

type SkeletonVisualProps = {
  visualScope?: string;
  visualKey?: string;
  visualSurface?: string;
  visualComponent?: string;
  visualPhase?: string;
  visualExtra?: VisualLayoutConfig['extra'];
  visualDisabled?: boolean;
};

type SkeletonProps = React.ComponentPropsWithoutRef<typeof View> &
  SkeletonVisualProps & {
    /** No pulse: for a frame held still (the design-system scrubber), where a
     *  pulsing bar would misstate the frame being inspected. */
    static?: boolean;
  };

const Skeleton = React.forwardRef<View, SkeletonProps>(function Skeleton(
  {
    className,
    onLayout,
    visualScope = 'loading.skeleton',
    visualKey,
    visualSurface = 'shared',
    visualComponent = 'Skeleton',
    visualPhase = 'loading',
    visualExtra,
    visualDisabled,
    static: isStatic = false,
    ...props
  },
  forwardedRef
) {
  const layout = useVisualLayoutLogger({
    enabled: visualDisabled !== true,
    scope: visualScope,
    surface: visualSurface,
    component: visualComponent,
    itemKey: visualKey ? visualLayoutScopePart(visualKey) : undefined,
    itemType: 'skeleton',
    phase: visualPhase,
    extra: visualExtra,
  });

  const setRef = useCallback(
    (node: View | null) => {
      layout.ref?.(node);
      if (typeof forwardedRef === 'function') {
        forwardedRef(node);
      } else if (forwardedRef) {
        forwardedRef.current = node;
      }
    },
    [forwardedRef, layout]
  );
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      onLayout?.(event);
      layout.onLayout?.(event);
    },
    [layout, onLayout]
  );

  return (
    <View
      {...props}
      ref={setRef}
      collapsable={false}
      className={cn('bg-skeleton rounded-md', !isStatic && 'animate-pulse', className)}
      onLayout={handleLayout}
    />
  );
});

export { Skeleton };
