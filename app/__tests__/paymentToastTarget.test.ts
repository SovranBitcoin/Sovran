/**
 * @jest-environment node
 *
 * Where a tap on a payment toast leads, per rail: the saved history entry of
 * that payment, on the screen a history row would open, marked as a history
 * view. A payment with no saved entry opens nothing.
 */

import { guardedRouter } from '@/shared/hooks/useGuardedRouter';
import { registerActiveAccount } from '@/shared/lib/account/accountRegistry';
import { isToastTarget, openToastTransaction } from '@/shared/lib/popup/paymentToastTarget';
import type { PaymentToastTarget } from '@/shared/stores/runtime/paymentStatusStore';

jest.mock('@/shared/hooks/useGuardedRouter', () => ({
  guardedRouter: { navigate: jest.fn() },
}));
jest.mock('@/shared/lib/logger', () => {
  const logger = { debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() };
  return { cashuLog: logger, popupLog: logger };
});

const MINT = 'https://mint.example';
const mockHistory: Record<string, unknown>[] = [];
const mockMeltQuoteGet = jest.fn(async (): Promise<{ method: string } | null> => null);
let mockInitialized = true;
let mockAccount: string | undefined = 'account-a';
/** Runs while history is being read: a profile switch in the middle of a tap. */
let mockDuringHistoryRead: () => void = () => undefined;
const mockReadPage = jest.fn(async (offset: number, limit: number) => {
  mockDuringHistoryRead();
  return mockHistory.slice(offset, offset + limit);
});
const mockReadById = jest.fn(async (id: string) => {
  mockDuringHistoryRead();
  return mockHistory.find((entry) => entry.id === id) ?? null;
});
jest.mock('@/shared/lib/cashu/manager', () => ({
  CocoManager: {
    isInitialized: () => mockInitialized,
    getInstance: () => ({
      history: {
        getPaginatedHistory: mockReadPage,
        getHistoryEntryById: mockReadById,
      },
      quotes: { melt: { get: mockMeltQuoteGet } },
    }),
  },
}));

registerActiveAccount(() => mockAccount);
const navigate = jest.mocked(guardedRouter.navigate);
const base = { mintUrl: MINT, unit: 'sat', amount: 100, createdAt: 1, updatedAt: 1 };

const ENTRIES = {
  lightningMelt: { ...base, type: 'melt', id: 'mo-1', quoteId: 'mq-ln', state: 'finalized' },
  onchainMelt: { ...base, type: 'melt', id: 'mo-2', quoteId: 'mq-chain', state: 'finalized' },
  lightningMint: { ...base, type: 'mint', id: 'mi-1', quoteId: 'q-ln', state: 'PAID' },
  onchainMint: {
    ...base,
    type: 'mint',
    id: 'mi-2',
    quoteId: 'q-chain',
    state: 'PAID',
    metadata: { method: 'onchain', onchainAddress: 'bc1qexample' },
  },
  send: { ...base, type: 'send', id: 'so-1', operationId: 'so-1', state: 'finalized' },
  receive: { ...base, type: 'receive', id: 'entry-1', operationId: 'ro-1', state: 'finalized' },
};

async function open(target: PaymentToastTarget, mintUrl = MINT) {
  const opened = await openToastTransaction(target, mintUrl);
  // The melt route may resolve its method a tick later.
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  const call = navigate.mock.calls[0]?.[0] as
    { pathname: string; params: Record<string, string> } | undefined;
  return { opened, call };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockInitialized = true;
  mockAccount = 'account-a';
  mockDuringHistoryRead = () => undefined;
  mockHistory.length = 0;
  mockHistory.push(...Object.values(ENTRIES));
  mockMeltQuoteGet.mockImplementation(async (...args: unknown[]) => {
    const { quoteId } = (args[0] ?? {}) as { quoteId?: string };
    return { method: quoteId === 'mq-chain' ? 'onchain' : 'bolt11' };
  });
});

describe('openToastTransaction', () => {
  it.each([
    [
      'a Lightning send',
      { type: 'melt', quoteId: 'mq-ln' },
      '/lightningSend',
      'meltHistoryEntry',
      ENTRIES.lightningMelt,
    ],
    [
      'an on-chain send',
      { type: 'melt', quoteId: 'mq-chain' },
      '/onchainSend',
      'meltHistoryEntry',
      ENTRIES.onchainMelt,
    ],
    [
      'a Lightning receive',
      { type: 'mint', quoteId: 'q-ln' },
      '/lightningReceive',
      'mintHistoryEntry',
      ENTRIES.lightningMint,
    ],
    [
      'an on-chain receive',
      { type: 'mint', quoteId: 'q-chain' },
      '/onchainReceive',
      'mintHistoryEntry',
      ENTRIES.onchainMint,
    ],
    [
      'an ecash send or a paid payment request',
      { type: 'send', operationId: 'so-1' },
      '/sendToken',
      'sendHistoryEntry',
      ENTRIES.send,
    ],
    [
      'an ecash receive, by its entry',
      { type: 'receive', entryId: 'entry-1' },
      '/receiveToken',
      'receiveHistoryEntry',
      ENTRIES.receive,
    ],
    [
      'a claimed payment request, by its operation',
      { type: 'receive', operationId: 'ro-1' },
      '/receiveToken',
      'receiveHistoryEntry',
      ENTRIES.receive,
    ],
  ] as const)(
    'opens %s on its own screen, as a history view',
    async (_, target, pathname, param, entry) => {
      const { opened, call } = await open(target as PaymentToastTarget);
      expect(opened).toBe(true);
      expect(navigate).toHaveBeenCalledTimes(1);
      expect(call?.pathname).toBe(pathname);
      expect(call?.params.historyView).toBe('1');
      // The saved entry itself: nothing about it is made up.
      expect(JSON.parse(call!.params[param]!)).toEqual(entry);
    }
  );

  it('opens the deposit of that operation when several were paid to one reusable quote', async () => {
    const first = { ...ENTRIES.onchainMint, id: 'mint:op-1', operationId: 'op-1', amount: 500 };
    const second = { ...ENTRIES.onchainMint, id: 'mint:op-2', operationId: 'op-2', amount: 700 };
    mockHistory.length = 0;
    mockHistory.push(first, second);

    const { opened, call } = await open({ type: 'mint', quoteId: 'q-chain', operationId: 'op-2' });
    expect(opened).toBe(true);
    expect(JSON.parse(call!.params.mintHistoryEntry!)).toEqual(second);
  });

  it('opens nothing for a deposit whose own entry is not saved yet, though the quote has others', async () => {
    mockHistory.length = 0;
    mockHistory.push({ ...ENTRIES.onchainMint, id: 'mint:op-1', operationId: 'op-1' });
    const { opened } = await open({ type: 'mint', quoteId: 'q-chain', operationId: 'op-2' });
    expect(opened).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('opens a settled quote behind two full pages of newer payments', async () => {
    mockHistory.unshift(
      ...Array.from({ length: 200 }, (_, i) => ({ ...ENTRIES.send, id: String(i) }))
    );
    const { opened, call } = await open({ type: 'melt', quoteId: 'mq-ln' });
    expect(opened).toBe(true);
    expect(JSON.parse(call!.params.meltHistoryEntry!)).toEqual(ENTRIES.lightningMelt);
    expect(mockReadPage.mock.calls.map(([offset]) => offset)).toEqual([0, 100, 200]);
  });

  it('opens a receive by its saved history ID without reading unrelated transactions', async () => {
    const { opened, call } = await open({ type: 'receive', entryId: ENTRIES.receive.id });
    expect(opened).toBe(true);
    expect(JSON.parse(call!.params.receiveHistoryEntry!)).toEqual(ENTRIES.receive);
    expect(mockReadById).toHaveBeenCalledWith(ENTRIES.receive.id);
    expect(mockReadPage).not.toHaveBeenCalled();
  });

  it('finds a saved receive even if the adapter cannot resolve its legacy ID directly', async () => {
    mockReadById.mockResolvedValueOnce(null);
    const { call } = await open({ type: 'receive', entryId: ENTRIES.receive.id });
    expect(JSON.parse(call!.params.receiveHistoryEntry!)).toEqual(ENTRIES.receive);
  });

  it('stops before opening an old payment when the account changes on the second page', async () => {
    mockHistory.unshift(
      ...Array.from({ length: 100 }, (_, i) => ({ ...ENTRIES.send, id: String(i) }))
    );
    mockDuringHistoryRead = () => {
      if (mockReadPage.mock.calls.length === 2) mockAccount = 'account-b';
    };
    const { opened } = await open({ type: 'melt', quoteId: 'mq-ln' });
    expect(opened).toBe(false);
    expect(mockReadPage).toHaveBeenCalledTimes(2);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('opens nothing when the transaction is not saved yet', async () => {
    const { opened } = await open({ type: 'melt', quoteId: 'mq-not-yet' });
    expect(opened).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('opens nothing for the same id at another mint, or of another kind', async () => {
    expect((await open({ type: 'melt', quoteId: 'mq-ln' }, 'https://other.example')).opened).toBe(
      false
    );
    expect((await open({ type: 'mint', quoteId: 'mq-ln' })).opened).toBe(false);
    expect((await open({ type: 'receive' })).opened).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('opens nothing when the account changed while history was being read', async () => {
    mockDuringHistoryRead = () => {
      mockAccount = 'account-b';
    };
    const { opened, call } = await open({ type: 'send', operationId: 'so-1' });
    expect(opened).toBe(false);
    expect(call).toBeUndefined();
  });

  it('opens nothing when the account changed while a melt’s screen was being resolved', async () => {
    mockMeltQuoteGet.mockImplementation(async () => {
      mockAccount = 'account-b';
      return { method: 'bolt11' };
    });
    const { call } = await open({ type: 'melt', quoteId: 'mq-ln' });
    expect(call).toBeUndefined();
  });

  it('opens nothing before the wallet is ready', async () => {
    mockInitialized = false;
    expect((await open({ type: 'melt', quoteId: 'mq-ln' })).opened).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('isToastTarget', () => {
  it('matches a send by its operation or, for an entry without one, by its id', () => {
    const target: PaymentToastTarget = { type: 'send', operationId: 'so-9' };
    const send = (fields: Record<string, unknown>) => {
      const entry: Record<string, unknown> = { ...base, type: 'send', ...fields };
      return isToastTarget(entry as never, target, MINT);
    };
    expect(send({ id: 'x', operationId: 'so-9' })).toBe(true);
    expect(send({ id: 'so-9' })).toBe(true);
    expect(send({ id: 'x' })).toBe(false);
  });

  // A toast's key normalises the mint, and so must finding its transaction.
  it('finds the entry when the mint is spelled another way than the toast was given', () => {
    const target: PaymentToastTarget = { type: 'melt', quoteId: 'mq-1' };
    const entry = { ...base, type: 'melt', quoteId: 'mq-1', mintUrl: 'https://mint.example' };
    expect(isToastTarget(entry as never, target, 'https://MINT.example/')).toBe(true);
    expect(isToastTarget(entry as never, target, 'https://other.example')).toBe(false);
  });
});
