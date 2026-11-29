/**
 * @fileoverview Send Token screen component
 *
 * Display component for ecash send transactions. Actions (copy, share, NFC,
 * check status, cancel) are handled by the screen-action system; this screen
 * only renders UI and wires buttons.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Notice } from '@/shared/ui/composed/Notice';
import { StyleSheet } from 'react-native';

import type { SendHistoryEntry } from '@cashu/coco-core';
import { useScreenActions, useColadaTransactionAnnotation } from 'wallet/react';
import {
  getSendTokenReachabilityWarning,
  canHandOverSendToken,
  isSendTokenComplete,
  type ActionVariant,
} from 'wallet';
import { log, useLifecycleLogger } from '@/shared/lib/logger';
import {
  TransactionDetailShell,
  TransactionLocationSection,
  useBip321Info,
  transactionLeadDetailItems,
  amountDetailItem,
  stateDetailItem,
  mintDetailItem,
  entryDetailItems,
  TransactionDetailSkeleton,
} from '@/features/transactions';
import { MiddleEllipsisValue } from '@/shared/ui/composed/MiddleEllipsisValue';
import { PaymentInfo } from '@/shared/blocks/PaymentInfo';
import { BottomButtons } from '@/shared/ui/composed/BottomButtons';
import { ButtonHandler } from '@/shared/ui/composed/ButtonHandler';
import { DetailsSection } from '@/shared/ui/composed/DetailsSection';
import { Surface } from '@/shared/ui/composed/Surface';
import { ScreenErrorState } from '@/shared/ui/composed/ScreenStates';
import { View } from '@/shared/ui/primitives/View/View';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import { Text } from '@/shared/ui/primitives/Text';
import { useMintInfo } from '@/shared/hooks/useMintInfo';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { fetchMintInfo } from '@/shared/lib/apiClient';
import { actionMenuSheet } from '@/shared/lib/popup/popups/actionMenuSheet';
import { useOfflineStatus } from '@/runtime/connectivity';
import {
  useSendReachability,
  useSendReachabilityStore,
} from '@/shared/stores/profile/sendReachabilityStore';
import { spacing } from '@/shared/styles/tokens';
import { useNostrProfileMetadataMany } from '@/shared/hooks/useNostrProfileMetadata';
import {
  extractMemoNprofileReferences,
  formatMemoForDisplay,
} from '@/shared/lib/nostr/memoMentions';
import { resolveIdentityName } from '@/shared/lib/identity';
import { useSpendingConditions } from '../hooks/useSpendingConditions';
import { spendingConditionDetailItems } from '../components/SpendingConditionsCard';
import { hasFeature } from '@/shared/config/features';
import { useTokenReceiveFee } from '@/features/receive/hooks/useTokenReceiveFee';
import {
  amountAfterReceiveFee,
  receiveFeeConsumesToken,
} from '@/features/receive/lib/tokenReceiveFee';
import { formatTokenAmount } from '@/shared/lib/currency';
import { amountToNumber } from 'wallet/amount';
import { scanHandOverSentence } from '../lib/sendDelivery';

interface SendTokenScreenProps {
  sendHistoryEntry?: SendHistoryEntry | string;
  createdOffline?: boolean;
  mintWasOffline?: boolean;
  /**
   * The token was just made for a payment request that names no transport:
   * the payee is waiting for it, so the screen says how it is handed over.
   */
  forPaymentRequest?: boolean;
  onNavigateBack: () => void;
}

export function SendTokenScreen({
  sendHistoryEntry,
  createdOffline,
  mintWasOffline,
  forPaymentRequest,
  onNavigateBack,
}: SendTokenScreenProps) {
  useLifecycleLogger('SendTokenScreen');
  // Details is opened from the footer, not from a row in the page.
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [cancellationStarted, setCancellationStarted] = useState(false);
  const { entry, error, actions, source, mintUrl } = useScreenActions(
    'sendToken',
    sendHistoryEntry
  );
  const mintInfo = useMintInfo(entry?.mintUrl);
  const bip321 = useBip321Info(entry?.id);
  // Sends that paid a NUT-18 creq carry a persisted paymentRequest annotation
  // (written at confirm time) — surface it so this isn't read as plain ecash.
  const paymentRequest = useColadaTransactionAnnotation(entry).paymentRequest;
  const { isOffline } = useOfflineStatus();
  const muted = useThemeColor('muted');
  const transactionId = typeof entry?.id === 'string' ? entry.id : undefined;
  const reachability = useSendReachability(transactionId);
  // What the token can and cannot do — read from its own proofs while it
  // still has them, and from what we recorded once it does not. Above the
  // error/loading returns below, because hook order cannot depend on them.
  const spendingConditions = useSpendingConditions(entry);
  // What the mint keeps when this token is redeemed (NUT-02 input fees), read
  // from the keysets saved for the mint. A send of proofs as they are has the
  // same face value on both sides, so this fee comes out of what the recipient
  // gets. Asked only while the token is still theirs to redeem.
  const outstanding = !!entry && canHandOverSendToken(entry);
  const redeemFee = useTokenReceiveFee(
    outstanding ? entry?.mintUrl : undefined,
    entry?.tokenString != null ? String(entry.tokenString) : undefined
  );

  useEffect(() => {
    const shouldTrackReachability = createdOffline === true || !!reachability;
    if (!shouldTrackReachability || !transactionId || !mintUrl) return;

    const store = useSendReachabilityStore.getState();
    const current = store.byTransactionId[transactionId];
    let currentStatus = current?.status;
    if (!current) {
      store.markChecking(transactionId, mintUrl);
      currentStatus = 'checking';
    }

    if (isOffline) {
      if (currentStatus !== 'device-offline') {
        store.markDeviceOffline(transactionId, mintUrl);
      }
      return;
    }

    if (currentStatus === 'mint-reachable' || currentStatus === 'mint-unreachable') {
      return;
    }

    let cancelled = false;
    if (currentStatus !== 'checking') {
      store.markChecking(transactionId, mintUrl);
    }
    void fetchMintInfo(mintUrl, { timeoutMs: 1500 })
      .then((result) => {
        if (cancelled) return;
        if (result.isOk()) {
          store.markMintReachable(transactionId, mintUrl);
        } else {
          store.markMintUnreachable(transactionId, mintUrl);
        }
      })
      .catch(() => {
        if (!cancelled) {
          store.markMintUnreachable(transactionId, mintUrl);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [createdOffline, isOffline, mintUrl, reachability, transactionId]);

  // NOTE: All hook calls must run on every render. Early returns for
  // error / loading states live below these hooks to respect the Rules of
  // Hooks — before this, `entry` flipping from undefined → defined would
  // add new hook calls mid-lifecycle and trigger "Rendered more hooks than
  // during the previous render".
  const copyVariants: ActionVariant[] = useMemo(
    () =>
      actions.copy.variants ?? [
        {
          id: 'text',
          label: 'as Text',
          description: 'Copy the token as plain text',
          icon: 'lets-icons:copy',
          available: actions.copy.available,
        },
        {
          id: 'emoji',
          label: 'as Emoji',
          description: 'Copy the token as emoji',
          icon: 'fluent:emoji-24-filled',
          available: actions.copy.available,
        },
      ],
    [actions.copy.variants, actions.copy.available]
  );

  const handleCopyVariant = useCallback(
    (variantId: string) => {
      void actions.copy.execute({ variantId });
    },
    [actions.copy]
  );
  if (error) {
    log.warn('send.token.error', { error });
    return <ScreenErrorState message={error} onGoBack={onNavigateBack} />;
  }

  if (!entry) {
    return <TransactionDetailSkeleton screenName="SendTokenScreen" label="Loading transaction" />;
  }
  log.debug('send.token.render', {
    state: entry.state,
    amount: entry.amount,
    unit: entry.unit,
    createdOffline,
    mintWasOffline,
    reachabilityStatus: reachability?.status,
  });
  const reachabilityWarning = getSendTokenReachabilityWarning(entry, {
    mintWasOffline,
    reachabilityStatus: reachability?.status,
  });
  const isComplete = isSendTokenComplete(entry);
  // The tap, before coco says so: what the timeline reads as "Cancelling".
  const cancelling = actions.cancel.loading;
  // One answer for every way this screen presents the token.
  const canHandOver = canHandOverSendToken(entry, { cancelling });
  const afterFee = canHandOver
    ? amountAfterReceiveFee(amountToNumber(entry.amount), redeemFee)
    : undefined;
  // The fee is the whole token: the line above has no figure to show, and
  // saying nothing would pass off ecash the recipient's wallet will refuse.
  const feeConsumesToken =
    canHandOver && receiveFeeConsumesToken(amountToNumber(entry.amount), redeemFee);
  const tokenMemo =
    typeof entry.token?.memo === 'string' && entry.token.memo.trim().length > 0
      ? entry.token.memo.trim()
      : null;

  // Copy lives inside a native route modal, so its variants use the
  // FullWindowOverlay-backed action-menu sheet. The root ActionMenuHost disables
  // FWO and would paint this chooser underneath the transaction flow on iOS.
  const openCopyMenu = () => {
    actionMenuSheet({
      title: 'Copy token',
      buttons: copyVariants.map((v) => ({
        text: v.label,
        icon: v.icon,
        testID: `send-token-copy-menu-${v.id}`,
        disabled: !v.available,
        reason: v.reason,
        description: v.description,
        onPress: () => handleCopyVariant(v.id),
      })),
    });
  };

  const bottomButtons = (
    <BottomButtons>
      <HStack justify="center" align="center">
        <ButtonHandler
          buttons={[
            {
              // Every id and value behind this payment, each one copyable. It
              // gives way to the screen's own actions: behind the dots when two
              // of them are showing, in the free slot when they are not.
              testID: 'send-token-details',
              text: 'Details',
              icon: 'mdi:receipt-text-outline',
              variant: 'secondary',
              onPress: () => setDetailsOpen(true),
              prefersOverflow: true,
            },
            {
              testID: 'send-token-copy',
              text: 'Copy',
              icon: 'lets-icons:copy',
              variant: 'primary',
              onPress: openCopyMenu,
              disabled: actions.cancel.loading,
              condition: actions.copy.available,
            },
            {
              testID: 'send-token-share',
              text: 'Share',
              icon: 'mdi:share-variant',
              variant: 'secondary',
              onPress: () => actions.share.execute(),
              disabled: actions.cancel.loading,
              condition: actions.share.available,
            },
            {
              testID: 'send-token-nfc',
              text: 'NFC',
              description: 'Transmit to a nearby phone',
              icon: 'lucide:nfc',
              variant: 'secondary',
              onPress: () => actions.nfc.execute(),
              // Behind the dots, the NFC session opens once the sheet is gone.
              startsAfterSheetCloses: true,
              condition: hasFeature('nfc') && actions.nfc.available,
              disabled: actions.cancel.loading,
            },
            {
              testID: 'send-token-check-status',
              text: actions.checkStatus.loading ? 'Checking...' : 'Check Status',
              description: 'Refresh the pending state',
              icon: 'mdi:refresh',
              variant: 'secondary',
              onPress: () => actions.checkStatus.execute(),
              condition: actions.checkStatus.available,
              loading: actions.checkStatus.loading,
              disabled: actions.cancel.loading || actions.checkStatus.loading,
            },
            {
              testID: 'send-token-cancel-transaction',
              text: actions.cancel.loading ? 'Cancelling…' : 'Cancel transaction',
              description: 'Return the funds to your balance',
              icon: 'mdi:cancel',
              variant: 'dangerous',
              onPress: () => {
                setCancellationStarted(true);
                return actions.cancel.execute();
              },
              condition: actions.cancel.available,
              loading: actions.cancel.loading,
              disabled: actions.cancel.loading,
            },
          ]}
        />
      </HStack>
    </BottomButtons>
  );

  return (
    <TransactionDetailShell
      cancelling={cancelling}
      timelineFocusKey={
        cancellationStarted || actions.cancel.loading
          ? `${entry.id}:${entry.state}:${actions.cancel.loading}`
          : undefined
      }
      screenName="SendTokenScreen"
      testID={`send-token-id-${entry.id}`}
      entry={entry}
      mintInfo={mintInfo}
      source={source}
      footer={bottomButtons}
      // Who it went to, with a lock over the corner when it is locked to them.
      // The template avatar stands in when we have no picture; we never go
      // looking for an identity behind a bare lock key.
      showRecipientAvatar
      headerBadge={
        spendingConditions && spendingConditions.kind !== 'unlocked' ? 'lock' : 'direction'
      }
      beforeStatus={
        <>
          {reachabilityWarning && (
            <View style={styles.reachabilityWarning}>
              <Notice
                status="warning"
                title={reachabilityWarning.title}
                description={reachabilityWarning.description}
              />
            </View>
          )}

          {forPaymentRequest && canHandOver && (
            <View style={styles.reachabilityWarning}>
              <Notice
                status="info"
                testID="send-token-hand-over"
                description={scanHandOverSentence(null)}
              />
            </View>
          )}

          {canHandOver && (
            <PaymentInfo
              copyTarget="token"
              unit={entry.unit}
              data={entry.tokenString?.toString() ?? ''}
              animated={(entry.tokenString?.length ?? 0) >= 500}
            />
          )}

          {feeConsumesToken && redeemFee !== undefined ? (
            <View style={styles.reachabilityWarning}>
              <Notice
                testID="send-token-fee-consumes"
                status="warning"
                title="The recipient can't redeem this on its own"
                description={`The mint's fee to redeem it is ${formatTokenAmount(redeemFee, entry.unit)}, which is all of it. Take it back, or send a larger amount.`}
              />
            </View>
          ) : null}

          {afterFee ? (
            <Text size={13} className="text-muted text-center" testID="send-token-recipient-fee">
              {`Mint fee to redeem: -${formatTokenAmount(afterFee.fee, entry.unit)} · Recipient receives ${formatTokenAmount(
                afterFee.receives,
                entry.unit
              )}`}
            </Text>
          ) : null}

          {tokenMemo ? (
            <Surface
              testID="send-token-memo"
              style={styles.memoCard}
              contentStyle={styles.memoContent}>
              <Text size={12} weight="bold" style={[styles.memoLabel, { color: muted }]}>
                Memo
              </Text>
              <SendTokenMemoText memo={tokenMemo} />
            </Surface>
          ) : null}

          {isComplete && <TransactionLocationSection transactionId={entry.id} />}
        </>
      }>
      <DetailsSection
        trigger="none"
        open={detailsOpen}
        onOpenChange={setDetailsOpen}
        items={[
          ...spendingConditionDetailItems(spendingConditions),
          paymentRequest && { title: 'Type', value: 'Payment Request' },
          paymentRequest?.requestId && {
            title: 'Request ID',
            value: <MiddleEllipsisValue value={paymentRequest.requestId} />,
          },
          ...transactionLeadDetailItems({
            source,
            bip321,
            usedKind: 'ecash',
            createdAt: entry.createdAt.datetime,
          }),
          amountDetailItem({ amount: entry.amount, unit: entry.unit }),
          stateDetailItem(entry.state),
          entry.operationId && {
            title: 'Operation ID',
            value: <MiddleEllipsisValue value={entry.operationId} />,
          },
          mintDetailItem(mintUrl),
          // A claimed token is only a record; one taken back, or being taken
          // back, must not be copied to anyone.
          (canHandOver || isComplete) &&
            entry.tokenString && {
              title: 'Token',
              value: <MiddleEllipsisValue value={entry.tokenString.toString()} />,
              bearer: true,
            },
          ...entryDetailItems(entry),
        ]}
      />
    </TransactionDetailShell>
  );
}

function SendTokenMemoText({ memo }: { memo: string }): React.ReactElement {
  const references = useMemo(() => extractMemoNprofileReferences(memo), [memo]);
  const pubkeys = useMemo(
    () => [...new Set(references.map((reference) => reference.pubkey))],
    [references]
  );
  const { metadata } = useNostrProfileMetadataMany(pubkeys);
  const displayMemo = useMemo(
    () =>
      formatMemoForDisplay(memo, (pubkey) =>
        resolveIdentityName({
          pubkey,
          nostrProfile: metadata.get(pubkey),
        })
      ),
    [memo, metadata]
  );

  return (
    <Text size={15} selectable>
      {displayMemo}
    </Text>
  );
}

const styles = StyleSheet.create({
  reachabilityWarning: {
    marginHorizontal: spacing.lg,
  },
  memoCard: {
    marginHorizontal: spacing.lg,
  },
  memoContent: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 6,
  },
  memoLabel: {
    textTransform: 'uppercase',
  },
});
