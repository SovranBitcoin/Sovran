import { useMemo, type ReactElement } from 'react';

import { View } from '@/shared/ui/primitives/View/View';
import { SHOW_LOGS } from '@/shared/lib/loggerCore';

interface E2EAccessibilityProbeProps {
  testID: string;
  accessibilityLabel: string;
  value?: string;
}

/**
 * A 1×1 accessibility node carrying a screen's state, in development builds only.
 * FOLLOWUP(F307): its mounts in the transaction and keyring screens are all that is left.
 */
export function E2EAccessibilityProbe({
  testID,
  accessibilityLabel,
  value,
}: E2EAccessibilityProbeProps): ReactElement | null {
  const accessibilityValue = useMemo(
    () => (value === undefined ? undefined : { text: value }),
    [value]
  );
  if (!SHOW_LOGS) return null;

  return (
    <View
      testID={testID}
      accessible
      accessibilityRole="text"
      accessibilityLabel={accessibilityLabel}
      accessibilityValue={accessibilityValue}
      importantForAccessibility="yes"
      collapsable={false}
      pointerEvents="none"
      className="absolute left-0 top-0 h-px w-px"
    />
  );
}
