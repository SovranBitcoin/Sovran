import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { HistoryEntry } from '@cashu/coco-core';

import * as bolt11 from '../../src/bolt11';
import { isMintExpired } from '../../src/history';
import { mintHistoryEntryExpired } from '../../src/history/timeline';

vi.mock('../../src/bolt11', async (importActual) => {
  const actual = await importActual<typeof import('../../src/bolt11')>();
  return { ...actual, decodeBolt11Invoice: vi.fn((invoice: string) => actual.decodeBolt11Invoice(invoice)) };
});

// Bolt11 spec example: created 1496314658, expiry 3600s.
const INVOICE =
  'lnbc1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpl2pkx2ctnv5sxxmmwwd5kgetjypeh2ursdae8g6twvus8g6rfwvs8qun0dfjkxaq9qrsgq357wnc5r2ueh7ck6q93dj32dlqnls087fxdwk8qakdyafkq3yap9us6v52vjjsrvywa6rt52cm9r9zqt8r2t7mlcwspyetp5h2tztugp9lfyql';
const EXPIRES_AT = (1496314658 + 3600) * 1000;

const mint = (paymentRequest: string) =>
  ({ id: 'm', type: 'mint', state: 'UNPAID', paymentRequest }) as unknown as HistoryEntry;

describe('mint invoice expiry', () => {
  beforeEach(() => {
    vi.mocked(bolt11.decodeBolt11Invoice).mockClear();
  });

  it('compares the clock to the invoice expiry', () => {
    const entry = mint(INVOICE) as Extract<HistoryEntry, { type: 'mint' }>;
    expect(mintHistoryEntryExpired(entry, EXPIRES_AT - 1)).toBe(false);
    expect(mintHistoryEntryExpired(entry, EXPIRES_AT + 1)).toBe(true);
    expect(isMintExpired(mint(INVOICE))).toBe(true);
  });

  it('is not expired without a decodable invoice', () => {
    expect(mintHistoryEntryExpired(mint('') as never, EXPIRES_AT + 1)).toBe(false);
    expect(mintHistoryEntryExpired(mint('not-an-invoice') as never, EXPIRES_AT + 1)).toBe(false);
  });

  it('decodes an invoice once however often the list asks about it', () => {
    const entry = mint(INVOICE) as Extract<HistoryEntry, { type: 'mint' }>;
    for (let i = 0; i < 50; i += 1) mintHistoryEntryExpired(entry, EXPIRES_AT + i);
    expect(vi.mocked(bolt11.decodeBolt11Invoice).mock.calls.length).toBeLessThanOrEqual(1);
  });
});
