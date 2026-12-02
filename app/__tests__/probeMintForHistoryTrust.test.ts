/**
 * @jest-environment node
 *
 * "Search all mints" asks up to 100 mints from an outside list whether this
 * seed has history there. Against the installed Coco: asking never makes a
 * mint trusted, so a run that is stopped or killed after probing leaves
 * nothing to take back.
 */
import { deriveKeysetId } from '@cashu/cashu-ts';
import { initializeCoco, MemoryRepositories } from '@cashu/coco-core';

import { probeMintForHistory } from '@/shared/lib/cashu/managerInternals';

jest.mock('@/shared/lib/logger', () => ({
  cashuLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  mintUrlLogFields: jest.fn(() => ({})),
}));

const MINT = 'https://probed.example';
const PUBKEY = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const KEYPAIRS = Object.fromEntries([1, 2, 4, 8].map((amount) => [String(amount), PUBKEY]));
const KEYSET_ID = deriveKeysetId(KEYPAIRS, { unit: 'sat', input_fee_ppk: 0 });

const MINT_INFO = {
  name: 'Probed mint',
  pubkey: PUBKEY,
  version: 'test',
  contact: [],
  nuts: { '4': { methods: [], disabled: false }, '5': { methods: [], disabled: false } },
};

/**
 * A wallet that has never heard of the mint, or (`trusted` given) one that
 * holds fresh metadata for it, so no refresh is fetched.
 */
async function walletKnowing(trusted?: boolean) {
  const repo = new MemoryRepositories();
  const now = Math.floor(Date.now() / 1000);
  if (trusted !== undefined) {
    await repo.mintRepository.addNewMint({
      mintUrl: MINT,
      name: MINT_INFO.name,
      mintInfo: MINT_INFO,
      trusted,
      createdAt: now,
      updatedAt: now,
    });
    await repo.keysetRepository.addKeyset({
      mintUrl: MINT,
      id: KEYSET_ID,
      unit: 'sat',
      keypairs: KEYPAIRS,
      active: true,
      feePpk: 0,
    });
  }
  return initializeCoco({
    repo,
    seedGetter: async () => new Uint8Array(64).fill(7),
    watchers: {
      mintOperationWatcher: { disabled: true },
      proofStateWatcher: { disabled: true },
      meltQuoteWatcher: { disabled: true },
    },
    processors: {
      mintOperationProcessor: { disabled: true },
      meltSettlementProcessor: { disabled: true },
    },
  });
}

let restoreRequests: string[];

/** The mint over HTTP: its public metadata, and `answer` for a restore. */
function mintAnswersRestore(answer: () => Response) {
  restoreRequests = [];
  const keyset = { id: KEYSET_ID, unit: 'sat', active: true, input_fee_ppk: 0 };
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/v1/info')) return Response.json(MINT_INFO);
    if (url.endsWith('/v1/keysets')) return Response.json({ keysets: [keyset] });
    if (url.includes('/v1/keys')) {
      return Response.json({ keysets: [{ ...keyset, keys: KEYPAIRS }] });
    }
    if (!url.endsWith('/v1/restore')) throw new Error(`unexpected request to ${url}`);
    restoreRequests.push(url);
    return answer();
  });
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('probeMintForHistory', () => {
  it('asks a mint with no history without trusting it', async () => {
    const manager = await walletKnowing(false);
    mintAnswersRestore(() => Response.json({ outputs: [], signatures: [] }));
    try {
      await expect(probeMintForHistory(manager, MINT)).resolves.toBe(false);

      expect(restoreRequests).toEqual([`${MINT}/v1/restore`]);
      await expect(manager.mint.isTrustedMint(MINT)).resolves.toBe(false);
    } finally {
      await manager.dispose();
    }
  });

  it('asks a mint the wallet has never heard of without trusting it', async () => {
    const manager = await walletKnowing();
    mintAnswersRestore(() => Response.json({ outputs: [], signatures: [] }));
    try {
      await expect(probeMintForHistory(manager, MINT)).resolves.toBe(false);

      expect(restoreRequests).toEqual([`${MINT}/v1/restore`]);
      await expect(manager.mint.isTrustedMint(MINT)).resolves.toBe(false);
      expect((await manager.mint.getAllTrustedMints()).map((mint) => mint.mintUrl)).toEqual([]);
    } finally {
      await manager.dispose();
    }
  });

  it('leaves the mint untrusted when the mint cannot be asked', async () => {
    const manager = await walletKnowing(false);
    mintAnswersRestore(() => new Response('down', { status: 503 }));
    try {
      await expect(probeMintForHistory(manager, MINT)).rejects.toBeDefined();

      expect(restoreRequests.length).toBeGreaterThan(0);
      await expect(manager.mint.isTrustedMint(MINT)).resolves.toBe(false);
    } finally {
      await manager.dispose();
    }
  });

  it('leaves a mint the person already trusts trusted', async () => {
    const manager = await walletKnowing(true);
    mintAnswersRestore(() => Response.json({ outputs: [], signatures: [] }));
    try {
      await expect(probeMintForHistory(manager, MINT)).resolves.toBe(false);

      await expect(manager.mint.isTrustedMint(MINT)).resolves.toBe(true);
    } finally {
      await manager.dispose();
    }
  });
});
