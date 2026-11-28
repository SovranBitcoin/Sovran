/**
 * DO NOT modify tests to make them pass.
 * Tests define expected behavior — they are the specification.
 * If a test fails, fix the implementation, not the test.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * recipient-address-recheck.test.ts — a contact's Lightning address is re-read
 * when it is about to be paid
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Paying a contact pays the Lightning address in their profile. The address
 * the flow starts with can be a day old, or older: it came from a cache, or
 * from the row the person was picked from. People change and remove
 * addresses, so the address is re-read from a fresh, signature-checked
 * profile at the moment the pay screen is prepared, beside the melt quote
 * (`operations.recheckRecipientLightningTarget`), and again whenever a new
 * quote is made at Pay.
 *
 *   unchanged   → pay it
 *   changed     → quote and show the NEW address, tell the user; Pay confirms it
 *   removed     → stop, nothing is quoted against or paid
 *   unchecked   → pay it (a checked profile named it), and tell the user
 *   unverified  → stop
 *   a throw     → stop
 */

import { describe, it, expect } from 'vitest';
import { createTestMachine } from '../_harness';
import { MINT1 } from '../_harness/fixtures';
import type {
  MeltQuotePreview,
  RecipientLightningTargetCheck,
  StepDataMap,
} from '../../src/machine/types';

const RECIPIENT = 'a'.repeat(64);
const OLD = 'alice@old.example';
const NEW = 'alice@new.example';

function quoteFor(meltTarget: string, quoteId = `quote-${meltTarget}`): MeltQuotePreview {
  return {
    quoteId,
    quoteAmount: 200,
    feeReserve: 2,
    unit: 'sat',
    method: 'bolt11',
    mintUrl: MINT1,
    meltTarget,
    flowAmount: 200,
  };
}

function machineWhereRecheckSays(
  verdict: RecipientLightningTargetCheck | (() => Promise<RecipientLightningTargetCheck>),
  quoteMelt: (request: { meltTarget: string }) => Promise<MeltQuotePreview> = async ({ meltTarget }) =>
    quoteFor(meltTarget),
) {
  return createTestMachine({
    operations: {
      quoteMelt,
      recheckRecipientLightningTarget: typeof verdict === 'function' ? verdict : async () => verdict,
    },
  });
}

/** Pick the contact, enter an amount, choose Lightning: the pay screen is prepared. */
async function payContact(tm: ReturnType<typeof createTestMachine>, meltTarget = OLD) {
  await tm.machine.startSendEcash({ reset: true, recipientPubkey: RECIPIENT, meltTarget });
  await tm.machine.enterAmount({ value: 200, unit: 'sat' }, MINT1, {
    destination: 'meltQuote',
    meltQuoteMethod: 'bolt11',
    meltTarget,
    recipientPubkey: RECIPIENT,
  });
}

const preview = (tm: ReturnType<typeof createTestMachine>) =>
  tm.handlerCalls.filter((call) => call.step === 'navigateToMeltPreview').at(-1)!
    .data as StepDataMap['navigateToMeltPreview'];
const calls = (tm: ReturnType<typeof createTestMachine>, name: string) =>
  tm.operationCalls.filter((call) => call.name === name);

describe('a contact’s Lightning address is re-read before it is paid', () => {
  it('asks about this person and the address in hand as the pay screen is prepared', async () => {
    const tm = machineWhereRecheckSays({ status: 'unchanged' });
    await payContact(tm);
    tm.assertStep('navigateToMeltPreview');
    expect(calls(tm, 'recheckRecipientLightningTarget').map((call) => call.args)).toEqual([
      [{ recipientPubkey: RECIPIENT, meltTarget: OLD }],
    ]);
    expect(preview(tm)).toMatchObject({ meltTarget: OLD, meltQuote: { quoteId: `quote-${OLD}` } });
    expect(preview(tm).recipientTargetNotice).toBeUndefined();
  });

  it('pays the address unchanged when the profile still names it', async () => {
    const tm = machineWhereRecheckSays({ status: 'unchanged' });
    await payContact(tm);
    await tm.machine.confirmMelt();
    expect(calls(tm, 'executeMelt')[0]!.args).toEqual([
      { mintUrl: MINT1, meltTarget: OLD, amount: 200, unit: 'sat', quoteId: `quote-${OLD}` },
    ]);
  });

  it('a changed address is the one quoted, shown and paid, and the user is told what it replaced', async () => {
    const tm = machineWhereRecheckSays({ status: 'changed', meltTarget: NEW });
    await payContact(tm);
    tm.assertStep('navigateToMeltPreview');
    expect(preview(tm)).toMatchObject({
      meltTarget: NEW,
      meltQuote: { quoteId: `quote-${NEW}`, meltTarget: NEW },
      recipientTargetNotice: { kind: 'changed', previous: OLD },
    });
    expect(tm.machine.getContext().meltTarget).toBe(NEW);
    // Nothing is paid until the user confirms on the screen that shows it.
    expect(calls(tm, 'executeMelt')).toHaveLength(0);

    await tm.machine.confirmMelt();
    expect(calls(tm, 'executeMelt')[0]!.args).toEqual([
      { mintUrl: MINT1, meltTarget: NEW, amount: 200, unit: 'sat', quoteId: `quote-${NEW}` },
    ]);
  });

  it('never executes against the quote made for the address that was replaced', async () => {
    const tm = machineWhereRecheckSays({ status: 'changed', meltTarget: NEW });
    await payContact(tm);
    await tm.machine.confirmMelt();
    const paid = calls(tm, 'executeMelt').map((call) => (call.args as [{ quoteId?: string }])[0].quoteId);
    expect(paid).toEqual([`quote-${NEW}`]);
  });

  it('a changed address replaces an npub.cash fallback, which is no longer flagged as one', async () => {
    const tm = machineWhereRecheckSays({ status: 'changed', meltTarget: NEW });
    await tm.machine.startSendEcash({
      reset: true,
      recipientPubkey: RECIPIENT,
      meltTarget: 'npub1xyz@npub.cash',
      meltTargetIsNpcFallback: true,
    });
    await tm.machine.enterAmount({ value: 200, unit: 'sat' }, MINT1, {
      destination: 'meltQuote',
      meltQuoteMethod: 'bolt11',
      meltTarget: 'npub1xyz@npub.cash',
      meltTargetIsNpcFallback: true,
      recipientPubkey: RECIPIENT,
    });
    expect(tm.machine.getContext()).toMatchObject({ meltTarget: NEW });
    expect(tm.machine.getContext().meltTargetIsNpcFallback).toBeUndefined();
  });

  it('a removed address stops the payment with a message, and nothing is paid', async () => {
    const tm = machineWhereRecheckSays({ status: 'removed' });
    await payContact(tm);
    tm.assertStep('error');
    const error = tm.handlerCalls.at(-1)!.data as StepDataMap['error'];
    expect(error.code).toBe('RECIPIENT_ADDRESS_REMOVED');
    expect(error.message).toMatch(/removed the Lightning address/);
    expect(tm.notificationCalls.map((call) => call.key)).toContain('RECIPIENT_ADDRESS_REMOVED');
    expect(tm.handlerCalls.some((call) => call.step === 'navigateToMeltPreview')).toBe(false);
    await tm.machine.confirmMelt();
    expect(calls(tm, 'executeMelt')).toHaveLength(0);
  });

  it('offline with an address a checked profile named: pays it and says it was not re-checked', async () => {
    const tm = machineWhereRecheckSays({ status: 'unchecked' });
    await payContact(tm);
    tm.assertStep('navigateToMeltPreview');
    expect(preview(tm)).toMatchObject({
      meltTarget: OLD,
      recipientTargetNotice: { kind: 'unchecked' },
    });
    await tm.machine.confirmMelt();
    expect(calls(tm, 'executeMelt')[0]!.args).toMatchObject([{ meltTarget: OLD }]);
  });

  it('offline with nothing checked behind the address: stops', async () => {
    const tm = machineWhereRecheckSays({ status: 'unverified' });
    await payContact(tm);
    tm.assertStep('error');
    expect((tm.handlerCalls.at(-1)!.data as StepDataMap['error']).code).toBe(
      'RECIPIENT_ADDRESS_UNVERIFIED',
    );
    await tm.machine.confirmMelt();
    expect(calls(tm, 'executeMelt')).toHaveLength(0);
  });

  it('a re-check that throws is not a pass', async () => {
    const tm = machineWhereRecheckSays(async () => {
      throw new Error('boom');
    });
    await payContact(tm);
    tm.assertStep('error');
    expect((tm.handlerCalls.at(-1)!.data as StepDataMap['error']).code).toBe(
      'RECIPIENT_ADDRESS_UNVERIFIED',
    );
  });

  it('an address the user typed is left alone: the app says the re-check does not apply', async () => {
    const tm = machineWhereRecheckSays({ status: 'notApplicable' });
    await payContact(tm, 'typed@example.com');
    tm.assertStep('navigateToMeltPreview');
    expect(preview(tm).meltTarget).toBe('typed@example.com');
    expect(preview(tm).recipientTargetNotice).toBeUndefined();
  });

  it('is not asked when there is no person behind the target', async () => {
    const tm = machineWhereRecheckSays({ status: 'removed' });
    await tm.machine.startSendEcash({ reset: true, meltTarget: OLD });
    await tm.machine.enterAmount({ value: 200, unit: 'sat' }, MINT1, {
      destination: 'meltQuote',
      meltQuoteMethod: 'bolt11',
      meltTarget: OLD,
    });
    tm.assertStep('navigateToMeltPreview');
    expect(calls(tm, 'recheckRecipientLightningTarget')).toHaveLength(0);
  });

  it('runs beside the quote: the pay screen waits for the slower of the two, not their sum', async () => {
    const order: string[] = [];
    let releaseQuote!: () => void;
    let releaseCheck!: () => void;
    const tm = machineWhereRecheckSays(
      () =>
        new Promise((resolve) => {
          order.push('recheck started');
          releaseCheck = () => resolve({ status: 'unchanged' });
        }),
      ({ meltTarget }) =>
        new Promise((resolve) => {
          order.push('quote started');
          releaseQuote = () => resolve(quoteFor(meltTarget));
        }),
    );
    const paying = payContact(tm);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Both are in flight before either has answered.
    expect(order.sort()).toEqual(['quote started', 'recheck started']);
    releaseCheck();
    releaseQuote();
    await paying;
    tm.assertStep('navigateToMeltPreview');
  });

  it('re-reads the address again when an expired quote is replaced at Pay', async () => {
    let quotes = 0;
    let verdict: RecipientLightningTargetCheck = { status: 'unchanged' };
    const tm = machineWhereRecheckSays(
      async () => verdict,
      async ({ meltTarget }) => ({
        ...quoteFor(meltTarget, `quote-${++quotes}`),
        // The first quote is already expired when Pay is tapped.
        expiresAt: quotes === 1 ? 1 : Math.floor(Date.now() / 1000) + 3600,
      }),
    );
    await payContact(tm);
    // While the screen sat open, the person changed their address.
    verdict = { status: 'changed', meltTarget: NEW };
    await tm.machine.confirmMelt();
    // The first tap paid nothing: it showed the new address and a new quote.
    expect(calls(tm, 'executeMelt')).toHaveLength(0);
    expect(preview(tm)).toMatchObject({
      meltTarget: NEW,
      recipientTargetNotice: { kind: 'changed', previous: OLD },
    });
    verdict = { status: 'unchanged' };
    await tm.machine.confirmMelt();
    expect(calls(tm, 'executeMelt')[0]!.args).toMatchObject([{ meltTarget: NEW }]);
  });

  it('stops at Pay when the address was removed while an expired quote sat on screen', async () => {
    let quotes = 0;
    let verdict: RecipientLightningTargetCheck = { status: 'unchanged' };
    const tm = machineWhereRecheckSays(
      async () => verdict,
      async ({ meltTarget }) => ({ ...quoteFor(meltTarget, `quote-${++quotes}`), expiresAt: 1 }),
    );
    await payContact(tm);
    verdict = { status: 'removed' };
    await tm.machine.confirmMelt();
    tm.assertStep('error');
    expect(calls(tm, 'executeMelt')).toHaveLength(0);
    expect(tm.notificationCalls.map((call) => call.key)).toContain('RECIPIENT_ADDRESS_REMOVED');
  });
});
