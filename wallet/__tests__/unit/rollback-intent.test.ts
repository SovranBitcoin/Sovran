/**
 * The session's record of rollbacks it asked Coco for on purpose. Whoever
 * tells the person about a rollback reads it to tell a cancel from a failure.
 */
import { describe, expect, it } from "vitest";

import {
  recordRollbackIntent,
  rollbackIntentOf,
} from "../../src/operations/rollbackIntent";

describe("rollback intent", () => {
  it("knows nothing about an operation that was not rolled back on purpose", () => {
    expect(rollbackIntentOf("never-recorded")).toBeUndefined();
  });

  it("answers who asked, by the operation id handed to Coco", () => {
    recordRollbackIntent("op-user", "user");
    recordRollbackIntent("op-sweep", "internal");
    expect(rollbackIntentOf("op-user")).toBe("user");
    expect(rollbackIntentOf("op-sweep")).toBe("internal");
    expect(rollbackIntentOf("op-us")).toBeUndefined();
  });

  it("is withdrawn when Coco refused, so a later rollback of that operation is not excused", () => {
    const withdraw = recordRollbackIntent("op-refused", "user");
    withdraw();
    expect(rollbackIntentOf("op-refused")).toBeUndefined();
  });

  it("does not let a stale withdrawal remove a newer record", () => {
    const withdrawFirst = recordRollbackIntent("op-twice", "internal");
    recordRollbackIntent("op-twice", "user");
    withdrawFirst();
    expect(rollbackIntentOf("op-twice")).toBe("user");
  });

  it("keeps the newest records only", () => {
    recordRollbackIntent("op-oldest", "user");
    for (let i = 0; i < 200; i += 1) recordRollbackIntent(`op-fill-${i}`, "user");
    expect(rollbackIntentOf("op-oldest")).toBeUndefined();
    expect(rollbackIntentOf("op-fill-199")).toBe("user");
  });
});
