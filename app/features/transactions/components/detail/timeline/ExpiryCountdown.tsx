// ---------------------------------------------------------------------------
// ExpiryCountdown — the "• expires in 14m 32s" badge next to the status header
// ---------------------------------------------------------------------------
//
// Self-contained: owns its OWN 1s interval, so the per-second countdown tick
// re-renders only this badge — it never rebuilds the timeline model or the
// rows (the card flips exactly once at the expiry boundary instead).

import { useCallback, useEffect, useRef, useState } from 'react';

import { MintQuoteState, type MeltQuoteBolt11Response } from '@cashu/cashu-ts';

import type { HistoryEntry } from '@cashu/coco-core';
import { isMeltQuoteExpired, isTerminalFailureState } from 'wallet';

import { useVisualActivityEffect } from '@/shared/hooks/useVisualActivityEffect';
import { IS_ANDROID_E2E } from '@/shared/lib/e2e/isAndroidE2E';
import { Text } from '@/shared/ui/primitives/Text';
import {
  getMeltQuoteTimeUntilExpiry,
  mintHistoryEntryExpired,
  getMintHistoryEntryTimeUntilExpiry,
  getTimeUntilUnlock,
} from '@/shared/lib/utils';
import { paymentLog } from '@/shared/lib/logger';

/** The badge text for the current instant, or null when no countdown applies:
 *  melt quotes count down to their quote expiry; Lightning mint invoices count
 *  down while still UNPAID (onchain deposit addresses never expire, so the
 *  Lightning expiry decode must not even run for them). */
export function getExpiryBadgeText(
  historyEntry: HistoryEntry,
  meltQuote: MeltQuoteBolt11Response | undefined,
  isOnchainMint: boolean,
  currentTime: number,
  /** A P2PK lock's opening moment, when this send has one. */
  unlockAtMs?: number | null
): string | null {
  // A lock opening is the same shape of fact as a quote expiring — a moment
  // the user is waiting for — so it rides the badge that already ticks,
  // rather than adding a second one.
  if (historyEntry.type === 'send') {
    // A send that was claimed or taken back has nothing left to unlock.
    const state = String(historyEntry.state);
    if (state === 'finalized' || isTerminalFailureState(state)) return null;
    return getTimeUntilUnlock(unlockAtMs, currentTime);
  }
  if (
    historyEntry.type === 'melt' &&
    meltQuote &&
    !isMeltQuoteExpired(meltQuote.expiry, currentTime)
  ) {
    const expiryInfo = getMeltQuoteTimeUntilExpiry(meltQuote, currentTime);
    if (expiryInfo) return expiryInfo;
  }

  if (
    historyEntry.type === 'mint' &&
    !isOnchainMint &&
    String(historyEntry.state) === MintQuoteState.UNPAID &&
    !mintHistoryEntryExpired(historyEntry)
  ) {
    const expiryInfo = getMintHistoryEntryTimeUntilExpiry(historyEntry);
    if (expiryInfo) return expiryInfo;
  }

  return null;
}

interface ExpiryCountdownProps {
  historyEntry: HistoryEntry;
  meltQuote?: MeltQuoteBolt11Response;
  isOnchainMint: boolean;
  /** Badge tint — the status header's resolved color. */
  color: string;
  /** Diagnostics context for the tx.history_timeline.* taxonomy. */
  entryId: string;
  /** A P2PK lock's opening moment, when this send has one. */
  unlockAtMs?: number | null;
}

export function ExpiryCountdown({
  historyEntry,
  meltQuote,
  isOnchainMint,
  color,
  entryId,
  unlockAtMs,
}: ExpiryCountdownProps) {
  const [currentTime, setCurrentTime] = useState(() => Date.now());

  const meltExpirySec = meltQuote?.expiry;
  const mintState = historyEntry.type === 'mint' ? historyEntry.state : null;

  const expiryBadge = getExpiryBadgeText(
    historyEntry,
    meltQuote,
    isOnchainMint,
    currentTime,
    unlockAtMs
  );

  const shouldUpdate =
    (historyEntry.type === 'melt' && !!meltExpirySec) ||
    (historyEntry.type === 'mint' && !isOnchainMint && mintState === MintQuoteState.UNPAID) ||
    (historyEntry.type === 'send' && !!unlockAtMs);

  // The 1s tick keeps uiautomator from ever reaching idle, blinding every AX
  // dump on unpaid-quote screens — same class as the QRCode/LoadingIndicator/
  // Skeleton gates. The badge still renders its initial value once. Expiry is
  // final, so the tick also stops once the badge has gone.
  useVisualActivityEffect(
    useCallback(() => {
      setCurrentTime(Date.now());
      const interval = setInterval(() => {
        setCurrentTime(Date.now());
      }, 1000);
      return () => clearInterval(interval);
    }, []),
    shouldUpdate && expiryBadge != null && !IS_ANDROID_E2E
  );

  // Countdown badge: log appear/disappear (with the value at the flip), not
  // every one-second tick.
  const expiryBadgeVisible = expiryBadge != null;
  const prevBadgeVisibleRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (prevBadgeVisibleRef.current === expiryBadgeVisible) return;
    const firstRun = prevBadgeVisibleRef.current === null;
    prevBadgeVisibleRef.current = expiryBadgeVisible;
    paymentLog.debug('tx.history_timeline.expiry_badge', {
      entryId,
      visible: expiryBadgeVisible,
      valueAtFlip: expiryBadge,
      firstRun,
    });
  }, [expiryBadgeVisible, expiryBadge, entryId]);

  if (!expiryBadge) return null;

  return <ExpiryBadge text={expiryBadge} color={color} />;
}

/** The badge as drawn, for a caller that already has its text. */
export function ExpiryBadge({ text, color }: { text: string; color: string }) {
  return (
    <Text
      size={12}
      style={{
        color,
        marginLeft: 4,
      }}>
      •{'  '}
      {text}
    </Text>
  );
}
