import { useEffect, useRef, useSyncExternalStore } from "react";

import type { ExecutionState, PaymentMachine } from "../machine/types";

export function useExecutionState(machine: PaymentMachine): ExecutionState {
  const state = useSyncExternalStore(
    machine.subscribe,
    machine.inspect,
    machine.inspect,
  );
  const previousKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const key = `${state.step}:${state.isExecuting ? "executing" : "idle"}`;
    if (previousKeyRef.current === key) return;
    previousKeyRef.current = key;
  }, [state]);

  return state;
}
