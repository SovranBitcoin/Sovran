/**
 * DO NOT modify tests to make them pass.
 * Tests define expected behavior — they are the specification.
 * If a test fails, fix the implementation, not the test.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * payment-request.test.ts — Payment Request Flow
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Payment requests (creq-prefixed CBOR) are the most information-rich
 * payment format. They specify: target mints, amount, unit, and transport
 * method (HTTP POST or Nostr). When a valid PR is scanned:
 *
 *   1. Parser decodes the CBOR and extracts mint URLs, amount, unit
 *   2. Guards check: trusted mint? sufficient balance?
 *   3. If all clear → auto-route to navigateToPaymentRequest
 *   4. If not → error (with specific reason: MINT_NOT_TRUSTED, etc.)
 *
 * INPUTS.paymentRequestBasic targets MINT1 with amount=100, unit=sat,
 * transport=POST. The machine verifies MINT1 is trusted and has balance.
 *
 * Payment requests skip the proof picker because the amount is fixed
 * (specified in the PR) — the user can't choose to send a different amount.
 * The mint handles proof composition during the send operation.
 *
 * The confirmPaymentRequest step is handled by the machine wrapper:
 * when the UI confirms, it calls executePaymentRequest() which sends
 * ecash to the PR's transport endpoint.
 */

import { describe, it, expect } from 'vitest';
import { createTestMachine, runScenario } from '../_harness';
import { WALLETS, MINT1, INPUTS } from '../_harness/fixtures';
import type { FlowScenario } from '../_harness/types';
import { PaymentRequestRepeatError, PaymentRequestUndeliveredError } from '../../src/errors';

// ---------------------------------------------------------------------------
// Payment request — happy path (matching mint + sufficient balance)
// ---------------------------------------------------------------------------

const PR_HAPPY: FlowScenario = {
  name: 'payment request: matching mint with balance → navigateToPaymentRequest',
  steps: [
    // Execute the payment request string. The machine:
    //   1. Parses CBOR → extracts MINT1, amount=100, unit=sat
    //   2. Checks guards: MINT1 trusted ✓, balance 1000 >= 100 ✓
    //   3. Auto-routes to navigateToPaymentRequest
    { type: 'execute', input: INPUTS.paymentRequestBasic },
  ],
  expect: {
    step: 'navigateToPaymentRequest',
    context: {
      // The decoded payment request string is in context
      paymentRequest: expect.any(String),
      // MINT1 was auto-selected (it's in the PR's mint list and trusted)
      mintUrl: MINT1,
    },
  },
};

describe('payment request — table-driven', () => {
  it.each([PR_HAPPY])('$name', async (scenario) => {
    await runScenario(scenario);
  });
});

// ---------------------------------------------------------------------------
// Payment request — no matching trusted mint
// ---------------------------------------------------------------------------

/**
 * If the payment request specifies mints that the user hasn't trusted,
 * the machine can't fulfill it → routes to error. The user would need
 * to add the mint first, then re-scan.
 */
describe('payment request — no matching mint', () => {
  it('routes to error when no trusted mint matches', async () => {
    // WALLETS.noMints has trustedMintUrls=[] → no intersection with PR's mints
    const tm = createTestMachine({ wallet: WALLETS.noMints });
    await tm.machine.execute(INPUTS.paymentRequestBasic, { reset: true });
    tm.assertStep('error');
  });
});

// ---------------------------------------------------------------------------
// Payment request — insufficient balance
// ---------------------------------------------------------------------------

/**
 * The PR requires 100 sats, but WALLETS.insufficientBalance only has 50.
 * Even though the mint is trusted, there's not enough ecash to send.
 */
describe('payment request — insufficient balance', () => {
  it('routes to error when balance below PR amount', async () => {
    const tm = createTestMachine({ wallet: WALLETS.insufficientBalance });
    await tm.machine.execute(INPUTS.paymentRequestBasic, { reset: true });
    tm.assertStep('error');
  });
});

// ---------------------------------------------------------------------------
// Payment request never shows proof selector
// ---------------------------------------------------------------------------

/**
 * Payment requests have a fixed amount — the user can't round down or up.
 * The mint handles proof composition during the send operation, so the
 * proof picker is never shown, even with non-exact proof denominations.
 */
describe('payment request — no proof selector', () => {
  it('skips chooseProofs even with non-exact proof amounts', async () => {
    const tm = createTestMachine({ wallet: WALLETS.noExactProofs });
    await tm.machine.execute(INPUTS.paymentRequestBasic, { reset: true });
    expect(tm.machine.getStep()).not.toBe('chooseProofs');
  });
});

// ---------------------------------------------------------------------------
// Payment request — confirmPaymentRequest operation
// ---------------------------------------------------------------------------

/**
 * After the machine reaches navigateToPaymentRequest, the UI shows a
 * confirmation screen. When the user taps "Confirm", the machine calls
 * confirmPaymentRequest() which triggers the executePaymentRequest
 * operation.
 *
 * This test uses a custom operation override to verify the operation
 * is actually called with the right parameters.
 */
describe('payment request — confirmPaymentRequest', () => {
  it('calls executePaymentRequest operation', async () => {
    const tm = createTestMachine({
      operations: {
        // Custom operation that returns a mock history entry
        executePaymentRequest: async () => ({
          historyEntry: JSON.stringify({ id: 'pr-1', type: 'send', state: 'pending' }),
        }),
      },
    });
    await tm.machine.execute(INPUTS.paymentRequestBasic, { reset: true });

    tm.assertStep('navigateToPaymentRequest');
    await tm.machine.confirmPaymentRequest();
    // Verify the operation was called (recorded by the harness)
    const opCall = tm.operationCalls.find((c) => c.name === 'executePaymentRequest');
    expect(opCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// confirmPaymentRequest — notification sequence
// ---------------------------------------------------------------------------

/**
 * After the user confirms a payment request, the machine must fire
 * notifications in the same multi-stage sequence as melt:
 *   1. onPaymentProcessing — shows "Payment request sent / Waiting..."
 *   2. onPaymentConfirmed (success) or onPaymentFailed (error)
 *
 * This sequence drives the multi-stage toast: the same toast transitions
 * from "Processing..." to "Claimed by recipient" without creating a
 * second notification.
 */
describe('payment request — confirmPaymentRequest notification sequence', () => {
  it('fires onPaymentProcessing then onPaymentConfirmed on success', async () => {
    const tm = createTestMachine();
    await tm.machine.execute(INPUTS.paymentRequestBasic, { reset: true });
    tm.assertStep('navigateToPaymentRequest');

    await tm.machine.confirmPaymentRequest();

    const processing = tm.notificationCalls.find((c) => c.key === 'onPaymentProcessing');
    expect(processing).toBeTruthy();
    expect(processing!.data).toMatchObject({
      variant: 'paymentRequest',
      mintUrl: MINT1,
      unit: 'sat',
    });

    const confirmed = tm.notificationCalls.find((c) => c.key === 'onPaymentConfirmed');
    expect(confirmed).toBeTruthy();
    expect(confirmed!.data).toMatchObject({
      variant: 'paymentRequest',
      mintUrl: MINT1,
      unit: 'sat',
    });

    // historyEntry must be parseable JSON with an id for store correlation
    const historyEntry = (confirmed!.data as Record<string, unknown>).historyEntry;
    expect(typeof historyEntry).toBe('string');
    const parsed = JSON.parse(historyEntry as string);
    expect(typeof parsed.id).toBe('string');

    // Processing must come before confirmed
    const processingIdx = tm.notificationCalls.findIndex((c) => c.key === 'onPaymentProcessing');
    const confirmedIdx = tm.notificationCalls.findIndex((c) => c.key === 'onPaymentConfirmed');
    expect(processingIdx).toBeLessThan(confirmedIdx);
  });

  it('fires onPaymentProcessing then onPaymentFailed on error', async () => {
    const tm = createTestMachine({
      operations: {
        executePaymentRequest: async () => {
          throw new Error('Transport unreachable');
        },
      },
    });
    await tm.machine.execute(INPUTS.paymentRequestBasic, { reset: true });
    tm.assertStep('navigateToPaymentRequest');

    await tm.machine.confirmPaymentRequest();

    const processing = tm.notificationCalls.find((c) => c.key === 'onPaymentProcessing');
    expect(processing).toBeTruthy();

    const failed = tm.notificationCalls.find((c) => c.key === 'onPaymentFailed');
    expect(failed).toBeTruthy();
    expect(failed!.data).toMatchObject({
      variant: 'paymentRequest',
      message: expect.any(String),
    });

    // No confirmed notification should exist
    const confirmed = tm.notificationCalls.find((c) => c.key === 'onPaymentConfirmed');
    expect(confirmed).toBeUndefined();
  });

  it('calls executePaymentRequest with correct arguments', async () => {
    const tm = createTestMachine();
    await tm.machine.execute(INPUTS.paymentRequestBasic, { reset: true });

    await tm.machine.confirmPaymentRequest();

    const opCall = tm.operationCalls.find((c) => c.name === 'executePaymentRequest');
    expect(opCall).toBeTruthy();
    const request = opCall!.args[0] as { mintUrl: string; paymentRequest: unknown; unit: string };
    expect(request.mintUrl).toBe(MINT1);
    expect(typeof request.paymentRequest).toBe('string');
    expect(request.unit).toBe('sat');
  });

  it('full success sequence: onPaymentProcessing → onPaymentConfirmed → onTransactionCreated', async () => {
    const tm = createTestMachine();
    await tm.machine.execute(INPUTS.paymentRequestBasic, { reset: true });

    // Clear notifications from the routing phase (onScanResolved fires during execute)
    tm.notificationCalls.length = 0;

    await tm.machine.confirmPaymentRequest();

    const keys = tm.notificationCalls.map((c) => c.key);
    expect(keys).toEqual([
      'onPaymentProcessing',
      'onPaymentConfirmed',
      'onTransactionCreated',
    ]);
  });

  it('onTransactionCreated carries type=send with transactionId, mintUrl, unit', async () => {
    const tm = createTestMachine();
    await tm.machine.execute(INPUTS.paymentRequestBasic, { reset: true });
    await tm.machine.confirmPaymentRequest();

    const txCreated = tm.notificationCalls.find((c) => c.key === 'onTransactionCreated');
    expect(txCreated!.data).toMatchObject({
      type: 'send',
      mintUrl: MINT1,
      unit: 'sat',
      transactionId: expect.any(String),
    });
  });

  it('full failure sequence: only onPaymentProcessing → onPaymentFailed (no txCreated)', async () => {
    const tm = createTestMachine({
      operations: {
        executePaymentRequest: async () => { throw new Error('Transport down'); },
      },
    });
    await tm.machine.execute(INPUTS.paymentRequestBasic, { reset: true });

    tm.notificationCalls.length = 0;

    await tm.machine.confirmPaymentRequest();

    const keys = tm.notificationCalls.map((c) => c.key);
    expect(keys).toEqual([
      'onPaymentProcessing',
      'onPaymentFailed',
    ]);
  });
});

// ---------------------------------------------------------------------------
// A confirm tap after the payment request was delivered
// ---------------------------------------------------------------------------

/**
 * A delivered payment request keeps the step on navigateToPaymentRequest with
 * the historyEntry attached. A second confirm must not send again; a confirm
 * after a failed attempt is a retry and must still run.
 */
describe('payment request — confirm after delivery', () => {
  it('does not send again when confirm is tapped after a delivered send', async () => {
    const tm = createTestMachine();
    await tm.machine.execute(INPUTS.paymentRequestBasic, { reset: true });
    expect((await tm.machine.confirmPaymentRequest()).kind).toBe('delivered');

    expect((await tm.machine.confirmPaymentRequest()).kind).toBe('ignored');

    expect(tm.operationCalls.filter((c) => c.name === 'executePaymentRequest')).toHaveLength(1);
    tm.assertStep('navigateToPaymentRequest');
  });

  it('sends when the mint list is opened and closed before the first confirm', async () => {
    const tm = createTestMachine();
    await tm.machine.execute(INPUTS.paymentRequestBasic, { reset: true });
    await tm.machine.requestMintSelector();
    tm.assertStep('selectMint');

    expect((await tm.machine.confirmPaymentRequest()).kind).toBe('delivered');

    expect(tm.operationCalls.filter((c) => c.name === 'executePaymentRequest')).toHaveLength(1);
    tm.assertStep('navigateToPaymentRequest');
    expect((await tm.machine.confirmPaymentRequest()).kind).toBe('ignored');
  });

  it('does not send again when the mint list is opened and closed after a delivered send', async () => {
    const tm = createTestMachine();
    await tm.machine.execute(INPUTS.paymentRequestBasic, { reset: true });
    expect((await tm.machine.confirmPaymentRequest()).kind).toBe('delivered');

    await tm.machine.requestMintSelector();
    expect((await tm.machine.confirmPaymentRequest()).kind).toBe('ignored');

    expect(tm.operationCalls.filter((c) => c.name === 'executePaymentRequest')).toHaveLength(1);
    tm.assertStep('navigateToPaymentRequest');
  });

  it('offers no other way to pay when the ecash left and could not be taken back', async () => {
    const tm = createTestMachine({
      operations: {
        executePaymentRequest: async () => {
          throw new PaymentRequestUndeliveredError('op-9', new Error('relay down'));
        },
      },
    });
    await tm.machine.execute(`bitcoin:?lightning=${INPUTS.bolt11WithAmount}&creq=${INPUTS.paymentRequestBasic}`, { reset: true });
    tm.assertStep('chooseOption');
    const request = tm.machine.getContext().parsed!.options.find((o) => o.kind === 'paymentRequest')!;
    await tm.machine.chooseOption(request);
    tm.assertStep('navigateToPaymentRequest');

    expect((await tm.machine.confirmPaymentRequest()).kind).toBe('undelivered');

    tm.assertStep('navigateToPaymentRequest');
    // The recipient may still claim it, so it is not reported as a plain failure.
    expect(tm.notificationCalls.find((c) => c.key === 'onPaymentFailed')?.data).toMatchObject({
      outcomeUnknown: true,
    });
  });

  it('keeps the preview instead of falling back when an earlier POST may have paid the request', async () => {
    const message = 'An earlier payment for this request is still unconfirmed.';
    const tm = createTestMachine({
      operations: {
        executePaymentRequest: async () => {
          throw new PaymentRequestRepeatError(message);
        },
      },
    });
    await tm.machine.execute(`bitcoin:?lightning=${INPUTS.bolt11WithAmount}&creq=${INPUTS.paymentRequestBasic}`, { reset: true });
    tm.assertStep('chooseOption');
    const request = tm.machine.getContext().parsed!.options.find((o) => o.kind === 'paymentRequest')!;
    await tm.machine.chooseOption(request);

    expect(await tm.machine.confirmPaymentRequest()).toEqual({ kind: 'failed' });
    tm.assertStep('navigateToPaymentRequest');
    expect(tm.notificationCalls.find((c) => c.key === 'onPaymentFailed')?.data).toMatchObject({
      authored: true,
      message,
    });
  });

  it('does not send again, from the same mint or another, once ecash left and could not be taken back', async () => {
    let attempts = 0;
    const tm = createTestMachine({
      operations: {
        executePaymentRequest: async () => {
          attempts += 1;
          throw new PaymentRequestUndeliveredError('op-9', new Error('relay down'));
        },
      },
    });
    await tm.machine.execute(INPUTS.paymentRequestBasic, { reset: true });
    expect((await tm.machine.confirmPaymentRequest()).kind).toBe('undelivered');

    expect((await tm.machine.confirmPaymentRequest()).kind).toBe('ignored');
    await tm.machine.requestMintSelector();
    expect((await tm.machine.confirmPaymentRequest()).kind).toBe('ignored');

    expect(attempts).toBe(1);
    tm.assertStep('navigateToPaymentRequest');
  });

  it('sends again when confirm is tapped after a failed attempt', async () => {
    let attempts = 0;
    const tm = createTestMachine({
      operations: {
        executePaymentRequest: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error('Transport down');
          return { historyEntry: JSON.stringify({ id: 'pr-1', type: 'send', state: 'pending' }) };
        },
      },
    });
    await tm.machine.execute(INPUTS.paymentRequestBasic, { reset: true });
    expect((await tm.machine.confirmPaymentRequest()).kind).toBe('failed');

    expect((await tm.machine.confirmPaymentRequest()).kind).toBe('delivered');
    expect(attempts).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// A request without a transport: the token is handed over in person
// ---------------------------------------------------------------------------

describe('payment request — no transport', () => {
  it('shows the token to hand over instead of reporting a delivery', async () => {
    const historyEntry = JSON.stringify({
      id: 'send:op-1',
      type: 'send',
      state: 'pending',
      operationId: 'op-1',
      token: { mint: MINT1, unit: 'sat', proofs: [] },
    });
    const tm = createTestMachine({
      operations: {
        executePaymentRequest: async () => ({ historyEntry, handOver: true }),
      },
    });
    await tm.machine.execute(INPUTS.paymentRequestBasic, { reset: true });
    tm.assertStep('navigateToPaymentRequest');

    const outcome = await tm.machine.confirmPaymentRequest();

    expect(outcome).toEqual({ kind: 'handOver' });
    // Its own completion, never the generic `sendComplete`: that step's
    // handler routes a finished send to whoever it was addressed to (a
    // contact's DM), and this token is addressed to nobody.
    tm.assertStep('paymentRequestHandOver');
    expect(tm.handlerCalls.at(-1)).toEqual({
      step: 'paymentRequestHandOver',
      data: { historyEntry },
    });
    expect(tm.handlerCalls.some((c) => c.step === 'sendComplete')).toBe(false);
    // Pay opened a processing indicator as a payment request. The hand-over
    // closes that same indicator (same variant, mint, amount and unit),
    // without a success: nothing was delivered, the token screen says what to
    // do. It is never reported as confirmed, under any variant.
    const said = (key: string) => tm.notificationCalls.filter((c) => c.key === key);
    const [opened] = said('onPaymentProcessing').map((c) => c.data as { previewId: string });
    const identity = {
      previewId: opened!.previewId,
      variant: 'paymentRequest',
      mintUrl: MINT1,
      amount: 100,
      unit: 'sat',
    };
    expect(said('onPaymentProcessing').map((c) => c.data)).toEqual([identity]);
    expect(said('onPaymentHandedOver').map((c) => c.data)).toEqual([identity]);
    expect(said('onPaymentCancelled').map((c) => c.data)).toEqual([identity]);
    expect(said('onPaymentConfirmed')).toEqual([]);
    expect(said('onPaymentFailed')).toEqual([]);
    // The send is still announced as a transaction, for its scan provenance.
    expect(said('onTransactionCreated').map((c) => c.data)).toMatchObject([
      { transactionId: 'send:op-1', type: 'send' },
    ]);
    // The token is out: a second Pay does nothing.
    expect(await tm.machine.confirmPaymentRequest()).toEqual({ kind: 'ignored' });
    expect(tm.operationCalls.filter((c) => c.name === 'executePaymentRequest')).toHaveLength(1);
    // Nor does an amount entered on a screen left underneath carry this
    // flow on: the token is made, and only another flow leaves it.
    await tm.machine.enterAmount({ value: 5, unit: 'sat' }, MINT1);
    tm.assertStep('paymentRequestHandOver');
    expect(tm.handlerCalls.at(-1)?.step).toBe('paymentRequestHandOver');
  });
});
