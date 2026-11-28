/**
 * @fileoverview Shared Lightning send screen component
 *
 * Display component for Lightning melt quotes (sending). Supports two phases:
 * - Preview (quoteId='') — synthetic entry, "Pay" runs prepare+execute
 * - Ready (quoteId set) — real entry from history, "Pay" runs execute only
 * - Done (state='PAID') — "Close" button
 *
 * Actions (pay, cancel) are handled by the screen-action system.
 * The navigateToMeltPreview handler navigates here instantly with a synthetic
 * entry; the pay action handles LNURL resolution + prepareMeltBolt11 + executeMelt.
 */

import { useEffect, useState } from 'react';
import { useWindowDimensions } from 'react-native';

import type { MeltHistoryEntry } from '@cashu/coco-core';
import { isMeltQuotePaid, isMeltQuoteReadyToPay, meltQuotePayAvailability } from 'wallet';
import { useScreenActions } from 'wallet/react';
import { hasFeature } from '@/shared/config/features';
import { MintSelector } from '@/features/wallet';
import { log, useLifecycleLogger } from '@/shared/lib/logger';
import {
  HistoryEntryRefresh,
  TransactionDetailShell,
  useTimelineModel,
  type TimelineInputs,
  TransactionLocationSection,
  useBip321Info,
  transactionLeadDetailItems,
  useIsTransactionHistoryView,
  amountDetailItem,
  stateDetailItem,
  quoteIdDetailItem,
  mintDetailItem,
  entryDetailItems,
} from '@/features/transactions';
import { BottomButtons } from '@/shared/ui/composed/BottomButtons';
import { ButtonHandler } from '@/shared/ui/composed/ButtonHandler';
import { DetailsSection } from '@/shared/ui/composed/DetailsSection';
import { ScreenErrorState, ScreenLoadingState } from '@/shared/ui/composed/ScreenStates';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import { formatAmount } from '@/shared/lib/currency';
import { amountToNumber } from 'wallet/amount';
import { MiddleEllipsisValue } from '@/shared/ui/composed/MiddleEllipsisValue';
import { useMintInfo } from '@/shared/hooks/useMintInfo';
import { useMeltQuoteExpiry } from '@/shared/hooks/useMeltQuoteExpiry';
import { canOnchainMeltQuoteExpire } from '@/shared/lib/cashu/onchainMelt';
import { useNostrProfileMetadata } from '@/shared/hooks/useNostrProfileMetadata';
import { resolveIdentityName } from '@/shared/lib/identity';
import { setTransactionAnnotation } from '@/shared/stores/profile/transactionAnnotationStore';
import { useNostrSocialStore } from '@/shared/stores/profile/nostrSocialStore';
import { consumePendingZap, peekPendingZap } from '@/shared/stores/runtime/pendingZapStore';
import { ZappedPostSection } from '@/features/transactions/components/detail/ZappedPostSection';
import { MeltDestinationFingerprintProbe } from '../components/MeltDestinationFingerprintProbe';
import { MeltSelectedMintProbe } from '../components/MeltSelectedMintProbe';

const QUOTE_CARD_HORIZONTAL_MARGIN = 16;

interface LightningSendScreenProps {
  meltHistoryEntry?: MeltHistoryEntry | string;
  onCancel: () => void;
  onRequestMintList?: () => void;
}

export function LightningSendScreen({
  meltHistoryEntry,
  onCancel,
  onRequestMintList,
}: LightningSendScreenProps) {
  useLifecycleLogger('LightningSendScreen');
  // Details is opened from the footer, not from a row in the page.
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { width: windowWidth } = useWindowDimensions();
  const { entry, error, actions, source, mintUrl } = useScreenActions(
    'meltQuote',
    meltHistoryEntry
  );
  const mintInfo = useMintInfo(entry?.mintUrl);
  // The quote's expiry is what turns an unpaid quote into "Quote expired" and
  // drives the countdown. The preview carries the pre-created quote's id and
  // expiry in metadata (from the payment flow's own quote, so its first frame
  // knows); a reopened entry reads the local quote row.
  const previewQuoteId =
    typeof entry?.metadata?.meltQuoteId === 'string' ? entry.metadata.meltQuoteId : undefined;
  const carriedExpiry = Number(entry?.metadata?.meltQuoteExpiresAt);
  const quoteExpiry = useMeltQuoteExpiry(
    entry?.mintUrl,
    entry?.quoteId || previewQuoteId,
    Number.isFinite(carriedExpiry) ? carriedExpiry : undefined
  );
  // Only while the quote can still expire: a paid or reversed send never
  // shows a countdown, and needs no expiry to be named.
  const quoteCanExpire = !!entry && canOnchainMeltQuoteExpire(String(entry.state));
  // Built here, not inside the card, so the title, the card and the Pay button
  // all read the one model, on one clock.
  const timeline = useTimelineModel(entry, {
    // Only `expiry` is read for melts.
    meltQuote:
      quoteCanExpire && quoteExpiry.expiry !== undefined
        ? // Typed for the full bolt11 quote; only `expiry` is read.
          // ast-grep-ignore: double-assertion-tsx
          ({ expiry: quoteExpiry.expiry } as unknown as TimelineInputs['meltQuote'])
        : undefined,
    awaitingInputs: quoteCanExpire && !quoteExpiry.known,
  });
  const bip321 = useBip321Info(entry?.id);
  // History view (transactions list) → fixed mint, non-clickable "Sent with".
  const isHistoryView = useIsTransactionHistoryView();

  // Recipient identity for the navigation header. The machine threads both
  // pubkey (NIP-05) and profile (kind-0) through `entry.metadata` via
  // AmountFlowScreen → `actions.next.execute(...)` → `machine.enterAmount`
  // → `sovranPaymentConfig.navigateToMeltPreview`. The profile is flattened
  // into individual string keys at write time (`MeltHistoryEntry.metadata`
  // is typed `Record<string, string>` upstream), so the read-side picks
  // `recipientDisplayName` / `recipientAvatarUrl` directly.
  //
  // `useNostrProfileMetadata(pubkey)` is kept as a single warm-cache
  // fallback for the race-loss case where the entry has `recipientPubkey`
  // but `recipientDisplayName` wasn't populated yet at the moment of
  // navigation. On a warm cache it returns synchronously on first render
  // — no flicker; on a cold cache the rail wording ("Send Lightning",
  // "Sent Lightning") stays visible until kind-0 lands (documented trade-off).
  const recipientPubkey =
    typeof entry?.metadata?.recipientPubkey === 'string'
      ? entry.metadata.recipientPubkey
      : undefined;
  const entryDisplayName =
    typeof entry?.metadata?.recipientDisplayName === 'string'
      ? entry.metadata.recipientDisplayName
      : null;
  const entryAvatarUrl =
    typeof entry?.metadata?.recipientAvatarUrl === 'string'
      ? entry.metadata.recipientAvatarUrl
      : null;
  log.debug('send.melt_quote.recipient_metadata', {
    metadataKeys: entry?.metadata ? Object.keys(entry.metadata as Record<string, unknown>) : null,
    recipientPubkeyPresent: !!recipientPubkey,
    entryDisplayName,
    entryAvatarUrlPresent: !!entryAvatarUrl,
  });
  const { metadata: liveNostrMetadata } = useNostrProfileMetadata(recipientPubkey);
  const fallbackDisplayName = liveNostrMetadata
    ? resolveIdentityName({ pubkey: recipientPubkey ?? '', nostrProfile: liveNostrMetadata })
    : null;
  const headerDisplayName = entryDisplayName ?? fallbackDisplayName ?? null;
  const headerAvatarUrl = entryAvatarUrl ?? liveNostrMetadata?.picture ?? null;

  // Persist the recipient's nostr identity as a counterparty annotation keyed to
  // the melt's quoteId, so the transactions row + detail show their avatar. The
  // preview metadata (recipientPubkey/...) is transient; only the annotation
  // survives onto the persisted melt row. Fires once quoteId is non-empty.
  const recipientNip05 =
    typeof entry?.metadata?.recipientNip05 === 'string' ? entry.metadata.recipientNip05 : undefined;
  useEffect(() => {
    const quoteId = entry?.quoteId;
    if (!quoteId || !recipientPubkey) return;
    setTransactionAnnotation(`quote:${quoteId}`, {
      counterparty: {
        pubkey: recipientPubkey,
        direction: 'recipient',
        ...(headerDisplayName ? { displayName: headerDisplayName } : {}),
        ...(headerAvatarUrl ? { avatarUrl: headerAvatarUrl } : {}),
        ...(recipientNip05 ? { nip05: recipientNip05 } : {}),
      },
    });
  }, [entry?.quoteId, recipientPubkey, headerDisplayName, headerAvatarUrl, recipientNip05]);

  // Zap (preset or custom): if this melt was launched from a post's zap menu,
  // the pending-zap registry holds the post context keyed by meltTarget.
  // Persist it as a zap annotation once the real quoteId exists (same window
  // as the counterparty annotation above). `entry?.state` is in the deps
  // because `receiptKind` is stamped by the LNURL extras callback DURING pay
  // — the post-pay re-run upgrades a 'plain' write to 'nip57' — and because
  // the paid re-run records the durable zapped highlight + count bump, after
  // which the pending zap is consumed (making later re-runs no-ops). Accepted
  // edge: dismissing the screen mid-pay before the paid state renders skips
  // the durable mark; the annotation is already written and counts self-heal
  // via nagg's 9735 aggregation.
  const meltTarget =
    typeof entry?.metadata?.meltTarget === 'string' ? entry.metadata.meltTarget : undefined;
  useEffect(() => {
    const quoteId = entry?.quoteId;
    if (!quoteId || !meltTarget || !entry) return;
    const pending = peekPendingZap(meltTarget);
    if (!pending) return;
    setTransactionAnnotation(`quote:${quoteId}`, {
      zap: {
        eventId: pending.eventId,
        eventKind: pending.eventKind,
        authorPubkey: pending.authorPubkey,
        ...(pending.authorName ? { authorName: pending.authorName } : {}),
        ...(pending.authorAvatarUrl ? { authorAvatarUrl: pending.authorAvatarUrl } : {}),
        contentPreview: pending.contentPreview,
        emoji: pending.emoji,
        ...(pending.comment ? { comment: pending.comment } : {}),
        receiptKind: pending.receiptKind ?? 'plain',
      },
    });
    if (isMeltQuotePaid(entry)) {
      // Sats are only attributable when the melt is sat-denominated; a
      // fiat-unit custom melt records the highlight alone (sats 0) and the
      // public count self-heals from the receipt aggregate.
      const paidSats = entry.unit === 'sat' ? Number(entry.amount) : (pending.presetSats ?? 0);
      useNostrSocialStore
        .getState()
        .recordZapPaid(pending.eventId, Number.isFinite(paidSats) ? paidSats : 0, pending.baseSats);
      consumePendingZap(meltTarget);
    }
  }, [entry, meltTarget]);

  if (error) {
    log.warn('send.lightning.error', { error });
    return <ScreenErrorState message={error} onGoBack={onCancel} />;
  }

  if (!entry) {
    return <ScreenLoadingState message="Loading transaction..." />;
  }

  const isPreview = !entry.quoteId;
  const railEnabled = hasFeature('lightning');
  const anyLoading = actions.pay.loading || actions.cancel.loading;
  const quoteCardWidth = Math.max(0, windowWidth - QUOTE_CARD_HORIZONTAL_MARGIN * 2);
  const isPaid = isMeltQuotePaid(entry);
  const isReadyToPay = isMeltQuoteReadyToPay(entry);
  // Pay reads the timeline's verdict on the quote, on the timeline's clock: an
  // expired quote is never paid as it stands. A live preview re-quotes (the
  // payment flow shows the new fee before anything is paid); otherwise Pay goes.
  const pay = meltQuotePayAvailability(actions.pay, timeline?.model, {
    canRequote: isPreview && !isHistoryView,
  });
  const requote = pay.reasonCode === 'quote-expired-requote';
  // Until the expiry is read nobody knows whether this quote can be paid:
  // Pay holds its place, disabled, then becomes Pay or "Get new quote".
  const payUnknown = !!timeline?.inputs.awaitingInputs;
  // Quote-first (BTC-05): the preview carries the mint-quoted amount +
  // fee_reserve created BEFORE the Pay tap. Amount/fee/total render from the
  // quote so approved == charged; the metadata survives the preview→paid
  // merge, so the settled screen keeps showing the fee that was charged.
  // Without a quote (creation failed) the screen degrades to the typed
  // amount; history re-opens carry no fee metadata and show neither row.
  const metadataRecord = (entry.metadata ?? {}) as Record<string, unknown>;
  const quoteAmount = Number(metadataRecord.quoteAmount);
  const feeReserve = Number(metadataRecord.feeReserve);
  const hasQuoteFee = Number.isFinite(quoteAmount) && Number.isFinite(feeReserve);
  // BTC-06: a fiat-unit melt settles at the MINT's FX rate, not the app's
  // pricelist — so the mint-quoted debit can differ from the typed amount.
  // When it does, show both: silently swapping the figure would hide the
  // spread exactly when it matters.
  const quoteDiverges = hasQuoteFee && quoteAmount !== amountToNumber(entry.amount);
  log.debug('send.lightning.render', {
    state: entry.state,
    isPreview,
    amount: entry.amount,
    unit: entry.unit,
    hasQuoteFee,
  });

  const bottomButtons = (
    <BottomButtons>
      <HStack justify="center" align="center">
        <ButtonHandler
          buttons={[
            {
              // Every id and value behind this payment, each one copyable. It
              // gives way to the screen's own actions: behind the dots when two
              // of them are showing, in the free slot when they are not.
              testID: 'melt-details',
              text: 'Details',
              icon: 'mdi:receipt-text-outline',
              variant: 'secondary',
              onPress: () => setDetailsOpen(true),
              prefersOverflow: true,
            },
            {
              testID: 'melt-close',
              text: 'Close',
              icon: 'ri:close-circle-line',
              variant: 'secondary',
              onPress: async () => onCancel(),
              condition: isPaid || !railEnabled,
            },
            {
              testID: 'melt-cancel',
              text: actions.cancel.loading ? 'Cancelling...' : 'Cancel',
              icon: actions.cancel.loading ? 'ri:loader-line' : 'ri:close-circle-line',
              variant: 'secondary',
              onPress: async () => {
                // A synthetic preview has no operation or quote to roll back;
                // Cancel simply leaves it. Prepared quotes still release their
                // reserved proofs before navigation.
                if (!isPreview) await actions.cancel.execute();
                onCancel();
              },
              // Hidden while the pay is in flight — a disabled X mid-payment
              // reads as a broken button. Synthetic previews remain directly
              // dismissible even though the rollback action is unavailable.
              condition:
                railEnabled && (isPreview || actions.cancel.available) && !actions.pay.loading,
              disabled: anyLoading,
            },
            {
              testID: 'melt-pay',
              text: actions.pay.loading ? 'Sending...' : requote ? 'Get new quote' : 'Pay',
              icon: actions.pay.loading
                ? 'ri:loader-line'
                : requote
                  ? 'mdi:refresh'
                  : 'ri:send-plane-2-fill',
              ...(requote && pay.reason ? { description: pay.reason } : {}),
              variant: 'primary',
              onPress: () => actions.pay.execute(),
              condition: railEnabled && !(isHistoryView && isPreview) && pay.available,
              disabled: anyLoading || payUnknown,
            },
          ]}
        />
      </HStack>
    </BottomButtons>
  );

  return (
    <TransactionDetailShell
      screenName="LightningSendScreen"
      testID={`melt-quote-id-${entry.id}`}
      entry={entry}
      source={source}
      footer={bottomButtons}
      timeline={timeline}
      headerIdentity={
        recipientPubkey && headerDisplayName
          ? {
              // The bare name: the shell puts it in the transaction's own
              // tense ("Pay Alex" while unpaid, "Paid Alex" afterwards).
              name: headerDisplayName,
              seed: recipientPubkey,
              picture: headerAvatarUrl,
            }
          : undefined
      }
      beforeStatus={
        <>
          <MeltSelectedMintProbe mintUrl={entry.mintUrl} transactionId={entry.id} />
          {entry.metadata?.meltTarget ? (
            <MeltDestinationFingerprintProbe destination={entry.metadata.meltTarget} />
          ) : null}
          <ZappedPostSection entry={entry} />
          {isPaid ? <TransactionLocationSection transactionId={entry.id} /> : null}
        </>
      }
      statusRow={
        isReadyToPay && !isHistoryView ? (
          <MintSelector
            testID="melt-mint-selector"
            width={quoteCardWidth}
            unit={entry.unit}
            selectedMintUrl={mintUrl}
            onRequestMintList={onRequestMintList}
          />
        ) : mintInfo ? (
          <HistoryEntryRefresh mintInfo={mintInfo} historyEntry={entry} />
        ) : null
      }>
      <DetailsSection
        trigger="none"
        open={detailsOpen}
        onOpenChange={setDetailsOpen}
        items={[
          ...transactionLeadDetailItems({
            source,
            bip321,
            usedKind: 'lightning',
            createdAt: entry.createdAt.datetime,
          }),
          quoteDiverges && {
            title: 'Requested',
            value: formatAmount({ amount: entry.amount, unit: entry.unit }),
          },
          amountDetailItem({
            amount: hasQuoteFee ? quoteAmount : entry.amount,
            unit: entry.unit,
          }),
          hasQuoteFee && {
            title: 'Fee',
            value: formatAmount({ amount: feeReserve, unit: entry.unit }),
          },
          hasQuoteFee && {
            title: 'Total',
            value: formatAmount({ amount: quoteAmount + feeReserve, unit: entry.unit }),
          },
          stateDetailItem(entry.state),
          quoteIdDetailItem(entry.quoteId),
          entry.metadata?.meltTarget && {
            title: 'Destination',
            value: <MiddleEllipsisValue value={entry.metadata.meltTarget} />,
          },
          mintDetailItem(mintUrl),
          ...entryDetailItems(entry),
        ]}
      />
    </TransactionDetailShell>
  );
}
