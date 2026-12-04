/**
 * A real Coco manager over test repositories, seeded with a trusted mint,
 * its keysets and ready proofs, written the way Coco's own repositories hold
 * them. Nothing here needs a mint: tests that must prove that stub `fetch`.
 */
import { Amount, deriveKeysetId } from "@cashu/cashu-ts";
import {
  initializeCoco,
  MemoryRepositories,
  type CoreProof,
  type Manager,
} from "@cashu/coco-core";
import type { Repositories } from "@cashu/coco-core/adapter";

export const SEEDED_MINT_URL = "https://mint.test";

const PUBKEYS = [
  "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
  "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
  "02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
  "03774ae7f858a9411e5ef4246b70c65aac5649980be5c17891bbec17895da008cb",
] as const;

export const BINARY_DENOMINATIONS = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512];

/** coco refreshes mint data older than this (MINT_REFRESH_TTL_S). */
const COCO_MINT_REFRESH_TTL_S = 5 * 60;

/** A stored-mint timestamp old enough that the online path refreshes. */
export const staleSec = () =>
  Math.floor(Date.now() / 1000) - COCO_MINT_REFRESH_TTL_S - 60;

/** A stored-mint timestamp the online path accepts without a refresh. */
export const freshSec = () => Math.floor(Date.now() / 1000);

export interface SeedKeyset {
  unit: string;
  /** NUT-02 `input_fee_ppk`. */
  feePpk?: number;
  versionByte?: 0 | 1 | 2;
  denominations?: readonly number[];
  /** NUT-02 `final_expiry`, in unix seconds. */
  finalExpiry?: number;
  /** False: proofs carry this keyset's id, but the wallet has no record of it. */
  stored?: false;
}

export interface SeedProof {
  amount: number;
  /** Name of the keyset in `keysets`; the first one when absent. */
  keyset?: string;
}

export interface SeededCoco {
  manager: Manager;
  /** Keyset id by the name it was seeded under. */
  keysetIds: Record<string, string>;
  /** Secret of each seeded proof, in the order given. */
  secrets: string[];
}

export async function seedCoco(input: {
  mintUpdatedAtSec: number;
  keysets: Record<string, SeedKeyset>;
  proofs: readonly SeedProof[];
  nut11?: boolean;
  meltBolt11?: boolean;
  /** Coco's watchers and processors, as the app runs them. Off unless asked for. */
  watchers?: "running";
  repositories?: Repositories;
}): Promise<SeededCoco> {
  const repos = input.repositories ?? new MemoryRepositories();
  await repos.init();
  const mintInfo = {
    name: "Offline Contract Mint",
    pubkey: PUBKEYS[0],
    version: "test",
    contact: [],
    nuts: {
      ...(input.nut11 && { "11": { supported: true } }),
      "4": { methods: [], disabled: false },
      "5": {
        methods: input.meltBolt11
          ? [{ method: "bolt11", unit: "sat", method_name: null, min_amount: null, max_amount: null }]
          : [],
        disabled: false,
      },
    },
  };
  await repos.mintRepository.addNewMint({
    mintUrl: SEEDED_MINT_URL,
    name: mintInfo.name,
    mintInfo,
    trusted: true,
    createdAt: input.mintUpdatedAtSec,
    updatedAt: input.mintUpdatedAtSec,
  });

  const keysetIds: Record<string, string> = {};
  const names = Object.keys(input.keysets);
  for (const [index, name] of names.entries()) {
    const keyset = input.keysets[name]!;
    const feePpk = keyset.feePpk ?? 0;
    const keypairs = Object.fromEntries(
      (keyset.denominations ?? BINARY_DENOMINATIONS).map((amount, i) => [
        String(amount),
        // Offset per keyset so two keysets of one unit and fee still differ.
        keyset.versionByte === 2
          ? "97f1d3a73197d7942695638c4fa9ac0fc3688c4f9774b905a14e3a3f171bac586c55e83ff97a1aeffb3af00adb22c6bb"
          : PUBKEYS[(i + index) % PUBKEYS.length]!,
      ]),
    );
    const id = deriveKeysetId(keypairs, {
      unit: keyset.unit,
      input_fee_ppk: feePpk,
      versionByte: keyset.versionByte,
    });
    keysetIds[name] = id;
    if (keyset.stored === false) continue;
    await repos.keysetRepository.addKeyset({
      mintUrl: SEEDED_MINT_URL,
      id,
      unit: keyset.unit,
      keypairs,
      active: true,
      feePpk,
      ...(keyset.finalExpiry === undefined ? {} : { finalExpiry: keyset.finalExpiry }),
    });
  }

  const manager = await openSeededCoco(repos, input.watchers);

  const secrets: string[] = [];
  const rows: CoreProof[] = input.proofs.map((seed, index) => {
    const name = seed.keyset ?? names[0]!;
    const secret = `p-${index}-${seed.amount}`;
    secrets.push(secret);
    return {
      id: keysetIds[name]!,
      amount: Amount.from(seed.amount),
      secret,
      C: PUBKEYS[0],
      mintUrl: SEEDED_MINT_URL,
      unit: input.keysets[name]!.unit,
      state: "ready",
    };
  });
  await repos.proofRepository.saveProofs(SEEDED_MINT_URL, rows);
  return { manager, keysetIds, secrets };
}

export function openSeededCoco(repos: Repositories, watchers?: "running") {
  return initializeCoco({
    repo: repos,
    seedGetter: async () => new Uint8Array(64).fill(1),
    ...(watchers === "running"
      ? {}
      : {
          watchers: {
            mintOperationWatcher: { disabled: true },
            proofStateWatcher: { disabled: true },
            meltQuoteWatcher: { disabled: true },
          },
          processors: {
            mintOperationProcessor: { disabled: true },
            meltSettlementProcessor: { disabled: true },
          },
        }),
  });
}

/** Reserved proofs, read the way app/shared/lib/cashu/managerInternals.ts does. */
export async function reservedCount(manager: Manager): Promise<number> {
  const internals = manager as unknown as {
    proofRepository: { getReservedProofs(): Promise<CoreProof[]> };
  };
  return (await internals.proofRepository.getReservedProofs()).length;
}

/** Spendable balance of one unit at the seeded mint. */
export async function readyBalance(
  manager: Manager,
  unit: string,
): Promise<number> {
  const byMint = await manager.wallet.balances.byMintAndUnit();
  const balance = byMint[SEEDED_MINT_URL]?.[unit];
  return balance ? Number(balance.spendable.toString()) : 0;
}
