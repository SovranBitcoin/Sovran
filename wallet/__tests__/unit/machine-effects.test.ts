import { NetworkError, OfflineSendError } from '@cashu/coco-core';
import { describe, expect, it, vi } from 'vitest';

import { SendHeldError } from '../../src/errors';
import {
  runConfirmMeltEffect,
  runConfirmPaymentRequestEffect,
  runConfirmSendEffect,
  runMintListEnrichmentEffect,
  runMintReviewInfoEffect,
  runMintQuoteEffect,
  runNfcWriteBackEffect,
  runRecipientProfileEffect,
  runRecipientPubkeyEffect,
} from '../../src/machine/effects';
import { markReservationHeld, PaymentSupersededError, RESERVATION_HELD } from '../../src/errors';
import type { StepDataMap } from '../../src/machine/types';

const mintQuoteData: StepDataMap['createMintQuote'] = {
  mintUrl: 'https://mint.example',
  amount: 123,
  unit: 'sat',
};

const confirmSendData: StepDataMap['confirmSend'] = {
  mintUrl: 'https://mint.example',
  amount: 100,
};

const confirmMeltData: StepDataMap['navigateToMeltPreview'] = {
  localPreviewId: 'melt-preview-1',
  mintUrl: 'https://mint.example',
  meltTarget: 'lnurl1target',
  amount: 250,
  unit: 'sat',
  phase: { kind: 'preview' },
};

const confirmPaymentRequestData: StepDataMap['navigateToPaymentRequest'] = {
  mintUrl: 'https://mint.example',
  paymentRequest: 'creq1request',
  amount: 250,
  unit: 'sat',
  phase: { kind: 'preview' },
};

const reviewMintData: StepDataMap['reviewMint'] = {
  mintUrl: 'https://mint.example',
  token: 'cashu-token',
};

const openMintData: StepDataMap['openMint'] = {
  url: 'https://mint.example',
};

const selectMintData: StepDataMap['selectMint'] = {
  candidates: [{ mintUrl: 'https://mint.example', balance: 100 }],
  unit: 'sat',
};

const mintReviewInfo = {
  mintUrl: 'https://mint.example',
  displayName: 'Example Mint',
  balance: 0,
  unit: 'sat',
  isPreferred: false,
  isTrusted: false,
};

const recipientProfile = {
  displayName: 'Alice',
  avatarUrl: 'https://example.com/alice.png',
  nip05: 'alice@example.com',
};

const sendContext = {
  unit: 'sat',
  rawInput: 'cashu:input',
  source: 'qr' as const,
};

function sendHistoryEntry(id: string): string {
  return JSON.stringify({ id, type: 'send' });
}

function meltHistoryEntry(id: string): string {
  return JSON.stringify({ id, type: 'melt', state: 'PAID' });
}

function paymentRequestHistoryEntry(id: string): string {
  return JSON.stringify({ id, type: 'send', state: 'pending' });
}

function mintFetchError(): Error {
  const error = new Error('Mint unreachable');
  error.name = 'MintFetchError';
  return error;
}

describe('runMintQuoteEffect', () => {
  it('creates a mint quote result and transaction-created notification', async () => {
    const executeMintQuote = vi.fn(async () => ({
      historyEntry: JSON.stringify({ id: 'mint-entry-1', type: 'mint' }),
    }));

    const result = await runMintQuoteEffect({
      data: mintQuoteData,
      operations: { executeMintQuote },
      context: { unit: 'sat', rawInput: 'cashu:input', source: 'qr' },
      getOffline: () => false,
      getLocale: () => 'en',
      isStale: () => false,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    expect(executeMintQuote).toHaveBeenCalledWith({ mintUrl: 'https://mint.example', amount: 123, unit: 'sat' });
    expect(result.value).toMatchObject({
      kind: 'completed',
      step: 'mintQuoteCreated',
      data: {
        historyEntry: expect.any(String),
        unit: 'sat',
      },
      notifications: [
        {
          type: 'onTransactionCreated',
          data: {
            transactionId: 'mint-entry-1',
            type: 'mint',
            mintUrl: 'https://mint.example',
            amount: 123,
            unit: 'sat',
            rawInput: 'cashu:input',
            source: 'qr',
          },
        },
      ],
    });
  });

  it('returns a stale result when the operation resolves after reset', async () => {
    const result = await runMintQuoteEffect({
      data: mintQuoteData,
      operations: {
        executeMintQuote: async () => ({
          historyEntry: JSON.stringify({ id: 'late-mint-entry', type: 'mint' }),
        }),
      },
      context: { unit: 'sat' },
      getOffline: () => false,
      getLocale: () => 'en',
      isStale: (op) => op === 'executeMintQuote',
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value).toEqual({ kind: 'stale' });
  });

  it('does not call executeMintQuote when offline', async () => {
    const executeMintQuote = vi.fn(async () => ({
      historyEntry: JSON.stringify({ id: 'mint-entry-1', type: 'mint' }),
    }));

    const result = await runMintQuoteEffect({
      data: mintQuoteData,
      operations: { executeMintQuote },
      context: { unit: 'sat' },
      getOffline: () => true,
      getLocale: () => 'en',
      isStale: () => false,
    });

    expect(result.isErr()).toBe(true);
    expect(executeMintQuote).not.toHaveBeenCalled();
    if (result.isOk()) return;
    expect(result.error.data).toMatchObject({
      code: 'MINT_QUOTE_FAILED',
      data: { mintUnreachable: true },
    });
  });
});

describe('recipient identity effects', () => {
  it('resolves a lightning-address target to a recipient pubkey', async () => {
    const resolveRecipientPubkey = vi.fn(async () => 'a'.repeat(64));

    const result = await runRecipientPubkeyEffect({
      target: 'alice@example.com',
      operation: resolveRecipientPubkey,
      isStale: () => false,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(resolveRecipientPubkey).toHaveBeenCalledWith('alice@example.com');
    expect(result.value).toEqual({
      kind: 'resolved',
      target: 'alice@example.com',
      pubkey: 'a'.repeat(64),
    });
  });

  it('returns empty when recipient pubkey resolution has no identity', async () => {
    const result = await runRecipientPubkeyEffect({
      target: 'cashu-token',
      operation: async () => null,
      isStale: () => false,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value).toEqual({
      kind: 'empty',
      target: 'cashu-token',
    });
  });

  it('resolves a recipient profile from a pubkey', async () => {
    const pubkey = 'a'.repeat(64);
    const resolveRecipientProfile = vi.fn(async () => recipientProfile);

    const result = await runRecipientProfileEffect({
      pubkey,
      operation: resolveRecipientProfile,
      isStale: () => false,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(resolveRecipientProfile).toHaveBeenCalledWith(pubkey);
    expect(result.value).toEqual({
      kind: 'resolved',
      pubkey,
      profile: recipientProfile,
    });
  });

  it('preserves thrown recipient lookup failures as typed errors', async () => {
    const failure = new Error('NIP-05 failed');
    const result = await runRecipientPubkeyEffect({
      target: 'alice@example.com',
      operation: async () => {
        throw failure;
      },
      isStale: () => false,
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) return;
    expect(result.error).toEqual({
      kind: 'failed',
      target: 'alice@example.com',
      cause: failure,
    });
  });

  it('returns stale recipient profile results after a reset', async () => {
    const pubkey = 'a'.repeat(64);

    const result = await runRecipientProfileEffect({
      pubkey,
      operation: async () => recipientProfile,
      isStale: (op) => op === 'resolveRecipientProfile',
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value).toEqual({ kind: 'stale', pubkey });
  });
});

describe('runMintReviewInfoEffect', () => {
  it('loads mint info for reviewMint step data', async () => {
    const buildMintReviewInfo = vi.fn(async () => mintReviewInfo);

    const result = await runMintReviewInfoEffect({
      step: 'reviewMint',
      data: reviewMintData,
      operation: buildMintReviewInfo,
      getLocale: () => 'en',
      isStale: () => false,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    expect(buildMintReviewInfo).toHaveBeenCalledWith('https://mint.example');
    expect(result.value).toEqual({
      kind: 'completed',
      step: 'reviewMint',
      data: {
        ...reviewMintData,
        mintInfo: mintReviewInfo,
      },
    });
  });

  it('loads mint info for openMint step data', async () => {
    const buildMintReviewInfo = vi.fn(async () => mintReviewInfo);

    const result = await runMintReviewInfoEffect({
      step: 'openMint',
      data: openMintData,
      operation: buildMintReviewInfo,
      getLocale: () => 'en',
      isStale: () => false,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    expect(buildMintReviewInfo).toHaveBeenCalledWith('https://mint.example');
    expect(result.value).toEqual({
      kind: 'completed',
      step: 'openMint',
      data: {
        ...openMintData,
        mintInfo: mintReviewInfo,
      },
    });
  });

  it('maps mint info failures to UNSUPPORTED_INPUT', async () => {
    const result = await runMintReviewInfoEffect({
      step: 'reviewMint',
      data: reviewMintData,
      operation: async () => {
        throw new Error('Info unavailable');
      },
      getLocale: () => 'en',
      isStale: () => false,
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) return;
    expect(result.error.data).toMatchObject({
      code: 'UNSUPPORTED_INPUT',
      // The exception's own text stays in the log; the app shows this field as is.
      message: 'Failed to load mints',
    });
  });

  it('returns stale when mint info resolves after reset', async () => {
    const result = await runMintReviewInfoEffect({
      step: 'reviewMint',
      data: reviewMintData,
      operation: async () => mintReviewInfo,
      getLocale: () => 'en',
      isStale: (op) => op === 'buildMintReviewInfo',
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value).toEqual({ kind: 'stale' });
  });
});

describe('runMintListEnrichmentEffect', () => {
  it('returns enriched mint list items', async () => {
    const buildMintListItems = vi.fn(async () => [
      {
        mintUrl: 'https://mint.example',
        displayName: 'Example Mint',
        balance: 100,
        unit: 'sat',
        status: 'available' as const,
        reason: null,
        isPreferred: true,
      },
    ]);

    const result = await runMintListEnrichmentEffect({
      data: selectMintData,
      operation: buildMintListItems,
      isStale: () => false,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    expect(buildMintListItems).toHaveBeenCalledWith(selectMintData);
    expect(result.value).toMatchObject({
      kind: 'completed',
      items: [
        {
          mintUrl: 'https://mint.example',
          displayName: 'Example Mint',
        },
      ],
    });
  });

  it('returns failure when mint list enrichment rejects', async () => {
    const result = await runMintListEnrichmentEffect({
      data: selectMintData,
      operation: async () => {
        throw new Error('Network error');
      },
      isStale: () => false,
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) return;
    expect(result.error).toMatchObject({
      kind: 'failed',
      cause: expect.any(Error),
    });
  });

  it('returns stale when mint list enrichment resolves after reset', async () => {
    const result = await runMintListEnrichmentEffect({
      data: selectMintData,
      operation: async () => [],
      isStale: (op) => op === 'buildMintListItems',
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value).toEqual({ kind: 'stale' });
  });
});

describe('runConfirmMeltEffect', () => {
  it('creates a melt result with link and notification payloads', async () => {
    const executeMelt = vi.fn(async () => ({
      historyEntry: meltHistoryEntry('melt-entry-1'),
    }));

    const result = await runConfirmMeltEffect({
      data: confirmMeltData,
      operation: executeMelt,
      context: sendContext,
      isStale: () => false,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    expect(executeMelt).toHaveBeenCalledWith({ mintUrl: 'https://mint.example', meltTarget: 'lnurl1target', amount: 250, unit: 'sat' });
    expect(result.value).toMatchObject({
      kind: 'completed',
      step: 'navigateToMeltPreview',
      data: {
        phase: { kind: 'settled', historyEntry: expect.any(String) },
      },
      links: [
        {
          type: 'linkTransaction',
          input: 'lnurl1target',
          transactionId: 'melt-entry-1',
        },
      ],
      notifications: [
        {
          type: 'onPaymentConfirmed',
          data: {
            variant: 'melt',
            mintUrl: 'https://mint.example',
            amount: 250,
            unit: 'sat',
            historyEntry: expect.any(String),
          },
        },
        {
          type: 'onTransactionCreated',
          data: {
            transactionId: 'melt-entry-1',
            type: 'melt',
            mintUrl: 'https://mint.example',
            amount: 250,
            unit: 'sat',
            rawInput: 'cashu:input',
            source: 'qr',
          },
        },
        {
          type: 'onMeltQuoteCreated',
          data: {
            mintUrl: 'https://mint.example',
            operationId: 'melt-entry-1',
            amount: 250,
            unit: 'sat',
            meltTarget: 'lnurl1target',
          },
        },
      ],
    });
  });

  it('returns failure when executeMelt rejects', async () => {
    const result = await runConfirmMeltEffect({
      data: confirmMeltData,
      operation: async () => {
        throw new Error('Route not found');
      },
      context: sendContext,
      isStale: () => false,
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) return;
    expect(result.error).toMatchObject({
      kind: 'failed',
      cause: expect.any(Error),
    });
  });

  it('returns a stale result when executeMelt resolves after reset', async () => {
    const result = await runConfirmMeltEffect({
      data: confirmMeltData,
      operation: async () => ({
        historyEntry: meltHistoryEntry('late-melt-entry'),
      }),
      context: sendContext,
      isStale: (op) => op === 'executeMelt',
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value).toEqual({ kind: 'stale' });
  });
});

describe('runConfirmPaymentRequestEffect', () => {
  it('creates a payment request result with link and notification payloads', async () => {
    const executePaymentRequest = vi.fn(async () => ({
      historyEntry: paymentRequestHistoryEntry('payment-request-entry-1'),
    }));

    const result = await runConfirmPaymentRequestEffect({
      data: confirmPaymentRequestData,
      operation: executePaymentRequest,
      context: sendContext,
      isStale: () => false,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    expect(executePaymentRequest).toHaveBeenCalledWith({ mintUrl: 'https://mint.example', paymentRequest: 'creq1request', amount: 250, unit: 'sat' });
    expect(result.value).toMatchObject({
      kind: 'completed',
      step: 'navigateToPaymentRequest',
      data: {
        phase: { kind: 'settled', historyEntry: expect.any(String) },
      },
      links: [
        {
          type: 'linkTransaction',
          input: 'creq1request',
          transactionId: 'payment-request-entry-1',
        },
      ],
      notifications: [
        {
          type: 'onPaymentConfirmed',
          data: {
            variant: 'paymentRequest',
            mintUrl: 'https://mint.example',
            amount: 250,
            unit: 'sat',
            historyEntry: expect.any(String),
          },
        },
        {
          type: 'onTransactionCreated',
          data: {
            transactionId: 'payment-request-entry-1',
            type: 'send',
            mintUrl: 'https://mint.example',
            amount: 250,
            unit: 'sat',
            rawInput: 'cashu:input',
            source: 'qr',
          },
        },
      ],
    });
  });

  it('returns a rolledBack result without treating rollback as a thrown failure', async () => {
    const result = await runConfirmPaymentRequestEffect({
      data: confirmPaymentRequestData,
      operation: async () => ({
        historyEntry: paymentRequestHistoryEntry('payment-request-entry-1'),
        rolledBack: true,
        errorMessage: 'Delivery failed',
      }),
      context: sendContext,
      isStale: () => false,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value).toMatchObject({
      kind: 'rolledBack',
      errorMessage: 'Delivery failed',
      cause: expect.any(Error),
    });
  });

  it('returns failure when executePaymentRequest rejects', async () => {
    const result = await runConfirmPaymentRequestEffect({
      data: confirmPaymentRequestData,
      operation: async () => {
        throw new Error('Transport down');
      },
      context: sendContext,
      isStale: () => false,
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) return;
    expect(result.error).toMatchObject({
      kind: 'failed',
      cause: expect.any(Error),
    });
  });

  it('returns a stale result when executePaymentRequest resolves after reset', async () => {
    const result = await runConfirmPaymentRequestEffect({
      data: confirmPaymentRequestData,
      operation: async () => ({
        historyEntry: paymentRequestHistoryEntry('late-payment-request-entry'),
      }),
      context: sendContext,
      isStale: (op) => op === 'executePaymentRequest',
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value).toEqual({ kind: 'stale' });
  });
});

describe('runNfcWriteBackEffect', () => {
  it('creates an NFC token, writes it back, and returns success intents', async () => {
    const executeNfcSend = vi.fn(async () => ({
      token: 'cashuBnfc-token',
      historyEntry: sendHistoryEntry('nfc-send-entry-1'),
      operationId: 'operation-1',
    }));
    const writeToken = vi.fn(async () => {});
    const releaseSession = vi.fn(async () => {});
    const onProgress = vi.fn();

    const result = await runNfcWriteBackEffect({
      data: confirmPaymentRequestData,
      executeNfcSend,
      nfcAdapter: { writeToken, releaseSession },
      context: {
        ...sendContext,
        source: 'nfc',
        recipientPubkey: 'a'.repeat(64),
        recipientProfile,
      },
      onProgress,
      isStale: () => false,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    // The send is told which request it answers, and how to ask whether the
    // tap still owns the flow.
    expect(executeNfcSend).toHaveBeenCalledWith({
      mintUrl: 'https://mint.example',
      amount: 250,
      unit: 'sat',
      paymentRequest: 'creq1request',
      isCurrent: expect.any(Function),
    });
    expect(writeToken).toHaveBeenCalledWith('cashuBnfc-token');
    expect(releaseSession).toHaveBeenCalledTimes(1);
    expect(onProgress).toHaveBeenNthCalledWith(1, { phase: 'creating' });
    expect(onProgress).toHaveBeenNthCalledWith(2, { phase: 'writing' });
    expect(result.value).toMatchObject({
      kind: 'completed',
      step: 'sendComplete',
      data: {
        historyEntry: expect.any(String),
        recipientPubkey: 'a'.repeat(64),
        recipientProfile,
      },
      links: [
        {
          type: 'linkTransaction',
          input: 'cashu:input',
          transactionId: 'nfc-send-entry-1',
        },
      ],
      notifications: [
        {
          type: 'onPaymentConfirmed',
          data: {
            variant: 'send',
            mintUrl: 'https://mint.example',
            amount: 250,
            unit: 'sat',
            historyEntry: expect.any(String),
          },
        },
        {
          type: 'onTransactionCreated',
          data: {
            transactionId: 'nfc-send-entry-1',
            type: 'send',
            mintUrl: 'https://mint.example',
            amount: 250,
            unit: 'sat',
            rawInput: 'cashu:input',
            source: 'nfc',
          },
        },
      ],
    });
  });

  // A tap a reset overtook while its send was still checking the request:
  // the send asks, hears "no longer yours", and makes nothing. The effect
  // ends stale with nothing to take back and nothing written.
  it('makes and writes nothing when the send learns the tap was overtaken', async () => {
    let overtaken = false;
    const rollbackSend = vi.fn(async () => ({ kind: 'reclaimed' as const }));
    const writeToken = vi.fn(async () => {});
    const releaseSession = vi.fn(async () => {});
    const executeNfcSend = vi.fn(async ({ isCurrent }: { isCurrent?: () => boolean }) => {
      expect(isCurrent?.()).toBe(true);
      overtaken = true;
      if (!isCurrent?.()) throw new Error('Payment superseded before it was made');
      return {
        token: 'cashuBnfc-token',
        historyEntry: sendHistoryEntry('nfc-send-entry-1'),
        operationId: 'operation-1',
      };
    });

    const result = await runNfcWriteBackEffect({
      data: confirmPaymentRequestData,
      executeNfcSend,
      rollbackSend,
      nfcAdapter: { writeToken, releaseSession },
      context: sendContext,
      isStale: () => overtaken,
    });

    expect(result.isOk() && result.value).toEqual({ kind: 'stale', delivered: false });
    expect(writeToken).not.toHaveBeenCalled();
    expect(rollbackSend).not.toHaveBeenCalled();
    expect(releaseSession).toHaveBeenCalledTimes(1);
  });

  // The send was overtaken after it reserved ecash and could not cancel the
  // reservation. The tap ends stale, but not silently: the person is told the
  // ecash is held and where to release it.
  it('tells the person when an overtaken send left ecash it could not release', async () => {
    let overtaken = false;
    const rollbackSend = vi.fn(async () => ({ kind: 'reclaimed' as const }));
    const writeToken = vi.fn(async () => {});
    const releaseSession = vi.fn(async () => {});
    const executeNfcSend = vi.fn(async () => {
      overtaken = true;
      throw new PaymentSupersededError('prepared-send-1');
    });

    const result = await runNfcWriteBackEffect({
      data: confirmPaymentRequestData,
      executeNfcSend,
      rollbackSend,
      nfcAdapter: { writeToken, releaseSession },
      context: sendContext,
      isStale: () => overtaken,
    });

    expect(result.isOk() && result.value).toEqual({
      kind: 'stale',
      delivered: false,
      notifications: [
        {
          type: 'onNfcWriteFailed',
          data: {
            message: RESERVATION_HELD,
            stage: 'prepare',
            authored: true,
            rolledBack: false,
            // The notice can open the send that holds the ecash.
            operationId: 'prepared-send-1',
          },
        },
      ],
    });
    expect(writeToken).not.toHaveBeenCalled();
    expect(releaseSession).toHaveBeenCalledTimes(1);
  });

  // The same for a token that was made, overtaken before the write, and
  // could not be taken back: on `main` this ended without a word.
  it.each([
    ['throws', async () => Promise.reject(new Error('mint unreachable'))],
    ['cannot tell what happened', async () => ({ kind: 'unknown' as const, reason: 'lookupFailed' as const })],
  ])('tells the person when an overtaken token’s take-back %s', async (_name, takeBack) => {
    let overtaken = false;
    const rollbackSend = vi.fn(takeBack);
    const writeToken = vi.fn(async () => {});
    const releaseSession = vi.fn(async () => {});
    const executeNfcSend = vi.fn(async () => {
      overtaken = true;
      return {
        token: 'cashuBnfc-token',
        historyEntry: sendHistoryEntry('nfc-send-entry-1'),
        operationId: 'operation-1',
      };
    });

    const result = await runNfcWriteBackEffect({
      data: confirmPaymentRequestData,
      executeNfcSend,
      rollbackSend,
      nfcAdapter: { writeToken, releaseSession },
      context: sendContext,
      isStale: () => overtaken,
    });

    expect(rollbackSend).toHaveBeenCalledWith('operation-1');
    expect(result.isOk() && result.value).toMatchObject({
      kind: 'stale',
      delivered: false,
      notifications: [{ type: 'onNfcWriteFailed', data: { message: RESERVATION_HELD } }],
    });
    expect(writeToken).not.toHaveBeenCalled();
  });

  it('says nothing when an overtaken token was taken back', async () => {
    let overtaken = false;
    const executeNfcSend = vi.fn(async () => {
      overtaken = true;
      return {
        token: 'cashuBnfc-token',
        historyEntry: sendHistoryEntry('nfc-send-entry-1'),
        operationId: 'operation-1',
      };
    });

    const result = await runNfcWriteBackEffect({
      data: confirmPaymentRequestData,
      executeNfcSend,
      rollbackSend: vi.fn(async () => ({ kind: 'reclaimed' as const })),
      nfcAdapter: { writeToken: vi.fn(async () => {}), releaseSession: vi.fn(async () => {}) },
      context: sendContext,
      isStale: () => overtaken,
    });

    expect(result.isOk() && result.value).toEqual({ kind: 'stale', delivered: false });
  });

  // A reset can also land while the failed tap is cleaning up, after the
  // check that would have ended it stale. The failure is then no longer this
  // machine's step to show, but what the tap left is still said once, with
  // the send it is about.
  describe('a reset that lands during the cleanup of a failed tap', () => {
    const made = {
      token: 'cashuBnfc-token',
      historyEntry: sendHistoryEntry('nfc-send-entry-1'),
      operationId: 'operation-1',
    };

    it.each([
      ['the token is taken back: nothing to say', { kind: 'reclaimed' as const }, undefined],
      [
        'the take-back fails: the payment may have reached the terminal',
        { kind: 'unknown' as const, reason: 'lookupFailed' as const },
        'The payment may have reached the terminal. Check your history before you pay again.',
      ],
    ])('the write failed and the reset came during the take-back; %s', async (_name, takeBack, message) => {
      let overtaken = false;
      const result = await runNfcWriteBackEffect({
        data: confirmPaymentRequestData,
        executeNfcSend: async () => made,
        rollbackSend: vi.fn(async () => {
          overtaken = true;
          return takeBack;
        }),
        nfcAdapter: {
          writeToken: async () => Promise.reject(new Error('Tag removed')),
          releaseSession: vi.fn(async () => {}),
        },
        context: sendContext,
        isStale: () => overtaken,
      });

      expect(result.isOk() && result.value).toEqual({
        kind: 'stale',
        delivered: false,
        ...(message
          ? {
              notifications: [
                {
                  type: 'onNfcWriteFailed',
                  data: { message, stage: 'write', authored: true, rolledBack: false, operationId: 'operation-1' },
                },
              ],
            }
          : {}),
      });
    });

    it('the send failed, its cancel failed, and the reset came while the session closed', async () => {
      let overtaken = false;
      const failure = new Error('mint returned 500');
      markReservationHeld(failure, 'prepared-send-1');
      const result = await runNfcWriteBackEffect({
        data: confirmPaymentRequestData,
        executeNfcSend: async () => Promise.reject(failure),
        nfcAdapter: {
          writeToken: vi.fn(async () => {}),
          releaseSession: vi.fn(async () => {
            overtaken = true;
          }),
        },
        context: sendContext,
        isStale: () => overtaken,
      });

      expect(result.isOk() && result.value).toMatchObject({
        kind: 'stale',
        delivered: false,
        notifications: [
          {
            type: 'onNfcWriteFailed',
            data: { message: RESERVATION_HELD, stage: 'prepare', operationId: 'prepared-send-1' },
          },
        ],
      });
    });

    // Not overtaken at all: the ordinary failure names the send too, so its
    // notice can open it, and names none when the ecash came back.
    it.each([
      [{ kind: 'unknown' as const, reason: 'lookupFailed' as const }, 'operation-1'],
      [{ kind: 'reclaimed' as const }, undefined],
    ])('an ordinary failed write names the send only when it may still hold ecash %#', async (takeBack, operationId) => {
      const result = await runNfcWriteBackEffect({
        data: confirmPaymentRequestData,
        executeNfcSend: async () => made,
        rollbackSend: vi.fn(async () => takeBack),
        nfcAdapter: {
          writeToken: async () => Promise.reject(new Error('Tag removed')),
          releaseSession: vi.fn(async () => {}),
        },
        context: sendContext,
        isStale: () => false,
      });

      expect(result.isErr() && result.error.notifications[0].data).toMatchObject({ stage: 'write' });
      expect(
        result.isErr() && (result.error.notifications[0].data as { operationId?: string }).operationId,
      ).toBe(operationId);
    });
  });

  it('rolls back and releases the NFC session when write-back fails', async () => {
    const writeFailure = new Error('Tag removed');
    const rollbackSend = vi.fn(async () => ({ kind: 'reclaimed' as const }));
    const releaseSession = vi.fn(async () => {});

    const result = await runNfcWriteBackEffect({
      data: confirmPaymentRequestData,
      executeNfcSend: async () => ({
        token: 'cashuBnfc-token',
        historyEntry: sendHistoryEntry('nfc-send-entry-1'),
        operationId: 'operation-1',
      }),
      rollbackSend,
      nfcAdapter: {
        writeToken: async () => {
          throw writeFailure;
        },
        releaseSession,
      },
      context: sendContext,
      isStale: () => false,
    });

    expect(result.isErr()).toBe(true);
    expect(rollbackSend).toHaveBeenCalledWith('operation-1');
    expect(releaseSession).toHaveBeenCalledTimes(1);
    if (result.isOk()) return;
    expect(result.error).toMatchObject({
      kind: 'failed',
      cause: writeFailure,
      rolledBack: true,
      data: {
        code: 'NFC_WRITE_FAILED',
        message: 'Tag removed',
      },
      notifications: [
        {
          type: 'onNfcWriteFailed',
          data: { message: 'Tag removed', rolledBack: true },
        },
      ],
    });
  });

  // The tag holds the token, and the receiver may already have redeemed it:
  // the payment went out, and a session that will not close undoes nothing.
  it('reports the payment delivered when the session will not close after the write', async () => {
    const rollbackSend = vi.fn(async () => ({ kind: 'reclaimed' as const }));
    const releaseSession = vi.fn(async () => {
      throw new Error('session already gone');
    });

    const result = await runNfcWriteBackEffect({
      data: confirmPaymentRequestData,
      executeNfcSend: async () => ({
        token: 'cashuBnfc-token',
        historyEntry: sendHistoryEntry('nfc-send-entry-1'),
        operationId: 'operation-1',
      }),
      rollbackSend,
      nfcAdapter: { writeToken: async () => {}, releaseSession },
      context: sendContext,
      isStale: () => false,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value).toMatchObject({ kind: 'completed', step: 'sendComplete' });
    expect(rollbackSend).not.toHaveBeenCalled();
    expect(releaseSession).toHaveBeenCalledTimes(1);
  });

  // The token exists but never reached the tag: taking it back is the only
  // way the ecash returns, as when the write fails.
  it('returns stale before writing when NFC send resolves after reset, takes the token back and releases the session', async () => {
    const writeToken = vi.fn(async () => {});
    const releaseSession = vi.fn(async () => {});
    const rollbackSend = vi.fn(async () => ({ kind: 'reclaimed' as const }));

    const result = await runNfcWriteBackEffect({
      data: confirmPaymentRequestData,
      executeNfcSend: async () => ({
        token: 'cashuBnfc-token',
        historyEntry: sendHistoryEntry('nfc-send-entry-1'),
        operationId: 'operation-1',
      }),
      rollbackSend,
      nfcAdapter: { writeToken, releaseSession },
      context: sendContext,
      isStale: (op) => op === 'executeNfcSend',
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value).toEqual({ kind: 'stale', delivered: false });
    expect(writeToken).not.toHaveBeenCalled();
    expect(rollbackSend).toHaveBeenCalledExactlyOnceWith('operation-1');
    expect(releaseSession).toHaveBeenCalledTimes(1);
  });

  it('does not write and reclaims when onProgress(writing) resets the flow (F238)', async () => {
    const writeToken = vi.fn(async () => {});
    const releaseSession = vi.fn(async () => {});
    const rollbackSend = vi.fn(async () => ({ kind: 'reclaimed' as const }));
    let reset = false;

    const result = await runNfcWriteBackEffect({
      data: confirmPaymentRequestData,
      executeNfcSend: async () => ({
        token: 'cashuBnfc-token',
        historyEntry: sendHistoryEntry('nfc-send-entry-1'),
        operationId: 'operation-1',
      }),
      rollbackSend,
      nfcAdapter: { writeToken, releaseSession, ownsSession: () => true },
      context: sendContext,
      onProgress: (progress) => {
        if (progress.phase === 'writing') reset = true;
      },
      isStale: () => reset,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value).toEqual({ kind: 'stale', delivered: false });
    expect(writeToken).not.toHaveBeenCalled();
    expect(rollbackSend).toHaveBeenCalledExactlyOnceWith('operation-1');
    expect(releaseSession).toHaveBeenCalledTimes(1);
  });

  // On `main` this ended without a word, the token left pending.
  it('stays stale, and says the ecash is held, when taking back a token created after reset fails', async () => {
    const releaseSession = vi.fn(async () => {});
    const rollbackSend = vi.fn(async () => {
      throw new Error('mint unreachable');
    });

    const result = await runNfcWriteBackEffect({
      data: confirmPaymentRequestData,
      executeNfcSend: async () => ({
        token: 'cashuBnfc-token',
        historyEntry: sendHistoryEntry('nfc-send-entry-1'),
        operationId: 'operation-1',
      }),
      rollbackSend,
      nfcAdapter: { writeToken: async () => {}, releaseSession },
      context: sendContext,
      isStale: (op) => op === 'executeNfcSend',
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value).toEqual({
      kind: 'stale',
      delivered: false,
      notifications: [
        {
          type: 'onNfcWriteFailed',
          data: {
            message: RESERVATION_HELD,
            stage: 'prepare',
            authored: true,
            rolledBack: false,
            operationId: 'operation-1',
          },
        },
      ],
    });
    expect(rollbackSend).toHaveBeenCalledTimes(1);
    expect(releaseSession).toHaveBeenCalledTimes(1);
  });

  // The write began: the terminal may hold the token although the write
  // reports failure, so its outcome is unknown and it is not taken back. The
  // balance may be down by a payment nobody mentioned (on `main` this ended
  // with a log line), so the person is told to look before paying again.
  it('does not take back a token whose write failed after reset, and says it may have been paid', async () => {
    const releaseSession = vi.fn(async () => {});
    const rollbackSend = vi.fn(async () => ({ kind: 'reclaimed' as const }));

    const result = await runNfcWriteBackEffect({
      data: confirmPaymentRequestData,
      executeNfcSend: async () => ({
        token: 'cashuBnfc-token',
        historyEntry: sendHistoryEntry('nfc-send-entry-1'),
        operationId: 'operation-1',
      }),
      rollbackSend,
      nfcAdapter: {
        writeToken: async () => {
          throw new Error('Tag removed');
        },
        releaseSession,
      },
      context: sendContext,
      isStale: (op) => op === 'executeNfcSend.catch',
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value).toEqual({
      kind: 'stale',
      delivered: false,
      notifications: [
        {
          type: 'onNfcWriteFailed',
          data: {
            message:
              'The payment may have reached the terminal. Check your history before you pay again.',
            authored: true,
            rolledBack: false,
            stage: 'write',
            operationId: 'operation-1',
          },
        },
      ],
    });
    expect(rollbackSend).not.toHaveBeenCalled();
    expect(releaseSession).toHaveBeenCalledTimes(1);
  });

  // The send failed while making its token, and the cancel that should have
  // released its reservation failed too. Overtaken, the failure itself is no
  // longer anyone's to show, but the held ecash still is.
  it('tells the person when an overtaken send failed and could not release its reservation', async () => {
    const failure = new Error('mint returned 500');
    markReservationHeld(failure, 'prepared-send-1');
    const releaseSession = vi.fn(async () => {});

    const held = await runNfcWriteBackEffect({
      data: confirmPaymentRequestData,
      executeNfcSend: async () => Promise.reject(failure),
      rollbackSend: vi.fn(async () => ({ kind: 'reclaimed' as const })),
      nfcAdapter: { writeToken: vi.fn(async () => {}), releaseSession },
      context: sendContext,
      isStale: (op) => op === 'executeNfcSend.catch',
    });
    expect(held.isOk() && held.value).toMatchObject({
      kind: 'stale',
      delivered: false,
      notifications: [
        {
          type: 'onNfcWriteFailed',
          data: { message: RESERVATION_HELD, stage: 'prepare', operationId: 'prepared-send-1' },
        },
      ],
    });
    expect(releaseSession).toHaveBeenCalledTimes(1);

    // A failure that left nothing reserved still ends without a word.
    const clean = await runNfcWriteBackEffect({
      data: confirmPaymentRequestData,
      executeNfcSend: async () => Promise.reject(new Error('mint returned 500')),
      nfcAdapter: { writeToken: vi.fn(async () => {}), releaseSession: vi.fn(async () => {}) },
      context: sendContext,
      isStale: (op) => op === 'executeNfcSend.catch',
    });
    expect(clean.isOk() && clean.value).toEqual({ kind: 'stale', delivered: false });
  });

  it('reports a token written before the turn went stale as delivered, and releases the session', async () => {
    const releaseSession = vi.fn(async () => {});
    const rollbackSend = vi.fn(async () => ({ kind: 'reclaimed' as const }));

    const result = await runNfcWriteBackEffect({
      data: confirmPaymentRequestData,
      executeNfcSend: async () => ({
        token: 'cashuBnfc-token',
        historyEntry: sendHistoryEntry('nfc-send-entry-1'),
        operationId: 'operation-1',
      }),
      rollbackSend,
      nfcAdapter: { writeToken: async () => {}, releaseSession },
      context: sendContext,
      isStale: (op) => op === 'nfc.writeToken',
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value).toEqual({ kind: 'stale', delivered: true });
    expect(rollbackSend).not.toHaveBeenCalled();
    expect(releaseSession).toHaveBeenCalledTimes(1);
  });
});

describe('runConfirmSendEffect', () => {
  it('creates an online send result and transaction-created notification', async () => {
    const executeSend = vi.fn(async () => ({
      historyEntry: sendHistoryEntry('send-entry-1'),
    }));
    const executeOfflineSend = vi.fn(async () => ({
      historyEntry: sendHistoryEntry('offline-entry-1'),
    }));

    const result = await runConfirmSendEffect({
      data: confirmSendData,
      operations: { executeSend, executeOfflineSend },
      context: sendContext,
      proofAmounts: [64, 32, 8],
      getOffline: () => false,
      getLocale: () => 'en',
      isStale: () => false,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    expect(executeSend).toHaveBeenCalledWith({ mintUrl: 'https://mint.example', amount: 100, unit: 'sat' });
    expect(executeOfflineSend).not.toHaveBeenCalled();
    expect(result.value).toMatchObject({
      kind: 'completed',
      path: 'online',
      step: 'sendComplete',
      data: {
        historyEntry: expect.any(String),
      },
      notifications: [
        {
          type: 'onTransactionCreated',
          data: {
            transactionId: 'send-entry-1',
            type: 'send',
            mintUrl: 'https://mint.example',
            amount: 100,
            unit: 'sat',
            rawInput: 'cashu:input',
            source: 'qr',
          },
        },
      ],
    });
  });

  it('sends exact bearer proofs without waiting for an online mint', async () => {
    const executeSend = vi.fn(async () => ({
      historyEntry: sendHistoryEntry('send-entry-1'),
    }));
    const executeOfflineSend = vi.fn(async () => ({
      historyEntry: sendHistoryEntry('offline-entry-1'),
    }));

    const result = await runConfirmSendEffect({
      data: confirmSendData,
      operations: { executeSend, executeOfflineSend },
      context: sendContext,
      proofAmounts: [64, 32, 4],
      getOffline: () => false,
      getLocale: () => 'en',
      isStale: () => false,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    expect(executeSend).not.toHaveBeenCalled();
    expect(executeOfflineSend).toHaveBeenCalledWith({ mintUrl: 'https://mint.example', amount: 100, unit: 'sat' });
    expect(result.value).toMatchObject({ kind: 'completed', path: 'localFirst' });
  });

  it.each([
    { path: 'localFirst', proofAmounts: [64, 32, 4], called: 'executeOfflineSend' },
    { path: 'online', proofAmounts: [64, 32, 8], called: 'executeSend' },
  ] as const)(
    'hands the $path send the unit of the flow, not sats',
    async ({ path, proofAmounts, called }) => {
      const operations = {
        executeSend: vi.fn(async () => ({ historyEntry: sendHistoryEntry('send-entry-1') })),
        executeOfflineSend: vi.fn(async () => ({
          historyEntry: sendHistoryEntry('offline-entry-1'),
        })),
      };

      const result = await runConfirmSendEffect({
        data: confirmSendData,
        operations,
        context: { ...sendContext, unit: 'usd' },
        proofAmounts: [...proofAmounts],
        getOffline: () => false,
        getLocale: () => 'en',
        isStale: () => false,
      });

      expect(result.isOk() && result.value).toMatchObject({ kind: 'completed', path });
      expect(operations[called]).toHaveBeenCalledExactlyOnceWith({
        mintUrl: 'https://mint.example',
        amount: 100,
        unit: 'usd',
      });
    },
  );

  it('creates a local token without the online path while the device is offline', async () => {
    const executeSend = vi.fn(async () => ({
      historyEntry: sendHistoryEntry('send-entry-1'),
    }));
    const executeOfflineSend = vi.fn(async () => ({
      historyEntry: sendHistoryEntry('offline-entry-1'),
    }));

    const result = await runConfirmSendEffect({
      data: confirmSendData,
      operations: { executeSend, executeOfflineSend },
      context: sendContext,
      proofAmounts: [64, 32, 4],
      getOffline: () => true,
      getLocale: () => 'en',
      isStale: () => false,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    expect(executeOfflineSend).toHaveBeenCalledWith({ mintUrl: 'https://mint.example', amount: 100, unit: 'sat' });
    expect(executeSend).not.toHaveBeenCalled();
    expect(result.value).toMatchObject({
      kind: 'completed',
      path: 'localFirst',
      data: { createdOffline: true },
    });
    expect(result.value).not.toMatchObject({
      data: { mintWasOffline: true },
    });
  });

  it('sends exact proofs without reaching a mint that would fail', async () => {
    const executeOfflineSend = vi.fn(async () => ({
      historyEntry: sendHistoryEntry('offline-entry-1'),
    }));

    const result = await runConfirmSendEffect({
      data: confirmSendData,
      operations: {
        executeSend: async () => {
          throw mintFetchError();
        },
        executeOfflineSend,
      },
      context: sendContext,
      proofAmounts: [64, 32, 4],
      getOffline: () => false,
      getLocale: () => 'en',
      isStale: () => false,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    expect(executeOfflineSend).toHaveBeenCalledTimes(1);
    expect(result.value).toMatchObject({
      kind: 'completed',
      path: 'localFirst',
      data: { createdOffline: true },
    });
  });

  it('returns chooseProofs with mint-unreachable context after online failure', async () => {
    const result = await runConfirmSendEffect({
      data: confirmSendData,
      operations: {
        executeSend: async () => {
          throw mintFetchError();
        },
      },
      context: sendContext,
      proofAmounts: [64, 32, 8],
      getOffline: () => false,
      getLocale: () => 'en',
      isStale: () => false,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    expect(result.value).toMatchObject({
      kind: 'chooseProofs',
      step: 'chooseProofs',
      context: { mintUnreachableConfirmed: true },
      data: {
        mintUrl: 'https://mint.example',
        amount: 100,
        suggestions: {
          roundDown: { amount: 96 },
          roundUp: { amount: 104 },
        },
      },
    });
  });

  it('marks a local proof send as mintWasOffline after a mint failure', async () => {
    const executeOfflineSend = vi.fn(async () => ({
      historyEntry: sendHistoryEntry('offline-entry-1'),
    }));

    const result = await runConfirmSendEffect({
      data: { ...confirmSendData, amount: 96 },
      operations: {
        executeSend: async () => ({
          historyEntry: sendHistoryEntry('send-entry-1'),
        }),
        executeOfflineSend,
      },
      context: { ...sendContext, mintUnreachableConfirmed: true },
      proofAmounts: [64, 32, 8],
      getOffline: () => false,
      getLocale: () => 'en',
      isStale: () => false,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    expect(executeOfflineSend).toHaveBeenCalledWith({ mintUrl: 'https://mint.example', amount: 96, unit: 'sat' });
    expect(result.value).toMatchObject({
      kind: 'completed',
      path: 'localFirst',
      data: {
        createdOffline: true,
        mintWasOffline: true,
      },
    });
  });

  describe('when coco refuses to make the amount from stored proofs', () => {
    // The screen's proofs say 100 is exact (64 + 32 + 4); coco, which holds
    // the proofs, refuses, as it does before reserving anything.
    const refuse = (reason: 'no_exact_match' | 'unsupported_option') =>
      vi.fn(async (): Promise<{ historyEntry: string }> => {
        throw new OfflineSendError(reason, 'Offline send requires stored proofs matching the exact amount');
      });
    const run = (overrides: {
      executeSend: () => Promise<{ historyEntry: string }>;
      executeOfflineSend: () => Promise<{ historyEntry: string }>;
      offline?: boolean;
      context?: Record<string, unknown>;
      proofAmounts?: number[];
    }) =>
      runConfirmSendEffect({
        data: confirmSendData,
        operations: {
          executeSend: overrides.executeSend,
          executeOfflineSend: overrides.executeOfflineSend,
        },
        context: { ...sendContext, ...overrides.context },
        proofAmounts: overrides.proofAmounts ?? [64, 32, 4],
        getOffline: () => overrides.offline === true,
        getLocale: () => 'en',
        isStale: () => false,
      });

    it('online, makes the same send the ordinary way', async () => {
      const executeOfflineSend = refuse('no_exact_match');
      const executeSend = vi.fn(async () => ({ historyEntry: sendHistoryEntry('send-entry-1') }));

      const result = await run({ executeSend, executeOfflineSend });

      expect(executeOfflineSend).toHaveBeenCalledTimes(1);
      expect(executeSend).toHaveBeenCalledExactlyOnceWith({
        mintUrl: 'https://mint.example',
        amount: 100,
        unit: 'sat',
      });
      expect(result.isOk() && result.value).toMatchObject({
        kind: 'completed',
        path: 'online',
        step: 'sendComplete',
      });
      // Made by the mint, so it carries no "created offline" warning.
      expect(result.isOk() && result.value.kind === 'completed' && result.value.data).not.toHaveProperty(
        'createdOffline',
      );
    });

    it.each([
      { name: 'the device is offline', offline: true, context: {} },
      { name: 'the mint is known to be unreachable', offline: false, context: { mintUnreachableConfirmed: true } },
    ])('when $name, says the amount cannot be sent offline and asks no mint', async ({ offline, context }) => {
      const executeOfflineSend = refuse('no_exact_match');
      const executeSend = vi.fn(async () => ({ historyEntry: sendHistoryEntry('send-entry-1') }));

      const result = await run({ executeSend, executeOfflineSend, offline, context });

      expect(executeSend).not.toHaveBeenCalled();
      expect(executeOfflineSend).toHaveBeenCalledTimes(1);
      expect(result.isErr() && result.error.data).toEqual({
        code: 'SEND_FAILED',
        message:
          "The notes you hold at this mint don't add up to this amount without the mint. Choose another amount, or send it once the mint can be reached.",
        data: {
          authored: true,
          offlineSendRefusal: 'no_exact_match',
          title: "Can't send this amount offline",
        },
      });
    });

    it('does not go back to the local send when the ordinary one cannot reach the mint', async () => {
      const executeOfflineSend = refuse('no_exact_match');
      const executeSend = vi.fn(async (): Promise<{ historyEntry: string }> => {
        throw new NetworkError('Network request failed');
      });

      const result = await run({ executeSend, executeOfflineSend });

      expect(executeOfflineSend).toHaveBeenCalledTimes(1);
      expect(executeSend).toHaveBeenCalledTimes(1);
      expect(result.isErr() && result.error).toMatchObject({
        kind: 'failed',
        data: { code: 'SEND_FAILED', data: { mintUnreachable: true } },
        // The next try stays local, and is told why it cannot be made.
        context: { mintUnreachableConfirmed: true },
      });
    });

    it('names the refusal when the local send was the fallback for an unreachable mint', async () => {
      // 100 is not exact for the screen (64 + 32 + 8), so the ordinary send
      // goes first; by the time it fails the proofs have changed and 100 is.
      const proofAmounts = [64, 32, 8];
      const executeOfflineSend = refuse('no_exact_match');
      const executeSend = vi.fn(async (): Promise<{ historyEntry: string }> => {
        proofAmounts.push(4);
        throw new NetworkError('Network request failed');
      });

      const result = await run({ executeSend, executeOfflineSend, proofAmounts });

      expect(executeSend).toHaveBeenCalledTimes(1);
      expect(executeOfflineSend).toHaveBeenCalledTimes(1);
      expect(result.isErr() && result.error.data).toMatchObject({
        code: 'SEND_FAILED',
        data: { mintUnreachable: true, offlineSendRefusal: 'no_exact_match' },
      });
    });

    it('says the ecash is held when that fallback could not be cancelled', async () => {
      const proofAmounts = [64, 32, 8];
      const executeSend = vi.fn(async (): Promise<{ historyEntry: string }> => {
        proofAmounts.push(4);
        throw new NetworkError('Network request failed');
      });
      const executeOfflineSend = vi.fn(async () => {
        throw new SendHeldError('stuck-op', new Error('database is locked'));
      });

      const result = await run({ executeSend, executeOfflineSend, proofAmounts });

      expect(result.isErr() && result.error.data).toMatchObject({
        code: 'SEND_FAILED',
        data: { heldOperationId: 'stuck-op', title: "Can't send this amount" },
      });
    });

    it('does not retry online a send coco refused for its options, and says so', async () => {
      const executeOfflineSend = refuse('unsupported_option');
      const executeSend = vi.fn(async () => ({ historyEntry: sendHistoryEntry('send-entry-1') }));

      const result = await run({ executeSend, executeOfflineSend });

      expect(executeSend).not.toHaveBeenCalled();
      expect(result.isErr() && result.error.data).toEqual({
        code: 'SEND_FAILED',
        message: 'This kind of send needs the mint. Try again once the mint can be reached.',
        data: {
          authored: true,
          offlineSendRefusal: 'unsupported_option',
          title: "Can't send this offline",
        },
      });
    });
  });

  it('routes send failures with no fallback proofs to SEND_FAILED', async () => {
    const result = await runConfirmSendEffect({
      data: confirmSendData,
      operations: {
        executeSend: async () => {
          throw new Error('No proofs');
        },
      },
      context: sendContext,
      proofAmounts: [],
      getOffline: () => false,
      getLocale: () => 'en',
      isStale: () => false,
    });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) return;
    expect(result.error.data).toMatchObject({
      code: 'SEND_FAILED',
      message: 'No proofs',
    });
  });

  it('returns a stale result when the operation resolves after reset', async () => {
    const result = await runConfirmSendEffect({
      data: confirmSendData,
      operations: {
        executeSend: async () => ({
          historyEntry: sendHistoryEntry('late-send-entry'),
        }),
      },
      context: sendContext,
      proofAmounts: [64, 32, 8],
      getOffline: () => false,
      getLocale: () => 'en',
      isStale: (op) => op === 'executeSend',
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value).toEqual({ kind: 'stale' });
  });
});
