/**
 * The figures of an on-chain send, labelled in the unit they are in. A NUT-30
 * quote states its fee reserves in the quote's unit, like its amount. The
 * `…Sats` names on the saved annotation predate non-sat sends and hold that unit.
 */
import { requireAmount } from 'wallet/amount';

import { formatAmount } from '@/shared/lib/currency';

/** One row per fee option of the picker shown before an on-chain send. */
export function onchainFeeChoices(
  options: readonly { fee_index: number; fee_reserve: unknown; estimated_blocks: number }[],
  unit = 'sat'
): { feeIndex: number; text: string; description: string }[] {
  return options.map((option) => {
    const reserve = requireAmount(option.fee_reserve as Parameters<typeof requireAmount>[0]);
    return {
      feeIndex: option.fee_index,
      text: `~${option.estimated_blocks} block${option.estimated_blocks === 1 ? '' : 's'}`,
      description:
        unit === 'sat'
          ? `${reserve} sat fee reserve`
          : `${formatAmount({ amount: reserve, unit })} fee reserve`,
    };
  });
}

/** The fee line of an on-chain send's details, in the send's unit. */
export function onchainFeeDetailItem(
  fee: { title: string; sats: number },
  unit: string
): { title: string; value: string } {
  return { title: fee.title, value: formatAmount({ amount: fee.sats, unit }) };
}
