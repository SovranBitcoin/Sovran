import { describe, expect, it } from 'vitest';

import { createPaymentCopyResolver, getPaymentCopy } from '../../src/copy';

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

  it('uses an override, an empty one included', () => {
    const copy = createPaymentCopyResolver({
      overrides: { 'timeline.status.complete': 'Done', 'toast.send.failed': '' },
    });
    expect(copy.text('timeline.status.complete')).toBe('Done');
    expect(copy.text('toast.send.failed')).toBe('');
  });

  it('answers nothing, without throwing, for a key it does not have', () => {
    expect(getPaymentCopy('not.a.key' as never)).toBeUndefined();
  });

  it('leaves the template whole when a variable it names is missing', () => {
    expect(getPaymentCopy('timeline.onchain.confirmations', { current: 1 })).toBe(
      getPaymentCopy('timeline.onchain.confirmations'),
    );
    expect(getPaymentCopy('timeline.receive.redeemed.info')).toContain('{amount}');
  });
});
