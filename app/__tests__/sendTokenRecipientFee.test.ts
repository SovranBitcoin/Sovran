/**
 * @jest-environment node
 *
 * What the recipient of an offline token gets, against the installed Coco.
 *
 * A send of stored proofs has the same face value on both sides: the mint's
 * NUT-02 input fee is paid by whoever redeems. Coco's offline selection takes
 * the largest proof that fits, whatever its keyset charges, so a token can
 * carry a fee the sender could have avoided. The sender's token screen states
 * what the recipient receives; this pins that the figure it shows is read
 * from the keysets Coco saved, for the proofs Coco actually picked.
 */
import { Amount, deriveKeysetId, getEncodedToken } from '@cashu/cashu-ts';
import { initializeCoco, MemoryRepositories, type CoreProof } from '@cashu/coco-core';

import { amountAfterReceiveFee, tokenReceiveFee } from '@/features/receive/lib/tokenReceiveFee';
import { getMintKeysetFees } from '@/shared/lib/cashu/managerInternals';

jest.mock('@/shared/lib/logger', () => ({
  cashuLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  mintUrlLogFields: jest.fn(() => ({})),
}));

const MINT = 'https://mint.example';
const PUBKEYS = [
  '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
  '02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5',
  '02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9',
];

function keyset(feePpk: number, firstKey: number) {
  const keypairs = Object.fromEntries(
    [1, 2, 4].map((amount, index) => [String(amount), PUBKEYS[(index + firstKey) % 3]!])
  );
  return { id: deriveKeysetId(keypairs, { unit: 'sat', input_fee_ppk: feePpk }), keypairs, feePpk };
}

async function walletHolding(proofs: { amount: number; keysetId: string }[]) {
  const repo = new MemoryRepositories();
  const now = Math.floor(Date.now() / 1000);
  await repo.mintRepository.addNewMint({
    mintUrl: MINT,
    name: 'Fee mint',
    mintInfo: {
      name: 'Fee mint',
      pubkey: PUBKEYS[0]!,
      version: 'test',
      contact: [],
      nuts: {
        '4': { methods: [], disabled: false },
        '5': { methods: [], disabled: false },
      },
    },
    trusted: true,
    createdAt: now,
    updatedAt: now,
  });
  for (const { id, keypairs, feePpk } of [CHARGING, FREE]) {
    await repo.keysetRepository.addKeyset({
      mintUrl: MINT,
      id,
      unit: 'sat',
      keypairs,
      active: true,
      feePpk,
    });
  }
  const manager = await initializeCoco({
    repo,
    seedGetter: async () => new Uint8Array(64).fill(1),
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
  const rows: CoreProof[] = proofs.map(({ amount, keysetId }, index) => ({
    id: keysetId,
    amount: Amount.from(amount),
    secret: `p-${index}-${amount}`,
    C: PUBKEYS[0]!,
    mintUrl: MINT,
    unit: 'sat',
    state: 'ready',
  }));
  await repo.proofRepository.saveProofs(MINT, rows);
  return manager;
}

/** One sat per proof redeemed, and a keyset that charges nothing. */
const CHARGING = keyset(100, 0);
const FREE = keyset(0, 1);

async function sendFourSatsOffline(proofs: { amount: number; keysetId: string }[]) {
  const manager = await walletHolding(proofs);
  try {
    const prepared = await manager.ops.send.prepare({
      mintUrl: MINT,
      amount: 4,
      unit: 'sat',
      offline: true,
    });
    const { token } = await manager.ops.send.execute(prepared.id);
    const fee = tokenReceiveFee(getEncodedToken(token), await getMintKeysetFees(manager, MINT));
    return { secrets: token.proofs.map((proof) => proof.secret), fee };
  } finally {
    await manager.dispose();
  }
}

describe('what the recipient of an offline 4-sat token receives', () => {
  it('is 3 when the wallet holds a fee-charging 4 beside two free 2s: coco sends the 4', async () => {
    const sent = await sendFourSatsOffline([
      { amount: 4, keysetId: CHARGING.id },
      { amount: 2, keysetId: FREE.id },
      { amount: 2, keysetId: FREE.id },
    ]);

    expect(sent.secrets).toEqual(['p-0-4']);
    expect(sent.fee).toBe(1);
    expect(amountAfterReceiveFee(4, sent.fee)).toEqual({ fee: 1, receives: 3 });
  });

  it('is all 4, with nothing to say, when the proofs sent are free to redeem', async () => {
    const sent = await sendFourSatsOffline([
      { amount: 2, keysetId: FREE.id },
      { amount: 2, keysetId: FREE.id },
    ]);

    expect(sent.fee).toBe(0);
    expect(amountAfterReceiveFee(4, sent.fee)).toBeUndefined();
  });
});
