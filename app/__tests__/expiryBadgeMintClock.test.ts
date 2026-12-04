/**
 * @jest-environment node
 *
 * The expiry badge is computed for the instant it is given. The mint branch
 * used to read the real clock, so a fixture time (the design-system timeline
 * matrix) showed a wrong or missing countdown for an unpaid invoice.
 */
import type { HistoryEntry } from '@cashu/coco-core';
import { decodeBolt11Invoice } from 'wallet';

import { getExpiryBadgeText } from '@/features/transactions/components/detail/timeline/ExpiryCountdown';

jest.mock('@/shared/lib/logger', () => {
  const noop = jest.fn();
  const logger = { debug: noop, info: noop, warn: noop, error: noop };
  return { log: logger, paymentLog: logger, cashuLog: logger };
});
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: () => null }));
jest.mock('@/shared/hooks/useVisualActivityEffect', () => ({
  useVisualActivityEffect: () => undefined,
}));

// An invoice from 2023 (BOLT 11 test vector): long expired on the real clock.
const INVOICE =
  'lnbc21pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8agyen7';

const decoded = decodeBolt11Invoice(INVOICE)!;
const expiresAtMs = ((decoded.timestampSec ?? 0) + (decoded.expirySec ?? 3600)) * 1000;

const unpaidMint = {
  id: 'm-1',
  type: 'mint',
  state: 'UNPAID',
  paymentRequest: INVOICE,
  amount: 21,
  unit: 'sat',
  createdAt: 1,
} as unknown as HistoryEntry;

describe('getExpiryBadgeText for a Lightning mint invoice', () => {
  it('counts down to expiry from the time it is given', () => {
    const currentTime = expiresAtMs - (14 * 60 + 32) * 1000;
    expect(getExpiryBadgeText(unpaidMint, undefined, false, currentTime)).toBe(
      'expires in 14m 32s'
    );
  });

  it('shows nothing once the given time is past expiry', () => {
    expect(getExpiryBadgeText(unpaidMint, undefined, false, expiresAtMs + 1000)).toBeNull();
  });
});
