/**
 * An on-chain send names its amount in the unit it was entered in.
 *
 * NUT-30 reads a melt quote's `amount` in the request's `unit`, and Coco
 * 58abfae sends the `amountSats` of its on-chain method data as that `amount`
 * under the wallet's unit (`MeltOnchainHandler`). The wallet used to convert
 * a non-sat amount to sats first, so 4 cents at 20 sats a cent asked the mint
 * for 80 cents. This runs the real machine and the real operations over a
 * stand-in manager and reads the request Coco is handed.
 */
import type { Manager } from '@cashu/coco-core';
import { describe, expect, it, vi } from 'vitest';

import { deriveMintMethodCapabilityMapFromTrustedMints } from '../../src/mint-capabilities';
import { createDefaultOperations } from '../../src/operations/defaultOperations';
import { createTestMachine } from '../_harness';
import { INPUTS, MINT1 } from '../_harness/fixtures';

// Reserves are stated by the mint in the quote's unit, like the amount.
const FEE_OPTIONS = [
  { fee_index: 0, fee_reserve: 9, estimated_blocks: 1 },
  { fee_index: 1, fee_reserve: 3, estimated_blocks: 6 },
];

/** The on-chain send of `amount` in `unit`, from the scanned address to the settled step. */
async function sendOnchain(unit: string, amount: number, satsPerMinor: number | null = 20) {
  const quote = {
    mintUrl: MINT1,
    method: 'onchain',
    quoteId: 'omq-1',
    fee_options: FEE_OPTIONS,
  };
  const create = vi.fn().mockResolvedValue(quote);
  const prepare = vi.fn().mockResolvedValue({ id: 'melt-op-1', quoteId: 'omq-1' });
  const execute = vi.fn().mockResolvedValue({
    id: 'melt-op-1',
    quoteId: 'omq-1',
    mintUrl: MINT1,
    createdAt: 1111,
    state: 'pending',
    amount,
  });
  const selectOnchainFeeIndex = vi.fn().mockResolvedValue(1);
  const standIn = {
    quotes: { melt: { create } },
    ops: { melt: { prepare, execute, cancel: vi.fn() } },
  } as unknown as Manager;
  const operations = createDefaultOperations({
    getManager: () => standIn,
    selectOnchainFeeIndex,
    getSatsPerUnitMinor: (asked) => (asked === unit ? satsPerMinor : null),
  });
  const tm = createTestMachine({
    unit,
    wallet: {
      mintBalances: { [MINT1]: 1000 },
      unitBalances: { [unit]: { [MINT1]: 1000 } },
      mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints(
        [
          {
            mintUrl: MINT1,
            mintInfo: {
              nuts: {
                '4': { methods: [{ method: 'bolt11', unit }] },
                '5': { methods: [{ method: 'onchain', unit }] },
              },
            },
          },
        ],
        unit,
      ),
    },
    operations: {
      executeMelt: operations.executeMelt,
      quoteMelt: operations.quoteMelt,
    },
  });
  await tm.machine.execute(INPUTS.onchainAddress, { reset: true });
  await tm.machine.enterAmount({ value: amount, unit }, MINT1);
  const preview = tm.handlerCalls
    .filter((call) => call.step === 'navigateToMeltPreview')
    .at(-1)?.data as { amount: number; unit: string };
  await tm.machine.confirmMelt();
  // What the payment was recorded as, as the app is told once it is sent.
  const confirmed = tm.notificationCalls.find((call) => call.key === 'onPaymentConfirmed')
    ?.data as { historyEntry: string; amount: number; unit: string } | undefined;
  const recorded = confirmed ? JSON.parse(confirmed.historyEntry) : null;
  return { tm, create, prepare, selectOnchainFeeIndex, quote, preview, confirmed, recorded };
}

describe('an on-chain send from a cents balance', () => {
  it('asks for the entered amount in the entered unit, and every figure shown is in that unit', async () => {
    const { create, prepare, selectOnchainFeeIndex, quote, preview, confirmed, recorded } =
      await sendOnchain('usd', 4);

    // What the person confirmed.
    expect(preview).toMatchObject({ amount: 4, unit: 'usd' });
    // What Coco is handed, and so what goes to the mint: amount 4, unit usd.
    // Not the 80 that 4 cents is in sats.
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({
      mintUrl: MINT1,
      method: 'onchain',
      methodData: { address: INPUTS.onchainAddress, amountSats: 4 },
      unit: 'usd',
    });
    // The picker is told the unit the mint's reserves are in.
    expect(selectOnchainFeeIndex).toHaveBeenCalledWith(FEE_OPTIONS, 'usd');
    expect(prepare).toHaveBeenCalledWith({ quote, feeIndex: 1 });
    // What is announced and recorded.
    expect(confirmed).toMatchObject({ amount: 4, unit: 'usd' });
    expect(recorded).toMatchObject({ type: 'melt', amount: 4, unit: 'usd' });
  });

  it('needs no rate for the unit: nothing is converted', async () => {
    const { create, recorded } = await sendOnchain('usd', 4, null);

    expect(create).toHaveBeenCalledWith({
      mintUrl: MINT1,
      method: 'onchain',
      methodData: { address: INPUTS.onchainAddress, amountSats: 4 },
      unit: 'usd',
    });
    expect(recorded).toMatchObject({ type: 'melt', amount: 4, unit: 'usd' });
  });
});

describe('an on-chain send in sats', () => {
  it('is the request it always was, and the picker is called as before', async () => {
    const { create, prepare, selectOnchainFeeIndex, quote, preview, recorded } = await sendOnchain(
      'sat',
      500,
    );

    expect(preview).toMatchObject({ amount: 500, unit: 'sat' });
    expect(create).toHaveBeenCalledWith({
      mintUrl: MINT1,
      method: 'onchain',
      methodData: { address: INPUTS.onchainAddress, amountSats: 500 },
      unit: 'sat',
    });
    // One argument, as before: no unit means sats.
    expect(selectOnchainFeeIndex).toHaveBeenCalledWith(FEE_OPTIONS);
    expect(prepare).toHaveBeenCalledWith({ quote, feeIndex: 1 });
    expect(recorded).toMatchObject({ type: 'melt', amount: 500, unit: 'sat' });
  });
});

/**
 * A Bitcoin URI that names an amount asks for exactly that many sats. From a
 * cents balance the wallet could only ask the mint for the cents it reckons
 * those sats are worth, and the mint pays out at its own rate: 1,000 sats
 * asked for, 900 sent. Such a request is declined before any quote; a sats
 * balance pays it exactly.
 */
describe('a Bitcoin URI with a fixed amount', () => {
  const machineFor = (unit: string) =>
    createTestMachine({
      unit,
      wallet: {
        mintBalances: { [MINT1]: 10_000_000 },
        unitBalances: { [unit]: { [MINT1]: 10_000_000 } },
        mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints(
          [
            {
              mintUrl: MINT1,
              mintInfo: {
                nuts: {
                  '4': { methods: [{ method: 'bolt11', unit }] },
                  '5': {
                    methods: [
                      { method: 'bolt11', unit },
                      { method: 'onchain', unit },
                    ],
                  },
                },
              },
            },
          ],
          unit,
        ),
      },
    });
  const MESSAGE =
    'This Bitcoin request asks for an exact amount in sats, but your wallet is using usd. Switch your wallet unit to sat to pay it.';

  it('is declined from a cents balance, before any quote', async () => {
    const tm = machineFor('usd');
    await tm.machine.execute(INPUTS.bip321OnchainWithAmount, { reset: true });

    tm.assertStep('error');
    expect(tm.handlerCalls.at(-1)?.data).toMatchObject({
      code: 'UNSUPPORTED_PAYMENT_METHOD',
      message: MESSAGE,
    });
    expect(tm.operationCalls.map((call) => call.name)).not.toContain('quoteMelt');
    expect(tm.operationCalls.map((call) => call.name)).not.toContain('executeMelt');
  });

  it('is paid from a sats balance for exactly the sats it names, as before', async () => {
    const tm = machineFor('sat');
    await tm.machine.execute(INPUTS.bip321OnchainWithAmount, { reset: true });

    tm.assertStep('navigateToMeltPreview');
    expect(tm.handlerCalls.at(-1)?.data).toMatchObject({
      amount: 10_000,
      unit: 'sat',
      meltTarget: INPUTS.onchainAddress,
    });
    await tm.machine.confirmMelt();
    expect(
      tm.operationCalls.find((call) => call.name === 'executeMelt')?.args[0],
    ).toMatchObject({ amount: 10_000, unit: 'sat' });
  });

  it('leaves a bare address with an amount typed in cents alone', async () => {
    const tm = machineFor('usd');
    await tm.machine.execute(INPUTS.onchainAddress, { reset: true });
    await tm.machine.enterAmount({ value: 50, unit: 'usd' }, MINT1);

    tm.assertStep('navigateToMeltPreview');
    expect(tm.handlerCalls.at(-1)?.data).toMatchObject({ amount: 50, unit: 'usd' });
  });
});
