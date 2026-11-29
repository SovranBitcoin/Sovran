/**
 * @fileoverview Shared Lightning receive screen component
 *
 * Display component for Lightning mint quotes (receiving). Actions (copy, share)
 * are handled by the screen-action system.
 */

import { useEffect, useState } from 'react';
import { useWindowDimensions } from 'react-native';

import type { MintHistoryEntry } from '@cashu/coco-core';
import { isMintQuotePaymentObserved } from 'wallet';
import { useScreenActions } from 'wallet/react';
import { paymentLog, useLifecycleLogger } from '@/shared/lib/logger';

import { hasFeature } from '@/shared/config/features';
import { MintSelector } from '@/features/wallet';
import { MiddleEllipsisValue } from '@/shared/ui/composed/MiddleEllipsisValue';
import {
  HistoryEntryRefresh,
  TransactionDetailShell,
  TransactionLocationSection,
  useBip321Info,
  transactionLeadDetailItems,
  useIsTransactionHistoryView,
  amountDetailItem,
  stateDetailItem,
  quoteIdDetailItem,
  mintDetailItem,
  entryDetailItems,
  TransactionDetailSkeleton,
} from '@/features/transactions';
import { PaymentInfo } from '@/shared/blocks/PaymentInfo';
import { ButtonHandler } from '@/shared/ui/composed/ButtonHandler';
import { BottomButtons } from '@/shared/ui/composed/BottomButtons';
import { Notice } from '@/shared/ui/composed/Notice';
import { DetailsSection } from '@/shared/ui/composed/DetailsSection';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import { ScreenErrorState } from '@/shared/ui/composed/ScreenStates';
import { useMintInfo } from '@/shared/hooks/useMintInfo';

const QUOTE_CARD_HORIZONTAL_MARGIN = 16;

interface LightningReceiveScreenProps {
  mintHistoryEntry: MintHistoryEntry | string;
  onRequestMintList?: () => void;
}

export function LightningReceiveScreen({
  mintHistoryEntry,
  onRequestMintList,
}: LightningReceiveScreenProps) {
  useLifecycleLogger('LightningReceiveScreen');
  const { width: windowWidth } = useWindowDimensions();
  const { entry, error, actions, source, mintUrl } = useScreenActions(
    'mintQuote',
    mintHistoryEntry
  );
  const mintInfo = useMintInfo(entry?.mintUrl);
  const bip321 = useBip321Info(entry?.id);
  const [detailsOpen, setDetailsOpen] = useState(false);

  useEffect(() => {
    if (error) paymentLog.warn('receive.lightning.error', { error });
  }, [error]);

  const isPaid = isMintQuotePaymentObserved(entry);
  // History view (transactions list) → fixed mint, non-clickable "Receiving with".
  const isHistoryView = useIsTransactionHistoryView();
  const quoteCardWidth = Math.max(0, windowWidth - QUOTE_CARD_HORIZONTAL_MARGIN * 2);

  useEffect(() => {
    if (!entry) return;
    paymentLog.debug('receive.lightning.render', {
      state: entry.state,
      isPaid,
      amount: entry.amount,
      unit: entry.unit,
    });
  }, [entry, isPaid]);

  if (error) {
    return (
      <ScreenErrorState
        message={error}
        onGoBack={() => {
          void actions.back.execute();
        }}
      />
    );
  }

  if (!entry) {
    return (
      <TransactionDetailSkeleton screenName="LightningReceiveScreen" label="Loading transaction" />
    );
  }

  const bottomButtons = (
    <BottomButtons>
      <HStack justify="center" align="center">
        <ButtonHandler
          buttons={[
            {
              // The header already closes this screen. This slot opens what
              // the page leaves out: every id and value, each one copyable.
              text: 'Details',
              icon: 'mdi:receipt-text-outline',
              variant: 'secondary',
              testID: 'lightning-receive-details',
              onPress: () => setDetailsOpen(true),
              // Copy and Share are what this screen is for; Details waits
              // behind the dots when both are showing.
              prefersOverflow: true,
            },
            {
              text: 'Copy',
              icon: 'lets-icons:copy',
              variant: 'primary',
              testID: 'lightning-receive-copy',
              onPress: () => actions.copy.execute(),
              // The copy's success toast is this button's one haptic.
              haptics: false,
              condition: hasFeature('lightning') && actions.copy.available,
            },
            {
              text: 'Share',
              icon: 'ri:share-fill',
              variant: 'secondary',
              testID: 'lightning-receive-share',
              onPress: () => actions.share.execute(),
              condition: hasFeature('lightning') && actions.share.available,
            },
          ]}
        />
      </HStack>
    </BottomButtons>
  );

  return (
    <TransactionDetailShell
      screenName="LightningReceiveScreen"
      testID={`mint-quote-id-${entry.id}`}
      entry={entry}
      source={source}
      footer={bottomButtons}
      beforeStatus={
        <>
          {!isPaid && (
            <PaymentInfo
              data={[{ name: 'Lightning', value: entry.paymentRequest }]}
              unit={entry.unit}
              copyTarget="lightningInvoice"
            />
          )}
          {isPaid && <TransactionLocationSection transactionId={entry.id} />}
        </>
      }
      statusRow={
        <>
          {!isPaid && !isHistoryView ? (
            <MintSelector
              testID="quote-mint-selector"
              width={quoteCardWidth}
              unit={entry.unit}
              selectedMintUrl={mintUrl}
              onRequestMintList={onRequestMintList}
            />
          ) : mintInfo ? (
            <HistoryEntryRefresh mintInfo={mintInfo} historyEntry={entry} />
          ) : null}
          {entry.metadata?.memo && (
            <Notice
              status="info"
              icon="ri:chat-quote-line"
              title="Memo"
              description={entry.metadata.memo}
              className="mx-4"
            />
          )}
        </>
      }>
      <DetailsSection
        trigger="none"
        open={detailsOpen}
        onOpenChange={setDetailsOpen}
        items={[
          entry.id && { title: 'ID', value: entry.id },
          ...transactionLeadDetailItems({
            source,
            bip321,
            usedKind: 'lightning',
            createdAt: entry.createdAt.datetime,
          }),
          amountDetailItem({ amount: entry.amount, unit: entry.unit }),
          stateDetailItem(entry.state),
          quoteIdDetailItem(entry.quoteId),
          mintDetailItem(mintUrl),
          {
            title: 'Invoice',
            value: <MiddleEllipsisValue value={entry.paymentRequest} />,
          },
          ...entryDetailItems(entry),
        ]}
      />
    </TransactionDetailShell>
  );
}
