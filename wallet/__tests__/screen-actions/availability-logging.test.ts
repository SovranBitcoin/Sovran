/**
 * The amount screen re-derives its actions on every keystroke. Its three
 * decision logs carry payloads built mint by mint, so they are built only
 * when the logger records the level.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { setLogger } from "../../src/logger";
import { getAvailableActions } from "../../src/screen-actions/availability";

const entry = {
  destination: "mintQuote",
  effectiveAmount: { value: 100, unit: "sat" },
  unit: "sat",
  methodContext: {
    trustedMintUrls: ["https://mint.example"],
    mintBalances: { "https://mint.example": 1000 },
  },
};

function recordingLogger(isLevelEnabled?: (level: string) => boolean) {
  const info = vi.fn();
  setLogger({
    debug() {},
    info,
    warn() {},
    error() {},
    ...(isLevelEnabled ? { isLevelEnabled } : {}),
  });
  return info;
}

afterEach(() => setLogger(null));

describe("amountEntry availability logging", () => {
  it("logs the three method decisions, with the mint breakdown, when info is recorded", () => {
    const info = recordingLogger(() => true);

    getAvailableActions("amountEntry", entry);

    expect(info.mock.calls.map(([event]) => event)).toEqual([
      "screenActions.availability.amountEntry.method.ecash",
      "screenActions.availability.amountEntry.method.lightning",
      "screenActions.availability.amountEntry.method.onchain",
    ]);
    const [, lightning] = info.mock.calls[1];
    expect(lightning.mints).toEqual({
      "https://mint.example": expect.stringContaining("balance 1000"),
    });
  });

  it("builds no log payload when the logger drops info", () => {
    const info = recordingLogger(() => false);

    const actions = getAvailableActions("amountEntry", entry);

    expect(info).not.toHaveBeenCalled();
    expect(actions.next.available).toBe(true);
  });
});
