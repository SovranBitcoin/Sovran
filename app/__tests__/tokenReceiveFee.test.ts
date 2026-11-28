/**
 * @jest-environment node
 *
 * The fee a token pays to be redeemed (NUT-02): the sum of its proofs' keyset
 * `input_fee_ppk`, rounded up to a whole unit, read from saved keysets only.
 * Any proof whose keyset is unknown makes the figure unknown.
 */
import { Amount, getEncodedToken } from '@cashu/cashu-ts';

import {
  amountAfterReceiveFee,
  receiveFeeConsumesToken,
  tokenReceiveFee,
} from '@/features/receive/lib/tokenReceiveFee';

const KEYSET = '009a1f293253e41e';
const OTHER = '00ad268c4d1f5826';
const proof = (id: string, amount: number, n: number) => ({
  id,
  amount: Amount.from(amount),
  secret: n.toString(16).padStart(64, '0'),
  C: `02${'ef'.repeat(32)}`,
});
const token = (proofs: ReturnType<typeof proof>[]) =>
  getEncodedToken({ mint: 'https://mint.example', unit: 'sat', proofs });

it('rounds the summed per-proof fee up to a whole unit', () => {
  const t = token([proof(KEYSET, 8, 1), proof(KEYSET, 2, 2), proof(KEYSET, 1, 3)]);
  expect(tokenReceiveFee(t, [{ id: KEYSET, feePpk: 100 }])).toBe(1);
  expect(tokenReceiveFee(t, [{ id: KEYSET, feePpk: 400 }])).toBe(2);
  expect(tokenReceiveFee(t, [{ id: KEYSET, feePpk: 1000 }])).toBe(3);
});

it('charges each proof its own keyset fee', () => {
  const t = token([proof(KEYSET, 8, 1), proof(OTHER, 2, 2)]);
  expect(
    tokenReceiveFee(t, [
      { id: KEYSET, feePpk: 0 },
      { id: OTHER, feePpk: 1500 },
    ])
  ).toBe(2);
});

it('is zero for a free keyset or one that states no fee', () => {
  const t = token([proof(KEYSET, 8, 1)]);
  expect(tokenReceiveFee(t, [{ id: KEYSET, feePpk: 0 }])).toBe(0);
  expect(tokenReceiveFee(t, [{ id: KEYSET }])).toBe(0);
});

it('is unknown when a keyset is missing, the fee is malformed, or the token does not decode', () => {
  const t = token([proof(KEYSET, 8, 1), proof(OTHER, 2, 2)]);
  expect(tokenReceiveFee(t, [{ id: KEYSET, feePpk: 100 }])).toBeUndefined();
  expect(tokenReceiveFee(t, [])).toBeUndefined();
  expect(
    tokenReceiveFee(token([proof(KEYSET, 8, 1)]), [{ id: KEYSET, feePpk: Number.NaN }])
  ).toBeUndefined();
  expect(tokenReceiveFee('cashuBnotatoken', [{ id: KEYSET, feePpk: 100 }])).toBeUndefined();
});

it('sums fees past the safe-integer range exactly before rounding up', () => {
  const t = token([proof(KEYSET, 8, 1), proof(OTHER, 2, 2)]);
  // 9007199254740991 + 10 ppk = 9007199254741001 ppk → 9007199254742 units.
  expect(
    tokenReceiveFee(t, [
      { id: KEYSET, feePpk: Number.MAX_SAFE_INTEGER },
      { id: OTHER, feePpk: 10 },
    ])
  ).toBe(9_007_199_254_742);
});

describe('what a redemption fee leaves', () => {
  it('is the face value less the fee', () => {
    expect(amountAfterReceiveFee(4, 1)).toEqual({ fee: 1, receives: 3 });
  });

  it.each([
    ['unknown', undefined],
    ['nothing', 0],
    ['the whole amount', 4],
    ['more than the amount', 5],
  ])('is not a figure when the fee is %s', (_name, fee) => {
    expect(amountAfterReceiveFee(4, fee)).toBeUndefined();
  });
});

describe('a redemption fee that is the whole token', () => {
  it.each([
    [1, 1],
    [4, 5],
  ])('consumes a token of %i when the fee is %i', (amount, fee) => {
    expect(receiveFeeConsumesToken(amount, fee)).toBe(true);
  });

  it.each([
    ['smaller than the token', 1],
    ['nothing', 0],
    ['unknown', undefined],
  ])('does not when the fee is %s', (_name, fee) => {
    expect(receiveFeeConsumesToken(4, fee)).toBe(false);
  });
});
