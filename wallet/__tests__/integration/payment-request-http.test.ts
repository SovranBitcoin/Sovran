import { createServer } from "node:http";

import {
  Amount,
  PaymentRequest,
  PaymentRequestTransportType,
} from "@cashu/cashu-ts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createDefaultOperations } from "../../src/operations/defaultOperations";
import { createTestMachine } from "../_harness";
import {
  freshSec,
  readyBalance,
  SEEDED_MINT_URL,
  seedCoco,
} from "./helpers/seededCoco";

const TARGET = "https://receiver.test/pay";
const UNIT = "usd";

afterEach(() => {
  vi.unstubAllGlobals();
});

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("HTTP payment request confirmation", () => {
  it.each([
    { reply: "accepted", status: 204, allowedMint: SEEDED_MINT_URL },
    {
      reply: "accepted with exact requested mint spelling",
      status: 202,
      allowedMint: `${SEEDED_MINT_URL}/`,
    },
    {
      reply: "accepted with preferred mint spelling",
      status: 200,
      allowedMint: `${SEEDED_MINT_URL}/`,
      preferred: true,
    },
    {
      reply: "accepted outside the preferred mint list",
      status: 201,
      allowedMint: "https://other-mint.test/",
      preferred: true,
    },
    { reply: "rejected", status: 422, allowedMint: SEEDED_MINT_URL },
    {
      reply: "rejected anonymous request does not block a separate anonymous bill",
      status: 422,
      allowedMint: SEEDED_MINT_URL,
      anonymous: true,
    },
    { reply: "receiver error", status: 500, allowedMint: SEEDED_MINT_URL },
    { reply: "redirected", status: 307, allowedMint: SEEDED_MINT_URL },
    {
      reply: "response dropped after receiving proofs",
      status: null,
      allowedMint: SEEDED_MINT_URL,
    },
    {
      reply: "receiver times out after receiving proofs",
      status: null,
      allowedMint: SEEDED_MINT_URL,
      timeout: true,
    },
    {
      reply: "single-use request with a lost response is spent before the rescan",
      status: null,
      allowedMint: SEEDED_MINT_URL,
      singleUse: true,
    },
  ])("$reply", async ({ status, allowedMint, preferred, anonymous, singleUse, timeout }) => {
    const posts: {
      path?: string;
      method?: string;
      contentType?: string;
      body: string;
    }[] = [];
    let replyStatus = status;
    const firstPost = latch();
    const concurrentReply = latch();
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      posts.push({
        path: request.url,
        method: request.method,
        contentType: request.headers["content-type"],
        body: Buffer.concat(chunks).toString(),
      });
      if (posts.length === 1) {
        firstPost.resolve();
        if (timeout) return;
        if (status === 202) await concurrentReply.promise;
      }
      if (request.url !== "/pay") response.writeHead(200).end();
      else if (replyStatus === null) request.socket.destroy();
      else if (replyStatus === 307)
        response.writeHead(replyStatus, { Location: "/other" }).end();
      else response.writeHead(replyStatus).end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Expected loopback server");
    const fetch = globalThis.fetch;
    let checkSpentProofs = false;
    const fetchSpy = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (input === TARGET)
          return fetch(`http://127.0.0.1:${address.port}/pay`, init);
        if (checkSpentProofs && input === `${SEEDED_MINT_URL}/v1/checkstate`) {
          const { Ys } = JSON.parse(String(init?.body)) as { Ys: string[] };
          return Response.json({
            states: Ys.map((Y) => ({ Y, state: "SPENT", witness: null })),
          });
        }
        throw new Error("Blocked test request outside the receiver");
      },
    );
    vi.stubGlobal("fetch", fetchSpy);

    const seed = () => seedCoco({
      mintUpdatedAtSec: freshSec(),
      keysets: { usd: { unit: UNIT } },
      // A second note makes it possible to send again if the UI incorrectly offers Pay.
      proofs: [{ amount: 4 }, { amount: 4 }],
    });
    const { manager, secrets, keysetIds } = await seed();
    try {
      const creq = new PaymentRequest(
        [{ type: PaymentRequestTransportType.POST, target: TARGET }],
        anonymous ? undefined : "order-42",
        Amount.from(4),
        UNIT,
        [allowedMint],
        undefined,
        singleUse,
      );
      if (preferred) creq.mintsPreferred = true;
      // New machines and adapters model separately opened previews.
      const newPreview = (activeManager = manager) => createTestMachine({
        unit: UNIT,
        wallet: {
          trustedMintUrls: [SEEDED_MINT_URL],
          preferredMintUrl: SEEDED_MINT_URL,
          mintBalances: { [SEEDED_MINT_URL]: 8 },
          unitBalances: { [UNIT]: { [SEEDED_MINT_URL]: 8 } },
        },
        operations: createDefaultOperations({ getManager: () => activeManager }),
      });

      const tm = newPreview();
      const encoded = creq.toEncodedRequest();
      const rescan = async (request = encoded, activeManager = manager) => {
        const preview = newPreview(activeManager);
        await preview.machine.execute(request, { reset: true });
        expect(preview.machine.getStep()).toBe("navigateToPaymentRequest");
        return preview.machine.confirmPaymentRequest();
      };
      await tm.machine.execute(encoded, { reset: true });
      expect(tm.machine.getStep(), JSON.stringify(tm.handlerCalls)).toBe(
        "navigateToPaymentRequest",
      );
      if (timeout) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const confirmation = tm.machine.confirmPaymentRequest();
      if (timeout) {
        try {
          await firstPost.promise;
          await vi.advanceTimersByTimeAsync(15_000);
        } finally {
          vi.useRealTimers();
        }
      }
      if (status === 202) {
        await firstPost.promise;
        try {
          expect(await rescan()).toEqual({ kind: "failed" });
          expect(posts).toHaveLength(1);
          expect(await readyBalance(manager, UNIT)).toBe(4);
        } finally {
          concurrentReply.resolve();
        }
      }
      const outcome = await confirmation;
      const accepted = status !== null && status >= 200 && status < 300;
      expect(outcome.kind).toBe(accepted ? "delivered" : "undelivered");
      expect(await tm.machine.confirmPaymentRequest()).toEqual({
        kind: "ignored",
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(posts).toHaveLength(1);
      expect(posts[0]).toMatchObject({
        path: "/pay",
        method: "POST",
        contentType: "application/json",
      });
      const payload = JSON.parse(posts[0]!.body);
      expect(payload).toEqual({
        ...(anonymous ? {} : { id: "order-42" }),
        mint: allowedMint.startsWith(SEEDED_MINT_URL)
          ? allowedMint
          : SEEDED_MINT_URL,
        unit: UNIT,
        proofs: [
          {
            id: keysetIds.usd,
            amount: 4,
            secret: expect.stringMatching(
              new RegExp(`^(${secrets.join("|")})$`),
            ),
            C: expect.any(String),
          },
        ],
      });
      expect(await readyBalance(manager, UNIT)).toBe(4);
      const inFlight = await manager.ops.send.listInFlight();
      expect(inFlight).toHaveLength(1);
      expect(inFlight[0]?.state).toBe("pending");
      if (accepted) {
        expect(
          tm.notificationCalls.find(({ key }) => key === "onPaymentConfirmed"),
        ).toBeDefined();
      } else {
        expect(outcome).toEqual({
          kind: "undelivered",
          operationId: inFlight[0]?.id,
        });
        expect(
          tm.notificationCalls.find(({ key }) => key === "onPaymentConfirmed"),
        ).toBeUndefined();
        expect(
          tm.notificationCalls.find(({ key }) => key === "onPaymentFailed")
            ?.data,
        ).toMatchObject({ outcomeUnknown: true, operationId: inFlight[0]?.id });
      }
      if (!anonymous && (status === 422 || status === null)) {
        // Changing the encoding does not change which bill the POST pays.
        const differentlyEncoded = encoded.replace(/^creqA/, "CREQa");
        expect(await rescan(differentlyEncoded)).toEqual({ kind: "failed" });
        expect(posts).toHaveLength(1);
        expect(await readyBalance(manager, UNIT)).toBe(4);
        expect(await manager.ops.send.listInFlight()).toEqual(inFlight);
      }
      if (status === null) {
        // The receiver spent the proofs before the response was lost.
        checkSpentProofs = true;
        expect(await manager.ops.send.refresh(inFlight[0]!.id)).toMatchObject({
          state: "finalized",
        });
        expect(await tm.machine.confirmPaymentRequest()).toEqual({
          kind: "ignored",
        });
        expect(posts).toHaveLength(1);
        expect(await readyBalance(manager, UNIT)).toBe(4);
      }
      if (singleUse) {
        expect(await rescan()).toEqual({ kind: "failed" });
        expect(posts).toHaveLength(1);
        expect(await readyBalance(manager, UNIT)).toBe(4);
      } else if (status === 204 || status === null || anonymous) {
        replyStatus = 204;
        expect(await rescan()).toEqual({ kind: "delivered" });
        expect(posts).toHaveLength(2);
        expect(await readyBalance(manager, UNIT)).toBe(0);
      } else if (status === 422) {
        // A different manager has its own custody and unresolved sends.
        const { manager: other } = await seed();
        try {
          replyStatus = 204;
          expect(await rescan(encoded, other)).toEqual({ kind: "delivered" });
          expect(await readyBalance(other, UNIT)).toBe(4);
          expect(await readyBalance(manager, UNIT)).toBe(4);
          expect(await manager.ops.send.listInFlight()).toEqual(inFlight);
        } finally {
          await other.dispose();
        }
      }
    } finally {
      await manager.dispose();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
