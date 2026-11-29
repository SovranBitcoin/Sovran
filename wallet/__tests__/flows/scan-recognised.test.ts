/**
 * `scan(data, { onRecognised })` tells the scanner when the machine accepts
 * the payload: once for a supported input, never for unsupported text, and
 * once on the first part of a multi-part UR (not again when it assembles).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPaymentMachine } from "../../src/machine/createMachine";
import { defaultDetectors } from "../../src/detectors";
import { setLogger } from "../../src/logger";
import type { StepHandlerMap, URDecoderLike } from "../../src/machine/types";
import { createMockOperations, resetTxCounter } from "../_harness/mockOperations";
import { INPUTS, WALLETS } from "../_harness/fixtures";

beforeEach(() => {
  const quiet = () => {};
  setLogger({ debug: quiet, info: quiet, warn: quiet, error: quiet });
  resetTxCounter();
});
afterEach(() => setLogger(null));

/** A UR decoder that completes on its `parts`-th part with `payload`. */
function fakeUrDecoder(parts: number, payload: string): () => URDecoderLike {
  return () => {
    let received = 0;
    return {
      receivePart: () => {
        received += 1;
      },
      getProgress: () => Math.min(1, received / parts),
      isComplete: () => received >= parts,
      isSuccess: () => received >= parts,
      resultUR: () => ({ decodeCBOR: () => new TextEncoder().encode(payload) }),
    };
  };
}

function build(createURDecoder?: () => URDecoderLike) {
  const handlers = new Proxy({} as StepHandlerMap, { get: () => () => undefined });
  const notifications = new Proxy({}, { get: () => () => undefined });
  return createPaymentMachine({
    handlers,
    detectors: defaultDetectors,
    getContext: () => WALLETS.default,
    getUnit: () => "sat",
    operations: createMockOperations({}, []),
    notifications,
    scanSources: {},
    ...(createURDecoder ? { createURDecoder } : {}),
  });
}

describe("scan recognition", () => {
  it("recognises a supported payload once", async () => {
    const onRecognised = vi.fn();
    await build().scan!(INPUTS.lightningAddress, { source: "qr", onRecognised });
    expect(onRecognised).toHaveBeenCalledTimes(1);
  });

  it("does not recognise unsupported text", async () => {
    const onRecognised = vi.fn();
    await build().scan!(INPUTS.randomString, { source: "qr", onRecognised });
    expect(onRecognised).not.toHaveBeenCalled();
  });

  it("recognises a multi-part UR on its first part only", async () => {
    const onRecognised = vi.fn();
    const machine = build(fakeUrDecoder(3, INPUTS.lightningAddress));
    for (const part of ["ur:bytes/1-3/a", "ur:bytes/2-3/b", "ur:bytes/3-3/c"]) {
      await machine.scan!(part, { source: "qr", onRecognised });
    }
    expect(onRecognised).toHaveBeenCalledTimes(1);
    // The next code after it completes is a fresh scan.
    await machine.scan!("ur:bytes/1-3/a", { source: "qr", onRecognised });
    expect(onRecognised).toHaveBeenCalledTimes(2);
  });
});
