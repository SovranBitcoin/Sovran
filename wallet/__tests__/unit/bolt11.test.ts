/**
 * DO NOT modify tests to make them pass.
 * Tests define expected behavior — they are the specification.
 * If a test fails, fix the implementation, not the test.
 *
 * bolt11.ts — canonical bolt11 invoice decoder.
 */

import { describe, expect, it } from 'vitest';

import { decodeBolt11Invoice } from '../../src/bolt11';
import { defaultDetectors } from '../../src/detectors';
import { INPUTS } from '../_harness/fixtures';

describe('decodeBolt11Invoice', () => {
  it('decodes amount (sats), expiry, and description', () => {
    const info = decodeBolt11Invoice(INPUTS.bolt11WithAmount);
    expect(info).not.toBeNull();
    expect(info!.amountSat).toBe(250000);
    expect(info!.expirySec).toBe(60);
    expect(info!.description).toBe('1 cup coffee');
    expect(typeof info!.timestampSec).toBe('number');
  });

  it('returns null for non-invoice input', () => {
    expect(decodeBolt11Invoice(INPUTS.randomString)).toBeNull();
    expect(decodeBolt11Invoice('')).toBeNull();
  });

  it('rounds sub-sat (msat) precision UP to whole sats (BTC-10)', () => {
    // 1100 msat = 1.1 sats — before the fix this produced 1.1, failed the
    // machine's integer-only validator, and the fixed invoice silently
    // degraded to "amountless" (user typed a display-only amount while the
    // invoice's own amount was charged). Rounding up is the payer-safe
    // direction: approve slightly more, never less than the true cost.
    const info = decodeBolt11Invoice(INPUTS.bolt11MsatPrecision);
    expect(info).not.toBeNull();
    expect(info!.amountSat).toBe(2);
    expect(Number.isSafeInteger(info!.amountSat)).toBe(true);
  });

  // BOLT 11: the data part is a 35-bit timestamp, tagged fields, then a
  // 520-bit signature. A string with the prefix and a good checksum but no
  // signature is not an invoice, and must not be offered as one to pay.
  it.each([
    ['prefix and checksum only', 'lnbc1m12nem5c'],
    ['a timestamp and nothing else', 'lnbc1u1pzrn7fwva'],
  ])('refuses an invoice with no signature: %s', (_name, invoice) => {
    expect(decodeBolt11Invoice(invoice)).toBeNull();
    expect(defaultDetectors.isLightningInvoice(invoice)).toBe(false);
  });

  it('refuses a tagged field that runs past the end of the data', () => {
    expect(
      decodeBolt11Invoice(
        'lnbc1u1pj48ugqdpqvd6hgqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gu69s9',
      ),
    ).toBeNull();
  });

  // BOLT 11: a reader fails an invoice unless it has a payment hash (`p`, 52
  // words) and a description (`d`) or the hash of one (`h`, 52 words). No
  // node can pay one without them, so it must not be offered as payable.
  it.each([
    [
      'no tagged fields',
      'lnbc1u1pj48ugqqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8jn2etr',
    ],
    [
      'a description and no payment hash',
      'lnbc1u1pj48ugqdq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8u5ssn0',
    ],
    [
      'a payment hash and no description',
      'lnbc1u1pj48ugqpp58888888888888888888888888888888888888888888888888888qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x83kvy6r',
    ],
    [
      'a payment hash one word short',
      'lnbc1u1pj48ugqppn888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x85gp59g',
    ],
    [
      'a description hash one word short',
      'lnbc1u1pj48ugqpp58888888888888888888888888888888888888888888888888888hpn888888888888888888888888888888888888888888888888888qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8ce9dlm',
    ],
  ])('refuses an invoice with %s', (_name, invoice) => {
    expect(decodeBolt11Invoice(invoice)).toBeNull();
    expect(defaultDetectors.isLightningInvoice(invoice)).toBe(false);
  });

  it('reads an invoice that gives the hash of its description', () => {
    const info = decodeBolt11Invoice(
      'lnbc1u1pj48ugqpp58888888888888888888888888888888888888888888888888888hp58888888888888888888888888888888888888888888888888888qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x82jaqhf',
    );
    expect(info).toMatchObject({ amountSat: 100, description: null });
  });

  // BOLT 11 has the writer encode the amount "as a positive decimal integer".
  // `lnbc0…` states an amount of nothing; it is not an invoice without one,
  // so the payer must not be asked to choose what to send.
  it('refuses a zero amount instead of reading it as no amount', () => {
    const zero =
      'lnbc01pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8q8ucks';
    expect(decodeBolt11Invoice(zero)).toBeNull();
    expect(defaultDetectors.isLightningInvoice(zero)).toBe(false);
  });
});
