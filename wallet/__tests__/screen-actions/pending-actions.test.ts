import { describe, expect, it, vi } from "vitest";
import { createScreenActionSession } from "../../src/screen-actions/session";
import { createDefaultScreenActionHandlers } from "../../src/screen-actions/defaultHandlers";
import { cancellableSendsNow } from "../../src/history";
import type { SendRollbackResult } from "../../src/machine/types";

describe("screen action pending feedback", () => {
  it.each(["success", "failure"] as const)(
    "publishes cancel loading synchronously, deduplicates repeated taps, and settles %s",
    async (outcome) => {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const rollbackSend = vi.fn(
        () =>
          new Promise<SendRollbackResult>((yes, no) => {
            resolve = () => yes({ kind: "reclaimed" });
            reject = no;
          }),
      );
      const notify = vi.fn();
      const defaults = createDefaultScreenActionHandlers({
        getMachine: () => null,
        getOperations: () => ({ rollbackSend }),
        notify,
        navigation: {},
      });
      const session = createScreenActionSession({
        screenType: "sendToken",
        handlers: {},
        defaultHandlers: defaults.sendToken,
        entrySeed: {
          id: "send-1",
          type: "send",
          state: "pending",
          operationId: "op-1",
        },
      });
      const pending = session.execute("cancel");
      expect(session.inspect().actions.cancel.loading).toBe(true);
      void session.execute("cancel");
      expect(rollbackSend).toHaveBeenCalledTimes(1);
      expect(session.inspect().entry?.state).toBe("pending");
      expect(notify).not.toHaveBeenCalled();
      if (outcome === "success") resolve();
      else reject(new Error("mint unavailable"));
      await pending;
      expect(session.inspect().actions.cancel.loading).toBe(false);
      expect(notify.mock.calls[0]?.[0]).toBe(
        outcome === "success" ? "onSendCancelled" : "onSendCancelFailed",
      );
      // Financial state is always supplied by authoritative history updates.
      expect(session.inspect().entry?.state).toBe("pending");
      session.dispose();
    },
  );

  it("keeps different actions independent and permits a fresh retry after a rejected action", async () => {
    let reject!: (error: Error) => void;
    const cancel = vi.fn(
      () =>
        new Promise<void>((_, no) => {
          reject = no;
        }),
    );
    const checkStatus = vi.fn(async () => {});
    const session = createScreenActionSession({
      screenType: "sendToken",
      handlers: { cancel, checkStatus },
      entrySeed: {
        id: "send-1",
        type: "send",
        state: "pending",
        operationId: "op-1",
      },
    });
    const pending = session.execute("cancel");
    const rejected = expect(pending).rejects.toThrow("failed");
    await session.execute("checkStatus");
    expect(checkStatus).toHaveBeenCalledTimes(1);
    reject(new Error("failed"));
    await rejected;
    expect(session.inspect().actions.cancel.loading).toBe(false);
    cancel.mockResolvedValueOnce();
    await session.execute("cancel");
    expect(cancel).toHaveBeenCalledTimes(2);
    session.dispose();
  });

  // A send that reserved ecash and never made its token (it was stopped and
  // could not release the reservation) has nothing to copy or share, and its
  // Cancel is the one way to get the ecash back: the detail screen offers it,
  // as the history list's swipe does, and it runs the same take-back.
  it("offers Cancel on the detail screen of a prepared send that has no token", async () => {
    const rollbackSend = vi.fn(async (): Promise<SendRollbackResult> => ({ kind: "neverExecuted" }));
    const notify = vi.fn();
    const defaults = createDefaultScreenActionHandlers({
      getMachine: () => null,
      getOperations: () => ({ rollbackSend }),
      notify,
      navigation: {},
    });
    const open = (entrySeed: Record<string, unknown>) =>
      createScreenActionSession({
        screenType: "sendToken",
        handlers: {},
        defaultHandlers: defaults.sendToken,
        entrySeed,
      });

    const held = open({ id: "send-1", type: "send", state: "prepared", operationId: "op-1" });
    const { actions } = held.inspect();
    expect(actions.cancel.available).toBe(true);
    expect(actions.copy.available).toBe(false);
    expect(actions.share.available).toBe(false);
    await held.execute("cancel");
    expect(rollbackSend).toHaveBeenCalledWith("op-1");
    expect(notify.mock.calls[0]?.[0]).toBe("onSendCancelled");
    held.dispose();

    // Not for a token-less send in any other state, or one with no id to cancel.
    for (const entrySeed of [
      { id: "send-2", type: "send", state: "pending", operationId: "op-2" },
      { id: "send-3", type: "send", state: "prepared" },
    ]) {
      const other = open(entrySeed);
      expect(other.inspect().actions.cancel.available).toBe(false);
      other.dispose();
    }
  });

  // Cancelling a `prepared` send releases a local reservation: no mint is
  // asked, so it works offline (and offline is when sends strand there). A
  // send that executed is taken back by a swap at the mint, which needs the
  // network. The history list and the detail screen ask the same function.
  it("lets a prepared send be cancelled offline from its detail screen, and no other", async () => {
    const prepared = { id: "s1", type: "send", state: "prepared", operationId: "op-1" };
    const pending = { id: "s2", type: "send", state: "pending", operationId: "op-2", token: {} };
    expect(cancellableSendsNow([prepared, pending], true)).toEqual([prepared]);
    expect(cancellableSendsNow([prepared, pending], false)).toEqual([prepared, pending]);

    const rollbackSend = vi.fn(async (): Promise<SendRollbackResult> => ({ kind: "neverExecuted" }));
    const notify = vi.fn();
    const defaults = createDefaultScreenActionHandlers({
      getMachine: () => null,
      getOperations: () => ({ rollbackSend }),
      getOffline: () => true,
      notify,
      navigation: {},
    });
    for (const entrySeed of [prepared, pending]) {
      const session = createScreenActionSession({
        screenType: "sendToken",
        handlers: {},
        defaultHandlers: defaults.sendToken,
        entrySeed,
      });
      await session.execute("cancel");
      session.dispose();
    }
    expect(rollbackSend.mock.calls).toEqual([["op-1"]]);
    expect(notify.mock.calls.map(([key]) => key)).toEqual(["onSendCancelled", "onSendCancelFailed"]);
  });
});
