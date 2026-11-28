import { useCallback, useState } from 'react';

import { useVisualActivityEffect } from '@/shared/hooks/useVisualActivityEffect';

/**
 * Refresh at a time boundary and on foreground, without polling offscreen.
 *
 * `scope` names what the clock is timing. When it changes (one screen handed
 * another payment) the reading is taken again in the same render, so the new
 * payment is never judged by the time the previous one last looked.
 */
export function useBoundaryClock(boundaryMs: number | null | undefined, scope?: string): number {
  const [clock, setClock] = useState(() => ({ scope, now: Date.now() }));
  let now = clock.now;
  if (clock.scope !== scope) {
    now = Date.now();
    setClock({ scope, now });
  }
  const watch = useCallback(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      const current = Date.now();
      setClock({ scope, now: current });
      if (boundaryMs != null && boundaryMs >= current) {
        timer = setTimeout(refresh, Math.min(boundaryMs - current + 1, 0x7fffffff));
      }
    };
    refresh();
    return () => clearTimeout(timer);
  }, [boundaryMs, scope]);
  useVisualActivityEffect(watch);
  return now;
}
