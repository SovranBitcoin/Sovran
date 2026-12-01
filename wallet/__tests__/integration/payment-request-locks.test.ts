import {
  createBlindSignature,
  PaymentRequest,
  pointFromHex,
} from "@cashu/cashu-ts";
import { expect, it, vi } from "vitest";
import { lockableMintsFromRequest } from "../../src/payment-request";
import { createDefaultOperations } from "../../src/operations/defaultOperations";
import {
  freshSec,
  reservedCount,
  seedCoco,
  SEEDED_MINT_URL,
} from "./helpers/seededCoco";

const receiver =
  "02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9";
// Generated with rc.14 PaymentRequest.builder().amount(8, "sat").lock({ mainKeys: [receiver] }).
const nostr = [
  "creqApWF0gaNhdGVub3N0cmFheEZucHJvZmlsZTFxcXMyaDJhdDR3NDZoMmF0NHc0NmgyYXQ0dzQ2aDJhdDR3NDZoMmF0NHc0NmgyYXQ0dzQ2aDJjdzg0M2tzYWeBgmFuYjE3YWEIYXVjc2F0ZW51dDEwo2FrZFAyUEthZHhCMDJmOTMwOGEwMTkyNThjMzEwNDkzNDRmODVmODlkNTIyOWI1MzFjODQ1ODM2Zjk5YjA4NjAxZjExM2JjZTAzNmY5YXSAZ251dHJvb3ShYWt4QjAyZjkzMDhhMDE5MjU4YzMxMDQ5MzQ0Zjg1Zjg5ZDUyMjliNTMxYzg0NTgzNmY5OWIwODYwMWYxMTNiY2UwMzZmOQ==",
  "CREQB1QGQQSQQQQQQQQQQQPQPSQQGQQUQZ7QGQQYQQYQPQ4W46H2AT4W46H2AT4W46H2AT4W46H2AT4W46H2AT4W46H2AT4W4SXQQ9Q9HQYVFHPQQYJQGQQYQQYQZZXQEXVWFNXQUXZVP38YER2WRRXVCNQDPEXV6RGE3CX4NRSWTYX5ERYWTZX5ENZCECXS6NSVEKVCUNJC3S8QMRQVTXXYCNXCNRV5CRXDNX8Y9SQFQPQQSS97FS3GQEYKXRZPYNGNU9LZW4Y2D4X8YYTQM0NXCGVQ03ZW7WQDHE8Z2THL",
];
const inband = [
  // The installed rc.4 payer's legacy-only lock remains payable.
  new PaymentRequest(
    undefined,
    "legacy",
    8,
    "sat",
    undefined,
    undefined,
    undefined,
    {
      kind: "P2PK",
      data: receiver,
      tags: [],
    },
  ).toEncodedRequest(),
  "creqApGFhCGF1Y3NhdGVudXQxMKNha2RQMlBLYWR4QjAyZjkzMDhhMDE5MjU4YzMxMDQ5MzQ0Zjg1Zjg5ZDUyMjliNTMxYzg0NTgzNmY5OWIwODYwMWYxMTNiY2UwMzZmOWF0gGdudXRyb290oWFreEIwMmY5MzA4YTAxOTI1OGMzMTA0OTM0NGY4NWY4OWQ1MjI5YjUzMWM4NDU4MzZmOTliMDg2MDFmMTEzYmNlMDM2Zjk=",
  "CREQB1QGQQSQQQQQQQQQQQPQPSQQGQPQQYJQGQQYQQYQZZXQEXVWFNXQUXZVP38YER2WRRXVCNQDPEXV6RGE3CX4NRSWTYX5ERYWTZX5ENZCECXS6NSVEKVCUNJC3S8QMRQVTXXYCNXCNRV5CRXDNX8Y9SQFQPQQSS97FS3GQEYKXRZPYNGNU9LZW4Y2D4X8YYTQM0NXCGVQ03ZW7WQDHEMV2U7N",
];
const postWithMethod = [
  "creqApmF0gaJhdGRwb3N0YWF4GWh0dHBzOi8vcmVjZWl2ZXIudGVzdC9wYXlhYQhhdWNzYXRic22BoWJtbmZib2x0MTFlbnV0MTCjYWtkUDJQS2FkeEIwMmY5MzA4YTAxOTI1OGMzMTA0OTM0NGY4NWY4OWQ1MjI5YjUzMWM4NDU4MzZmOTliMDg2MDFmMTEzYmNlMDM2ZjlhdIBnbnV0cm9vdKFha3hCMDJmOTMwOGEwMTkyNThjMzEwNDkzNDRmODVmODlkNTIyOWI1MzFjODQ1ODM2Zjk5YjA4NjAxZjExM2JjZTAzNmY5",
  "CREQB1QGQQSQQQQQQQQQQQPQPSQQGQQUQZQQGQQYQSYQQEDP68GURN8GHJ7UN9VDJKJAN9WGH8GETNWSHHQCTEPQQYJQGQQYQQYQZZXQEXVWFNXQUXZVP38YER2WRRXVCNQDPEXV6RGE3CX4NRSWTYX5ERYWTZX5ENZCECXS6NSVEKVCUNJC3S8QMRQVTXXYCNXCNRV5CRXDNX8Y9QQZGPQQRXYMMVWSCNZZCQYSQSQGGZLYCG5QVJTRP3QJF5F7ZL382J9X6NRJZ9SDHENVYXQ8C3808QXMUS09UK7L",
];

it.each([...nostr, ...postWithMethod, ...inband])(
  "delivers locked pre-v3 proofs over the requested transport (%#)",
  async (paymentRequest) => {
    const { manager, keysetIds } = await seedCoco({
      mintUpdatedAtSec: freshSec(),
      nut11: true,
      meltBolt11: true,
      keysets: {
        bls: { unit: "sat", versionByte: 2 },
        legacy: {
          unit: "sat",
          versionByte: postWithMethod.includes(paymentRequest) ? 0 : 1,
        },
      },
      proofs: [{ amount: 8, keyset: "legacy" }],
    });
    const sendNostrDM = vi.fn(async (_dm: { message: string }) => {});
    const ops = createDefaultOperations({
      getManager: () => manager,
      sendNostrDM,
    });
    const pay = {
      mintUrl: SEEDED_MINT_URL,
      amount: 8,
      unit: "sat",
      paymentRequest,
    };
    const payloads: string[] = [];
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url, init) => {
        if (String(url) === "https://receiver.test/pay") {
          payloads.push(String(init?.body));
          return Response.json({});
        }
        expect(String(url)).toBe(SEEDED_MINT_URL + "/v1/swap");
        const { outputs } = JSON.parse(String(init?.body)) as {
          outputs: { id: string; B_: string; amount: number }[];
        };
        const signatures = outputs.map(({ id, B_, amount }) => {
          expect(id).toBe(keysetIds.legacy);
          // The second fixture keyset offsets the denomination's public key by one.
          const key = new Uint8Array(32);
          key[31] = ((Math.log2(amount) + 1) % 4) + 1;
          return {
            id,
            amount,
            C_: createBlindSignature(pointFromHex(B_), key, id).C_.toHex(true),
          };
        });
        return Response.json({ signatures });
      });
    try {
      await expect(ops.executeNfcSend!(pay)).rejects.toThrow(/locked/i);
      expect(await reservedCount(manager)).toBe(0);
      const result = await ops.executePaymentRequest!(pay);
      if (inband.includes(paymentRequest)) {
        expect(result).toMatchObject({ handOver: true });
        payloads.push(JSON.stringify(JSON.parse(result.historyEntry).token));
      }
      expect(fetch).toHaveBeenCalledTimes(
        postWithMethod.includes(paymentRequest) ? 2 : 1,
      );
      expect(sendNostrDM).toHaveBeenCalledTimes(
        nostr.includes(paymentRequest) ? 1 : 0,
      );
      payloads.push(...sendNostrDM.mock.calls.map(([dm]) => dm.message));
      expect(payloads).toHaveLength(1);
      const { proofs } = JSON.parse(payloads[0]!);
      expect(proofs).toHaveLength(1);
      expect(proofs[0].id).toBe(keysetIds.legacy);
      expect(JSON.parse(proofs[0].secret)).toEqual([
        "P2PK",
        expect.objectContaining({ data: receiver }),
      ]);
    } finally {
      await manager.dispose();
      fetch.mockRestore();
    }
  },
);

it.each(postWithMethod)(
  "enforces supported methods on a dual-encoded POST before reservation (%#)",
  async (paymentRequest) => {
    const { manager } = await seedCoco({
      mintUpdatedAtSec: freshSec(),
      nut11: true,
      keysets: { legacy: { unit: "sat" } },
      proofs: [{ amount: 8 }],
    });
    try {
      const ops = createDefaultOperations({ getManager: () => manager });
      const pay = {
        mintUrl: SEEDED_MINT_URL,
        amount: 8,
        unit: "sat",
        paymentRequest,
      };
      await expect(ops.executePaymentRequest!(pay)).rejects.toThrow(/bolt11/);
      expect(await reservedCount(manager)).toBe(0);
    } finally {
      await manager.dispose();
    }
  },
);

it("refuses the P2PK alternative when only v3 outputs are available", async () => {
  const { manager } = await seedCoco({
    mintUpdatedAtSec: freshSec(),
    nut11: true,
    keysets: {
      bls: { unit: "sat", versionByte: 2 },
      otherUnit: { unit: "usd" },
    },
    proofs: [{ amount: 8, keyset: "bls" }],
  });
  try {
    const ops = createDefaultOperations({ getManager: () => manager });
    const pay = {
      mintUrl: SEEDED_MINT_URL,
      amount: 8,
      unit: "sat",
      paymentRequest: nostr[0]!,
    };
    const prepare = vi.spyOn(manager.ops.send, "prepare");
    expect(await ops.paymentRequestPayabilityFrom!(pay)).toMatchObject({
      payable: false,
    });
    await expect(ops.executePaymentRequest!(pay)).rejects.toThrow(/pre-v3/);
    expect(prepare).not.toHaveBeenCalled();
    expect(await reservedCount(manager)).toBe(0);
  } finally {
    await manager.dispose();
  }
});

// Generated with rc.14. Nearby can use an amountless permanent lock. Its
// capability projection cannot enforce a payment method or a signature quorum.
it("accepts only the dual lock that Nearby can reproduce", () => {
  const simple =
    "creqApGF1Y3NhdGFtgXFodHRwczovL21pbnQudGVzdGVudXQxMKNha2RQMlBLYWR4QjAyZjkzMDhhMDE5MjU4YzMxMDQ5MzQ0Zjg1Zjg5ZDUyMjliNTMxYzg0NTgzNmY5OWIwODYwMWYxMTNiY2UwMzZmOWF0gGdudXRyb290oWFreEIwMmY5MzA4YTAxOTI1OGMzMTA0OTM0NGY4NWY4OWQ1MjI5YjUzMWM4NDU4MzZmOTliMDg2MDFmMTEzYmNlMDM2Zjk=";
  const withMethod =
    "CREQB1QVQQZQQ9QQGKSAR5WPEN5TE0D45KUAPWW3JHXAQGQPYSZQQPQQPQQS3SXFNRJVES8PSNQVFEXG6NSCENXYCRGWFNXS6XVWP4VCURJEP4XGERJC34XVCKXWP5X5URXDNX8YUKYVPCXCCRZE33XYEKYCM9XQENVE3EPGQQJQGQQE3X7MR5XYCSKQPYQYQZZQHEXZ9QRYJCCVGYJDZ0SHUF653FK5CUS3VRD7VMPPSP7YFMECPKLYR03LKL";
  expect(lockableMintsFromRequest(simple, receiver.slice(2))).toEqual([
    SEEDED_MINT_URL,
  ]);
  expect(lockableMintsFromRequest(withMethod, receiver.slice(2))).toBeNull();
});

it("refuses a dual multisig request on Nostr before preparing a send", async () => {
  const paymentRequest =
    "CREQB1QGQQSQQQQQQQQQQQPQPSQQGQQUQZ7QGQQYQQYQPQ4W46H2AT4W46H2AT4W46H2AT4W46H2AT4W46H2AT4W46H2AT4W4SXQQ9Q9HQYVFHPQQ2XQGQQYQQYQZZXQEXVWFNXQUXZVP38YER2WRRXVCNQDPEXV6RGE3CX4NRSWTYX5ERYWTZX5ENZCECXS6NSVEKVCUNJC3S8QMRQVTXXYCNXCNRV5CRXDNX8YPSQJC8WP6KY6M909E5YVPJXUUKYEFKXCMK2E3EV33KYCNPVV6N2CFSXCERJDTRV5URWVRZXQMNQV3EVFNXXERZXFJXXEFJ8PJRJDFEVCERSVF4VGCNVE3CXYMNJWQRQQYSVMJLWD5KWUCPXG9SQUSPQQSSY5YJND6VRGZF2JMCKJMQXH5H5HS83FDQ728VJM2500LWNT8GQWKQQGQYKQQPQGQQZQSYQPPQ97FS3GQEYKXRZPYNGNU9LZW4Y2D4X8YYTQM0NXCGVQ03ZW7WQDHEQFUMUEN7L8WTHTZ45P3FTN58PVRS9XLUMVKUU2XET8EGZKCKLQTES77Y4ZU";
  const { manager } = await seedCoco({
    mintUpdatedAtSec: freshSec(),
    nut11: true,
    keysets: { legacy: { unit: "sat" } },
    proofs: [{ amount: 8 }],
  });
  try {
    const sendNostrDM = vi.fn();
    const ops = createDefaultOperations({
      getManager: () => manager,
      sendNostrDM,
    });
    const prepare = vi.spyOn(manager.ops.send, "prepare");
    await expect(
      ops.executePaymentRequest!({
        paymentRequest,
        mintUrl: SEEDED_MINT_URL,
        amount: 8,
        unit: "sat",
      }),
    ).rejects.toThrow(/unsupported spending conditions/);
    expect(prepare).not.toHaveBeenCalled();
    expect(sendNostrDM).not.toHaveBeenCalled();
  } finally {
    await manager.dispose();
  }
});
