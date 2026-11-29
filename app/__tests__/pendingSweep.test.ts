/**
 * @jest-environment node
 */

import type { SendHistoryEntry } from '@cashu/coco-core';

import { pendingSweepOf } from '@/features/transactions/lib/pendingSweep';

const send = (state: string, amount: number, unit = 'sat') =>
  ({
    type: 'send',
    state,
    amount,
    unit,
    operationId: `op-${state}-${amount}`,
  }) as unknown as SendHistoryEntry;

// "Cancel N pending" must say what the press will do. Offline, only a
// `prepared` send can be taken back, so that is all the button counts.
describe('pendingSweepOf', () => {
  const prepared = send('prepared', 21);
  const pending = send('pending', 100);

  it('covers every pending send online', () => {
    expect(pendingSweepOf([prepared, pending], false, 'usd')).toEqual({
      targets: [prepared, pending],
      label: 'Cancel 2 pending',
      accessibilityLabel: 'Cancel 2 pending, 121 SAT',
    });
  });

  it('offline, counts and sums only what it will cancel', () => {
    expect(pendingSweepOf([prepared, pending], true, 'usd')).toEqual({
      targets: [prepared],
      label: 'Cancel 1 pending',
      accessibilityLabel: 'Cancel 1 pending, 21 SAT',
    });
  });

  it('offers nothing when there is nothing it could cancel', () => {
    expect(pendingSweepOf([pending], true, 'usd')).toBeNull();
    expect(pendingSweepOf([], false, 'usd')).toBeNull();
  });
});
