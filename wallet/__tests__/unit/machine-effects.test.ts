import { describe, expect, it, vi } from 'vitest';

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

    expect(executePaymentRequest).toHaveBeenCalledWith({
      mintUrl: 'https://mint.example',
      paymentRequest: 'creq1request',
      amount: 250,
      unit: 'sat',
      isCurrent: expect.any(Function),
    });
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

  // One token per tap. The tag is tried first; only when it will not take the
  // write does that same token go to the payee over the request's NIP-17
  // transport. It is never a second token, so the two cannot pay twice.
  describe('when the request offers a NIP-17 transport', () => {
    const token = {
      token: 'cashuBnfc-token',
      historyEntry: sendHistoryEntry('nfc-send-entry-1'),
      operationId: 'operation-1',
    };
    const readOnlyTag = (releaseSession = vi.fn(async () => {})) => ({
      writeToken: vi.fn(async () => {
        throw new Error('Tag is read-only');
      }),
      releaseSession,
    });

    it('writes to the tag and sends nothing over Nostr when the tag takes it', async () => {
      const executeNfcSend = vi.fn(async () => token);
      const deliverOverNostr = vi.fn(async () => {});
      const writeToken = vi.fn(async () => {});

      const result = await runNfcWriteBackEffect({
        data: confirmPaymentRequestData,
        executeNfcSend,
        deliverOverNostr,
        nfcAdapter: { writeToken, releaseSession: vi.fn(async () => {}) },
        context: sendContext,
        isStale: () => false,
      });

      expect(result.isOk() && result.value).toMatchObject({ kind: 'completed', step: 'sendComplete' });
      expect(executeNfcSend).toHaveBeenCalledTimes(1);
      expect(writeToken).toHaveBeenCalledTimes(1);
      expect(deliverOverNostr).not.toHaveBeenCalled();
    });

    it('delivers the same send over Nostr when the tag refuses the write', async () => {
      const order: string[] = [];
      const executeNfcSend = vi.fn(async () => token);
      const rollbackSend = vi.fn(async () => ({ kind: 'reclaimed' as const }));
      const deliverOverNostr = vi.fn(async () => {
        order.push('deliver');
      });
      const tag = readOnlyTag(
        vi.fn(async () => {
          order.push('release');
        }),
      );

      const result = await runNfcWriteBackEffect({
        data: confirmPaymentRequestData,
        executeNfcSend,
        rollbackSend,
        deliverOverNostr,
        nfcAdapter: tag,
        context: { ...sendContext, source: 'nfc' },
        isStale: () => false,
      });

      // One token was made, and it is the one delivered.
      expect(executeNfcSend).toHaveBeenCalledTimes(1);
      expect(deliverOverNostr).toHaveBeenCalledTimes(1);
      expect(deliverOverNostr).toHaveBeenCalledWith({
        operationId: 'operation-1',
        isCurrent: expect.any(Function),
      });
      // The tag is let go before the network send, once.
      expect(order).toEqual(['release', 'deliver']);
      expect(tag.releaseSession).toHaveBeenCalledTimes(1);
      // Delivered: nothing is taken back.
      expect(rollbackSend).not.toHaveBeenCalled();
      expect(result.isOk() && result.value).toMatchObject({
        kind: 'completed',
        step: 'navigateToPaymentRequest',
        data: { phase: { kind: 'settled', historyEntry: token.historyEntry } },
        notifications: [
          { type: 'onPaymentConfirmed', data: { variant: 'paymentRequest' } },
          { type: 'onTransactionCreated', data: { source: 'nfc' } },
        ],
      });
    });

    it('takes the token back, as a failed write does, when Nostr does not take it either', async () => {
      const rollbackSend = vi.fn(async () => ({ kind: 'reclaimed' as const }));
      const deliverOverNostr = vi.fn(async () => {
        throw new Error('no relay accepted');
      });
      const tag = readOnlyTag();

      const result = await runNfcWriteBackEffect({
        data: confirmPaymentRequestData,
        executeNfcSend: async () => token,
        rollbackSend,
        deliverOverNostr,
        nfcAdapter: tag,
        context: sendContext,
        isStale: () => false,
      });

      expect(deliverOverNostr).toHaveBeenCalledTimes(1);
      expect(rollbackSend).toHaveBeenCalledWith('operation-1');
      expect(tag.releaseSession).toHaveBeenCalledTimes(1);
      expect(result.isErr() && result.error).toMatchObject({
        kind: 'failed',
        rolledBack: true,
        tokenOutstanding: false,
      });
    });

    it('says the token may be out when neither took it and it could not be taken back', async () => {
      const result = await runNfcWriteBackEffect({
        data: confirmPaymentRequestData,
        executeNfcSend: async () => token,
        rollbackSend: async () => ({ kind: 'unknown' as const, reason: 'lookupFailed' as const }),
        deliverOverNostr: async () => {
          throw new Error('publish timed out');
        },
        nfcAdapter: readOnlyTag(),
        context: sendContext,
        isStale: () => false,
      });
      expect(result.isErr() && result.error).toMatchObject({ rolledBack: false, tokenOutstanding: true });
    });

    // Review finding 1: the wait for the tag session to close is followed by
    // a check that this tap still owns the flow, before anything is published.
    it('publishes nothing when a reset overtakes it while the tag session closes', async () => {
      let stale = false;
      let closed!: () => void;
      const releaseSession = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            closed = resolve;
          }),
      );
      const executeNfcSend = vi.fn(async () => token);
      const rollbackSend = vi.fn(async () => ({ kind: 'reclaimed' as const }));
      const deliverOverNostr = vi.fn(async () => {});

      const pending = runNfcWriteBackEffect({
        data: confirmPaymentRequestData,
        executeNfcSend,
        rollbackSend,
        deliverOverNostr,
        nfcAdapter: readOnlyTag(releaseSession),
        context: sendContext,
        isStale: () => stale,
      });
      await vi.waitFor(() => expect(releaseSession).toHaveBeenCalledTimes(1));
      stale = true;
      closed();
      const result = await pending;

      expect(executeNfcSend).toHaveBeenCalledTimes(1);
      expect(deliverOverNostr).not.toHaveBeenCalled();
      // The write began and failed: the terminal may hold the token, so it is
      // not taken back either, exactly as a stale failed write on main.
      expect(rollbackSend).not.toHaveBeenCalled();
      expect(result.isOk() && result.value).toEqual({ kind: 'stale', delivered: false });
    });

    it('reports the payment delivered when a reset overtakes the publish itself', async () => {
      let stale = false;
      const rollbackSend = vi.fn(async () => ({ kind: 'reclaimed' as const }));
      const result = await runNfcWriteBackEffect({
        data: confirmPaymentRequestData,
        executeNfcSend: async () => token,
        rollbackSend,
        deliverOverNostr: async () => {
          stale = true;
        },
        nfcAdapter: readOnlyTag(),
        context: sendContext,
        isStale: () => stale,
      });
      expect(rollbackSend).not.toHaveBeenCalled();
      expect(result.isOk() && result.value).toEqual({ kind: 'stale', delivered: true });
    });

    it('hands the delivery a way to ask whether the tap still owns the flow', async () => {
      let stale = false;
      const asked: boolean[] = [];
      await runNfcWriteBackEffect({
        data: confirmPaymentRequestData,
        executeNfcSend: async () => token,
        deliverOverNostr: async ({ isCurrent }) => {
          asked.push(isCurrent());
          stale = true;
          asked.push(isCurrent());
        },
        nfcAdapter: readOnlyTag(),
        context: sendContext,
        isStale: () => stale,
      });
      expect(asked).toEqual([true, false]);
    });

    // A newer NFC read took the tag session: that tap decides what is paid.
    it('does not deliver over Nostr when a newer read took the tag session', async () => {
      const rollbackSend = vi.fn(async () => ({ kind: 'reclaimed' as const }));
      const deliverOverNostr = vi.fn(async () => {});
      const writeToken = vi.fn(async () => {});

      const result = await runNfcWriteBackEffect({
        data: confirmPaymentRequestData,
        executeNfcSend: async () => token,
        rollbackSend,
        deliverOverNostr,
        nfcAdapter: { writeToken, releaseSession: vi.fn(async () => {}), ownsSession: () => false },
        context: sendContext,
        isStale: () => false,
      });

      expect(writeToken).not.toHaveBeenCalled();
      expect(deliverOverNostr).not.toHaveBeenCalled();
      expect(rollbackSend).toHaveBeenCalledWith('operation-1');
      expect(result.isErr()).toBe(true);
    });

    it('has nothing to deliver when no token could be made', async () => {
      const deliverOverNostr = vi.fn(async () => {});
      const result = await runNfcWriteBackEffect({
        data: confirmPaymentRequestData,
        executeNfcSend: async () => {
          throw new Error('mint unreachable');
        },
        deliverOverNostr,
        nfcAdapter: readOnlyTag(),
        context: sendContext,
        isStale: () => false,
      });
      expect(deliverOverNostr).not.toHaveBeenCalled();
      expect(result.isErr() && result.error).toMatchObject({ rolledBack: false, tokenOutstanding: false });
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

  it('stays stale when taking back a token created after reset fails', async () => {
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
    expect(result.value).toEqual({ kind: 'stale', delivered: false });
    expect(rollbackSend).toHaveBeenCalledTimes(1);
    expect(releaseSession).toHaveBeenCalledTimes(1);
  });

  // The write began: the terminal may hold the token although the write
  // reports failure, so its outcome is unknown and it is not taken back.
  it('does not take back a token whose write failed after reset', async () => {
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
    expect(result.value).toEqual({ kind: 'stale', delivered: false });
    expect(rollbackSend).not.toHaveBeenCalled();
    expect(releaseSession).toHaveBeenCalledTimes(1);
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

    expect(executeSend).toHaveBeenCalledWith({ mintUrl: 'https://mint.example', amount: 100 });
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
    expect(executeOfflineSend).toHaveBeenCalledWith({ mintUrl: 'https://mint.example', amount: 100 });
    expect(result.value).toMatchObject({ kind: 'completed', path: 'localFirst' });
  });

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

    expect(executeOfflineSend).toHaveBeenCalledWith({ mintUrl: 'https://mint.example', amount: 100 });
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

    expect(executeOfflineSend).toHaveBeenCalledWith({ mintUrl: 'https://mint.example', amount: 96 });
    expect(result.value).toMatchObject({
      kind: 'completed',
      path: 'localFirst',
      data: {
        createdOffline: true,
        mintWasOffline: true,
      },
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
