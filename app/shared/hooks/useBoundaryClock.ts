import { useCallback, useState } from 'react';

import { useVisualActivityEffect } from '@/shared/hooks/useVisualActivityEffect';

/**
 * Refresh at a time boundary and on foreground, without polling offscreen.
 *
 * `scope` names what the clock is timing. When it changes (one screen handed
 * another payment), or the boundary itself changes (a quote's expiry arrived),
 * the reading is taken again in the same render: what just arrived is judged
 * by the time it arrived, never by when the clock last looked.
 */
export function useBoundaryClock(boundaryMs: number | null | undefined, scope?: string): number {
  const boundary = boundaryMs != null && Number.isFinite(boundaryMs) ? boundaryMs : null;
  const [clock, setClock] = useState(() => ({ scope, boundary, now: Date.now() }));
  let now = clock.now;
  if (clock.scope !== scope || clock.boundary !== boundary) {
    now = Date.now();
    setClock({ scope, boundary, now });
  }
  const watch = useCallback(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      const current = Date.now();
      setClock({ scope, boundary, now: current });
      if (boundary != null && boundary >= current) {
        timer = setTimeout(refresh, Math.min(boundary - current + 1, 0x7fffffff));
      }
    };
    refresh();
    return () => clearTimeout(timer);
  }, [boundary, scope]);
  useVisualActivityEffect(watch);
  return now;
}
