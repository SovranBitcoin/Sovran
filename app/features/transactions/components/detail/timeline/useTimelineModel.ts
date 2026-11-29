// The timeline a detail screen draws, resolved before anything paints.
//
// The screen title and the timeline card name the same thing — where the
// payment is — and the card reads more than the entry does: the quote's
// expiry, our explorer's count, a cancel tap, and the rows it has already
// drawn. So the model is built HERE, once per render, and the title and the
// card are both derived from the one value. Nothing waits for the card to
// mount and report back, so no title is ever corrected after paint.

import type { MeltQuoteBolt11Response } from '@cashu/cashu-ts';
import type { HistoryEntry } from '@cashu/coco-core';
import { useMemo, useState } from 'react';
import {
  buildTimelineModel,
  decodeBolt11Invoice,
  describeSendLock,
  LOCK_CLOCK_SKEW_MS,
  type ChainOnchainConfirmationProgress as OnchainConfirmationProgress,
  type TimelineFlowVariant,
  type TimelineModel,
} from 'wallet';

import { useBoundaryClock } from '@/shared/hooks/useBoundaryClock';
import { useOurP2pkPubkeys } from '@/shared/hooks/useOurP2pkPubkeys';
import { usePaymentCopyResolver } from '@/shared/hooks/usePaymentCopyResolver';
import { getOnchainMintAddress } from '@/shared/lib/cashu/onchainMint';

/** What a screen knows about its payment beyond the history entry. */
export interface TimelineInputs {
  /** Local action feedback only; history remains the authority for the outcome. */
  cancelling?: boolean;
  meltQuote?: MeltQuoteBolt11Response;
  /** For NUT-18 payment requests - indicates token was created (prepared step complete) */
  tokenCreated?: boolean;
  /** For NUT-18 payment requests - indicates Nostr DM was sent */
  nostrSent?: boolean;
  /** For onchain mint quotes - network confirmations observed for the funding tx. */
  onchainConfirmationProgress?: OnchainConfirmationProgress | null;
  /** For onchain SEND (melt) - true when the mint settled PAID internally (no
   *  outpoint / on-chain tx), so the terminal copy must not claim "on-chain". */
  onchainSettledInternally?: boolean;
  /**
   * An input that decides where the payment stands is still being read (a
   * quote's expiry). The screen names nothing until it lands, so it never
   * commits a title, or a live Pay, that the read is about to take back.
   */
  awaitingInputs?: boolean;
}

/** One entry's timeline, with everything the card draws beside the rows. */
export interface ResolvedTimeline {
  historyEntry: HistoryEntry;
  inputs: TimelineInputs;
  /** The payment's identity; every piece of state held for it is keyed by this. */
  entryId: string;
  /** See `TimelineInputs.awaitingInputs`: nothing here may be claimed yet. */
  awaitingInputs: boolean;
  model: TimelineModel;
  /** The instant the model was built for. */
  currentTime: number;
  conditions: ReturnType<typeof describeSendLock>;
  unlockAt: number | undefined;
  isOnchainMint: boolean;
}

const NO_ROWS: readonly string[] = [];

const presentId = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

/**
 * Every name this entry answers to, the strongest first. A timeline's memory
 * (rows drawn, clocks) belongs to one payment, and one payment reaches a
 * screen under several names: the history stream calls a melt
 * `melt:<operation>`, the operation stream `<operation>`; a preview is its
 * local id until coco's operation takes it over.
 *
 * Each name is scoped by type and mint, because a legacy quote id is only
 * unique per mint. An empty string is never an id (every synthetic melt has
 * `quoteId: ''`). Coco projects each member of a batch mint with the batch's
 * own operation id, so a member's operation name carries its quote too.
 */
export function timelineIdentityNames(entry: HistoryEntry): string[] {
  const record = entry as {
    id?: unknown;
    mintUrl?: unknown;
    operationId?: unknown;
    quoteId?: unknown;
    legacyHistoryId?: unknown;
    localPreviewId?: unknown;
    batchMintOperationId?: unknown;
    metadata?: { operationId?: unknown; meltQuoteId?: unknown };
  };
  const scope = `${entry.type}|${String(record.mintUrl ?? '')}|`;
  // A quote-first preview carries its quote in metadata until the real
  // entry takes it over.
  const quote = presentId(record.quoteId) ?? presentId(record.metadata?.meltQuoteId);
  const operation = presentId(record.operationId) ?? presentId(record.metadata?.operationId);
  const localIds = [record.id, record.localPreviewId, record.legacyHistoryId].map(presentId);
  const batchMember =
    !!presentId(record.batchMintOperationId) || !!localIds[0]?.startsWith('batch-mint:');
  const names: string[] = [];
  if (operation)
    names.push(`op:${operation}${batchMember ? `/${quote ?? localIds[0] ?? ''}` : ''}`);
  if (quote) names.push(`quote:${quote}`);
  for (const local of localIds) if (local) names.push(`id:${local}`);
  if (names.length === 0) names.push('no-id');
  return [...new Set(names)].map((name) => scope + name);
}

/**
 * The payment's identity across renders. A preview that becomes coco's
 * operation still answers to the name it was mounted under (its quote, or its
 * local id, which the entry merge carries as `localPreviewId`), so it keeps that identity — and the
 * rows it drew — instead of starting again. Any entry that does not answer to
 * the held name is another payment.
 */
function useTimelineIdentity(entry: HistoryEntry | null | undefined): string {
  const names = entry ? timelineIdentityNames(entry) : [];
  const [held, setHeld] = useState(names[0] ?? '');
  const identity = names.includes(held) ? held : (names[0] ?? '');
  if (identity !== held) setHeld(identity);
  return identity;
}

/**
 * Builds the entry's timeline model. Returns null without an entry (hooks
 * cannot be skipped, so a screen that has none still calls it).
 */
export function useTimelineModel(
  historyEntry: HistoryEntry | null | undefined,
  {
    cancelling = false,
    meltQuote,
    tokenCreated,
    nostrSent,
    onchainConfirmationProgress,
    onchainSettledInternally,
    awaitingInputs = false,
  }: TimelineInputs = {}
): ResolvedTimeline | null {
  const paymentCopy = usePaymentCopyResolver();
  const entryId = useTimelineIdentity(historyEntry);
  const isOnchainMint = historyEntry?.type === 'mint' && !!getOnchainMintAddress(historyEntry);

  // Expiry boundary (ms epoch). Melt quotes mirror the engine's
  // model.expiresAt (meltQuote.expiry * 1000) — the clock must exist before
  // the model builds, so it derives from the same input. Lightning mint
  // invoices are app-derived from the bolt11 (the engine's expired outcome
  // checks the clock internally, so it only needs a rebuild nudge at the
  // boundary); onchain deposit addresses never expire.
  const meltExpiresAt =
    historyEntry?.type === 'melt' && meltQuote?.expiry != null
      ? meltQuote.expiry * 1000
      : undefined;
  const mintExpiresAt = useMemo(() => {
    // Not gated on the entry's state: the engine reads the mint's state from
    // more than the entry (a `pending` operation over an UNPAID quote), and a
    // boundary that turns nothing only costs one rebuild.
    if (historyEntry?.type !== 'mint' || isOnchainMint) return undefined;
    if (!historyEntry.paymentRequest) return undefined;
    const info = decodeBolt11Invoice(historyEntry.paymentRequest);
    if (!info) return undefined;
    return ((info.timestampSec ?? 0) + (info.expirySec ?? 3600)) * 1000;
  }, [historyEntry, isOnchainMint]);
  // A locked send has a boundary too: the moment its locktime opens changes
  // what the last row says. Same one-shot timeout as an expiry.
  const ourPubkeys = useOurP2pkPubkeys();
  const unlockAt = useMemo(() => {
    if (historyEntry?.type !== 'send') return undefined;
    return (
      describeSendLock(historyEntry, {
        now: Date.now(),
        ...(ourPubkeys ? { ourPubkeys } : {}),
      })?.unlockAt ?? undefined
    );
  }, [historyEntry, ourPubkeys]);
  // When the model next changes its answer, which the clock passes a
  // millisecond later. A melt quote is expired at its expiry (as the payment
  // machine has it); an invoice the moment after (`now > expiresAt`).
  const expiryBoundary =
    meltExpiresAt !== undefined
      ? meltExpiresAt - 1
      : mintExpiresAt !== undefined
        ? mintExpiresAt
        : unlockAt !== undefined
          ? unlockAt + 1000
          : undefined;
  const expiryClock = useBoundaryClock(expiryBoundary, entryId);
  const reclaimClock = useBoundaryClock(
    unlockAt === undefined ? undefined : unlockAt + LOCK_CLOCK_SKEW_MS,
    entryId
  );
  // The model also names its own next moment: when a payment that has been
  // in flight this long should start saying so. It is known only after the
  // model is built, so it is carried over from the previous build — of THIS
  // entry only.
  const [recheck, setRecheck] = useState<{ entryId: string; at: number | undefined }>({
    entryId,
    at: undefined,
  });
  const recheckAt = recheck.entryId === entryId ? recheck.at : undefined;
  const recheckClock = useBoundaryClock(recheckAt, entryId);
  const currentTime = Math.max(expiryClock, reclaimClock, recheckClock);
  const conditions = useMemo(
    () =>
      historyEntry?.type === 'send'
        ? describeSendLock(historyEntry, {
            now: currentTime,
            ...(ourPubkeys ? { ourPubkeys } : {}),
          })
        : null,
    [historyEntry, currentTime, ourPubkeys]
  );

  // The rows already drawn as finished, for this entry. A terminal state
  // forgets how far the flow got (`rolled_back` does not say from where), so
  // the model is handed back its own previous answer: that is what keeps a
  // row on screen once it has been shown.
  const [drawn, setDrawn] = useState<{
    entryId: string;
    flow?: TimelineFlowVariant;
    rowKeys: readonly string[];
  }>({ entryId, rowKeys: NO_ROWS });
  const ownDrawn = drawn.entryId === entryId;
  const doneRowKeys = ownDrawn ? drawn.rowKeys : NO_ROWS;
  const doneRowKeysFlow = ownDrawn ? drawn.flow : undefined;
  const model = useMemo(
    () =>
      historyEntry
        ? buildTimelineModel({
            historyEntry,
            meltQuote,
            currentTime,
            tokenCreated,
            nostrSent,
            onchainConfirmationProgress,
            onchainSettledInternally,
            paymentCopy,
            // Local feedback for the tap; the engine draws coco's own
            // `rolling_back` the same way, so the answer lands in the same row.
            cancelling: cancelling && historyEntry.type === 'send',
            doneRowKeys,
            // The engine drops the rows if the entry now resolves to another flow.
            ...(doneRowKeysFlow ? { doneRowKeysFlow } : {}),
            ...(ourPubkeys ? { ourPubkeys } : {}),
          })
        : null,
    [
      ourPubkeys,
      historyEntry,
      meltQuote,
      currentTime,
      tokenCreated,
      nostrSent,
      onchainConfirmationProgress,
      onchainSettledInternally,
      paymentCopy,
      cancelling,
      doneRowKeys,
      doneRowKeysFlow,
    ]
  );
  // Derived state, set during render, so React re-renders before committing.
  // Within one flow the model only ever returns a superset of what it was
  // given, and a change of flow starts the memory again, so this settles
  // after one extra pass either way.
  if (
    model &&
    (!ownDrawn ||
      drawn.flow !== model.flow ||
      model.doneRowKeys.join('|') !== drawn.rowKeys.join('|'))
  ) {
    setDrawn({ entryId, flow: model.flow, rowKeys: model.doneRowKeys });
  }
  if (model && (recheck.entryId !== entryId || model.recheckAt !== recheck.at)) {
    setRecheck({ entryId, at: model.recheckAt });
  }

  return useMemo(
    () =>
      historyEntry && model
        ? {
            historyEntry,
            inputs: {
              cancelling,
              meltQuote,
              tokenCreated,
              nostrSent,
              onchainConfirmationProgress,
              onchainSettledInternally,
            },
            awaitingInputs,
            entryId,
            model,
            currentTime,
            conditions,
            unlockAt,
            isOnchainMint,
          }
        : null,
    [
      historyEntry,
      model,
      cancelling,
      meltQuote,
      tokenCreated,
      nostrSent,
      onchainConfirmationProgress,
      onchainSettledInternally,
      awaitingInputs,
      entryId,
      currentTime,
      conditions,
      unlockAt,
      isOnchainMint,
    ]
  );
}
