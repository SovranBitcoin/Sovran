/**
 * @jest-environment node
 *
 * A NUT-30 quote states its fee reserves in the quote's unit. A send from a
 * cents balance was shown "sat" beside figures that were cents.
 */
import { onchainFeeChoices, onchainFeeDetailItem } from '@/features/send/lib/onchainFeeChoices';
import { formatAmount } from '@/shared/lib/currency';

const OPTIONS = [
  { fee_index: 0, fee_reserve: 900, estimated_blocks: 1 },
  { fee_index: 1, fee_reserve: 300, estimated_blocks: 6 },
];

describe('the on-chain fee picker', () => {
  it('reads exactly as before for a send in sats, with or without the unit', () => {
    const before = [
      { feeIndex: 0, text: '~1 block', description: '900 sat fee reserve' },
      { feeIndex: 1, text: '~6 blocks', description: '300 sat fee reserve' },
    ];
    expect(onchainFeeChoices(OPTIONS)).toEqual(before);
    expect(onchainFeeChoices(OPTIONS, 'sat')).toEqual(before);
  });

  it('labels the reserves in cents for a send from a cents balance', () => {
    const choices = onchainFeeChoices(OPTIONS, 'usd');

    expect(choices.map((choice) => choice.description)).toEqual([
      '$9.00 fee reserve',
      '$3.00 fee reserve',
    ]);
    for (const choice of choices) expect(choice.description).not.toMatch(/sat/);
  });
});

describe("the fee line of an on-chain send's details", () => {
  it('is in sats for a sat send, as before', () => {
    expect(onchainFeeDetailItem({ title: 'Network fee', sats: 250 }, 'sat')).toEqual({
      title: 'Network fee',
      value: formatAmount({ amount: 250, unit: 'sat' }),
    });
  });

  it("is in the send's unit for a send from a cents balance", () => {
    const item = onchainFeeDetailItem({ title: 'Fee reserve (max)', sats: 300 }, 'usd');

    expect(item).toEqual({ title: 'Fee reserve (max)', value: '$3.00' });
    expect(item.value).not.toBe(formatAmount({ amount: 300, unit: 'sat' }));
  });
});
