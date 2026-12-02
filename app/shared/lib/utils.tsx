import type { MeltQuoteBolt11Response } from '@cashu/cashu-ts';
import { decodeBolt11Invoice } from 'wallet';

import type { HistoryEntry } from '@cashu/coco-core';
import { log } from './logger';

type AnyMintHistoryEntry = Extract<HistoryEntry, { type: 'mint' }>;

/**
 * Countdown for an expiring quote or invoice — "expires in 1h 4m 9s", dropping
 * the leading units once they reach zero, and `null` once the deadline has
 * passed so a caller renders nothing rather than a frozen "expires in 0s".
 *
 * Deliberately here rather than in `shared/lib/date` (the usual home for
 * formatting): both callers are in this file, and `date` pulls in the settings
 * store, so every component suite that mocks it hand-lists its exports — moving
 * this there makes those factories silently return `undefined` for it.
 */
function formatCountdown(secondsRemaining: number, verb: string): string | null {
  if (secondsRemaining <= 0) return null;
  const hours = Math.floor(secondsRemaining / 3600);
  const minutes = Math.floor((secondsRemaining % 3600) / 60);
  const seconds = secondsRemaining % 60;
  if (hours > 0) return `${verb} in ${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${verb} in ${minutes}m ${seconds}s`;
  return `${verb} in ${seconds}s`;
}

function formatExpiryCountdown(secondsRemaining: number): string | null {
  return formatCountdown(secondsRemaining, 'expires');
}

/**
 * "unlocks in 3h 2m 1s" for a P2PK lock that has not opened yet, or null once
 * it has. Deliberately NOT "expires": a lock opening is not a deadline
 * passing, and under NUT-11 the two have opposite consequences.
 */
export function getTimeUntilUnlock(
  unlockAtMs: number | null | undefined,
  currentTimeMs?: number
): string | null {
  if (!unlockAtMs) return null;
  const remainingSec = Math.floor((unlockAtMs - (currentTimeMs ?? Date.now())) / 1000);
  return formatCountdown(remainingSec, 'unlocks');
}

/** Outgoing = ecash send or Lightning melt */
export function isOutgoingTransaction(entry: Pick<HistoryEntry, 'type'>): boolean {
  return entry.type === 'send' || entry.type === 'melt';
}

/** False when there is no payment request, or it does not decode. */
export function mintHistoryEntryExpired(
  historyEntry: AnyMintHistoryEntry,
  currentTimeMs: number = Date.now()
): boolean {
  if (!historyEntry.paymentRequest) {
    return false;
  }
  const info = decodeBolt11Invoice(historyEntry.paymentRequest);
  if (!info) {
    log.error('utils.decode_payment_request_failed', {});
    return false;
  }
  const expirySec = info.expirySec ?? 3600;
  const timestampSec = info.timestampSec ?? 0;
  const expiresAt = (timestampSec + expirySec) * 1000;

  return currentTimeMs > expiresAt;
}

/** "expires in 14m 32s", or null with no expiry or once expired. */
export function getMintHistoryEntryTimeUntilExpiry(
  historyEntry: AnyMintHistoryEntry,
  currentTimeMs: number = Date.now()
): string | null {
  if (!historyEntry.paymentRequest) {
    return null;
  }
  const info = decodeBolt11Invoice(historyEntry.paymentRequest);
  if (!info) {
    log.error('utils.expiry_calc_failed', {});
    return null;
  }
  const expirySec = info.expirySec ?? 3600;
  const timestampSec = info.timestampSec ?? 0;
  const expiresAt = (timestampSec + expirySec) * 1000;

  return formatExpiryCountdown(Math.floor((expiresAt - currentTimeMs) / 1000));
}

/**
 * Returns a human-readable countdown string like "expires in 14m 32s",
 * or null if no expiry or already expired.
 * Accepts an optional `currentTimeMs` for ticker-driven UIs.
 */
export function getMeltQuoteTimeUntilExpiry(
  meltQuote: MeltQuoteBolt11Response,
  currentTimeMs?: number
): string | null {
  if (!meltQuote.expiry) return null;
  const nowSec = Math.floor((currentTimeMs ?? Date.now()) / 1000);
  return formatExpiryCountdown(meltQuote.expiry - nowSec);
}
