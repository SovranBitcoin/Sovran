// ---------------------------------------------------------------------------
// TimelineCard — the payment timeline card (HistoryEntryTimeline)
// ---------------------------------------------------------------------------
//
// Renders the wallet flow engine's TimelineModel, built by `useTimelineModel`
// ONCE per input change (no per-second rebuild — the countdown badge owns its
// own interval in ExpiryCountdown, and expiry flips the model exactly once via
// a single boundary timeout). Rows are keyed by the engine's semantic
// `step.rowKey`, and the engine only ever appends rows, so a change of state
// morphs the open slot in place and fades the next one in below it.

import { useStylePaint } from '@/shared/styles/appStyle';
import { useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet } from 'react-native';

import {
  describeSendLock,
  getCounterparty,
  getCardLabel,
  getStatusColorType,
  getStatusHeader,
  type ChainOnchainConfirmationProgress as OnchainConfirmationProgress,
  type TimelineStep,
} from 'wallet';
import { withAlpha } from '@/shared/lib/color';
import { SpendingConditionsCard } from '@/features/send/components/SpendingConditionsCard';

import type { HistoryEntry } from '@cashu/coco-core';

import { mapCheckpointStatusToIndicator } from '@/shared/blocks/status';
import { Surface } from '@/shared/ui/composed/Surface';
import { Text } from '@/shared/ui/primitives/Text';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import { View } from '@/shared/ui/primitives/View/View';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { usePaymentCopyResolver } from '@/shared/hooks/usePaymentCopyResolver';
import { Log, paymentLog } from '@/shared/lib/logger';

import { ExpiryCountdown, getExpiryBadgeText } from './ExpiryCountdown';
import { TimelineRow, timelineStepTypeToCheckpointStatus } from './TimelineRow';
import { connectorType, rowDelays } from './timelineTheme';
import { useTimelineModel, type ResolvedTimeline, type TimelineInputs } from './useTimelineModel';

interface HistoryEntryTimelineProps extends TimelineInputs {
  historyEntry: HistoryEntry;
}

/**
 * The segmented block-confirmation ring renders on the row that owns it: the
 * engine's flow declarations flag it (onchain melt "In mempool" row, onchain
 * mint deposit row) — the view only gates on progress presence.
 *
 * Module scope, taking progress as an argument: as an in-render closure this
 * was an undeclared dependency of the diagnostics memo below, which
 * `react-hooks/exhaustive-deps` flagged and which could not have been
 * satisfied without defeating that memo (the closure is new every render).
 */
function ownsConfirmationRing(step: TimelineStep, progress: unknown): boolean {
  return !!progress && !!step.confirmationRing;
}

/**
 * Renders-so-far for one instance, for the diagnostics below only.
 *
 * The counter has to be bumped DURING render — that is what it measures — and
 * React Compiler skips any component that writes a ref in render. Holding it
 * in a hook costs the hook its (worthless) memoization and leaves the card
 * compilable. Read `.current` from an effect, never from render.
 */
function useRenderCount(): { readonly current: number } {
  const count = useRef(0);
  count.current += 1;
  return count;
}

/**
 * The timeline card for a screen that has no title of its own to keep in
 * step with it. A detail screen builds the model itself (`useTimelineModel`)
 * so its title reads the same value, and draws `ResolvedTimelineCard`.
 */
export function HistoryEntryTimeline({ historyEntry, ...inputs }: HistoryEntryTimelineProps) {
  const timeline = useTimelineModel(historyEntry, inputs);
  return timeline ? <ResolvedTimelineCard timeline={timeline} /> : null;
}

/** The card for a timeline already resolved by `useTimelineModel`. */
export function ResolvedTimelineCard({ timeline: resolved }: { timeline: ResolvedTimeline }) {
  const {
    historyEntry,
    entryId,
    model,
    currentTime,
    conditions,
    unlockAt,
    isOnchainMint,
    inputs: {
      meltQuote,
      tokenCreated,
      nostrSent,
      onchainConfirmationProgress,
      onchainSettledInternally,
    },
  } = resolved;
  const paymentCopy = usePaymentCopyResolver();
  // False for the very first render: first-paint rows get the uniform
  // staggered entrance fade (regardless of data readiness — late-resolving
  // labels correct under the fade); rows/labels added by LATER timeline
  // changes crossfade at FADE_MS.
  // State, not a ref: `hasMounted` decides which entrance a row plays, so it
  // is render input. Reading it from a ref hid the flip from React (and made
  // React Compiler skip this component); an in-flight `entering` animation is
  // captured when the row mounts, so the extra post-mount render does not
  // disturb the staggered entrance already playing.
  const [hasMounted, setHasMounted] = useState(false);
  // The diagnostics below run in effects and want the value as of THIS commit,
  // which the state closure cannot give them (their dep sets deliberately omit
  // it). Mirroring it in the same mount effect keeps that log unchanged.
  const hasMountedRef = useRef(false);
  useEffect(() => {
    hasMountedRef.current = true;
    setHasMounted(true);
  }, []);

  // ── Verbose diagnostics ──────────────────────────────────────────────────
  // Everything logs under tx.history_timeline.* (module: payment) and is
  // change-gated: countdown ticks live inside ExpiryCountdown and never reach
  // this component; only actual visual transitions (rows, dots, lines,
  // labels, badge) emit.
  const renderCountRef = useRenderCount();

  useEffect(() => {
    paymentLog.debug('tx.history_timeline.mount', {
      entryId,
      entryType: historyEntry.type,
    });
    return () => {
      paymentLog.debug('tx.history_timeline.unmount', { entryId });
    };
  }, [entryId, historyEntry.type]);

  const timeline = model.steps;

  const cardLabel = getCardLabel(historyEntry, timeline, tokenCreated, nostrSent, paymentCopy);
  const statusHeader = getStatusHeader(timeline);
  const statusColorType = getStatusColorType(timeline);
  // Change signature for the render log's effect gate (fires on real timeline
  // shape changes, not object identity). Step types read straight off the
  // model — no string round-trip.
  const timelineSignature = useMemo(
    () => timeline.map((item) => `${item.state}:${item.stepType}`).join('|'),
    [timeline]
  );
  const timelineStepTypes = useMemo(() => timeline.map((item) => item.stepType), [timeline]);

  useEffect(() => {
    // Thunk: two scans plus a stepTypes copy, in a file the React Compiler
    // bailed out of (`Cannot access refs during render`), so this effect is on
    // a genuinely hot path.
    paymentLog.debug('tx.history_timeline.render', () => ({
      type: historyEntry.type,
      state: String((historyEntry as { state?: unknown }).state ?? ''),
      timelineItemCount: timelineStepTypes.length,
      stepTypes: timelineStepTypes,
      currentLikeCount: timelineStepTypes.filter(
        (stepType) => stepType === 'current' || stepType === 'waiting' || stepType === 'success'
      ).length,
      futureCount: timelineStepTypes.filter(
        (stepType) => stepType === 'next-pending' || stepType === 'future-small'
      ).length,
      statusColorType,
      cardLabelLength: cardLabel.length,
      statusHeaderLength: statusHeader.length,
      hasMeltQuote: !!meltQuote,
      tokenCreated: tokenCreated ?? null,
      nostrSent: nostrSent ?? null,
      isOnchainMint,
      hasOnchainConfirmationProgress: !!onchainConfirmationProgress,
    }));
  }, [
    cardLabel.length,
    historyEntry,
    isOnchainMint,
    meltQuote,
    nostrSent,
    onchainConfirmationProgress,
    statusColorType,
    statusHeader.length,
    timelineSignature,
    timelineStepTypes,
    tokenCreated,
  ]);

  // Snapshot of the badge for the state log only — the live countdown (and
  // its 1s tick) is fully owned by ExpiryCountdown below.
  const expiryBadge = getExpiryBadgeText(historyEntry, meltQuote, isOnchainMint, currentTime);

  // Full per-row visual state, exactly as the render below will draw it:
  // step identity (id/rowKey), label/sublabel text, dot phase+result, colour
  // roles, connector line type, confirmation ring, and the cascade delays
  // each row inherits.
  const rowsDiag = useMemo(
    () =>
      timeline.map((step, index) => {
        const isLast = index === timeline.length - 1;
        const nextStep = !isLast ? timeline[index + 1] : null;
        const lineType = nextStep ? connectorType(step, nextStep) : null;
        const isFutureState = step.stepType === 'next-pending' || step.stepType === 'future-small';
        const indicator = mapCheckpointStatusToIndicator(
          timelineStepTypeToCheckpointStatus(step.stepType)
        );
        const showConfirmationRing = ownsConfirmationRing(step, onchainConfirmationProgress);
        const { dotDelayMs, lineDelayMs } = rowDelays(index);
        return {
          row: index,
          id: step.id,
          rowKey: step.rowKey,
          state: step.state,
          stepType: step.stepType,
          label: step.displayLabel,
          info: step.info ?? null,
          timestamp: step.timestamp ?? null,
          dotPhase: indicator.phase,
          dotResult: indicator.result,
          dotColorRole: step.stepType === 'waiting' ? 'warning' : 'theme-foreground',
          dotPendingColorRole: step.stepType === 'waiting' ? 'warning' : 'muted-rail',
          textColorRole:
            step.stepType === 'complete' || step.stepType === 'success'
              ? 'success'
              : step.stepType === 'expired'
                ? 'danger'
                : step.stepType === 'waiting' ||
                    step.stepType === 'already-spent' ||
                    step.stepType === 'rolled-back'
                  ? 'warning'
                  : isFutureState
                    ? 'foreground-50'
                    : 'foreground',
          isFutureState,
          lineTypeToNext: lineType,
          showConfirmationRing,
          confirmations:
            showConfirmationRing && onchainConfirmationProgress
              ? `${onchainConfirmationProgress.currentConfirmations ?? 'null'}/${onchainConfirmationProgress.requiredConfirmations}`
              : null,
          ringBreathes: showConfirmationRing ? !!onchainConfirmationProgress?.hasPayment : null,
          dotDelayMs,
          lineDelayMs,
        };
      }),
    [timeline, onchainConfirmationProgress]
  );
  const rowsSignature = useMemo(() => JSON.stringify(rowsDiag), [rowsDiag]);
  const headerSignature = `${cardLabel}|${statusHeader}|${statusColorType}`;
  const prevRowsRef = useRef<typeof rowsDiag | null>(null);
  const lastLoggedStateRef = useRef<string>('');

  useEffect(() => {
    // The signature gate keeps this to genuine visual changes only (a fresh
    // model identity with identical rows never re-logs).
    const combined = `${rowsSignature}#${headerSignature}`;
    if (lastLoggedStateRef.current === combined) return;
    const prev = prevRowsRef.current;
    lastLoggedStateRef.current = combined;
    prevRowsRef.current = rowsDiag;

    paymentLog.debug('tx.history_timeline.state', {
      entryId,
      entryType: historyEntry.type,
      entryState: String((historyEntry as { state?: unknown }).state ?? ''),
      renderCount: renderCountRef.current,
      firstPaint: prev === null,
      // Row/label FadeIn(220ms) only plays after the initial mount.
      entranceFadesActive: hasMountedRef.current,
      cardLabel,
      statusHeader,
      statusColorType,
      statusHeaderColorRole:
        statusColorType === 'success' ||
        statusColorType === 'error' ||
        statusColorType === 'warning'
          ? statusColorType
          : 'foreground-66',
      expiryBadgeVisible: expiryBadge != null,
      rowCount: rowsDiag.length,
      rows: rowsDiag,
      inputs: {
        hasMeltQuote: !!meltQuote,
        meltQuoteState: meltQuote?.state ?? null,
        meltQuoteExpiry: meltQuote?.expiry ?? null,
        tokenCreated: tokenCreated ?? null,
        nostrSent: nostrSent ?? null,
        isOnchainMint,
        onchainSettledInternally: onchainSettledInternally ?? null,
        onchainConfirmations: onchainConfirmationProgress
          ? {
              current: onchainConfirmationProgress.currentConfirmations,
              required: onchainConfirmationProgress.requiredConfirmations,
              hasPayment: onchainConfirmationProgress.hasPayment,
              hasUnconfirmedPayment: onchainConfirmationProgress.hasUnconfirmedPayment,
              isSatisfied: onchainConfirmationProgress.isSatisfied,
            }
          : null,
      },
    });

    if (!prev) return;
    if (prev.length !== rowsDiag.length) {
      paymentLog.debug('tx.history_timeline.rows_resized', {
        entryId,
        prevCount: prev.length,
        nextCount: rowsDiag.length,
        note: 'added rows FadeIn 220ms, removed rows FadeOut 220ms (opacity only, keyed by rowKey)',
      });
    }
    const maxRows = Math.max(prev.length, rowsDiag.length);
    for (let i = 0; i < maxRows; i++) {
      const before = prev[i];
      const after = rowsDiag[i];
      if (!before && after) {
        paymentLog.debug('tx.history_timeline.row_added', { entryId, ...after });
        continue;
      }
      if (before && !after) {
        paymentLog.debug('tx.history_timeline.row_removed', {
          entryId,
          row: i,
          prevStepType: before.stepType,
          prevLabel: before.label,
        });
        continue;
      }
      if (!before || !after) continue;
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      const changed = (Object.keys(after) as (keyof typeof after)[]).filter(
        (key) => JSON.stringify(before[key]) !== JSON.stringify(after[key])
      );
      paymentLog.debug('tx.history_timeline.row_change', {
        entryId,
        row: i,
        changedFields: changed,
        stepType:
          before.stepType === after.stepType
            ? after.stepType
            : `${before.stepType} -> ${after.stepType}`,
        label: before.label === after.label ? after.label : `${before.label} -> ${after.label}`,
        // The label block is keyed by id + label, so a new meaning or a
        // change of tense remounts it with a 220ms crossfade; info/timestamp
        // updates mutate in place.
        labelCrossfade:
          before.id !== after.id ||
          before.label !== after.label ||
          before.textColorRole !== after.textColorRole,
        dot: `${before.dotPhase}/${before.dotResult} -> ${after.dotPhase}/${after.dotResult}`,
        lineTypeToNext:
          before.lineTypeToNext === after.lineTypeToNext
            ? after.lineTypeToNext
            : `${before.lineTypeToNext} -> ${after.lineTypeToNext}`,
        info: before.info === after.info ? after.info : `${before.info} -> ${after.info}`,
        confirmations:
          before.confirmations === after.confirmations
            ? after.confirmations
            : `${before.confirmations} -> ${after.confirmations}`,
        textColorRole:
          before.textColorRole === after.textColorRole
            ? after.textColorRole
            : `${before.textColorRole} -> ${after.textColorRole}`,
      });
    }
  }, [
    // Stable ref object: listed only because the read now sits inside the log
    // params thunk, where the lint rule can no longer see it is a ref.
    renderCountRef,
    rowsSignature,
    headerSignature,
    rowsDiag,
    entryId,
    historyEntry,
    cardLabel,
    statusHeader,
    statusColorType,
    expiryBadge,
    meltQuote,
    tokenCreated,
    nostrSent,
    isOnchainMint,
    onchainSettledInternally,
    onchainConfirmationProgress,
  ]);

  const statusHeaderColor = useStatusHeaderColor(statusColorType);

  return (
    <Log name="HistoryEntryTimeline">
      <TimelineCardView
        timeline={timeline}
        cardLabel={cardLabel}
        statusHeader={statusHeader}
        statusColorType={statusColorType}
        badge={
          <ExpiryCountdown
            // Its clock is its own: another payment starts it again.
            key={entryId}
            historyEntry={historyEntry}
            meltQuote={meltQuote}
            isOnchainMint={isOnchainMint}
            color={statusHeaderColor}
            entryId={entryId}
            unlockAtMs={unlockAt}
          />
        }
        onchainConfirmationProgress={onchainConfirmationProgress}
        conditions={conditions}
        recipientName={getCounterparty(historyEntry)?.displayName ?? null}
        hasMounted={hasMounted}
        entryId={entryId}
      />
    </Log>
  );
}

type StatusColorType = ReturnType<typeof getStatusColorType>;

/** The status header's colour, which the countdown beside it shares. */
export function useStatusHeaderColor(statusColorType: StatusColorType): string {
  const [foreground, successColor, dangerColor, warningColor] = useThemeColor([
    'foreground',
    'success',
    'danger',
    'warning',
  ] as const);
  switch (statusColorType) {
    case 'success':
      return successColor;
    case 'error':
      return dangerColor;
    case 'warning':
      return warningColor;
    default:
      return withAlpha(foreground, 0.66);
  }
}

interface TimelineCardViewProps {
  timeline: readonly TimelineStep[];
  cardLabel: string;
  statusHeader: string;
  statusColorType: StatusColorType;
  /** The countdown beside the status header; tint it with `useStatusHeaderColor`. */
  badge?: React.ReactNode;
  onchainConfirmationProgress?: OnchainConfirmationProgress | null;
  /** A send's spending conditions, drawn on the row that is about the lock. */
  conditions: ReturnType<typeof describeSendLock>;
  recipientName: string | null;
  /** False on the first render only: rows then play the staggered entrance. */
  hasMounted: boolean;
  entryId: string;
}

/**
 * The card as drawn, from resolved values only: no wallet, no clock, no memory
 * of earlier rows. `HistoryEntryTimeline` feeds it on real screens; the
 * design-system state matrix feeds it one fixture frame per card.
 */
export function TimelineCardView({
  timeline,
  cardLabel,
  statusHeader,
  statusColorType,
  badge,
  onchainConfirmationProgress,
  conditions,
  recipientName,
  hasMounted,
  entryId,
}: TimelineCardViewProps) {
  const { cardIsBare } = useStylePaint();
  const [foreground] = useThemeColor(['foreground'] as const);
  const foreground50 = withAlpha(foreground, 0.5);
  const statusHeaderColor = useStatusHeaderColor(statusColorType);

  return (
    <Surface
      style={styles.card}
      contentStyle={[styles.cardContent, cardIsBare ? styles.cardContentBare : null]}>
      <Text size={11} bold style={[styles.cardLabel, { color: foreground50 }]}>
        {cardLabel}
      </Text>

      <HStack style={{ marginBottom: 16 }} align="center">
        <Text
          size={14}
          heavy
          style={{
            color: statusHeaderColor,
          }}>
          {statusHeader}
        </Text>
        {badge}
      </HStack>

      <View>
        {timeline.map((step, index) => {
          const isLast = index === timeline.length - 1;
          const nextStep = !isLast ? timeline[index + 1] : null;
          const showConfirmationRing = ownsConfirmationRing(step, onchainConfirmationProgress);
          // A finished ring row draws a full ring whatever our explorer's
          // count says: the mint can call a transaction deep enough while
          // our own count is still behind, and a ticked row with a
          // part-filled ring would be two answers at once.
          const ringFinished = step.stepType === 'complete' || step.stepType === 'success';
          const confirmationProgress =
            showConfirmationRing && onchainConfirmationProgress
              ? {
                  currentConfirmations: ringFinished
                    ? onchainConfirmationProgress.requiredConfirmations
                    : onchainConfirmationProgress.currentConfirmations,
                  requiredConfirmations: onchainConfirmationProgress.requiredConfirmations,
                }
              : undefined;

          return (
            <TimelineRow
              key={step.rowKey}
              step={step}
              index={index}
              isLast={isLast}
              connector={nextStep ? connectorType(step, nextStep) : null}
              hasMounted={hasMounted}
              confirmationProgress={confirmationProgress}
              segmentedInProgress={onchainConfirmationProgress?.hasPayment}
              entryId={entryId}
              detail={
                // On the row that is about the lock: the unlock row when
                // there is a date, otherwise the row waiting on the recipient.
                conditions &&
                (conditions.unlockAt !== null
                  ? step.id === 'unlock'
                  : step.id === 'claimed' && step.stepType === 'next-pending') ? (
                  <SpendingConditionsCard conditions={conditions} recipientName={recipientName} />
                ) : undefined
              }
            />
          );
        })}
      </View>
    </Surface>
  );
}

const styles = StyleSheet.create({
  card: {
    marginHorizontal: 16,
  },
  cardContent: {
    padding: 20,
  },
  // No frame, so no inner inset: the steps line up with the screen gutter.
  cardContentBare: {
    paddingHorizontal: 0,
  },
  cardLabel: {
    marginBottom: 8,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
});
