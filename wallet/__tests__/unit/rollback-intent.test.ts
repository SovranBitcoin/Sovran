/**
 * The record of a rollback this session is asking Coco for on purpose. Whoever
 * tells the person about a rollback reads it to tell a cancel from a failure.
 */
import { describe, expect, it } from "vitest";

import {
  takeRollbackIntent,
  withRollbackIntent,
} from "../../src/operations/rollbackIntent";

describe("rollback intent", () => {
  it("knows nothing about an operation nobody is rolling back on purpose", () => {
    expect(takeRollbackIntent("never-recorded")).toBeUndefined();
  });

  it("answers who asked while Coco's call runs, by the operation id handed to Coco, and hands its result back", async () => {
    const seen: unknown[] = [];
    const result = await withRollbackIntent("op-user", "user", async () => {
      // Coco publishes the rollback's event in here.
      seen.push(takeRollbackIntent("op-us"), takeRollbackIntent("op-user"));
      return "rolled back";
    });
    expect(seen).toEqual([undefined, "user"]);
    expect(result).toBe("rolled back");
  });

  it("is used up by the first event that asks: a second event of that operation is not excused", async () => {
    await withRollbackIntent("op-once", "internal", async () => {
      expect(takeRollbackIntent("op-once")).toBe("internal");
      expect(takeRollbackIntent("op-once")).toBeUndefined();
    });
  });

  it("is gone once the call has returned, though no event used it: a later failure is not excused", async () => {
    await withRollbackIntent("op-quiet", "user", async () => undefined);
    expect(takeRollbackIntent("op-quiet")).toBeUndefined();
  });

  it("is gone when Coco refused or the call threw, and the error is the caller's to handle", async () => {
    await expect(
      withRollbackIntent("op-refused", "user", async () => {
        throw new Error("Cannot cancel operation in state 'executing'");
      }),
    ).rejects.toThrow("Cannot cancel");
    expect(takeRollbackIntent("op-refused")).toBeUndefined();
  });

  it("keeps the record of a rollback still running when a second call for that operation is refused", async () => {
    // The app is taking a send back when the person presses Cancel on it.
    // Coco refuses the second call at once (its operation lock is held), and
    // the first call's event, published later, must still find its record.
    let finishFirst!: () => void;
    const first = withRollbackIntent(
      "op-overlap",
      "internal",
      () => new Promise<void>((resolve) => (finishFirst = resolve)),
    );
    await expect(
      withRollbackIntent("op-overlap", "user", async () => {
        throw new Error("Operation op-overlap is already in progress");
      }),
    ).rejects.toThrow("already in progress");

    expect(takeRollbackIntent("op-overlap")).toBe("internal");
    finishFirst();
    await first;
    expect(takeRollbackIntent("op-overlap")).toBeUndefined();
  });

  it("answers with the call still running when the earlier one has ended", async () => {
    let finishSecond!: () => void;
    const first = withRollbackIntent("op-handover", "internal", async () => undefined);
    const second = withRollbackIntent(
      "op-handover",
      "user",
      () => new Promise<void>((resolve) => (finishSecond = resolve)),
    );
    await first;
    expect(takeRollbackIntent("op-handover")).toBe("user");
    finishSecond();
    await second;
  });
});
