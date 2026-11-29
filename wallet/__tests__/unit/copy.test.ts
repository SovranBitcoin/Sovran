import { describe, expect, it } from 'vitest';

import { getPaymentCopy } from '../../src/copy';

describe('payment copy', () => {
  it('interpolates variables', () => {
    expect(getPaymentCopy('timeline.mint.unpaid.label')).toBe('Waiting for payment');
    expect(getPaymentCopy('timeline.mint.issued.info', { amount: 21 })).toBe(
      '+21 sats added to wallet',
    );
    expect(getPaymentCopy('timeline.mint.issued.info', { amount: 0 })).toBe(
      '+0 sats added to wallet',
    );
  });

  it('leaves the template whole when a variable it names is missing', () => {
    expect(getPaymentCopy('timeline.onchain.confirmations', { current: 1 })).toBe(
      getPaymentCopy('timeline.onchain.confirmations'),
    );
    expect(getPaymentCopy('timeline.receive.redeemed.info')).toContain('{amount}');
  });
});
