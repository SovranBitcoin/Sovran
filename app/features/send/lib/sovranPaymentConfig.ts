/**
 * @fileoverview Sovran payment flow config — single source for colada glue
 *
 * Factory functions that inject Sovran-specific behavior into colada:
 * - createSovranNotifications: error/notification popups + state updates
 * - createSovranHandlers: step handlers (navigation, popups, dismiss)
 * - createSovranScreenActionHandlers: post-terminal actions (NFC, emoji token picker)
 * - createSovranScanSources: scan input sources (clipboard, gallery, NFC)
 *
 * Operations (executeSend, executeMelt, buildMintListItems, etc.) are now built-in
 * via createColada in the library.
 */

import {
  mintPickerIsSheet,
  mintPickerUnderlay,
  type AmountFlowGroup,
} from '@/features/send/lib/amountReturn';
import { Share } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { scanFromURLAsync } from 'expo-camera';
import * as ImagePicker from 'expo-image-picker';
import { guardedRouter as router } from '@/shared/hooks/useGuardedRouter';
import { describeError, describeWalletFailure } from '@/shared/lib/errors';
import { paymentLog, mintUrlLogFields } from '@/shared/lib/logger';
import { parseHistoryEntryOnce, type ParsedHistoryEntry } from 'wallet/operations';
import { z } from 'zod';
import { afterNextFrame } from '@/shared/lib/interactions';
import { mintLocalId } from '@/shared/lib/id';

import type { Token } from '@cashu/cashu-ts';
import {
  operationHistoryId,
  type HistoryEntry,
  type Manager,
  type SendHistoryEntry,
  type MintHistoryEntry,
} from '@cashu/coco-core';
import {
  isSendTokenCancelled,
  isSendTokenComplete,
  type NotificationHandlerMap,
  type PaymentMachine,
  type ScanSources,
  type ScreenActionContext,
  type ScreenActionHandlerMap,
  type StepHandlerMap,
  type NfcIOAdapter,
  meltMethodForTarget,
  annotationKey,
  buildTimelineModel,
  decodePaymentRequestInfo,
  encodeTokenChecked,
  isWellFormedEcashToken,
  rawAnnotationKey,
  timelinePhase,
} from 'wallet';

import { buildReceiveHistoryEntry } from '@/shared/lib/cashu/utils';
import { amountToNumber } from 'wallet/amount';
import type { SyntheticMeltHistoryEntry } from '@/shared/lib/cashu/syntheticHistory';
import { getMintQuotePaymentValue, getOnchainMintAddress } from '@/shared/lib/cashu/onchainMint';
import {
  getP2PKImportExtension,
  resolvePrimaryReceiveP2PKPublicKey,
} from '@sovranbitcoin/coco-cashu-plugin-p2pk-import';
import { decode, isEncoded } from '@/shared/lib/third-party/emoji';
import {
  writeTokenToNFC,
  NfcError,
  isUserCancelError,
  nfcReader,
  nfcTagRead,
  nfcTapProgressed,
} from '@/shared/lib/nfc';
import { useNfcTapStore } from '@/shared/stores/runtime/nfcTapStore';
import { usePopupStore } from '@/shared/stores/runtime/popupStore';
import { buildModalProfileHref } from '@/shared/lib/nav/profileRoutes';
import {
  copyPopup,
  copyTokenAsEmoji,
  nfcConnectionLostPopup,
  nfcEcashSharedPopup,
  nfcSendFailedPopup,
  paymentCancelledPopup,
  sendMemoPopup,
  staticPopup,
  paramPopup,
} from '@/shared/lib/popup';
import { RECEIVE_PENDING_TOAST_COPY } from '@/shared/lib/popup/paymentStatusCopy';
import { chooseFallbackPaymentOption, choosePaymentOption } from './paymentOptionPicker';
import { chooseProofs } from './proofSelectorPicker';
import { chooseSendFallback } from './sendFallbackPicker';
import { captureAndStoreLocation } from '@/shared/hooks/useTransactionLocation';
import { useNearPaySessionStore } from '@/shared/stores/runtime/nearPayStore';
import { useContactSendStore } from '@/shared/stores/runtime/contactSendStore';
import { sendRouteOf } from '@/shared/stores/runtime/sendRoute';
import { activeAccountKey } from '@/shared/lib/account/accountRegistry';
import { useMintStore } from '@/shared/stores/profile/mintStore';
import { useNpcMintStore } from '@/shared/stores/profile/npcMintStore';
import { getNpcAddress } from '@/shared/lib/cashu/npc';
import {
  paymentToasts,
  toastKey,
  type PaymentToastContent,
} from '@/shared/stores/runtime/paymentStatusStore';
import { useSettingsStore } from '@/shared/stores/global/settingsStore';
import {
  isSensitiveScanInput,
  isTokenScan,
  useScanHistoryStore,
} from '@/shared/stores/profile/scanHistoryStore';
import {
  linkTransactionAnnotation,
  setDistributionAnnotation,
  setTransactionAnnotation,
} from '@/shared/stores/profile/transactionAnnotationStore';
import { useSendReachabilityStore } from '@/shared/stores/profile/sendReachabilityStore';
import { useTransactionDistributionStore } from '@/shared/stores/profile/transactionDistributionStore';

// =============================================================================
// createSovranNotifications
// =============================================================================

/**
 * Whether this failure is told by the failed toast of that payment (a send
 * Coco had prepared is rolled back, and the rollback is told). Only a toast
 * on screen now tells it: it takes this flow's reason and no second notice is
 * shown. Otherwise (behind its transaction's screen, waiting for room, no
 * stack, or no toast yet) the flow's notice tells it, and the toast does not
 * tell it again later.
 */
function toldByItsToast(
  failed: { mintUrl?: unknown; operationId?: unknown } | undefined,
  reason: string
): boolean {
  if (typeof failed?.mintUrl !== 'string' || typeof failed.operationId !== 'string') return false;
  const key = toastKey.send(failed.mintUrl, failed.operationId);
  const toast = paymentToasts.get(key);
  if (toast?.phase === 'failed' && toast.onScreen && toast.content.kind === 'payment') {
    paymentToasts.report(key, 'failed', { ...toast.content, subtitle: reason });
    return true;
  }
  paymentToasts.toldElsewhere(key);
  return false;
}

/** What `nfcConnectionLostPopup` says, for the toast that tells it instead. */
const NFC_CONNECTION_LOST = 'NFC connection lost. Send was rolled back.';

type PaymentVariant = Parameters<
  NonNullable<NotificationHandlerMap['onPaymentCancelled']>
>[0]['variant'];

interface CreateSovranNotificationsConfig {
  getPubkey?: () => string | undefined;
  getPrivateKey?: () => Uint8Array | undefined;
  getManager?: () => Manager | null;
  onP2pkKeyRefreshed?: (newPublicKeyHex: string | null) => void;
}

export function createSovranNotifications(
  config?: CreateSovranNotificationsConfig
): NotificationHandlerMap {
  paymentLog.debug('payment.notifications.created');
  // A first-launch provider can mount before its profile exists. Bind its
  // callbacks when the first scan or confirm runs under that profile.
  let account = activeAccountKey();
  const accountChanged = () => account !== undefined && account !== activeAccountKey();
  const linkResolvedScan = new WeakMap<
    Parameters<NonNullable<NotificationHandlerMap['onScanResolved']>>[0],
    (transactionId: string) => void
  >();
  /**
   * The key of the toast a confirm of this preview started. Its later
   * callbacks carry the same preview id and no other preview's do, so they
   * change that toast only; once the toast is bound to its payment, this key
   * still reaches it.
   */
  /** The preview whose hand-over was just named, until the close that follows it. */
  let handedOver: string | null = null;
  const flowKey = (data: { previewId: string }) => toastKey.pending(data.previewId);
  /** The toast this preview's confirm started, while it still has one. */
  const ownToast = (data: { previewId: string }) => {
    const toast = paymentToasts.get(flowKey(data));
    return toast?.content.kind === 'payment' ? { key: toast.key, content: toast.content } : null;
  };
  const toastVariant = (variant: PaymentVariant) =>
    variant === 'paymentRequest' ? ('payment-request' as const) : variant;
  /**
   * The redeem toast started for the token `id` is the receive operation's
   * from here, at the mint its toast names: the same key that operation's
   * wallet events are told under, and the transaction a tap on it opens.
   */
  const bindRedeem = (id: string, operationId: string): void => {
    const from = toastKey.redeem(id);
    const toast = paymentToasts.get(from);
    if (toast?.content.kind !== 'payment') return;
    const target = { type: 'receive' as const, operationId };
    paymentToasts.report(from, toast.phase, { target, ...toast.content });
    paymentToasts.bind(from, toastKey.receive(toast.content.mintUrl, operationId));
  };
  return {
    NO_AMOUNT: ({ code: _code, message: _message, data: _data }) => {
      paymentLog.warn('payment.notification.no_amount');
      staticPopup('no-amount');
    },
    NO_VALID_MINT: ({ code: _code, message, data: _data }) => {
      staticPopup('no-valid-mint', { text: message });
    },
    INSUFFICIENT_BALANCE: ({ code: _code, message, data: _data }) => {
      staticPopup('balance-too-low', { text: message });
    },
    NO_BALANCE: ({ code: _code, message, data: _data }) => {
      staticPopup('balance-too-low', { text: message });
    },
    UNSUPPORTED_INPUT: ({ code: _code, message, data: _data }) => {
      staticPopup('unsupported-input', { text: message });
    },
    UNSUPPORTED_PAYMENT_METHOD: ({ code: _code, message, data: _data }) => {
      staticPopup('unsupported-payment-method', { text: message });
    },
    ALL_OPTIONS_DISABLED: ({ code: _code, message: _message, data: _data }) => {
      staticPopup('all-options-disabled');
    },
    MISSING_MELT_TARGET: ({ code: _code, message: _message, data: _data }) => {
      staticPopup('missing-melt-target');
    },
    SEND_FAILED: ({ code: _code, message, data }) => {
      paymentLog.error('payment.notification.send_failed', { message });
      // The wallet refused to make this amount from the notes held, and says
      // so in its own words: shown as they are, ahead of "mint unreachable",
      // which leaves out why the offline send did not happen either.
      // The same for a refused send whose ecash is still held: where to
      // release it is the whole message.
      const authoredReason = data?.offlineSendRefusal ?? data?.heldOperationId;
      if (typeof authoredReason === 'string' && typeof data?.title === 'string') {
        paramPopup('action-unavailable', { title: data.title, message });
        return;
      }
      if (
        toldByItsToast(data, describeWalletFailure({ message, authored: data?.authored === true }))
      ) {
        return;
      }
      if (data?.mintUnreachable) {
        staticPopup('mint-unreachable');
      } else {
        staticPopup('general-error', { failure: { service: 'cashu', error: { message, data } } });
      }
    },
    MINT_QUOTE_FAILED: ({ code: _code, message, data }) => {
      if (data?.mintUnreachable) {
        staticPopup('mint-unreachable');
      } else {
        staticPopup('general-error', { failure: { service: 'cashu', error: { message, data } } });
      }
    },
    MELT_FAILED: ({ code: _code, message, data }) => {
      paymentLog.error('payment.notification.melt_failed', { message });
      if (data?.mintUnreachable) {
        staticPopup('mint-unreachable');
      } else {
        staticPopup('general-error', { failure: { service: 'cashu', error: { message, data } } });
      }
    },
    PAYMENT_REQUEST_FAILED: ({ code: _code, message, data: _data }) => {
      staticPopup('send-payment-failed', {
        failure: { service: 'cashu', error: { message, data: _data } },
      });
    },
    NFC_WRITE_FAILED: ({ code: _code, message, data }) => {
      paramPopup('nfc-error', {
        title: 'NFC Write Failed',
        message: describeWalletFailure({ message, authored: data?.authored === true }),
      });
    },
    NFC_SESSION_LOST: ({ code: _code, message, data: _data }) => {
      paramPopup('nfc-error', { title: 'NFC Connection Lost', message });
    },
    UNIT_NOT_FUNDED: ({ message }) => {
      paramPopup('nfc-error', { title: 'Currency unavailable', message });
    },
    NFC_READ_FAILED: ({ code: _code, message, data: _data }) => {
      paramPopup('nfc-error', { title: 'NFC Read Failed', message });
    },
    onPaymentProcessing: (data) => {
      account ??= activeAccountKey();
      // Onchain melts settle in minutes-to-hours — an amber "Sending…" toast
      // pinned from Pay until confirmation is noise. Skip the processing
      // toast; the melt-op:finalized listener's no-active fallback shows the
      // single terminal toast, and onPaymentFailed shows failures.
      if (data.variant === 'melt' && data.method === 'onchain') {
        paymentLog.info('payment.processing.skipped', {
          variant: data.variant,
          method: data.method,
          reason: 'onchain_terminal_toast_only',
        });
        return;
      }
      // The toast starts under this preview's own key. A melt from a preview
      // already has its quote, which every event of the melt carries: its
      // toast is bound to it at once. A payment request's send gets its id
      // while it runs, and is bound once that is known.
      const quoteId = data.variant === 'melt' && data.quoteId ? data.quoteId : undefined;
      const key = flowKey(data);
      paymentLog.info('payment.processing', {
        variant: data.variant,
        key,
        ...mintUrlLogFields(data.mintUrl),
        amount: data.amount,
        unit: data.unit,
      });
      paymentToasts.start(
        key,
        {
          kind: 'payment',
          variant: toastVariant(data.variant),
          mintUrl: data.mintUrl,
          amount: data.amount,
          unit: data.unit,
          ...(quoteId ? { target: { type: 'melt' as const, quoteId } } : {}),
        },
        {
          // Started from the screen in front: that screen shows the progress.
          fromFocus: true,
          unbound: { group: data.variant === 'melt' ? 'melt' : 'send' },
        }
      );
      if (quoteId) paymentToasts.bind(key, toastKey.melt(data.mintUrl, quoteId));
    },
    onPaymentConfirmed: (data) => {
      if (accountChanged()) return;
      paymentLog.info('payment.confirmed', {
        variant: data.variant,
        ...mintUrlLogFields(data.mintUrl),
        amount: data.amount,
        unit: data.unit,
        historyEntryLength: data.historyEntry.length,
      });
      // Persist the payment-request linkage onto the transaction. The
      // executePaymentRequest metadata (creq, transportType) only rides the
      // live synthetic entry — the persisted coco send row never carries it —
      // so the history detail needs this annotation to present the send as a
      // payment-request payment instead of plain bearer ecash. Written before
      // the toast guard: the linkage must land even without an active toast.
      // `parseHistoryEntryOnce` schema-validates the entry (and logs a
      // malformed one); fields beyond its schema are narrowed with typeof.
      const confirmedEntry =
        data.variant === 'paymentRequest' || data.variant === 'melt'
          ? parseHistoryEntryOnce(data.historyEntry)
          : null;
      if (data.variant === 'paymentRequest' && confirmedEntry) {
        try {
          const metadata = confirmedEntry.metadata ?? {};
          const transportType = metadata.transportType;
          const paymentRequest =
            typeof metadata.paymentRequest === 'string' ? metadata.paymentRequest : undefined;
          const requestId = paymentRequest
            ? decodePaymentRequestInfo(paymentRequest)?.requestId
            : undefined;
          const operationId =
            typeof confirmedEntry.operationId === 'string' ? confirmedEntry.operationId : undefined;
          setTransactionAnnotation(
            annotationKey({ type: 'send', id: confirmedEntry.id, operationId }),
            {
              paymentRequest: {
                role: 'payer',
                ...(requestId ? { requestId } : {}),
                ...(transportType === 'nostr' || transportType === 'http'
                  ? { transport: transportType }
                  : {}),
              },
            }
          );
        } catch (error) {
          paymentLog.warn('payment.confirmed.pr_annotation_failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      // The payment's ids are in its history entry: bind this flow's toast to
      // them, so the wallet events of this payment (and no other) reach it.
      const entryOperationId =
        typeof confirmedEntry?.operationId === 'string'
          ? confirmedEntry.operationId
          : typeof confirmedEntry?.id === 'string' && data.variant === 'melt'
            ? confirmedEntry.id
            : undefined;
      let target: Extract<PaymentToastContent, { kind: 'payment' }>['target'];
      if (data.variant === 'paymentRequest' && entryOperationId) {
        paymentToasts.bind(flowKey(data), toastKey.send(data.mintUrl, entryOperationId));
        target = { type: 'send', operationId: entryOperationId };
      } else if (data.variant === 'melt' && typeof confirmedEntry?.quoteId === 'string') {
        paymentToasts.bind(flowKey(data), toastKey.melt(data.mintUrl, confirmedEntry.quoteId));
        target = { type: 'melt', quoteId: confirmedEntry.quoteId };
      }

      const toast = ownToast(data);
      if (!toast) {
        paymentLog.warn('payment.confirmed.skipped', {
          variant: data.variant,
          reason: 'no_toast_of_this_payment',
        });
        return;
      }

      // The toast says what the payment's timeline says: the same model the
      // detail screen draws, read off the entry the flow just produced. A
      // delivered payment request is waiting on its recipient (handed off); a
      // melt the mint has not settled is still working, and turns slow at the
      // moment the timeline does.
      const model = confirmedEntry
        ? buildTimelineModel({
            // Schema-checked above; the timeline reads every field defensively.
            historyEntry: confirmedEntry as unknown as HistoryEntry,
            currentTime: Date.now(),
          })
        : null;
      const phase =
        (model ? timelinePhase(model) : null) ??
        (data.variant === 'paymentRequest' ? 'handed-off' : 'done');
      paymentLog.info('payment.confirmed.route', { variant: data.variant, key: toast.key, phase });
      paymentToasts.report(
        toast.key,
        phase,
        { ...toast.content, ...(target ? { target } : {}) },
        model?.recheckAt !== undefined ? { slowAt: model.recheckAt } : {}
      );
    },
    onPaymentHandedOver: (data) => {
      // A request with no transport: the token was made for the payer to
      // hand over. The toast closes as it does for a cancel, but this is
      // not one, and the log says so.
      paymentLog.info('payment.handed_over', {
        variant: data.variant,
        ...mintUrlLogFields(data.mintUrl),
        amount: data.amount,
        unit: data.unit,
      });
      paymentToasts.dismiss(flowKey(data));
      handedOver = data.previewId;
    },
    onPaymentCancelled: (data) => {
      // The wallet closes a hand-over's indicator through this callback too,
      // right after naming it above: already logged and closed there.
      const wasHandOver = handedOver === data.previewId;
      handedOver = null;
      if (wasHandOver) return;
      // Deliberate user cancel (e.g. dismissed the onchain fee sheet):
      // dismiss the processing toast quietly — no failure surface.
      paymentLog.info('payment.cancelled', {
        variant: data.variant,
        ...mintUrlLogFields(data.mintUrl),
        amount: data.amount,
        unit: data.unit,
      });
      paymentToasts.dismiss(flowKey(data));
    },
    onPaymentFailed: (data) => {
      paymentLog.error('payment.failed', {
        variant: data.variant,
        ...mintUrlLogFields(data.mintUrl),
        amount: data.amount,
        unit: data.unit,
        message: data.message,
        rolledBack: data.rolledBack,
        outcomeUnknown: data.outcomeUnknown,
      });
      // The payment this failure is of, when the wallet had created its
      // operation: the same key its rollback event is told under, so the two
      // reports of one failure are one toast, whichever comes first.
      const target: Extract<PaymentToastContent, { kind: 'payment' }>['target'] =
        data.variant === 'melt'
          ? data.quoteId
            ? { type: 'melt', quoteId: data.quoteId }
            : undefined
          : data.operationId
            ? { type: 'send', operationId: data.operationId }
            : undefined;
      const identity =
        target?.type === 'melt'
          ? toastKey.melt(data.mintUrl, target.quoteId)
          : target?.type === 'send'
            ? toastKey.send(data.mintUrl, target.operationId)
            : undefined;
      // This preview's toast, still under the key only it knows, is that
      // payment's: the rollback event (held for it, or already in a toast of
      // its own) lands on it.
      if (identity) paymentToasts.bind(flowKey(data), identity);
      // Otherwise the toast of that payment (the rollback event's, when this
      // preview started none: onchain melts do not), or a new one of its own —
      // never another payment's.
      const key = ownToast(data)?.key ?? identity ?? toastKey.pending(mintLocalId(data.variant));
      const current = paymentToasts.get(key);
      const content: PaymentToastContent =
        current?.content.kind === 'payment'
          ? // Bound to its payment just now, the toast can open it.
            { ...(target ? { target } : {}), ...current.content }
          : {
              kind: 'payment',
              variant: toastVariant(data.variant),
              mintUrl: data.mintUrl,
              amount: data.amount,
              unit: data.unit,
              ...(target ? { target } : {}),
            };
      // The payment left the wallet and its result is not known: it may still
      // complete, so it is not shown as a failure, and a later success corrects it.
      if (data.outcomeUnknown) {
        paymentLog.info('payment.failed.route', { variant: data.variant, action: 'unconfirmed' });
        paymentToasts.report(key, 'slow', { ...content, unconfirmed: true });
        return;
      }
      // `data.message` is the exception's own text. Unless the wallet package
      // wrote it, it reaches the screen only as catalogue copy; the log above
      // keeps the original.
      const reason = describeWalletFailure(data);
      const msg = data.rolledBack ? `${reason}\nYour funds have been returned.` : reason;
      paymentLog.info('payment.failed.route', {
        variant: data.variant,
        action: current ? 'fail_its_toast' : 'new_failed_toast',
        rolledBack: data.rolledBack,
      });
      paymentToasts.report(key, 'failed', { ...content, subtitle: msg });
    },
    onScanEmpty: (source) => {
      if (source === 'clipboard') staticPopup('no-clipboard-address');
      else if (source === 'gallery') staticPopup('no-qr-code-found');
    },
    onScanError: (source, err) => {
      // An ambient cycle re-arms on its own and stays quiet, as its scan
      // source keeps its failed reads quiet.
      if (source === 'nfc' && nfcReader().holder === 'ambient') return;
      if (source === 'gallery') staticPopup('qr-scan-failed');
      else staticPopup('general-error', { failure: { service: 'app', error: err } });
    },
    onMissingMintForAmount: () => {
      staticPopup('no-mint-selected');
    },
    onPaymentNotCurrent: () => {
      staticPopup('payment-not-current');
    },
    onCopied: (target) => {
      copyPopup(target as Parameters<typeof copyPopup>[0]);
    },
    onScanResolved: (resolved) => {
      account ??= activeAccountKey();
      const { rawInput, parsedType, intentType, source, container, optionKinds } = resolved;
      // A resolved scan is a new destination, however it arrived (typed,
      // pasted, scanned, tapped, a link). A contact picked for an earlier,
      // abandoned send is not who its token is for. A contact is armed by
      // `startSendEcash`, never by a scan, so this drops no selection in use.
      useContactSendStore.getState().clear();
      const typeMap: Record<
        string,
        'ecash' | 'lightning' | 'npub' | 'mint' | 'paymentRequest' | 'unknown'
      > = {
        receiveToken: 'ecash',
        meltLightningInvoice: 'lightning',
        meltBolt12Offer: 'lightning',
        meltLightningAddress: 'lightning',
        meltLnurlp: 'lightning',
        sendPaymentRequest: 'paymentRequest',
        openMint: 'mint',
        openProfile: 'npub',
      };
      const scanType = typeMap[intentType] ?? 'unknown';
      const sourceMap: Record<string, 'qr' | 'nfc' | 'paste' | 'deeplink'> = {
        clipboard: 'paste',
        search: 'paste',
        gallery: 'qr',
        qr: 'qr',
        nfc: 'nfc',
        deeplink: 'deeplink',
      };
      const scanSource = sourceMap[source ?? ''] ?? 'qr';
      if (isSensitiveScanInput(rawInput)) return;
      // A token pasted into Search is money typed into a search box: it is
      // claimed, never kept in plaintext scan history or annotations.
      if (source === 'search' && scanType === 'ecash') return;
      // A token is spendable by whoever reads it until it is claimed, and a
      // scan backed out of is never claimed: only how it arrived is kept. A
      // scan offering a token among other options holds it too.
      const isToken = isTokenScan({ type: scanType, optionKinds });
      const recent = isToken
        ? undefined
        : useScanHistoryStore.getState().addScan({
            raw: rawInput,
            type: scanType,
            source: scanSource,
            inputType: parsedType,
            container,
            optionKinds,
          });
      // A raw key serves previews. Settlement uses this occurrence’s metadata,
      // even when a newer scan has already replaced the preview annotation.
      const annotation = {
        scan: {
          method: scanSource,
          raw: isToken ? undefined : rawInput,
          container,
          optionKinds,
          inputType: parsedType,
        },
      };
      setTransactionAnnotation(rawAnnotationKey(rawInput), annotation);
      linkResolvedScan.set(resolved, (transactionId) => {
        const history = useScanHistoryStore.getState();
        if (recent && history.entries.includes(recent))
          history.linkTransaction(rawInput, transactionId);
        setTransactionAnnotation(`id:${transactionId}`, annotation);
      });
    },
    onNfcWriteFailed: ({ message, authored, rolledBack, stage, operationId, failed }) => {
      const reason = describeWalletFailure({ message, authored });
      const errorMsg = rolledBack ? `${reason} Your funds have been returned.` : reason;
      if (toldByItsToast(failed, errorMsg)) return;
      // A send the notice points at ("cancel the pending send", "check your
      // history") is opened by the notice itself: the tap may have switched
      // units, and the send is in that unit's history, not the one on screen.
      const mgr = operationId ? config?.getManager?.() : null;
      const onView =
        mgr && operationId
          ? () => {
              void mgr.history
                .getHistoryEntryById(operationHistoryId('send', operationId))
                .then((entry) => {
                  if (entry) {
                    // As the history list opens a send (`transactionDetailRoutes`).
                    router.navigate({
                      pathname: '/sendToken',
                      params: { sendHistoryEntry: JSON.stringify(entry), historyView: '1' },
                    });
                  } else paymentLog.warn('payment.nfc_notice.send_not_found');
                })
                .catch((error: unknown) => {
                  paymentLog.warn('payment.nfc_notice.open_failed', { error });
                });
            }
          : undefined;
      // Before the token exists nothing has touched the tag: "write failed"
      // would send the user chasing the NFC link when the mint or the fee
      // gate is what refused.
      paramPopup('nfc-error', {
        title: stage === 'prepare' ? 'Payment not sent' : 'NFC Write Failed',
        message: errorMsg,
        ...(onView ? { onView } : {}),
      });
    },
    // Drives the Android tap-to-pay sheet's phase text ('Preparing payment…'
    // etc.). 'creating'/'writing' only fire once executeNfcSend write-back
    // is wired; harmless to map them now.
    onNfcPaymentProgress: ({ phase }) => {
      nfcTapProgressed(phase);
      useNfcTapStore.getState().setPhase(phase);
    },

    // ── Screen action notifications ─────────────────────────────────

    onSendStatusChecked: ({ operationId: _operationId, state, redeemed }) => {
      if (redeemed || isSendTokenComplete({ state })) {
        staticPopup('token-redeemed-by-recipient');
      } else if (isSendTokenCancelled({ state })) {
        staticPopup('transaction-already-cancelled');
      } else if (state === 'not_found') {
        staticPopup('operation-not-found');
      } else if (state !== 'pending') {
        paramPopup('operation-invalid-state', { state });
      } else {
        staticPopup('token-pending-not-redeemed');
      }
    },

    onSendCancelled: (_data) => {
      staticPopup('transaction-cancelled');
    },

    onSendCancelFailed: ({ message, mintUnreachable, offline }) => {
      if (offline) {
        staticPopup('cancel-transaction-offline');
      } else if (mintUnreachable) {
        staticPopup('mint-unreachable');
      } else {
        staticPopup('cancel-transaction-failed', { failure: { service: 'cashu', error: message } });
      }
    },

    onReceiveProcessing: ({ id, mintUrl, amount, unit }) => {
      paymentLog.info('payment.receive.processing', {
        id,
        ...mintUrlLogFields(mintUrl),
        amount,
        unit,
      });
      // A redeem tried again after it failed starts its toast afresh. The
      // toast is this flow's until the receive has its operation.
      paymentToasts.start(
        toastKey.redeem(id),
        { kind: 'payment', variant: 'receive-ecash', mintUrl, amount, unit },
        { fromFocus: true }
      );
    },

    onReceivePrepared: ({ id, operationId }) => {
      paymentLog.info('payment.receive.prepared', { id, operationId });
      // From here the toast is that operation's: the wallet's events about
      // this receive carry its id, and no other receive's event reaches it.
      bindRedeem(id, operationId);
    },

    onReceivePending: ({ id, mintUrl, amount, unit, operationId, message }) => {
      paymentLog.info('payment.receive.pending', {
        id,
        ...mintUrlLogFields(mintUrl),
        amount,
        unit,
        operationId,
        expectedNext: 'coco_recovery_then_success',
      });
      bindRedeem(id, operationId);
      // Not a failure: the ecash is kept and redeemed once the mint answers.
      paymentToasts.report(toastKey.redeem(id), 'slow', {
        kind: 'payment',
        variant: 'receive-ecash',
        mintUrl,
        amount,
        unit,
        title: RECEIVE_PENDING_TOAST_COPY.title,
        subtitle: message ?? RECEIVE_PENDING_TOAST_COPY.subtitle,
      });
    },

    onReceiveConfirmed: async ({ id, historyEntry }) => {
      const entry = parseHistoryEntryOnce(historyEntry);
      const operationId = typeof entry?.operationId === 'string' ? entry.operationId : undefined;
      if (operationId) bindRedeem(id, operationId);
      const key = toastKey.redeem(id);
      const toast = paymentToasts.get(key);
      paymentLog.info('payment.receive.confirmed', { id, phase: toast?.phase ?? null });
      if (toast?.content.kind === 'payment') {
        const { title: _title, subtitle: _subtitle, ...content } = toast.content;
        paymentToasts.report(key, 'done', {
          ...content,
          ...(entry?.id
            ? {
                target: {
                  type: 'receive' as const,
                  entryId: entry.id,
                  ...(operationId ? { operationId } : {}),
                },
              }
            : {}),
        });
      }
      if (entry?.id) {
        try {
          await captureAndStoreLocation(entry.id);
        } catch {
          // Non-critical — skip location capture
        }
      }
    },

    onReceiveFailed: ({ id, message }) => {
      const key = toastKey.redeem(id);
      const toast = paymentToasts.get(key);
      paymentLog.error('payment.receive.failed', { id, message, phase: toast?.phase ?? null });
      // The wallet's own event for this failure (`receive-op:rolled-back`) may
      // have failed the toast a moment earlier: the reason is still this one.
      if (
        toast?.content.kind === 'payment' &&
        (toast.phase === 'working' || toast.phase === 'failed')
      ) {
        paymentToasts.report(key, 'failed', {
          ...toast.content,
          subtitle: describeError(new Error(message), 'cashu').text,
        });
      } else {
        staticPopup('receive-failed', { failure: { service: 'cashu', error: message } });
      }
    },

    onMeltCancelled: (_data) => {
      paymentCancelledPopup();
    },

    onMeltCancelFailed: ({ message, authored, mintUnreachable }) => {
      if (mintUnreachable) {
        staticPopup('mint-unreachable');
      } else if (authored) {
        staticPopup('could-not-cancel', { text: message });
      } else {
        staticPopup('could-not-cancel', { failure: { service: 'cashu', error: message } });
      }
    },

    onUnsupportedTokenUnit: ({ unit }) => {
      paramPopup('unsupported-token-unit', { unit });
    },

    onMintTrustedFromScreen: ({ fromAccepter }) => {
      if (fromAccepter) {
        router.dismiss();
      } else {
        router.back();
      }
    },

    // ── State change notifications ──────────────────────────────────

    onPreferredMintChanged: ({ mintUrl }) => {
      useMintStore.getState().pickMint(mintUrl);
    },

    onNpcMintChanged: async ({ mintUrl }) => {
      const pk = config?.getPrivateKey?.();
      if (pk) {
        const ok = await useNpcMintStore.getState().updateServerMint(mintUrl, pk);
        if (ok) staticPopup('receive-mint-updated');
        else staticPopup('receive-mint-update-failed');
      }
    },

    // Receive-rail "Receiving with" mint (standing Bolt12 offer / Onchain
    // address tab). Local-only persistence — the standing quote for the new
    // mint resolves via the reusable-quote identity store on next render.
    onReceiveMethodMintChanged: ({ method, mintUrl }) => {
      useMintStore.getState().setReceiveMintForMethod(method, mintUrl);
      staticPopup('receive-mint-updated');
    },

    onTransactionCreated: async ({ transactionId, rawInput, resolvedScan }) => {
      if (accountChanged()) return;
      if (resolvedScan) {
        linkResolvedScan.get(resolvedScan)?.(transactionId);
      } else if (rawInput) {
        useScanHistoryStore.getState().linkTransaction(rawInput, transactionId);
        // Bridge the scan annotation from its raw key onto the final entry id.
        linkTransactionAnnotation(rawAnnotationKey(rawInput), `id:${transactionId}`);
      }
      await captureAndStoreLocation(transactionId);
    },

    onP2PKReceiveCompleted: async ({ hadP2PKProofs }) => {
      if (hadP2PKProofs && useSettingsStore.getState().regenerateP2PKOnReceive) {
        const mgr = config?.getManager?.();
        if (mgr) {
          if ((getP2PKImportExtension(mgr)?.getPublicKeys() ?? []).length > 0) {
            return;
          }

          try {
            await mgr.keyring.generateKeyPair();
            const keypair = await mgr.keyring.getLatestKeyPair();
            config?.onP2pkKeyRefreshed?.(keypair?.publicKeyHex ?? null);
          } catch {
            // Non-critical — skip P2PK key regeneration
          }
        }
      }
    },
  };
}

// =============================================================================
// createSovranScanSources
// =============================================================================

export function createSovranScanSources(nfcAdapter?: NfcIOAdapter): ScanSources {
  paymentLog.debug('payment.scan_sources.created', { hasNfc: !!nfcAdapter });
  return {
    clipboard: async () => {
      paymentLog.debug('payment.scan.clipboard.start');
      const rawText = (await Clipboard.getStringAsync()).trim();
      const decodedText = isEncoded(rawText) ? decode(rawText, isWellFormedEcashToken) : rawText;
      if (!decodedText) {
        paymentLog.debug('payment.scan.clipboard.empty');
        return { empty: true };
      }
      paymentLog.info('payment.scan.clipboard.found', { chars: decodedText.length });
      return { data: decodedText };
    },
    gallery: async () => {
      paymentLog.debug('payment.scan.gallery.start');
      try {
        const result = await ImagePicker.launchImageLibraryAsync({
          mediaTypes: ['images'],
          allowsEditing: false,
          quality: 1,
        });

        if (result.canceled || !result.assets?.[0]?.uri) {
          paymentLog.debug('payment.scan.gallery.canceled');
          return { canceled: true };
        }

        const scannedCodes = await scanFromURLAsync(result.assets[0].uri, ['qr']);

        if (scannedCodes.length === 0) {
          paymentLog.debug('payment.scan.gallery.no_qr');
          return { empty: true };
        }

        paymentLog.info('payment.scan.gallery.found', { dataLen: scannedCodes[0].data.length });
        return { data: scannedCodes[0].data };
      } catch (err) {
        paymentLog.error('payment.scan.gallery.failed', {
          error: err instanceof Error ? err : new Error(String(err)),
        });
        return { error: err instanceof Error ? err : new Error(String(err)) };
      }
    },
    nfc: nfcAdapter
      ? async () => {
          // Ambient cycles (wallet-screen listening loop) re-arm every ~30s,
          // so their per-cycle failures must stay quiet; explicit presses
          // keep the popups.
          const ambient = nfcReader().holder === 'ambient';
          const closeTapSheet = () => {
            const popup = usePopupStore.getState();
            if (
              popup.current &&
              'sheetId' in popup.current &&
              popup.current.sheetId === 'nfc-tap'
            ) {
              popup.close();
            }
          };
          try {
            const data = await nfcAdapter.readPaymentRequest();
            // The payment machine has the session now; closing the sheet
            // below must not cancel it.
            nfcTagRead();
            // The flow navigates to the payment screen now — don't leave the
            // tap sheet floating over it.
            closeTapSheet();
            return { data };
          } catch (err) {
            // User dismissed the system NFC sheet — treat as a no-op,
            // not an error (suppresses the `general-error` popup).
            if (isUserCancelError(err)) return { empty: true };
            // Preflight failures from acquireSession get their own popups —
            // before this, an Android tap with NFC off hung forever silently.
            if (err instanceof NfcError && err.code === 'NOT_ENABLED') {
              if (!ambient) {
                paramPopup('nfc-error', {
                  title: 'NFC is turned off',
                  message: 'Turn on NFC in system settings to scan.',
                });
              }
              return { empty: true };
            }
            if (err instanceof NfcError && err.code === 'NOT_SUPPORTED') {
              if (!ambient) {
                paramPopup('nfc-error', {
                  title: 'NFC not supported',
                  message: 'This device has no NFC hardware.',
                });
              }
              return { empty: true };
            }
            if (err instanceof NfcError && err.code === 'TIMEOUT') {
              // Nothing was tapped within the window — quiet no-op.
              return { empty: true };
            }
            if (ambient) {
              // A garbled ambient read (non-payment tag, partial APDU) must
              // not surface the general-error popup; the loop just re-arms.
              paymentLog.debug('nfc.ambient.read_failed', {
                error: err instanceof Error ? err.message : String(err),
              });
              return { empty: true };
            }
            return { error: err instanceof Error ? err : new Error(String(err)) };
          } finally {
            // Timeouts deliberately leave the sheet up: the ambient loop
            // re-arms immediately and the sheet should read as continuous
            // listening, not blink every 30s. Error popups replace the sheet
            // through the popup store; the success path closed it above.
            useNfcTapStore.getState().setPhase('armed');
          }
        }
      : undefined,
  };
}

// =============================================================================
// createSovranHandlers
// =============================================================================

interface CreateSovranHandlersConfig {
  machine: PaymentMachine;
  onOptionDismiss?: () => void;
  /** The root navigator's current state, for telling where a screen sits. */
  getRootNavigationState?: () => Parameters<typeof mintPickerUnderlay>[0];
  getManager: () => Manager | null;
  getNpub?: () => string | undefined;
  /**
   * Deliver a bearer ecash token to a remote Nostr contact over an encrypted
   * NIP-17 gift-wrapped DM. Provided by the Colada provider (which holds the
   * nostr keys + NDK). When a contact send completes and this is wired, the
   * token is DM'd to the contact instead of shown on the bearer hand-off
   * screen. Rejects when not delivered — the caller keeps the funds
   * recoverable by falling back to the hand-off screen.
   */
  deliverContactEcashDm?: (params: { recipientPubkey: string; token: string }) => Promise<void>;
}

/**
 * The spine of the cashu-ts `Token` a send history entry carries. Only the
 * fields that make it a token are checked here; the proofs' hex is checked
 * by `encodeTokenChecked` on export.
 */
const SendEntryTokenSchema = z.looseObject({ mint: z.string(), proofs: z.array(z.unknown()) });

function sendEntryToken(entry: ParsedHistoryEntry): Token | null {
  const parsed = SendEntryTokenSchema.safeParse(entry.token);
  return parsed.success ? (parsed.data as Token) : null;
}

function getEncodedEcashTokenFromSendHistoryEntry(historyEntry: string): string | null {
  const parsed = parseHistoryEntryOnce(historyEntry);
  if (!parsed) return null;
  if (typeof parsed.tokenString === 'string' && parsed.tokenString.length > 0) {
    return parsed.tokenString;
  }
  const rawToken = parsed.metadata?.rawToken;
  if (typeof rawToken === 'string' && rawToken.length > 0) {
    return rawToken;
  }
  const token = sendEntryToken(parsed);
  if (!token) return null;
  const exported = exportSendToken(token, 'contact-dm');
  return 'token' in exported ? exported.token : null;
}

/**
 * Deliver a just-created bearer ecash token to the remote Nostr contact a
 * destination-first Send was addressed to (`contactSendStore`). The token
 * rides an encrypted NIP-17 gift-wrapped DM to the contact's npub — bearer is
 * safe here because only that npub can decrypt it (unlike the public mesh).
 *
 * `recipientPubkey` is the recipient the finished send names in its own step
 * data, which `sendRouteOf` matched against the armed contact.
 *
 * Returns true only when the token was handed to a relay; on any failure it
 * returns false WITHOUT clearing the target, so the caller falls back to the
 * bearer hand-off screen and the funds stay recoverable. Always clears the
 * target on success so a later ordinary send never re-DMs to a stale contact.
 */
async function deliverContactDm(
  recipientPubkey: string,
  historyEntry: string,
  deliverContactEcashDm?: CreateSovranHandlersConfig['deliverContactEcashDm']
): Promise<boolean> {
  if (!deliverContactEcashDm) {
    paymentLog.warn('contact_send.delivery.no_adapter');
    return false;
  }

  try {
    const encodedToken = getEncodedEcashTokenFromSendHistoryEntry(historyEntry);
    if (!encodedToken) throw new Error('Created send entry did not contain an ecash token');

    await deliverContactEcashDm({ recipientPubkey, token: encodedToken });
    paymentLog.info('contact_send.delivery.sent', { tokenBytes: encodedToken.length });

    // The recipient identity (avatar/name) is already stamped on the
    // transaction via the counterparty annotation in the `sendComplete`
    // handler, so no extra source badge is needed here.
    useContactSendStore.getState().clear();
    return true;
  } catch (err) {
    // Do NOT clear the target or the token — fall back to the bearer hand-off
    // screen so the user can still deliver (copy/share) the funds manually.
    paymentLog.error('contact_send.delivery.failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export function createSovranHandlers({
  machine,
  onOptionDismiss,
  getManager,
  getNpub,
  deliverContactEcashDm,
  getRootNavigationState,
}: CreateSovranHandlersConfig): StepHandlerMap {
  paymentLog.debug('payment.handlers.created');

  /**
   * Move on from the mint picker when it is still the current screen. With
   * the amount already known, choosing a mint goes straight to the next
   * screen, and the picker has to go first.
   *
   * Over the amount screen it was a detour from that screen, on both
   * platforms: the next screen takes its place over (or in place of) the
   * amount screen, exactly as it does when no picker was shown. Replacing the
   * picker itself left the amount screen underneath.
   *
   * Over anything else it is a page in the flow's history on Android and
   * stays there. On iPhone it is a system sheet, and the stack presents every
   * screen that follows a sheet as a modal over it, so it goes there too.
   *
   * The step then waits for the dismissal to reach the screen: a page pushed
   * in the same update lands beneath a sheet that is still presented.
   */
  const leaveMintPicker = (flowGroup: AmountFlowGroup, go: () => void) => {
    const beneath = mintPickerUnderlay(getRootNavigationState?.(), flowGroup);
    if (beneath === null || (beneath === 'other' && !mintPickerIsSheet())) {
      go();
      return;
    }
    paymentLog.info('navigate.leave_mint_picker', { flowGroup, beneath });
    // Unguarded: the guard would drop this as a repeat of a back just made
    // (closing mint details, say), and the step would land over the picker.
    router.raw.back();
    afterNextFrame(go);
  };

  return {
    selectDestination: ({ unit }) => {
      paymentLog.info('payment.step.select_destination', { unit });
      router.navigate({ pathname: '/(send-flow)/send', params: { unit } });
    },

    receiveToken: ({ token }) => {
      paymentLog.info('payment.step.receive_token');
      router.navigate({
        pathname: '/(receive-flow)/receiveToken',
        params: { receiveHistoryEntry: JSON.stringify(buildReceiveHistoryEntry(token)) },
      });
    },

    sendComplete: async ({
      historyEntry,
      createdOffline,
      mintWasOffline,
      recipientPubkey,
      recipientProfile,
      p2pkLockPubkey,
      p2pkLock,
    }) => {
      paymentLog.info('payment.step.send_complete', {
        createdOffline: !!createdOffline,
        mintWasOffline: !!mintWasOffline,
        recipientPubkeyPresent: !!recipientPubkey,
        p2pkLocked: !!(p2pkLock ?? p2pkLockPubkey),
        hasLocktime: !!p2pkLock?.locktimeSec,
        refundKeyCount: p2pkLock?.refundKeys?.length ?? 0,
      });

      // Attach recipient identity and P2PK-lock presence to the executed
      // history entry so SendTokenScreen can render both indicators.
      // Operations build the entry; this seam adds transient screen metadata.
      const enrichedHistoryEntry =
        recipientPubkey || p2pkLockPubkey
          ? injectSendMetadata(historyEntry, { recipientPubkey, p2pkLockPubkey })
          : historyEntry;

      // Persist what we agreed to, so the transaction can still describe itself
      // after the token is handed over: the recipient's identity (for the
      // avatar) and the lock's terms (for "when can I take this back?").
      // The transient metadata injection above only survives this navigation.
      if (recipientPubkey || p2pkLock) {
        try {
          const entry = parseHistoryEntryOnce(enrichedHistoryEntry);
          if (entry?.id) {
            setTransactionAnnotation(`id:${entry.id}`, {
              ...(p2pkLock
                ? {
                    lock: {
                      type: 'p2pk' as const,
                      pubkey: p2pkLock.pubkey,
                      direction: 'outgoing' as const,
                      ...(p2pkLock.locktimeSec ? { locktime: p2pkLock.locktimeSec } : {}),
                      // Written only when the token really carries the tag —
                      // an absent list means anyone may spend after the
                      // locktime, and that is not what we created.
                      ...(p2pkLock.refundKeys?.length ? { refundKeys: p2pkLock.refundKeys } : {}),
                    },
                  }
                : {}),
              ...(recipientPubkey
                ? {
                    counterparty: {
                      pubkey: recipientPubkey,
                      direction: 'recipient' as const,
                      ...(recipientProfile?.displayName
                        ? { displayName: recipientProfile.displayName }
                        : {}),
                      ...(recipientProfile?.avatarUrl
                        ? { avatarUrl: recipientProfile.avatarUrl }
                        : {}),
                      ...(recipientProfile?.nip05 ? { nip05: recipientProfile.nip05 } : {}),
                    },
                  }
                : {}),
            });
          }
        } catch (e) {
          paymentLog.warn('payment.send_complete.counterparty_annotation_failed', {
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }

      if (createdOffline) {
        try {
          const entry = parseHistoryEntryOnce(enrichedHistoryEntry);
          if (entry?.id && typeof entry.mintUrl === 'string') {
            useSendReachabilityStore.getState().markChecking(entry.id, entry.mintUrl);
            useSendReachabilityStore.getState().pruneOld();
          }
        } catch (e) {
          paymentLog.warn('payment.send_complete.reachability_seed_failed', {
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }

      // Remote-contact ecash: deliver the token over an encrypted Nostr DM and
      // drop the user into that chat thread (the self-copy wrap surfaces the
      // sent token bubble), instead of the bearer hand-off screen. The token
      // may be P2PK-locked to them; the DM is the envelope, the lock is what
      // is inside it.
      //
      // Nearby delivery is bound to its operation before execution, so a
      // nearby send ends on the hand-off screen like an ordinary one.
      const route = sendRouteOf({
        nearby: useNearPaySessionStore.getState().active?.recipient ?? null,
        contact: useContactSendStore.getState().active,
        recipientPubkey,
      });
      switch (route.kind) {
        case 'contact': {
          const delivered = await deliverContactDm(
            // Who the send names, not who the store holds (the route matched them).
            recipientPubkey ?? route.target.pubkey,
            enrichedHistoryEntry,
            deliverContactEcashDm
          );
          if (delivered) {
            // The token is already delivered over NIP-17, so return to the wallet.
            router.dismissTo('/');
            return;
          }
          // Delivery failed — fall through to the bearer hand-off screen so the
          // user can still copy/share the token (funds are not lost).
          paymentLog.warn('contact_send.delivery.fallback_to_hand_off');
          break;
        }
        case 'nearby':
        case 'handOff':
          break;
        default: {
          const unreachable: never = route;
          return unreachable;
        }
      }

      leaveMintPicker('(send-flow)', () =>
        router.navigate({
          pathname: '/(send-flow)/sendToken',
          params: {
            sendHistoryEntry: enrichedHistoryEntry,
            ...(createdOffline ? { createdOffline: 'true' } : {}),
            ...(mintWasOffline ? { mintWasOffline: 'true' } : {}),
          },
        })
      );
    },

    // A payment request that names no transport: its token is addressed to
    // nobody, so this step only shows it. It reads no routing context (an
    // armed contact, a nearby session): whatever is left armed, the token
    // goes to the screen and nowhere else.
    paymentRequestHandOver: ({ historyEntry }) => {
      paymentLog.info('payment.step.payment_request_hand_over');
      leaveMintPicker('(send-flow)', () =>
        router.navigate({
          pathname: '/(send-flow)/sendToken',
          params: { sendHistoryEntry: historyEntry, forPaymentRequest: 'true' },
        })
      );
    },

    navigateToPaymentRequest: ({ mintUrl, paymentRequest, amount, unit, recipientPubkey }) => {
      paymentLog.info('payment.step.navigate_payment_request', {
        ...mintUrlLogFields(mintUrl),
        amount,
        unit,
        recipientPubkeyPresent: !!recipientPubkey,
        paymentRequestLength: paymentRequest.length,
      });
      const entry = {
        id: mintLocalId('pr-preview'),
        type: 'send',
        createdAt: Date.now(),
        mintUrl,
        amount,
        unit,
        state: 'prepared',
        metadata: {
          paymentRequest,
          phase: 'preview',
          ...(recipientPubkey ? { recipientPubkey } : {}),
        },
      };
      const isFallback = (machine.getContext().failedOptionValues?.length ?? 0) > 0;
      const nav = isFallback ? router.replace : router.navigate;
      leaveMintPicker('(send-flow)', () =>
        nav({
          pathname: '/(send-flow)/paymentRequest',
          params: { paymentRequestEntry: JSON.stringify(entry) },
        })
      );
    },

    navigateToMeltPreview: ({
      localPreviewId,
      mintUrl,
      meltTarget,
      amount,
      unit,
      recipientPubkey,
      recipientProfile,
      meltQuote,
    }) => {
      paymentLog.info('payment.step.navigate_melt_preview', {
        ...mintUrlLogFields(mintUrl),
        amount,
        unit,
        meltTargetLength: meltTarget.length,
        recipientPubkeyPresent: !!recipientPubkey,
        recipientProfilePresent: !!recipientProfile,
        recipientProfileDisplayName: recipientProfile?.displayName ?? null,
        recipientProfileAvatarUrlPresent: !!recipientProfile?.avatarUrl,
        hasPrecreatedQuote: !!meltQuote,
      });
      // `MeltHistoryEntry.metadata` is typed `Record<string, string>` upstream
      // in `@cashu/coco-core`, so the resolved profile is flattened into
      // individual string keys instead of stored as a nested object.
      // `LightningSendScreen` re-assembles them on read.
      // The machine's own id for this preview: what Pay is bound to.
      const id = localPreviewId;
      const now = Date.now();
      // A bitcoin-address target melts onchain (NUT-30) — route to the onchain
      // send screen (its own timeline + "Send onchain" title) and stamp the
      // method so the screen + classifier resolve onchain. `method:'onchain'`
      // survives the melt-op merge onto the real quote row.
      const isOnchain = meltMethodForTarget(meltTarget) === 'onchain';
      const entry: SyntheticMeltHistoryEntry = {
        id,
        type: 'melt',
        source: 'legacy',
        legacyHistoryId: id,
        createdAt: now,
        updatedAt: now,
        mintUrl,
        unit: unit ?? 'sat',
        quoteId: '',
        state: 'UNPAID',
        amount: amountToNumber(amount),
        metadata: {
          phase: 'preview',
          meltTarget,
          ...(isOnchain ? { method: 'onchain', onchainAddress: meltTarget } : {}),
          // Quote-first (BTC-05): the melt quote was created before this
          // screen rendered — surface its mint-quoted amount + fee so the
          // user approves the real total. Display-only metadata; Pay
          // executes against meltQuote.quoteId via the machine's step data.
          ...(meltQuote
            ? {
                meltQuoteId: meltQuote.quoteId,
                quoteAmount: String(meltQuote.quoteAmount),
                feeReserve: String(meltQuote.feeReserve),
                // The screen's first frame must know whether this quote can
                // still be paid; the local quote row is read only later.
                ...(meltQuote.expiresAt != null
                  ? { meltQuoteExpiresAt: String(meltQuote.expiresAt) }
                  : {}),
              }
            : {}),
          ...(recipientPubkey ? { recipientPubkey } : {}),
          ...(recipientProfile?.displayName
            ? { recipientDisplayName: recipientProfile.displayName }
            : {}),
          ...(recipientProfile?.avatarUrl
            ? { recipientAvatarUrl: recipientProfile.avatarUrl }
            : {}),
          ...(recipientProfile?.nip05 ? { recipientNip05: recipientProfile.nip05 } : {}),
        },
      };
      const isFallback = (machine.getContext().failedOptionValues?.length ?? 0) > 0;
      const nav = isFallback ? router.replace : router.navigate;
      leaveMintPicker('(send-flow)', () =>
        nav({
          pathname: isOnchain ? '/(send-flow)/onchainSend' : '/(send-flow)/lightningSend',
          params: { meltHistoryEntry: JSON.stringify(entry) },
        })
      );
    },

    mintQuoteCreated: ({ historyEntry, unit }) => {
      // Schema-checked spine; `getOnchainMintAddress` re-checks every field it reads.
      const entry = parseHistoryEntryOnce(historyEntry) as HistoryEntry | null;
      const pathname = getOnchainMintAddress(entry)
        ? '/(receive-flow)/onchainReceive'
        : '/(receive-flow)/lightningReceive';
      leaveMintPicker('(receive-flow)', () =>
        router.replace({
          pathname,
          params: { mintHistoryEntry: historyEntry, unit },
        })
      );
    },

    // Receive "as Ecash": the machine created the single-use NUT-18 request and
    // handed us the encoded payload. Swap the amount screen for its display —
    // same router.replace lane as mintQuoteCreated (a step-handler navigation,
    // not a side-channel callback).
    paymentRequestReceived: ({ entry }) => {
      leaveMintPicker('(receive-flow)', () =>
        router.replace({
          pathname: '/(receive-flow)/paymentRequest',
          params: { paymentRequestEntry: entry },
        })
      );
    },

    // The token waiting on this review stays on the receive page underneath,
    // which redeems it when Redeem is pressed again. The mint's page reads none
    // of it, so it is not copied onto this route.
    reviewMint: ({ mintUrl, mintInfo }) => {
      const entry = {
        ...(mintInfo ?? {}),
        mintUrl,
        fromAccepter: true,
      };
      router.navigate({
        pathname: '/(mint-flow)/info',
        params: { mintInfoEntry: JSON.stringify(entry) },
      });
    },

    openMint: ({ url, mintInfo }) => {
      const entry = {
        ...(mintInfo ?? {}),
        mintUrl: url,
        fromScan: true,
      };
      router.navigate({
        pathname: '/(mint-flow)/info',
        params: { mintInfoEntry: JSON.stringify(entry) },
      });
    },

    openProfile: ({ npub }) => {
      router.navigate(buildModalProfileHref({ npub }));
    },

    // The receive modal's root: the method chooser. Entry is synchronous —
    // only unit + methodContext gate the four options — so the modal opens
    // without waiting on the P2PK key resolution the QR display needs.
    receiveHub: ({ unit, methodContext }) => {
      const t0 = performance.now();
      const entry = {
        type: 'receive',
        id: 'receive-hub',
        createdAt: Date.now(),
        ...(methodContext ? { methodContext } : {}),
        unit,
      };
      router.navigate({
        pathname: '/(receive-flow)/receive',
        params: { receiveHubEntry: JSON.stringify(entry), unit },
      });
      paymentLog.info('navigate.receiveHub.done', { duration_ms: performance.now() - t0 });
    },

    navigateToReceive: async ({ unit, methodContext }) => {
      const t0 = performance.now();
      const npub = getNpub?.();
      const selectedMintUrl = useNpcMintStore.getState().getActiveMintUrl();

      let p2pkKey: string | undefined;
      const currentMgr = getManager();
      if (currentMgr) {
        try {
          p2pkKey = await resolvePrimaryReceiveP2PKPublicKey(currentMgr);
        } catch {
          /* ignore */
        }
      }

      const entry = {
        type: 'receive',
        id: 'receive-hub',
        createdAt: Date.now(),
        mintUrl: selectedMintUrl ?? '',
        npcAddress: npub ? getNpcAddress(undefined, npub) : undefined,
        p2pkKey,
        selectedMintUrl,
        ...(methodContext ? { methodContext } : {}),
        unit,
      };
      router.navigate({
        pathname: '/(receive-flow)/qrDisplay',
        params: { receiveEntry: JSON.stringify(entry), unit },
      });
      paymentLog.info('navigate.receive.done', { duration_ms: performance.now() - t0 });
    },

    enterAmount: ({ unit, preselectedMintUrl, constraints }) => {
      const t0 = performance.now();
      const entry = {
        destination: constraints.destination,
        unit,
        selectedMintUrl: preselectedMintUrl ?? '',
        ...(constraints.paymentRequest ? { paymentRequest: constraints.paymentRequest } : {}),
        ...(constraints.meltTarget ? { meltTarget: constraints.meltTarget } : {}),
        ...(constraints.meltTargetIsNpcFallback ? { meltTargetIsNpcFallback: true } : {}),
        ...(constraints.methodContext ? { methodContext: constraints.methodContext } : {}),
        // Snapshot the machine-resolved recipient identity onto the entry so
        // the amount screen renders "Pay <name>" + avatar on first paint
        // when the resolver beat the navigation. AmountFlowScreen also
        // subscribes to the live ctx for the case where the resolver lands
        // after navigation.
        ...(constraints.recipientPubkey ? { recipientPubkey: constraints.recipientPubkey } : {}),
        ...(constraints.recipientProfile ? { recipientProfile: constraints.recipientProfile } : {}),
        ...(constraints.p2pkLockPubkey ? { p2pkLockPubkey: constraints.p2pkLockPubkey } : {}),
        // The seeded TERMS, not just the key: a locktime and refund keys are
        // time-sensitive and must survive route serialization rather than be
        // reconstructed (differently) on the far side.
        ...(constraints.p2pkLock ? { p2pkLock: constraints.p2pkLock } : {}),
        ...(constraints.paymentRequestLockPubkey
          ? { paymentRequestLockPubkey: constraints.paymentRequestLockPubkey }
          : {}),
        // Entry-method marker (Create Ecash / scan / paste / contact) — the
        // amount screen keys its action chrome off this, e.g. a single
        // "Create ecash" button instead of Next + Paste + Scan.
        ...(constraints.entrySource ? { entrySource: constraints.entrySource } : {}),
      };
      const params = { amountEntry: JSON.stringify(entry) };
      const nearPaySessionStore = useNearPaySessionStore.getState();
      // Only radar-origin sessions render their amount step inline.
      if (
        nearPaySessionStore.active?.presentation === 'radar' &&
        (constraints.destination === 'sendEcash' || constraints.destination === 'paymentRequest')
      ) {
        // The amount step is inline, so no route is pushed over the mint
        // picker. Left on the stack it keeps covering the radar, and every
        // further tap on a mint re-selects into a step the user cannot see.
        const mintPickerOpen = nearPaySessionStore.active.mintPickerOpen;
        nearPaySessionStore.setAmountEntry(params.amountEntry);
        if (mintPickerOpen) {
          nearPaySessionStore.setMintPickerOpen(false);
          router.back();
        }
        paymentLog.info('navigate.enterAmount.near_pay_inline', {
          destination: constraints.destination,
          dismissedMintPicker: mintPickerOpen,
          duration_ms: performance.now() - t0,
        });
        return;
      }
      // A mint chosen in the picker that the amount screen opened comes BACK
      // to that amount screen, carrying the new mint. Navigating forward
      // instead stacked a second amount screen over the picker — plain to see
      // on iPhone, where the picker is a sheet and the first amount screen is
      // still showing behind it. `dismissTo` pops to the route already there
      // and gives it the new params; `navigate` is for arriving fresh.
      const flowGroup = constraints.destination === 'mintQuote' ? '(receive-flow)' : '(send-flow)';
      const returning = mintPickerUnderlay(getRootNavigationState?.(), flowGroup) === 'amount';
      const href =
        constraints.destination === 'mintQuote'
          ? ({ pathname: '/(receive-flow)/amount', params } as const)
          : ({ pathname: '/(send-flow)/amount', params } as const);
      if (returning) router.dismissTo(href);
      else leaveMintPicker(flowGroup, () => router.navigate(href));
      paymentLog.info('navigate.enterAmount.done', {
        duration_ms: performance.now() - t0,
        returning,
      });
    },

    selectMint: ({
      candidates: _candidates,
      supportedMintUrls: _supportedMintUrls,
      amount: _amount,
      unit,
      paymentRequest: _paymentRequest,
      meltTarget: _meltTarget,
      destination,
      mintQuoteMethod,
      meltQuoteMethod,
      methodRequirement,
      mintListItems,
      scope,
    }) => {
      const entry = {
        items: mintListItems ?? [],
        scope: scope ?? 'selected',
        destination,
        ...(mintQuoteMethod ? { mintQuoteMethod } : {}),
        ...(meltQuoteMethod ? { meltQuoteMethod } : {}),
        ...(methodRequirement ? { methodRequirement } : {}),
        unit,
      };

      const params = { mintSelectorEntry: JSON.stringify(entry) };
      // Receive-side pickers (fixed-amount quote, NPC mint, receive-rail
      // "Receiving with" mints) live in the receive-flow stack.
      const isReceiveScope = scope === 'npc' || scope === 'bolt12' || scope === 'onchain';
      const inReceiveFlow = destination === 'mintQuote' || isReceiveScope;
      router.navigate(
        inReceiveFlow
          ? { pathname: '/(receive-flow)/mintSelect', params }
          : { pathname: '/(send-flow)/mintSelect', params }
      );
      // A Nut Drop's amount step is inline on the radar, so `enterAmount` has
      // to pop this picker itself. Record that it is there.
      if (!inReceiveFlow) useNearPaySessionStore.getState().setMintPickerOpen(true);
    },

    chooseOption: (stepData) => {
      choosePaymentOption(stepData, machine, onOptionDismiss);
    },

    chooseFallbackOption: (stepData) => {
      chooseFallbackPaymentOption(stepData, machine, onOptionDismiss);
    },

    chooseSendFallback: (stepData) => {
      chooseSendFallback(stepData, machine);
    },

    chooseProofs: (stepData) => {
      chooseProofs(stepData, machine);
    },

    enterSendMemo: (stepData) => {
      sendMemoPopup({ ...stepData, machine });
    },

    dismiss: () => {
      router.back();
    },
  };
}

// =============================================================================
// createSovranScreenActionHandlers
// =============================================================================

type Ctx<E> = ScreenActionContext<E> & { manager: Manager };

/**
 * Re-serialize a JSON-encoded coco history entry with optional send-screen
 * metadata. Returns the input unchanged if it can't be parsed — operations
 * build the entry; this seam only attaches transient presentation context.
 */
function injectSendMetadata(
  historyEntry: string,
  values: { recipientPubkey?: string; p2pkLockPubkey?: string }
): string {
  const parsed = parseHistoryEntryOnce(historyEntry);
  if (!parsed) {
    paymentLog.warn('payment.send_metadata.inject_failed');
    return historyEntry;
  }
  return JSON.stringify({
    ...parsed,
    metadata: {
      ...(parsed.metadata ?? {}),
      ...(values.recipientPubkey ? { recipientPubkey: values.recipientPubkey } : {}),
      ...(values.p2pkLockPubkey ? { p2pkLockPubkey: values.p2pkLockPubkey } : {}),
    },
  });
}

function sendCtx(ctx: ScreenActionContext): Ctx<SendHistoryEntry> {
  return ctx as Ctx<SendHistoryEntry>;
}

function mintQuoteCtx(ctx: ScreenActionContext): Ctx<MintHistoryEntry> {
  return ctx as Ctx<MintHistoryEntry>;
}

/**
 * A send entry's token, encoded for export. Malformed proof hex is refused
 * here, so no NFC writer, clipboard or emoji picker is reached with it and
 * the proofs and operation are left as they are.
 */
function exportSendToken(token: unknown, action: string): { token: string } | { error: Error } {
  const encoded = encodeTokenChecked(token);
  if (encoded.ok) return { token: encoded.token };
  if (encoded.reason === 'malformed-proof') {
    paymentLog.warn('payment.send_token.export.malformed', { action, field: encoded.field });
    return { error: new Error(`Malformed token proof field ${encoded.field}`) };
  }
  paymentLog.warn('payment.send_token.export.failed', {
    action,
    error: encoded.error instanceof Error ? encoded.error.message : String(encoded.error),
  });
  return {
    error: encoded.error instanceof Error ? encoded.error : new Error(String(encoded.error)),
  };
}

/**
 * App-specific screen action overrides. Only actions that require platform
 * primitives not available in colada (NFC writer, emoji picker).
 * All other actions are handled by the built-in default handlers.
 */
export function createSovranScreenActionHandlers(): ScreenActionHandlerMap {
  return {
    sendToken: {
      nfc: async (rawCtx) => {
        paymentLog.info('payment.screen_action.nfc.start');
        const { entry, manager } = sendCtx(rawCtx);
        if (!entry.token) {
          paymentLog.warn('payment.screen_action.nfc.no_token');
          return;
        }

        const exported = exportSendToken(entry.token, 'nfc');
        if ('error' in exported) {
          nfcSendFailedPopup({ text: describeError(exported.error, 'app').text });
          return;
        }
        try {
          await writeTokenToNFC(exported.token);
          paymentLog.info('payment.screen_action.nfc.success');
          nfcEcashSharedPopup();
          return;
        } catch (rawError) {
          // User dismissed the system NFC sheet — no popup, no rollback;
          // the send op was never committed to the wire.
          if (isUserCancelError(rawError)) {
            paymentLog.info('payment.screen_action.nfc.user_cancel');
            return;
          }
          const code = rawError instanceof NfcError ? rawError.code : 'WRITE_FAILED';
          // An NfcError carries this app's own wording, except WRITE_FAILED,
          // which wraps the NFC library's message. That, and anything else,
          // goes through the catalogue.
          const message =
            rawError instanceof NfcError && code !== 'WRITE_FAILED'
              ? rawError.message
              : describeError(rawError, 'app').text;
          const lostConnection = code === 'TAG_LOST' || code === 'TRANSCEIVE_FAILED';

          if (lostConnection && entry.operationId) {
            paymentLog.warn('payment.screen_action.nfc.connection_lost', {
              operationId: entry.operationId,
            });
            try {
              await manager.ops.send.reclaim(entry.operationId);
              // The rollback is told in that send's failed toast; the notice
              // stands in only when it has none.
              const told = toldByItsToast(
                { mintUrl: entry.mintUrl, operationId: entry.operationId },
                NFC_CONNECTION_LOST
              );
              if (!told) nfcConnectionLostPopup();
              return;
            } catch (rollbackError) {
              paymentLog.error('payment.screen_action.nfc.rollback_failed', {
                error:
                  rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
              });
              nfcSendFailedPopup({
                rollbackFailed: true,
                text: describeError(rollbackError, 'cashu').text,
              });
              return;
            }
          }

          nfcSendFailedPopup({ text: message });
        }
      },

      /**
       * Route text vs emoji copy on the sendToken screen. Split-menu UI
       * (`ActionMenuButton`) calls `actions.copy.execute({ variantId })` with
       * `'text'` or `'emoji'`. An omitted `variantId` uses the text path.
       */
      copy: async (rawCtx) => {
        const { entry } = sendCtx(rawCtx);
        if (!entry.token) return;
        // `ScreenActionContext` carries action params via the `[key: string]: unknown`
        // index signature, so `rawCtx.variantId` is already typed as `unknown` —
        // narrow it directly without a cast.
        const variantId = typeof rawCtx.variantId === 'string' ? rawCtx.variantId : 'text';
        const exported = exportSendToken(entry.token, variantId === 'emoji' ? 'emoji' : 'copy');
        if ('error' in exported) return;
        if (variantId === 'emoji') {
          void copyTokenAsEmoji(exported.token);
          return;
        }
        // Default — text clipboard copy.
        try {
          await Clipboard.setStringAsync(exported.token);
          copyPopup('token');
          paymentLog.info('payment.send_token.copy.text.success', { entryId: entry.id });
        } catch (e) {
          paymentLog.error('payment.send_token.copy.failed', {
            error: e instanceof Error ? e.message : String(e),
          });
        }
      },
    },

    // ── mintQuote (Lightning receive) ────────────────────────────────
    //
    // We override copy/share so we can record the *outbound distribution*
    // method for the resulting transaction. The other wallet's payment
    // method is unknowable, but we can capture which channel WE used to
    // share the lightning invoice. The 'displayed' fallback is written by
    // a global subscription in Colada.tsx when the quote transitions
    // to PAID/ISSUED without any explicit copy/share action.
    //
    // The distribution store is keyed by `quoteId` (NOT historyEntry.id)
    // for mint entries. quoteId is the deterministic identifier carried
    // by the lightning quote itself — it's identical whether resolved from
    // the screen entry, from a coco event payload, or from the persisted
    // history row. Using historyEntry.id would risk a key mismatch if the
    // screen entry's id (e.g. mintOp.id from a fallback) differs from
    // coco's persisted row id, which is exactly the bug that caused the
    // first-write-wins guard to silently fail in earlier versions.
    //
    // Both overrides reproduce the built-in handler's user-facing behavior
    // (clipboard write / share sheet + popup) so the UX is unchanged.
    mintQuote: {
      copy: async (rawCtx) => {
        const { entry } = mintQuoteCtx(rawCtx);
        const paymentValue = getMintQuotePaymentValue(entry);
        const quoteId = entry.quoteId;
        if (!paymentValue || !quoteId) {
          paymentLog.warn('payment.mint_quote.copy.no_payment_request', {
            hasPaymentRequest: !!paymentValue,
            hasQuoteId: !!quoteId,
          });
          return;
        }
        try {
          await Clipboard.setStringAsync(paymentValue);
          useTransactionDistributionStore.getState().setDistribution(quoteId, 'copy');
          setDistributionAnnotation(`quote:${quoteId}`, 'copy');
          paymentLog.info('payment.mint_quote.copy.success', {
            quoteId,
            entryId: entry.id,
          });
          copyPopup(getOnchainMintAddress(entry) ? 'address' : 'lightningInvoice');
        } catch (e) {
          paymentLog.error('payment.mint_quote.copy.failed', {
            error: e instanceof Error ? e.message : String(e),
          });
        }
      },

      share: async (rawCtx) => {
        const { entry } = mintQuoteCtx(rawCtx);
        const paymentValue = getMintQuotePaymentValue(entry);
        const quoteId = entry.quoteId;
        if (!paymentValue || !quoteId) {
          paymentLog.warn('payment.mint_quote.share.no_payment_request', {
            hasPaymentRequest: !!paymentValue,
            hasQuoteId: !!quoteId,
          });
          return;
        }
        try {
          // Read the share result so we can detect AirDrop on iOS. The
          // provider share adapter intentionally returns void, so this
          // action override owns the result inspection.
          const result = await Share.share({ message: paymentValue });
          if (result.action !== Share.sharedAction) {
            paymentLog.debug('payment.mint_quote.share.dismissed', { quoteId });
            return;
          }
          // iOS sets activityType to a UTI string identifying the chosen
          // activity (e.g. 'com.apple.UIKit.activity.AirDrop'). Android
          // always returns undefined, in which case we fall through to
          // the generic 'share' source.
          const isAirDrop = result.activityType === 'com.apple.UIKit.activity.AirDrop';
          const source = isAirDrop ? 'airdrop' : 'share';
          useTransactionDistributionStore.getState().setDistribution(quoteId, source);
          setDistributionAnnotation(`quote:${quoteId}`, source);
          paymentLog.info('payment.mint_quote.share.success', {
            quoteId,
            entryId: entry.id,
            activityType: result.activityType ?? null,
            source,
          });
        } catch (e) {
          paymentLog.error('payment.mint_quote.share.failed', {
            error: e instanceof Error ? e.message : String(e),
          });
        }
      },
    },
  };
}
