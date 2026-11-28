/**
 * A payment is in one unit from its first screen to its debit. The wallet's
 * `proofAmounts` is the ACTIVE unit's view and follows the unit switcher, so a
 * payment that read it could be checked against another unit's notes after a
 * switch under the open amount screen, while still debiting its own unit.
 * The machine reads the payment's own unit instead (`heldNotes`).
 */
import { describe, expect, it } from 'vitest';

import { heldNotes, notesUnavailableAt } from '../../src/heldNotes';
import type { WalletContext } from '../../src/types';
import { createTestMachine } from '../_harness';
import { MINT1, WALLETS } from '../_harness/fixtures';

const NOTES = { sat: { [MINT1]: [2, 4] }, usd: { [MINT1]: [8] } };

/** The tracker's snapshot as it reads with `unit` active. */
function walletWith(unit: 'sat' | 'usd'): WalletContext {
  return {
    ...WALLETS.singleMint,
    mintBalances: { [MINT1]: unit === 'sat' ? 6 : 8 },
    unitBalances: { sat: { [MINT1]: 6 }, usd: { [MINT1]: 8 } },
    proofAmounts: { [MINT1]: NOTES[unit][MINT1] },
    proofAmountsByUnit: NOTES,
  };
}

describe('the notes a payment is checked against', () => {
  it('are its own unit\'s after the active unit is switched mid-flow', async () => {
    let active: 'sat' | 'usd' = 'sat';
    const tm = createTestMachine({
      offline: true,
      getContext: () => walletWith(active),
    });
    await tm.machine.startSendEcash();
    // The unit switcher, with the amount screen open.
    active = 'usd';
    await tm.machine.enterAmount({ value: 4, unit: 'sat' }, MINT1);

    // 4 sats is the 4-sat note. Against the 8-cent note it would have been
    // "pick 8 instead", for a debit that is still in sats.
    tm.assertStep('sendComplete');
    expect(
      tm.operationCalls.find((call) => call.name === 'executeOfflineSend')
        ?.args[0],
    ).toMatchObject({ mintUrl: MINT1, amount: 4, unit: 'sat' });
  });

  it('never offers another unit\'s note as the nearest amount', async () => {
    let active: 'sat' | 'usd' = 'sat';
    const tm = createTestMachine({
      offline: true,
      getContext: () => walletWith(active),
    });
    await tm.machine.startSendEcash();
    active = 'usd';
    await tm.machine.enterAmount({ value: 5, unit: 'sat' }, MINT1);

    tm.assertStep('chooseProofs');
    expect(tm.handlerCalls.at(-1)?.data).toMatchObject({
      proofAmounts: [2, 4],
      suggestions: { roundDown: { amount: 4 }, roundUp: { amount: 6 } },
    });
  });
});

describe('heldNotes', () => {
  it('reads the named unit whatever unit is active', () => {
    expect(heldNotes(walletWith('usd'), MINT1, 'sat')).toEqual([2, 4]);
    expect(heldNotes(walletWith('sat'), MINT1, 'USD')).toEqual([8]);
    expect(heldNotes(walletWith('sat'), MINT1, 'eur')).toEqual([]);
    expect(heldNotes(walletWith('sat'), undefined, 'sat')).toEqual([]);
  });

  it('reads a host that publishes no per-unit view as single-unit', () => {
    const { proofAmountsByUnit: _dropped, ...legacy } = walletWith('sat');
    expect(heldNotes(legacy, MINT1, 'sat')).toEqual([2, 4]);
  });

  it('keeps the context\'s own array, so readers can memoise on it', () => {
    const context = walletWith('sat');
    expect(heldNotes(context, MINT1, 'sat')).toBe(NOTES.sat[MINT1]);
  });

  it('tells unread notes from none', () => {
    const unread = { ...walletWith('sat'), notesUnavailable: [MINT1] };
    expect(notesUnavailableAt(unread, MINT1)).toBe(true);
    expect(notesUnavailableAt(walletWith('sat'), MINT1)).toBe(false);
    expect(notesUnavailableAt(unread, undefined)).toBe(false);
  });
});
