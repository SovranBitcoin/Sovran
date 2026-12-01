import { afterEach, describe, expect, it, vi } from "vitest";

import { createAmountActionManager } from "../../src/amount-actions/createManager";

function manager() {
  return createAmountActionManager({
    getMintUrl: () => "https://mint.example",
    getProofAmounts: () => [1, 2, 4, 8, 16],
    getBtcPrice: () => 100_000,
    offlineOptimization: true,
    unit: "sat",
    fiatCurrency: "usd",
    fiatSymbol: "$",
  });
}

afterEach(() => vi.restoreAllMocks());

describe("amount manager secondary line", () => {
  it("shows the display-currency and sat equivalents", () => {
    const m = manager();
    m.setInput("21000");
    expect(m.inspect().secondaryDisplay).toBe("≈ $21.00");
    m.toggle();
    m.setInput("1234");
    expect(m.inspect().secondaryDisplay).toBe("≈ 1,234,000 sats");
    m.setInput("");
    expect(m.inspect().secondaryDisplay).toBe("≈ 0 sats");
  });

  it("builds no log payload while resolving a keypress", () => {
    const m = manager();
    const stringify = vi.spyOn(JSON, "stringify");
    m.setInput("21");
    m.inspect();
    m.toggle();
    m.setInput("5");
    m.inspect();
    expect(stringify).not.toHaveBeenCalled();
  });

  it("builds no number formatter while resolving a keypress", () => {
    const m = manager();
    const locale = vi.spyOn(Number.prototype, "toLocaleString");
    m.setInput("21000");
    m.inspect();
    m.toggle();
    m.setInput("5");
    m.inspect();
    expect(locale).not.toHaveBeenCalled();
  });
});
