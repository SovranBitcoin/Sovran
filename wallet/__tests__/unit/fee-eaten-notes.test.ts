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

  it('makes no claim for a plain list, which carries no keyset facts', () => {
    expect(composeSatoshis([1], 1).exactMatch).toBe(true);
    expect(composeSatoshis(notesWithFees([1], [0]), 1).exactMatch).toBe(true);
  });
});

/**
 * Coco's offline selection consults a note's keyset only to order equal notes
 * by fee. It will hand over a note whose keyset the wallet has no record of,
 * or one the wallet already knows is past its NUT-02 `final_expiry`, which the
 * mint need no longer redeem. Neither is sent as it is, by the same rule.
 */
describe('a note whose keyset is missing or has expired', () => {
  it('is not exact when the keyset is not stored', () => {
    const notes = notesWithFees([8], [null]);

    expect(composeSatoshis(notes, 8)).toMatchObject({
      exactMatch: false,
      nearestLower: null,
      nearestUpper: null,
    });
    expect(buildExactOfflineAmountIndex(notes).reachableSums).toEqual([]);
  });

  it('is never offered as an amount Coco would take the withheld note for', () => {
    // The 8 has expired. The two 4s make 8, but Coco takes the 8 for it.
    const notes = notesWithFees([4, 4, 8], [0, 0, 0], [false, false, true]);

    expect(composeSatoshis(notes, 4).exactMatch).toBe(true);
    expect(composeSatoshis(notes, 8)).toMatchObject({
      exactMatch: false,
      nearestLower: 4,
      nearestUpper: null,
    });
    expect(composeSatoshis(notes, 12)).toMatchObject({
      exactMatch: false,
      nearestLower: 4,
      nearestUpper: null,
    });
    expect(buildExactOfflineAmountIndex(notes).reachableSums).toEqual([4]);
    // The balance is still all of it: only what is offered offline changes.
    expect(buildExactOfflineAmountIndex(notes).totalReadyBalance).toBe(16);
  });

  it('among equal notes that cost the same, reads the tie against itself', () => {
    const notes = notesWithFees([4, 4], [0, 0], [false, true]);

    expect(composeSatoshis(notes, 4).exactMatch).toBe(false);
    expect(buildExactOfflineAmountIndex(notes).reachableSums).toEqual([]);
  });

  it('steps past refused amounts to the next one that can be sent, either side', () => {
    // Coco takes the expired 8 for 8 to 15; 7 and 16 need no part of it.
    const notes = notesWithFees(
      [1, 2, 4, 8, 8, 16],
      [0, 0, 0, 0, 0, 0],
      [false, false, false, false, true, false],
    );

    expect(composeSatoshis(notes, 10)).toMatchObject({
      exactMatch: false,
      nearestLower: 7,
      nearestUpper: 16,
    });
  });

  it('leaves the fee rule to the notes that remain', () => {
    // The sound 1 costs its whole value to redeem; the expired one is not counted.
    const notes = notesWithFees([1, 1], [100, 0], [false, true]);

    expect(composeSatoshis(notes, 1).exactMatch).toBe(false);
    expect(composeSatoshis(notes, 2).exactMatch).toBe(false);
  });
});

/**
 * Work, not time. A keyset read that fails withholds every note at a mint,
 * and the amount screen asks about amounts on every keystroke: searching the
 * sums of withheld notes only to reject each one took seconds for 20 notes.
 * Each test counts how often a note's keyset facts are read.
 */
describe('how much is searched', () => {
  const powers = Array.from({ length: 20 }, (_, index) => 2 ** index);
  /** `notes` with its keyset facts behind counters. */
  function counted(amounts: number[], fees: number[], withheld: boolean[]) {
    const reads = { count: 0 };
    const counting = <T extends object>(list: T): T =>
      new Proxy(list, {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key)) reads.count += 1;
          return Reflect.get(target, key, receiver);
        },
      });
    return { notes: notesWithFees([...amounts], counting(fees), counting(withheld)), reads };
  }

  it('searches nothing when every note is withheld', () => {
    const { notes, reads } = counted(
      powers,
      powers.map(() => 0),
      powers.map(() => true),
    );

    expect(composeSatoshis(notes, 600_000)).toMatchObject({
      exactMatch: false,
      nearestLower: null,
      nearestUpper: null,
    });
    expect(buildExactOfflineAmountIndex(notes).reachableSums).toEqual([]);
    // One pass over the notes to leave them out, per call. The sums of 20
    // powers of two number 1,048,575.
    expect(reads.count).toBeLessThanOrEqual(4 * powers.length);
  });

  it('searches only the sound notes when half are withheld', () => {
    const { notes, reads } = counted(
      powers,
      powers.map(() => 0),
      powers.map((_, index) => index % 2 === 1),
    );

    // The sound notes are 1, 4, 16, …: 5 is 4 + 1, 2 is not made.
    expect(composeSatoshis(notes, 5).exactMatch).toBe(true);
    expect(composeSatoshis(notes, 2)).toMatchObject({
      exactMatch: false,
      nearestLower: 1,
      nearestUpper: 4,
    });
    expect(buildExactOfflineAmountIndex(notes).reachableSums).toHaveLength(2 ** 10 - 1);
    expect(reads.count).toBeLessThanOrEqual(6 * 2 * powers.length);
  });

  it('stops looking past withheld notes after a bounded number of amounts', () => {
    // Coco takes the expired 1024 for every amount from 1024 up, so each of
    // the 1,024 sums the sound notes make there is refused in turn.
    const sound = powers.slice(0, 11);
    const notes = notesWithFees(
      [...sound, 1024],
      [...sound.map(() => 0), 0],
      [...sound.map(() => false), true],
    );

    expect(composeSatoshis(notes, 2047)).toMatchObject({
      exactMatch: false,
      nearestLower: null,
      nearestUpper: null,
    });
    // Within the bound, the nearest amount that can be sent is found.
    expect(composeSatoshis(notes, 1030).nearestLower).toBe(1023);
  });

  it('is bounded by the dearest redemption for many sound notes that charge a fee', () => {
    // 64 notes of 1 at 100 ppk: any selection costs at most ceil(6400 / 1000) = 7.
    const count = 64;
    const { notes, reads } = counted(
      Array.from({ length: count }, () => 1),
      Array.from({ length: count }, () => 100),
      Array.from({ length: count }, () => false),
    );

    // 1 is consumed by its fee; so is nothing from 2 up (2 costs 1).
    expect(composeSatoshis(notes, 1)).toMatchObject({
      exactMatch: false,
      nearestLower: null,
      nearestUpper: 2,
    });
    expect(composeSatoshis(notes, 40).exactMatch).toBe(true);
    // At most 2 x (7 + 1) replays of the walk per call, each one sort and one
    // pass: nowhere near the 2^64 subsets.
    const perReplay = count * (2 * Math.ceil(Math.log2(count)) + 2);
    expect(reads.count).toBeLessThanOrEqual(2 * 2 * 8 * perReplay);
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
    // The note whose keyset is not stored is withheld; the others are not.
    expect(byUnit.usd!.withheld).toEqual([true]);
    expect(byUnit.sat!.withheld).toEqual([false, false, false, false]);
  });

  it('withholds a note whose keyset is past its final expiry, at the time asked', () => {
    const dated = [{ id: 'dated', feePpk: 0, finalExpiry: 1_000 }];
    const proofs = [{ id: 'dated', amount: amount(4), unit: 'sat' }];

    expect(groupNotesByUnit(proofs, dated, 999).sat!.withheld).toEqual([false]);
    expect(groupNotesByUnit(proofs, dated, 1_000).sat!.withheld).toEqual([true]);
    // The fee is still the keyset's: Coco orders by it, expired or not.
    expect(groupNotesByUnit(proofs, dated, 1_000).sat!.feesPpk).toEqual([0]);
  });

  it('reads a stored keyset with no fee recorded as free, not as missing', () => {
    const byUnit = groupNotesByUnit(
      [{ id: 'bare', amount: amount(4), unit: 'sat' }],
      [{ id: 'bare' }],
    );
    expect(byUnit.sat!.feesPpk).toEqual([0]);
    expect(byUnit.sat!.withheld).toEqual([false]);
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
