/**
 * A token whose redemption fee is its whole value is worth nothing to the
 * recipient: redeeming is a swap, the mint charges each input its keyset's
 * NUT-02 fee, and the recipient's wallet rejects a token that leaves nothing.
 * Coco's offline selection does not weigh that fee, so the wallet does: an
 * amount is not exact, and not offered, when the notes Coco would send for it
 * cost at least that amount to redeem.
 */
import { describe, expect, it } from 'vitest';

import { buildProofSuggestions } from '../../src/machine/amountFallback';
import { groupNotesByUnit, notesWithFees } from '../../src/heldNotes';
import { buildExactOfflineAmountIndex, composeSatoshis } from '../../src/offline';

describe('an amount the redemption fee would consume', () => {
  it('is not exact for a lone 1-unit note of a keyset charging 100 ppk', () => {
    const notes = notesWithFees([1], [100]);

    expect(composeSatoshis(notes, 1)).toMatchObject({
      exactMatch: false,
      nearestLower: null,
      nearestUpper: null,
    });
    expect(buildProofSuggestions(notes, 1).exactMatch).toBe(false);
    expect(buildExactOfflineAmountIndex(notes).reachableSums).toEqual([]);
  });

  it('is exact again once the fee leaves something: two 1-unit notes cost 1 to redeem', () => {
    const notes = notesWithFees([1, 1], [100, 100]);

    expect(composeSatoshis(notes, 2).exactMatch).toBe(true);
    // One of them alone still costs its whole value.
    expect(composeSatoshis(notes, 1)).toMatchObject({
      exactMatch: false,
      nearestLower: null,
      nearestUpper: 2,
    });
    expect(buildExactOfflineAmountIndex(notes).reachableSums).toEqual([2]);
  });

  it('is skipped as a nearest amount, and the note still counts in a larger sum', () => {
    const notes = notesWithFees([1, 4], [100, 0]);

    expect(composeSatoshis(notes, 1)).toMatchObject({
      exactMatch: false,
      nearestLower: null,
      nearestUpper: 4,
    });
    expect(composeSatoshis(notes, 2)).toMatchObject({
      exactMatch: false,
      nearestLower: null,
      nearestUpper: 4,
    });
    expect(composeSatoshis(notes, 5).exactMatch).toBe(true);
    expect(buildExactOfflineAmountIndex(notes).reachableSums).toEqual([4, 5]);
  });

  it('follows Coco among equal notes: the one that costs least to redeem goes first', () => {
    // Coco sends the free 1, so 1 is exact; a second 1 would be the costly one.
    expect(composeSatoshis(notesWithFees([1, 1], [1000, 0]), 1).exactMatch).toBe(true);
    // 2 takes both: 1000 ppk is a fee of 1, which leaves 1.
    expect(composeSatoshis(notesWithFees([1, 1], [1000, 0]), 2).exactMatch).toBe(true);
    expect(composeSatoshis(notesWithFees([1, 1], [1000, 1000]), 2).exactMatch).toBe(false);
  });

  it('makes no claim without fees, or for a keyset whose fee is not stored', () => {
    expect(composeSatoshis([1], 1).exactMatch).toBe(true);
    expect(composeSatoshis(notesWithFees([1], [null]), 1).exactMatch).toBe(true);
    expect(composeSatoshis(notesWithFees([1], [0]), 1).exactMatch).toBe(true);
  });
});

describe('groupNotesByUnit', () => {
  const amount = (value: number) => ({ toString: () => String(value) });
  const keysets = [
    { id: 'free', feePpk: 0 },
    { id: 'paid', feePpk: 100 },
  ];

  it('lists each unit smallest first, with each note\'s fee beside it', () => {
    const byUnit = groupNotesByUnit(
      [
        { id: 'paid', amount: amount(4), unit: 'sat' },
        { id: 'free', amount: amount(1), unit: 'sat' },
        { id: 'paid', amount: amount(1), unit: 'sat' },
        { id: 'gone', amount: amount(8), unit: 'USD' },
        { id: 'free', amount: amount(2) },
      ],
      keysets,
    );

    expect([...byUnit.sat!]).toEqual([1, 1, 2, 4]);
    // Among equal notes the costlier is listed first: read from the end, that
    // is Coco's order, largest first and cheapest first among equals.
    expect(byUnit.sat!.feesPpk).toEqual([100, 0, 0, 100]);
    expect([...byUnit.usd!]).toEqual([8]);
    expect(byUnit.usd!.feesPpk).toEqual([null]);
  });

  it('leaves out a note a prepared operation has reserved', () => {
    const byUnit = groupNotesByUnit(
      [
        { id: 'free', amount: amount(4), unit: 'sat', usedByOperationId: 'op' },
        { id: 'free', amount: amount(2), unit: 'sat' },
      ],
      keysets,
    );
    expect([...byUnit.sat!]).toEqual([2]);
  });
});
