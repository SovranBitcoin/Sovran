/**
 * An on-chain send from a wallet unit other than sats is refused before any
 * quote is asked for.
 *
 * NUT-30 reads a melt quote's `amount` in the request's `unit`, and Coco
 * 58abfae sends its `amountSats` field as that `amount` under the wallet's
 * unit. `executeMelt` converts the entered amount to sats first, so 4 cents at
 * 20 sats a cent went to the mint as `amount: 80, unit: "usd"`: a quote for 80
 * cents against a preview of 4. Until the operation sends the amount in the
 * unit it names, the machine does not let such a send reach the mint.
 */
import { describe, expect, it, vi } from 'vitest';

import { runConfirmMeltEffect } from '../../src/machine/effects';
import { deriveMintMethodCapabilityMapFromTrustedMints } from '../../src/mint-capabilities';
import { createTestMachine } from '../_harness';
import { INPUTS, MINT1 } from '../_harness/fixtures';

const confirm = (unit: string, meltTarget: string, executeMelt = vi.fn()) => ({
  executeMelt,
  effect: runConfirmMeltEffect({
    data: { mintUrl: MINT1, meltTarget, amount: 4, unit, phase: { kind: 'preview' } },
    operation: executeMelt.mockResolvedValue({
      historyEntry: JSON.stringify({ id: 'melt-1', type: 'melt' }),
    }),
    context: { unit },
    isStale: () => false,
  }),
});

describe('on-chain send from a non-sat unit', () => {
  it.each([
    ['a bare address', INPUTS.onchainAddress],
    ['a BIP-321 URI', `bitcoin:${INPUTS.onchainAddress}`],
  ])('is refused for %s before the operation runs', async (_name, target) => {
    const { executeMelt, effect } = confirm('usd', target);
    const result = await effect;

    expect(executeMelt).not.toHaveBeenCalled();
    expect(result.isErr()).toBe(true);
    const cause = result.isErr() ? result.error.cause : null;
    expect(cause).toMatchObject({
      authored: true,
      message:
        'On-chain sends are only available from a bitcoin (sats) balance. Switch to sats to send to this address.',
    });
  });

  it('still goes ahead in sats', async () => {
    const { executeMelt, effect } = confirm('sat', INPUTS.onchainAddress);
    const result = await effect;

    expect(result.isOk()).toBe(true);
    expect(executeMelt).toHaveBeenCalledWith({
      mintUrl: MINT1,
      meltTarget: INPUTS.onchainAddress,
      amount: 4,
      unit: 'sat',
    });
  });

  it('leaves a Lightning send in cents alone', async () => {
    const { executeMelt, effect } = confirm('usd', INPUTS.lightningAddress);
    await effect;

    expect(executeMelt).toHaveBeenCalledTimes(1);
  });

  it('is refused through the machine, with the reason shown and nothing quoted', async () => {
    const tm = createTestMachine({
      unit: 'usd',
      wallet: {
        mintBalances: { [MINT1]: 1000 },
        unitBalances: { usd: { [MINT1]: 1000 } },
        mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints(
          [
            {
              mintUrl: MINT1,
              mintInfo: {
                nuts: {
                  '4': { methods: [{ method: 'bolt11', unit: 'usd' }] },
                  '5': { methods: [{ method: 'onchain', unit: 'usd' }] },
                },
              },
            },
          ],
          'usd',
        ),
      },
    });
    await tm.machine.execute(INPUTS.onchainAddress, { reset: true });
    await tm.machine.enterAmount({ value: 4, unit: 'usd' }, MINT1);
    tm.assertStep('navigateToMeltPreview');

    await tm.machine.confirmMelt();

    expect(tm.operationCalls.find((call) => call.name === 'executeMelt')).toBeUndefined();
    expect(
      tm.notificationCalls.find((call) => call.key === 'onPaymentFailed')?.data,
    ).toMatchObject({
      authored: true,
      message: expect.stringContaining('On-chain sends are only available from a bitcoin (sats) balance'),
    });
  });
});
