/**
 * `ColadaProvider` scans each link its host hands it once. The host withholds
 * the link while the wallet has no keys and then hands the same one back,
 * which is not the person opening it again. Whether a link handed to a
 * provider mounted later is a new opening is the host's to say: it is the one
 * that hears the phone's link events (the app's `useLinkToScan`). The real
 * provider and machine run; `onBeforeScan`, called right before each scan,
 * counts them.
 */
import { createRequire } from "node:module";
import { act, createElement, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ColadaInstance } from "../../src/core/createColada";
import type { WalletContext } from "../../src/types";
import { ColadaProvider } from "../../src/react/ColadaProvider";
import { createInMemoryAnnotationStore } from "../../src/annotations";

interface TestRoot {
  update: (element: ReactElement) => void;
  unmount: () => void;
}
const { create }: { create: (element: ReactElement) => TestRoot } =
  createRequire(new URL("../../../app/package.json", import.meta.url))(
    "react-test-renderer",
  );

const WALLET = {
  trustedMintUrls: ["https://mint.example"],
  mintBalances: { "https://mint.example": 21 },
  proofAmounts: { "https://mint.example": [1, 4, 16] },
} as unknown as WalletContext;

const instance = {
  config: { manager: {}, getLocale: () => "en", getOffline: () => false },
  tracker: { getContext: () => WALLET },
  getWalletContext: () => WALLET,
  subscribeWalletContext: () => () => undefined,
  operations: {},
  dispose: () => undefined,
} as unknown as ColadaInstance;

const roots: TestRoot[] = [];
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

/** A provider as the app mounts it, and the links it went on to scan. */
function wallet() {
  const scanned: string[] = [];
  let current: string | null = null;
  const element = (url: string | null) =>
    createElement(ColadaProvider, {
      handlers: () => ({}),
      instance,
      annotationStore: createInMemoryAnnotationStore() as never,
      // The machine offers `scan` to a wallet that has somewhere to scan from.
      scanSources: {},
      deepLinks: {
        url,
        onBeforeScan: () => scanned.push(current!),
        onError: () => undefined,
      },
      children: null,
    });
  let root: TestRoot | undefined;
  return {
    scanned,
    /** The link the host reports now; null while the wallet has no keys. */
    async link(url: string | null) {
      current = url;
      await act(async () => {
        if (root) root.update(element(url));
        else roots.push((root = create(element(url))));
      });
    },
    async unmount() {
      const mounted = root!;
      root = undefined;
      roots.splice(roots.indexOf(mounted), 1);
      await act(async () => mounted.unmount());
    },
  };
}

describe("ColadaProvider scans a link it is handed once", () => {
  it("scans the link a provider mounted later is handed", async () => {
    // The person opened the link again after switching account. Scanned by
    // the first provider or not, it is theirs to open.
    const first = wallet();
    await first.link("cashu:remount-token");
    expect(first.scanned).toEqual(["cashu:remount-token"]);
    await first.unmount();

    const second = wallet();
    await second.link("cashu:remount-token");
    expect(second.scanned).toEqual(["cashu:remount-token"]);
  });

  it("does not scan the link again when it goes away and comes back", async () => {
    const w = wallet();
    await w.link("cashu:keys-token");
    await w.link(null);
    await w.link("cashu:keys-token");
    expect(w.scanned).toEqual(["cashu:keys-token"]);
  });

  it("scans a link opened again after another one", async () => {
    const w = wallet();
    await w.link("cashu:first-token");
    await w.link("cashu:second-token");
    await w.link("cashu:first-token");
    expect(w.scanned).toEqual([
      "cashu:first-token",
      "cashu:second-token",
      "cashu:first-token",
    ]);
  });
});
