/**
 * `useExecutionState` mirrors the payment machine's state into React. It
 * schedules no effect of its own: the store subscription is all it needs.
 */
import { createRequire } from "node:module";
import { act, createElement, type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ExecutionState, PaymentMachine } from "../../src/machine/types";

const effectCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useEffect: (...args: Parameters<typeof actual.useEffect>) => {
      effectCalls.count += 1;
      return actual.useEffect(...args);
    },
  };
});
import { useExecutionState } from "../../src/react/useExecutionState";

interface TestRoot {
  unmount: () => void;
}
const { create }: { create: (element: ReactElement) => TestRoot } =
  createRequire(new URL("../../../app/package.json", import.meta.url))(
    "react-test-renderer",
  );

function fakeMachine(first: ExecutionState) {
  let state = first;
  const listeners = new Set<() => void>();
  return {
    machine: {
      inspect: () => state,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as PaymentMachine,
    move: (next: ExecutionState) => {
      state = next;
      listeners.forEach((listener) => listener());
    },
  };
}

const idle = { step: "idle", isExecuting: false } as unknown as ExecutionState;
const sending = {
  step: "sendComplete",
  isExecuting: true,
} as unknown as ExecutionState;

const roots: TestRoot[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
});

describe("useExecutionState", () => {
  it("returns the machine's state and follows it as it moves", async () => {
    const { machine, move } = fakeMachine(idle);
    let seen: ExecutionState | null = null;
    function Probe() {
      seen = useExecutionState(machine);
      return null;
    }
    await act(async () => {
      roots.push(create(createElement(Probe)));
    });
    expect(seen).toBe(idle);
    await act(async () => move(sending));
    expect(seen).toBe(sending);
  });

  it("schedules no effect of its own", async () => {
    const { machine, move } = fakeMachine(idle);
    function Probe() {
      useExecutionState(machine);
      return null;
    }
    effectCalls.count = 0;
    await act(async () => {
      roots.push(create(createElement(Probe)));
    });
    await act(async () => move(sending));
    expect(effectCalls.count).toBe(0);
  });
});
