import { errAsync, okAsync, ResultAsync } from 'neverthrow';

import { getPaymentCopy } from '../copy';
import {
  failureText,
  isMintOfflineError,
  offlineSendRefusal,
  SendHeldError,
  type OfflineSendRefusal,
  heldOperationIdOf,
  RESERVATION_HELD,
  failedOperationOf,
  tagFailedOperation,
} from '../errors';
import { t } from '../formatting/locales';
import { errField, logger, mintUrlFields } from '../logger';
import { parseHistoryEntryOnce } from '../operations/historyEntry';
import { withRollbackIntent } from '../operations/rollbackIntent';
import { isLockedSend, type P2pkLockSpec } from '../p2pk';
import { buildChooseProofsData, buildProofSuggestions } from './amountFallback';
import type {
  FlowContext,
  MachineOperations,
  MeltQuotePreview,
  NotificationHandlerMap,
  NfcIOAdapter,
  RecipientProfile,
  StepDataMap,
} from './types';

type TransactionCreatedNotificationData = Parameters<
  NonNullable<NotificationHandlerMap['onTransactionCreated']>
>[0];
type PaymentConfirmedNotificationData = Parameters<
  NonNullable<NotificationHandlerMap['onPaymentConfirmed']>
>[0];
type PaymentCancelledNotificationData = Parameters<
  NonNullable<NotificationHandlerMap['onPaymentCancelled']>
>[0];
type MeltQuoteCreatedNotificationData = Parameters<
  NonNullable<NotificationHandlerMap['onMeltQuoteCreated']>
>[0];
type NfcPaymentProgressNotificationData = Parameters<
  NonNullable<NotificationHandlerMap['onNfcPaymentProgress']>
>[0];
type NfcWriteFailedNotificationData = Parameters<
  NonNullable<NotificationHandlerMap['onNfcWriteFailed']>
>[0];

const previewIds = new WeakMap<object, string>();
let previewCount = 0;

/**
 * The identity of one preview: the step data a payment is confirmed from.
 * Every payment notification of that confirm carries it. A refreshed quote
 * is new step data, and so another preview.
 */
export function previewIdOf(stepData: object): string {
  let id = previewIds.get(stepData);
  if (!id) {
    previewCount += 1;
    id = `preview-${previewCount}`;
    previewIds.set(stepData, id);
  }
  return id;
}

export type MachineEffectNotification =
  | {
      type: 'onPaymentConfirmed';
      data: PaymentConfirmedNotificationData;
    }
  | {
      type: 'onPaymentCancelled';
      data: PaymentCancelledNotificationData;
    }
  | {
      type: 'onPaymentHandedOver';
      data: Parameters<NonNullable<NotificationHandlerMap['onPaymentHandedOver']>>[0];
    }
  | {
      type: 'onTransactionCreated';
      data: TransactionCreatedNotificationData;
    }
  | {
      type: 'onMeltQuoteCreated';
      data: MeltQuoteCreatedNotificationData;
    }
  | {
      type: 'onNfcWriteFailed';
      data: NfcWriteFailedNotificationData;
    };

export type MachineEffectLink = {
  type: 'linkTransaction';
  input: string;
  transactionId: string;
};

type SendOperation = MachineOperations['executeSend'];
type SendOperationResult = { historyEntry: string };
type NfcSendOperationResult = {
  token: string;
  historyEntry: string;
  operationId: string;
};
type MintListItems = NonNullable<StepDataMap['selectMint']['mintListItems']>;
type PaymentRequestOperationResult = {
  historyEntry: string;
  rolledBack?: boolean;
  errorMessage?: string;
  handOver?: boolean;
};
type ConfirmSendEffectPath = 'localFirst' | 'online' | 'offlineFallback';
type ConfirmSendContextPatch = Partial<
  Pick<FlowContext, 'mintUnreachableConfirmed'>
>;

type MintQuoteEffectSuccess =
  | {
      kind: 'completed';
      step: 'mintQuoteCreated';
      data: StepDataMap['mintQuoteCreated'];
      notifications: MachineEffectNotification[];
    }
  | { kind: 'stale' };

type MintQuoteEffectError = {
  kind: 'failed';
  cause: unknown;
  data: StepDataMap['error'];
};

type PaymentRequestReceiveEffectSuccess =
  | {
      kind: 'completed';
      step: 'paymentRequestReceived';
      data: StepDataMap['paymentRequestReceived'];
    }
  | { kind: 'stale' };

type PaymentRequestReceiveEffectError = {
  kind: 'failed';
  cause: unknown;
  data: StepDataMap['error'];
};

type ConfirmSendEffectSuccess =
  | {
      kind: 'completed';
      path: ConfirmSendEffectPath;
      step: 'sendComplete';
      data: StepDataMap['sendComplete'];
      context?: ConfirmSendContextPatch;
      notifications: MachineEffectNotification[];
    }
  | {
      kind: 'chooseProofs';
      step: 'chooseProofs';
      data: StepDataMap['chooseProofs'];
      context?: ConfirmSendContextPatch;
    }
  | { kind: 'stale' };

type ConfirmSendEffectError = {
  kind: 'failed';
  cause: unknown;
  data: StepDataMap['error'];
  context?: ConfirmSendContextPatch;
  fallbackFailure?: unknown;
};

type ConfirmMeltEffectSuccess =
  | {
      kind: 'completed';
      step: 'navigateToMeltPreview';
      data: StepDataMap['navigateToMeltPreview'];
      links: MachineEffectLink[];
      notifications: MachineEffectNotification[];
    }
  | {
      kind: 'stale';
    };

type ConfirmMeltEffectError = {
  kind: 'failed';
  cause: unknown;
};

type MeltQuotePreviewEffectSuccess =
  | {
      kind: 'completed';
      quote: MeltQuotePreview;
    }
  | {
      kind: 'stale';
    };

type MeltQuotePreviewEffectError = {
  kind: 'failed';
  cause: unknown;
};

type ConfirmPaymentRequestEffectSuccess =
  | {
      kind: 'completed';
      step: 'navigateToPaymentRequest';
      data: StepDataMap['navigateToPaymentRequest'];
      links: MachineEffectLink[];
      notifications: MachineEffectNotification[];
    }
  | {
      /** No transport took the ecash: its token is shown to hand over. */
      kind: 'handOver';
      step: 'paymentRequestHandOver';
      data: StepDataMap['paymentRequestHandOver'];
      links: MachineEffectLink[];
      notifications: MachineEffectNotification[];
    }
  | {
      kind: 'rolledBack';
      cause: Error;
      errorMessage?: string;
    }
  | {
      kind: 'stale';
    };

type ConfirmPaymentRequestEffectError = {
  kind: 'failed';
  cause: unknown;
};

type MintReviewInfoEffectSuccess =
  | {
      kind: 'completed';
      step: 'reviewMint';
      data: StepDataMap['reviewMint'];
    }
  | {
      kind: 'completed';
      step: 'openMint';
      data: StepDataMap['openMint'];
    }
  | {
      kind: 'stale';
    };

type MintReviewInfoEffectError = {
  kind: 'failed';
  cause: unknown;
  data: StepDataMap['error'];
};

type MintListEnrichmentEffectSuccess =
  | {
      kind: 'completed';
      items: MintListItems;
    }
  | {
      kind: 'stale';
    };

type MintListEnrichmentEffectError = {
  kind: 'failed';
  cause: unknown;
};

type NfcWriteBackEffectSuccess =
  | {
      kind: 'completed';
      step: 'sendComplete';
      data: StepDataMap['sendComplete'];
      links: MachineEffectLink[];
      notifications: MachineEffectNotification[];
    }
  | {
      kind: 'stale';
      /**
       * Whether the write succeeded before the turn went stale. A write that
       * began and failed is not delivered here, but its token is not taken
       * back either: the terminal may hold it.
       */
      delivered: boolean;
      /**
       * Set when the overtaken tap left ecash it could not release (a
       * reservation that would not cancel, a token that could not be taken
       * back). The machine belongs to another flow by now, so this is all
       * that is left to do: tell the person.
       */
      notifications?: MachineEffectNotification[];
    };

type NfcWriteBackEffectError = {
  kind: 'failed';
  cause: unknown;
  data: StepDataMap['error'];
  rolledBack: boolean;
  /**
   * A token was made and could not be taken back: it may have reached the
   * terminal, so the payment must not be offered again.
   */
  tokenOutstanding: boolean;
  notifications: MachineEffectNotification[];
};

type RecipientPubkeyEffectSuccess =
  | {
      kind: 'resolved';
      target: string;
      pubkey: string;
    }
  | {
      kind: 'empty';
      target: string;
    }
  | {
      kind: 'stale';
      target: string;
    };

type RecipientPubkeyEffectError = {
  kind: 'failed';
  target: string;
  cause: unknown;
};

type RecipientProfileEffectSuccess =
  | {
      kind: 'resolved';
      pubkey: string;
      profile: RecipientProfile;
    }
  | {
      kind: 'empty';
      pubkey: string;
    }
  | {
      kind: 'stale';
      pubkey: string;
    };

type RecipientProfileEffectError = {
  kind: 'failed';
  pubkey: string;
  cause: unknown;
};

interface RunMintQuoteEffectConfig {
  data: StepDataMap['createMintQuote'];
  operations: Pick<MachineOperations, 'executeMintQuote'>;
  context: FlowContext;
  getOffline: () => boolean;
  getLocale: () => string;
  isStale: (op: string) => boolean;
}

interface RunPaymentRequestReceiveEffectConfig {
  data: StepDataMap['createPaymentRequestReceive'];
  operations: Pick<MachineOperations, 'createPaymentRequestReceive'>;
  isStale: (op: string) => boolean;
}

interface RunConfirmSendEffectConfig {
  data: StepDataMap['confirmSend'];
  operations: Pick<
    MachineOperations,
    'executeSend' | 'executeOfflineSend' | 'readHeldNotes'
  >;
  context: FlowContext;
  proofAmounts: number[];
  getOffline: () => boolean;
  getLocale: () => string;
  isStale: (op: string) => boolean;
}

interface RunConfirmMeltEffectConfig {
  data: StepDataMap['navigateToMeltPreview'];
  operation: NonNullable<MachineOperations['executeMelt']>;
  onPrepared?: Parameters<NonNullable<MachineOperations['executeMelt']>>[0]['onPrepared'];
  context: FlowContext;
  isStale: (op: string) => boolean;
}

interface RunMeltQuotePreviewEffectConfig {
  data: StepDataMap['navigateToMeltPreview'];
  operation: NonNullable<MachineOperations['quoteMelt']>;
  isStale: (op: string) => boolean;
}

interface RunConfirmPaymentRequestEffectConfig {
  data: StepDataMap['navigateToPaymentRequest'];
  operation: NonNullable<MachineOperations['executePaymentRequest']>;
  context: FlowContext;
  isStale: (op: string) => boolean;
}

interface RunMintReviewInfoEffectConfig {
  step: 'reviewMint' | 'openMint';
  data: StepDataMap['reviewMint'] | StepDataMap['openMint'];
  operation: NonNullable<MachineOperations['buildMintReviewInfo']>;
  getLocale: () => string;
  isStale: (op: string) => boolean;
}

interface RunMintListEnrichmentEffectConfig {
  data: StepDataMap['selectMint'];
  operation: MachineOperations['buildMintListItems'];
  isStale: (op: string) => boolean;
}

interface RunNfcWriteBackEffectConfig {
  data: StepDataMap['navigateToPaymentRequest'];
  executeNfcSend: NonNullable<MachineOperations['executeNfcSend']>;
  rollbackSend?: MachineOperations['rollbackSend'];
  nfcAdapter: Pick<NfcIOAdapter, 'writeToken' | 'releaseSession'> & {
    ownsSession?: () => boolean;
  };
  context: FlowContext;
  onProgress?: (data: NfcPaymentProgressNotificationData) => void;
  isStale: (op: string) => boolean;
  locale?: string;
}

interface RunRecipientPubkeyEffectConfig {
  target: string;
  operation: NonNullable<MachineOperations['resolveRecipientPubkey']>;
  isStale: (op: string) => boolean;
}

interface RunRecipientProfileEffectConfig {
  pubkey: string;
  operation: NonNullable<MachineOperations['resolveRecipientProfile']>;
  isStale: (op: string) => boolean;
}

function summarizeContext(context: FlowContext): Record<string, unknown> {
  return {
    destination: context.destination ?? null,
    unit: context.unit,
    offline: context.offline === true,
    localProofSend: context.localProofSend === true,
    mintUnreachableConfirmed: context.mintUnreachableConfirmed === true,
    hasPaymentRequest: !!context.paymentRequest,
    paymentRequestLength: context.paymentRequest?.length ?? 0,
    hasMeltTarget: !!context.meltTarget,
    meltTargetLength: context.meltTarget?.length ?? 0,
    hasRecipientPubkey: !!context.recipientPubkey,
    hasRecipientProfile: !!context.recipientProfile,
    hasP2pkLockPubkey: isLockedSend(context),
    hasLocktime: !!context.p2pkLock?.locktimeSec,
    hasMemo: !!context.memo,
    rawInputLength: context.rawInput?.length ?? 0,
    source: context.source ?? null,
  };
}

function summarizeNotifications(
  notifications: MachineEffectNotification[],
): Record<string, unknown> {
  const byType: Record<string, number> = {};
  const paymentVariants: string[] = [];

  for (const notification of notifications) {
    byType[notification.type] = (byType[notification.type] ?? 0) + 1;
    if (notification.type === 'onPaymentConfirmed') {
      paymentVariants.push(notification.data.variant);
    }
  }

  return {
    count: notifications.length,
    byType,
    paymentVariants,
  };
}

function summarizeLinks(links: MachineEffectLink[]): Record<string, unknown> {
  return {
    count: links.length,
    linkTypes: links.map((link) => link.type),
    withInputCount: links.filter((link) => link.input.length > 0).length,
    transactionIdPresentCount: links.filter(
      (link) => link.transactionId.length > 0,
    ).length,
  };
}

function summarizeHistoryEntry(historyEntry: string): Record<string, unknown> {
  const parsed = parseHistoryEntryOnce(historyEntry);
  return {
    historyEntryLength: historyEntry.length,
    transactionIdPresent: !!parsed?.id,
  };
}

function toMintQuoteEffectError(
  cause: unknown,
  data: StepDataMap['createMintQuote'],
  locale: string,
): MintQuoteEffectError {
  const mintUnreachable = isMintOfflineError(cause);
  logger.warn('effects.mintQuote.error', {
    ...mintUrlFields(data.mintUrl),
    amount: data.amount,
    unit: data.unit,
    method: data.method ?? 'bolt11',
    mintUnreachable,
    error: errField(cause),
  });
  return {
    kind: 'failed',
    cause,
    data: {
      code: 'MINT_QUOTE_FAILED',
      message: mintUnreachable
        ? t('MINT_UNREACHABLE', locale)
        : cause instanceof Error
          ? cause.message
          : t('MINT_QUOTE_FAILED', locale),
      ...(mintUnreachable ? { data: { mintUnreachable: true } } : {}),
    },
  };
}

function toMintReviewInfoEffectError(
  cause: unknown,
  locale: string,
): MintReviewInfoEffectError {
  logger.warn('effects.mintReviewInfo.error', {
    error: errField(cause),
  });
  return {
    kind: 'failed',
    cause,
    data: {
      code: 'UNSUPPORTED_INPUT',
      // Shown as is by the app; the cause is in the log line above.
      message: t('LOAD_MINTS_FAILED', locale),
    },
  };
}

/** The error a mint out of reach throws, made here for work known to be offline. */
function createOfflineError(
  locale: string,
  logEvent: 'effects.mintQuote.offlineBlocked' | 'effects.send.offlineErrorCreated',
): Error {
  const error = new Error(t('MINT_UNREACHABLE', locale));
  error.name = 'MintFetchError';
  logger.info(logEvent);
  return error;
}

function buildTransactionCreatedNotifications(args: {
  historyEntry: string;
  type: TransactionCreatedNotificationData['type'];
  mintUrl: string;
  amount: number;
  unit: string;
  context: FlowContext;
}): MachineEffectNotification[] {
  const parsed = parseHistoryEntryOnce(args.historyEntry);
  if (!parsed?.id) {
    logger.warn('effects.transactionNotification.skipped', {
      reason: 'missing_transaction_id',
      type: args.type,
      ...mintUrlFields(args.mintUrl),
      amount: args.amount,
      unit: args.unit,
      historyEntryLength: args.historyEntry.length,
      rawInputLength: args.context.rawInput?.length ?? 0,
      source: args.context.source ?? null,
    });
    return [];
  }

  logger.info('effects.transactionNotification.created', {
    type: args.type,
    ...mintUrlFields(args.mintUrl),
    amount: args.amount,
    unit: args.unit,
    historyEntryLength: args.historyEntry.length,
    transactionIdPresent: true,
    rawInputLength: args.context.rawInput?.length ?? 0,
    source: args.context.source ?? null,
  });

  return [
    {
      type: 'onTransactionCreated',
      data: {
        transactionId: parsed.id,
        type: args.type,
        mintUrl: args.mintUrl,
        amount: args.amount,
        unit: args.unit,
        rawInput: args.context.rawInput,
        source: args.context.source,
      },
    },
  ];
}

function buildMintQuoteNotifications(
  result: { historyEntry: string },
  data: StepDataMap['createMintQuote'],
  context: FlowContext,
): MachineEffectNotification[] {
  return buildTransactionCreatedNotifications({
    historyEntry: result.historyEntry,
    type: 'mint',
    mintUrl: data.mintUrl,
    amount: data.amount,
    unit: data.unit,
    context,
  });
}

function buildConfirmMeltResult(
  result: { historyEntry: string },
  data: StepDataMap['navigateToMeltPreview'],
  context: FlowContext,
): ConfirmMeltEffectSuccess {
  const parsed = parseHistoryEntryOnce(result.historyEntry);
  const links: MachineEffectLink[] = parsed?.id
    ? [
        {
          type: 'linkTransaction',
          input: data.meltTarget,
          transactionId: parsed.id,
        },
      ]
    : [];
  const notifications: MachineEffectNotification[] = [
    {
      type: 'onPaymentConfirmed',
      data: {
        previewId: previewIdOf(data),
        variant: 'melt',
        mintUrl: data.mintUrl,
        amount: data.amount,
        unit: data.unit,
        historyEntry: result.historyEntry,
      },
    },
  ];

  if (parsed?.id) {
    notifications.push(
      {
        type: 'onTransactionCreated',
        data: {
          transactionId: parsed.id,
          type: 'melt',
          mintUrl: data.mintUrl,
          amount: data.amount,
          unit: data.unit,
          rawInput: context.rawInput,
          source: context.source,
        },
      },
      {
        type: 'onMeltQuoteCreated',
        data: {
          mintUrl: data.mintUrl,
          operationId: parsed.id,
          amount: data.amount,
          unit: data.unit,
          meltTarget: data.meltTarget,
        },
      },
    );
  }

  logger.info('effects.confirmMelt.result', {
    ...mintUrlFields(data.mintUrl),
    amount: data.amount,
    unit: data.unit,
    meltTargetLength: data.meltTarget.length,
    ...summarizeHistoryEntry(result.historyEntry),
    links: summarizeLinks(links),
    notifications: summarizeNotifications(notifications),
    context: summarizeContext(context),
  });

  return {
    kind: 'completed',
    step: 'navigateToMeltPreview',
    data: {
      ...data,
      phase: { kind: 'settled', historyEntry: result.historyEntry },
    },
    links,
    notifications,
  };
}

function buildConfirmPaymentRequestResult(
  result: PaymentRequestOperationResult,
  data: StepDataMap['navigateToPaymentRequest'],
  context: FlowContext,
): ConfirmPaymentRequestEffectSuccess {
  const parsed = parseHistoryEntryOnce(result.historyEntry);
  // Pay opened the processing indicator as this payment: a payment request
  // for this mint, amount and unit. Whatever closes it is reported the same.
  const payment = {
    previewId: previewIdOf(data),
    variant: 'paymentRequest' as const,
    mintUrl: data.mintUrl,
    amount: data.amount,
    unit: data.unit,
  };
  const links: MachineEffectLink[] = parsed?.id
    ? [
        {
          type: 'linkTransaction',
          input: data.paymentRequest,
          transactionId: parsed.id,
        },
      ]
    : [];
  const notifications: MachineEffectNotification[] = result.handOver
    ? // Nothing was delivered, so there is no success to show: the
      // indicator is closed, and the token screen that follows says the
      // token is the payer's to hand over. Not `onPaymentConfirmed`: the
      // host reads that as a delivery ("Sent"), and records the send as one.
      // Named for what it is first, so the close is not read as a cancel.
      [
        { type: 'onPaymentHandedOver', data: payment },
        { type: 'onPaymentCancelled', data: payment },
      ]
    : [
        {
          type: 'onPaymentConfirmed',
          data: { ...payment, historyEntry: result.historyEntry },
        },
      ];

  if (parsed?.id) {
    notifications.push({
      type: 'onTransactionCreated',
      data: {
        transactionId: parsed.id,
        type: 'send',
        mintUrl: data.mintUrl,
        amount: data.amount,
        unit: data.unit,
        rawInput: context.rawInput,
        source: context.source,
      },
    });
  }

  logger.info('effects.paymentRequest.result', {
    ...mintUrlFields(data.mintUrl),
    amount: data.amount,
    unit: data.unit,
    paymentRequestLength: data.paymentRequest.length,
    ...summarizeHistoryEntry(result.historyEntry),
    links: summarizeLinks(links),
    notifications: summarizeNotifications(notifications),
    context: summarizeContext(context),
  });

  if (result.handOver) {
    return {
      kind: 'handOver',
      step: 'paymentRequestHandOver',
      data: { historyEntry: result.historyEntry },
      links,
      notifications,
    };
  }

  return {
    kind: 'completed',
    step: 'navigateToPaymentRequest',
    data: {
      ...data,
      phase: { kind: 'settled', historyEntry: result.historyEntry },
    },
    links,
    notifications,
  };
}

function buildNfcWriteBackResult(
  result: NfcSendOperationResult,
  data: StepDataMap['navigateToPaymentRequest'],
  context: FlowContext,
): NfcWriteBackEffectSuccess {
  const parsed = parseHistoryEntryOnce(result.historyEntry);
  const links: MachineEffectLink[] =
    parsed?.id && context.rawInput
      ? [
          {
            type: 'linkTransaction',
            input: context.rawInput,
            transactionId: parsed.id,
          },
        ]
      : [];
  const notifications: MachineEffectNotification[] = [
    {
      type: 'onPaymentConfirmed',
      data: {
        previewId: previewIdOf(data),
        variant: 'send',
        mintUrl: data.mintUrl,
        amount: data.amount,
        unit: data.unit,
        historyEntry: result.historyEntry,
      },
    },
  ];

  if (parsed?.id) {
    notifications.push({
      type: 'onTransactionCreated',
      data: {
        transactionId: parsed.id,
        type: 'send',
        mintUrl: data.mintUrl,
        amount: data.amount,
        unit: data.unit,
        rawInput: context.rawInput,
        source: 'nfc',
      },
    });
  }

  logger.info('effects.nfcWriteBack.result', {
    ...mintUrlFields(data.mintUrl),
    amount: data.amount,
    unit: data.unit,
    operationIdPresent: result.operationId.length > 0,
    ...summarizeHistoryEntry(result.historyEntry),
    links: summarizeLinks(links),
    notifications: summarizeNotifications(notifications),
    context: summarizeContext(context),
  });

  return {
    kind: 'completed',
    step: 'sendComplete',
    data: {
      historyEntry: result.historyEntry,
      recipientPubkey: context.recipientPubkey,
      recipientProfile: context.recipientProfile,
    },
    links,
    notifications,
  };
}

function buildNfcWriteBackError(args: {
  cause: unknown;
  rolledBack: boolean;
  stage: 'prepare' | 'write';
  locale: string;
  /** The send that may still hold ecash, for the notice to open. */
  operationId?: string;
  /** The send Coco had created, when one was. */
  failed?: { mintUrl: string; operationId: string };
}): NfcWriteBackEffectError {
  const tokenOutstanding = args.stage === 'write' && !args.rolledBack;
  // The cause is logged below; what the person needs is that the payment
  // may have gone out.
  const { message, authored } = tokenOutstanding
    ? { message: t('NFC_WRITE_OUTCOME_UNKNOWN', args.locale), authored: true }
    : failureText(args.cause, 'NFC write failed');

  logger.warn('effects.nfcWriteBack.error', {
    rolledBack: args.rolledBack,
    stage: args.stage,
    tokenOutstanding,
    error: errField(args.cause),
  });

  return {
    kind: 'failed',
    cause: args.cause,
    rolledBack: args.rolledBack,
    tokenOutstanding,
    data: {
      code: 'NFC_WRITE_FAILED',
      message,
      ...(authored ? { data: { authored: true } } : {}),
    },
    notifications: [
      {
        type: 'onNfcWriteFailed',
        data: {
          message,
          authored,
          rolledBack: args.rolledBack,
          stage: args.stage,
          ...(args.operationId ? { operationId: args.operationId } : {}),
          ...(args.failed ? { failed: args.failed } : {}),
        },
      },
    ],
  };
}

function buildSendCompleteResult(args: {
  path: ConfirmSendEffectPath;
  result: SendOperationResult;
  data: StepDataMap['confirmSend'];
  context: FlowContext;
  contextPatch?: ConfirmSendContextPatch;
  createdOffline: boolean;
  mintWasOffline: boolean;
}): ConfirmSendEffectSuccess {
  const effectiveContext = {
    ...args.context,
    ...args.contextPatch,
  };
  const notifications = buildTransactionCreatedNotifications({
    historyEntry: args.result.historyEntry,
    type: 'send',
    mintUrl: args.data.mintUrl,
    amount: args.data.amount,
    unit: effectiveContext.unit,
    context: effectiveContext,
  });

  logger.info('effects.sendComplete.result', {
    path: args.path,
    ...mintUrlFields(args.data.mintUrl),
    amount: args.data.amount,
    unit: effectiveContext.unit,
    createdOffline: args.createdOffline,
    mintWasOffline: args.mintWasOffline,
    contextPatched: !!args.contextPatch,
    ...summarizeHistoryEntry(args.result.historyEntry),
    notifications: summarizeNotifications(notifications),
    context: summarizeContext(effectiveContext),
  });

  return {
    kind: 'completed',
    path: args.path,
    step: 'sendComplete',
    data: {
      historyEntry: args.result.historyEntry,
      ...(args.createdOffline ? { createdOffline: true } : {}),
      ...(args.mintWasOffline ? { mintWasOffline: true } : {}),
      recipientPubkey: effectiveContext.recipientPubkey,
      recipientProfile: effectiveContext.recipientProfile,
      ...(effectiveContext.p2pkLockPubkey
        ? { p2pkLockPubkey: effectiveContext.p2pkLockPubkey }
        : {}),
      ...(effectiveContext.p2pkLock
        ? { p2pkLock: effectiveContext.p2pkLock }
        : {}),
    },
    ...(args.contextPatch ? { context: args.contextPatch } : {}),
    notifications,
  };
}

function executeSendOperation(
  operation: SendOperation,
  data: StepDataMap['confirmSend'],
  /** The flow's unit: the one the amount and the proofs it was checked against are in. */
  unit: string,
  options?: { p2pkLockPubkey?: string; p2pkLock?: P2pkLockSpec },
  path: ConfirmSendEffectPath = 'online',
): ResultAsync<SendOperationResult, unknown> {
  logger.info('effects.sendOperation.start', {
    path,
    ...mintUrlFields(data.mintUrl),
    amount: data.amount,
    unit,
    hasMemo: !!data.memo,
    p2pkLocked: isLockedSend(options ?? {}),
    hasLocktime: !!options?.p2pkLock?.locktimeSec,
  });

  return ResultAsync.fromThrowable(
    () =>
      // Only what the send has is passed: no `memo` or lock field is present
      // unless the send has one.
      operation({
        mintUrl: data.mintUrl,
        amount: data.amount,
        unit,
        ...(data.memo ? { memo: data.memo } : {}),
        ...(isLockedSend(options ?? {}) ? options : {}),
      }),
    (cause) => {
      logger.warn('effects.sendOperation.threw', {
        path,
        ...mintUrlFields(data.mintUrl),
        amount: data.amount,
        p2pkLocked: isLockedSend(options ?? {}),
        error: errField(cause),
      });
      return cause;
    },
  )();
}

/** What the person is told when Coco will not make the send from stored proofs. */
const OFFLINE_REFUSAL_COPY = {
  no_exact_match: {
    title: 'send.offlineRefused.noExactMatch.title',
    description: 'send.offlineRefused.noExactMatch.description',
  },
  unsupported_option: {
    title: 'send.offlineRefused.unsupportedOption.title',
    description: 'send.offlineRefused.unsupportedOption.description',
  },
} as const satisfies Record<OfflineSendRefusal, unknown>;

function toConfirmSendEffectError(args: {
  cause: unknown;
  locale: string;
  contextPatch?: ConfirmSendContextPatch;
  /** What the local send threw, when it ran. */
  localFailure?: unknown;
  fallbackFailure?: unknown;
}): ConfirmSendEffectError {
  const mintUnreachable = isMintOfflineError(args.cause);
  // Coco's refusal to make the amount from its notes is why the send stopped,
  // where the ordinary send could not ask the mint: "mint unreachable" alone
  // leaves out that the amount is the problem. Where the mint did answer, its
  // reason is told: "once the mint can be reached" would not be true.
  const localOnly = mintUnreachable || args.cause === args.localFailure;
  const refusal = args.localFailure && localOnly
    ? offlineSendRefusal(args.localFailure, true)
    : offlineSendRefusal(args.cause);
  logger.warn('effects.confirmSend.error', {
    mintUnreachable,
    offlineSendRefusal: refusal,
    contextPatched: !!args.contextPatch,
    fallbackFailed: !!args.fallbackFailure,
    error: errField(args.cause),
    fallbackError: args.fallbackFailure
      ? errField(args.fallbackFailure)
      : undefined,
  });
  const copy = refusal ? OFFLINE_REFUSAL_COPY[refusal] : null;
  const failure = copy
    ? {
        message: getPaymentCopy(copy.description, undefined, {
          locale: args.locale,
        }),
        authored: true,
      }
    : mintUnreachable
      ? { message: t('MINT_UNREACHABLE', args.locale), authored: true }
      : failureText(args.cause, t('SEND_FAILED', args.locale));
  const failed = failedOperationOf(args.cause);
  return {
    kind: 'failed',
    cause: args.cause,
    data: {
      code: 'SEND_FAILED',
      message: failure.message,
      ...(mintUnreachable || failure.authored || failed
        ? {
            data: {
              ...(mintUnreachable ? { mintUnreachable: true } : {}),
              ...(failure.authored ? { authored: true } : {}),
              ...(args.cause instanceof SendHeldError
                ? {
                    heldOperationId: args.cause.operationId,
                    title: args.cause.title,
                  }
                : {}),
              ...(copy && refusal
                ? {
                    offlineSendRefusal: refusal,
                    title: getPaymentCopy(copy.title, undefined, {
                      locale: args.locale,
                    }),
                  }
                : {}),
              // The send Coco had prepared: its rollback is told under it.
              ...(failed
                ? { mintUrl: failed.mintUrl, operationId: failed.operationId }
                : {}),
            },
          }
        : {}),
    },
    ...(args.contextPatch ? { context: args.contextPatch } : {}),
    ...(args.fallbackFailure ? { fallbackFailure: args.fallbackFailure } : {}),
  };
}

function buildMintUnreachableContextPatch(args: {
  cause: unknown;
  context: FlowContext;
  forceLocalSend: boolean;
  shouldCreateLocalTokenFirst: boolean;
}): ConfirmSendContextPatch | undefined {
  const mintUnreachableConfirmed =
    isMintOfflineError(args.cause) &&
    !args.forceLocalSend &&
    !args.shouldCreateLocalTokenFirst;

  if (!mintUnreachableConfirmed || args.context.mintUnreachableConfirmed) {
    logger.debug('effects.mintUnreachablePatch.skipped', {
      mintUnreachableConfirmed,
      alreadyConfirmed: args.context.mintUnreachableConfirmed === true,
      forceLocalSend: args.forceLocalSend,
      shouldCreateLocalTokenFirst: args.shouldCreateLocalTokenFirst,
    });
    return undefined;
  }

  logger.info('effects.mintUnreachablePatch.created', {
    forceLocalSend: args.forceLocalSend,
    shouldCreateLocalTokenFirst: args.shouldCreateLocalTokenFirst,
  });
  return { mintUnreachableConfirmed: true };
}

function handleConfirmSendFailure(args: {
  cause: unknown;
  config: RunConfirmSendEffectConfig;
  locale: string;
  forceLocalSend: boolean;
  shouldCreateLocalTokenFirst: boolean;
  /**
   * Coco already refused to make this amount from stored proofs, and the
   * ordinary send was tried in its place: neither is tried again.
   */
  localRefused?: boolean;
  /** What the local send threw. Kept through the online fallback: if that fails too, the refusal is still what the person is told. */
  localFailure?: unknown;
  /** The same error, when the local send ran as the fallback for an unreachable mint. */
  fallbackFailure?: unknown;
}): ResultAsync<ConfirmSendEffectSuccess, ConfirmSendEffectError> {
  const { config } = args;
  const localRefusal = args.localFailure
    ? offlineSendRefusal(args.localFailure, true)
    : null;
  logger.warn('effects.confirmSend.failure', {
    ...mintUrlFields(config.data.mintUrl),
    amount: config.data.amount,
    forceLocalSend: args.forceLocalSend,
    shouldCreateLocalTokenFirst: args.shouldCreateLocalTokenFirst,
    proofCount: config.proofAmounts.length,
    p2pkLocked: isLockedSend(config.context),
    mintUnreachable: isMintOfflineError(args.cause),
    error: errField(args.cause),
  });

  if (config.isStale('executeSend.catch')) {
    logger.info('effects.confirmSend.stale', { op: 'executeSend.catch' });
    return okAsync({ kind: 'stale' } as const);
  }
  // The refused send is still prepared and holds its notes: nothing else is
  // tried over it, and the person is told where to release them.
  if (args.cause instanceof SendHeldError) {
    return errAsync(
      toConfirmSendEffectError({ cause: args.cause, locale: args.locale }),
    );
  }

  const contextPatch = buildMintUnreachableContextPatch({
    cause: args.cause,
    context: config.context,
    forceLocalSend: args.forceLocalSend,
    shouldCreateLocalTokenFirst: args.shouldCreateLocalTokenFirst,
  });
  const effectiveContext = { ...config.context, ...contextPatch };

  // A locked send has no offline fallback and no local-proof rerouting —
  // both would produce a bearer token. Surface the original failure.
  if (isLockedSend(config.context)) {
    logger.warn('effects.confirmSend.failure.p2pkLockedNoFallback', {
      ...mintUrlFields(config.data.mintUrl),
      amount: config.data.amount,
      mintUnreachable: isMintOfflineError(args.cause),
      contextPatched: !!contextPatch,
    });
    return errAsync(
      toConfirmSendEffectError({
        cause: args.cause,
        locale: args.locale,
        contextPatch,
      }),
    );
  }

  // The screen called the amount exact, and Coco, which holds the proofs,
  // did not: the screen's copy of them was out of date. Nothing was reserved,
  // so with a mint to ask the ordinary send makes the amount, by swap if it
  // has to. With none, the refusal is what the person is told.
  const appOffline = config.getOffline() || config.context.offline === true;
  if (
    !args.localRefused &&
    args.shouldCreateLocalTokenFirst &&
    localRefusal === 'no_exact_match' &&
    !appOffline &&
    config.context.mintUnreachableConfirmed !== true
  ) {
    logger.info('effects.confirmSend.localRefused.onlineFallback', {
      ...mintUrlFields(config.data.mintUrl),
      amount: config.data.amount,
      unit: config.context.unit,
    });
    return executeSendOperation(
      config.operations.executeSend,
      config.data,
      config.context.unit,
      undefined,
      'online',
    )
      .andThen((result) => {
        if (config.isStale('executeSend.afterLocalRefusal')) {
          logger.info('effects.confirmSend.stale', {
            op: 'executeSend.afterLocalRefusal',
            path: 'online',
          });
          return okAsync({ kind: 'stale' } as const);
        }
        return okAsync(
          buildSendCompleteResult({
            path: 'online',
            result,
            data: config.data,
            context: config.context,
            createdOffline: false,
            mintWasOffline: false,
          }),
        );
      })
      .orElse((cause) =>
        handleConfirmSendFailure({
          ...args,
          cause,
          shouldCreateLocalTokenFirst: false,
          localRefused: true,
        }),
      );
  }

  if (
    !args.localRefused &&
    !args.shouldCreateLocalTokenFirst &&
    isMintOfflineError(args.cause) &&
    config.operations.executeOfflineSend &&
    config.proofAmounts.length > 0
  ) {
    const built = buildProofSuggestions(
      config.proofAmounts,
      config.data.amount,
    );
    logger.info('effects.confirmSend.offlineFallback.considered', {
      ...mintUrlFields(config.data.mintUrl),
      amount: config.data.amount,
      proofCount: config.proofAmounts.length,
      exactMatch: built.exactMatch,
      hasSuggestion: built.hasSuggestion,
    });

    if (built.exactMatch) {
      return executeSendOperation(
        config.operations.executeOfflineSend,
        config.data,
        config.context.unit,
        undefined,
        'offlineFallback',
      )
        .andThen((result) => {
          if (config.isStale('executeOfflineSend')) {
            logger.info('effects.confirmSend.stale', {
              op: 'executeOfflineSend',
              path: 'offlineFallback',
            });
            return okAsync({ kind: 'stale' } as const);
          }

          return okAsync(
            buildSendCompleteResult({
              path: 'offlineFallback',
              result,
              data: config.data,
              context: config.context,
              contextPatch,
              createdOffline: true,
              mintWasOffline:
                effectiveContext.mintUnreachableConfirmed === true,
            }),
          );
        })
        .orElse((fallbackFailure) => {
          if (config.isStale('executeOfflineSend.catch')) {
            logger.info('effects.confirmSend.stale', {
              op: 'executeOfflineSend.catch',
              path: 'offlineFallback',
            });
            return okAsync({ kind: 'stale' } as const);
          }

          // Refused: the tail below reads the notes again and says so, or
          // that this send could not be cancelled and still holds them.
          return handleConfirmSendFailure({
            ...args,
            cause: fallbackFailure instanceof SendHeldError ? fallbackFailure : args.cause,
            localRefused: true,
            localFailure: fallbackFailure,
            fallbackFailure,
          });
        });
    }
  }

  return notesAfterRefusal(config, localRefusal).andThen((notes) => {
    if (notes === 'stale') return okAsync({ kind: 'stale' } as const);
    if (notes.length > 0) {
      const built = buildProofSuggestions(notes, config.data.amount);
      if (!built.exactMatch && built.hasSuggestion) {
        logger.info('effects.confirmSend.chooseProofs', {
          ...mintUrlFields(config.data.mintUrl),
          amount: config.data.amount,
          unit: effectiveContext.unit,
          proofCount: notes.length,
          contextPatched: !!contextPatch,
          localRefusal,
        });
        return okAsync({
          kind: 'chooseProofs' as const,
          step: 'chooseProofs' as const,
          data: buildChooseProofsData({
            mintUrl: config.data.mintUrl,
            amount: config.data.amount,
            unit: effectiveContext.unit,
            proofAmounts: notes,
            suggestions: built.suggestions,
            ctx: effectiveContext,
          }),
          ...(contextPatch ? { context: contextPatch } : {}),
        });
      }
    }

    return errAsync(
      toConfirmSendEffectError({
        cause: args.cause,
        locale: args.locale,
        contextPatch,
        localFailure: args.localFailure,
        fallbackFailure: args.fallbackFailure,
      }),
    );
  });
}

/**
 * The notes to build suggestions from once a send has failed: read again from
 * the wallet's store after Coco refused the local send, since the screen's
 * were then out of date; the screen's where there is no such read or it fails.
 */
function notesAfterRefusal(
  config: RunConfirmSendEffectConfig,
  localRefusal: OfflineSendRefusal | null,
): ResultAsync<number[] | 'stale', never> {
  const read = config.operations.readHeldNotes;
  if (localRefusal !== 'no_exact_match' || !read) {
    return okAsync(config.proofAmounts);
  }
  return ResultAsync.fromPromise(
    read({ mintUrl: config.data.mintUrl, unit: config.context.unit }),
    (cause) => cause,
  )
    .map((notes): number[] | 'stale' =>
      config.isStale('readHeldNotes') ? 'stale' : notes,
    )
    .orElse((cause) => {
      logger.error('effects.confirmSend.readHeldNotes.failed', {
        ...mintUrlFields(config.data.mintUrl),
        unit: config.context.unit,
        error: errField(cause),
      });
      return okAsync<number[] | 'stale', never>(config.proofAmounts);
    });
}

export function runMintQuoteEffect({
  data,
  operations,
  context,
  getOffline,
  getLocale,
  isStale,
}: RunMintQuoteEffectConfig): ResultAsync<
  MintQuoteEffectSuccess,
  MintQuoteEffectError
> {
  const locale = getLocale();

  logger.info('effects.mintQuote.start', {
    ...mintUrlFields(data.mintUrl),
    amount: data.amount,
    unit: data.unit,
    method: data.method ?? 'bolt11',
    offline: getOffline(),
    context: summarizeContext(context),
  });

  if (getOffline()) {
    logger.warn('effects.mintQuote.blocked', {
      reason: 'offline',
      ...mintUrlFields(data.mintUrl),
      amount: data.amount,
      unit: data.unit,
    });
    return errAsync(
      toMintQuoteEffectError(
        createOfflineError(locale, 'effects.mintQuote.offlineBlocked'),
        data,
        locale,
      ),
    );
  }

  return ResultAsync.fromThrowable(
    () =>
      operations.executeMintQuote({
        mintUrl: data.mintUrl,
        amount: data.amount,
        unit: data.unit,
        method: data.method,
      }),
    (cause) => toMintQuoteEffectError(cause, data, locale),
  )()
    .andThen((result) => {
      if (isStale('executeMintQuote')) {
        logger.info('effects.mintQuote.stale', { op: 'executeMintQuote' });
        return okAsync({ kind: 'stale' } as const);
      }
      logger.info('effects.mintQuote.completed', {
        ...mintUrlFields(data.mintUrl),
        amount: data.amount,
        unit: data.unit,
        method: data.method ?? 'bolt11',
        ...summarizeHistoryEntry(result.historyEntry),
      });
      return okAsync({
        kind: 'completed' as const,
        step: 'mintQuoteCreated' as const,
        data: { historyEntry: result.historyEntry, unit: data.unit },
        notifications: buildMintQuoteNotifications(result, data, context),
      });
    })
    .orElse((failure) => {
      if (isStale('executeMintQuote.catch')) {
        logger.info('effects.mintQuote.stale', {
          op: 'executeMintQuote.catch',
        });
        return okAsync({ kind: 'stale' } as const);
      }
      logger.warn('effects.mintQuote.failed', {
        ...mintUrlFields(data.mintUrl),
        amount: data.amount,
        unit: data.unit,
        method: data.method ?? 'bolt11',
        error: errField(failure.cause),
      });
      return errAsync(failure);
    });
}

/**
 * Auto-execution for receive "as Ecash": create a single-use NUT-18 request
 * via the durable coco operation and re-target to `paymentRequestReceived`
 * with the encoded payload. Mirrors `runMintQuoteEffect` — the app's step
 * handler navigates off the resulting step, so delivery never depends on a
 * side-channel navigation callback.
 */
export function runPaymentRequestReceiveEffect({
  data,
  operations,
  isStale,
}: RunPaymentRequestReceiveEffectConfig): ResultAsync<
  PaymentRequestReceiveEffectSuccess,
  PaymentRequestReceiveEffectError
> {
  logger.info('effects.paymentRequestReceive.start', {
    amount: data.amount,
    unit: data.unit,
  });

  const create = operations.createPaymentRequestReceive;
  if (!create) {
    logger.warn('effects.paymentRequestReceive.unsupported');
    return errAsync({
      kind: 'failed',
      cause: new Error('createPaymentRequestReceive operation is unavailable'),
      data: {
        code: 'PAYMENT_REQUEST_FAILED',
        message: 'Receiving as ecash is not available.',
      },
    });
  }

  return ResultAsync.fromThrowable(
    () => create({ amount: data.amount, unit: data.unit }),
    (cause): PaymentRequestReceiveEffectError => {
      logger.warn('effects.paymentRequestReceive.threw', {
        amount: data.amount,
        unit: data.unit,
        error: errField(cause),
      });
      return {
        kind: 'failed',
        cause,
        data: {
          code: 'PAYMENT_REQUEST_FAILED',
          message:
            cause instanceof Error
              ? cause.message
              : 'Could not create the ecash request.',
        },
      };
    },
  )()
    .andThen((created) => {
      if (isStale('createPaymentRequestReceive')) {
        logger.info('effects.paymentRequestReceive.stale');
        return okAsync({ kind: 'stale' } as const);
      }
      logger.info('effects.paymentRequestReceive.completed', {
        operationId: created.operationId,
        amount: created.amount,
        unit: created.unit,
        encodedLength: created.encodedRequest.length,
      });
      return okAsync({
        kind: 'completed' as const,
        step: 'paymentRequestReceived' as const,
        data: { entry: JSON.stringify(created), unit: created.unit },
      });
    })
    .orElse((failure) => {
      if (isStale('createPaymentRequestReceive.catch')) {
        logger.info('effects.paymentRequestReceive.stale', {
          op: 'createPaymentRequestReceive.catch',
        });
        return okAsync({ kind: 'stale' } as const);
      }
      return errAsync(failure);
    });
}

export function runConfirmMeltEffect({
  data,
  operation,
  onPrepared,
  context,
  isStale,
}: RunConfirmMeltEffectConfig): ResultAsync<
  ConfirmMeltEffectSuccess,
  ConfirmMeltEffectError
> {
  logger.info('effects.confirmMelt.start', {
    ...mintUrlFields(data.mintUrl),
    amount: data.amount,
    unit: data.unit,
    meltTargetLength: data.meltTarget.length,
    hasPrecreatedQuote: !!data.meltQuote,
    context: summarizeContext(context),
  });

  return ResultAsync.fromThrowable(
    // No `quoteId` field when no pre-created quote exists.
    () =>
      operation({
        mintUrl: data.mintUrl,
        meltTarget: data.meltTarget,
        amount: data.amount,
        unit: data.unit,
        ...(data.meltQuote ? { quoteId: data.meltQuote.quoteId } : {}),
        ...(onPrepared ? { onPrepared } : {}),
      }),
    (cause): ConfirmMeltEffectError => {
      logger.warn('effects.confirmMelt.threw', {
        ...mintUrlFields(data.mintUrl),
        amount: data.amount,
        unit: data.unit,
        error: errField(cause),
      });
      return {
        kind: 'failed',
        cause,
      };
    },
  )()
    .andThen((result) => {
      if (isStale('executeMelt')) {
        logger.info('effects.confirmMelt.stale', { op: 'executeMelt' });
        return okAsync({ kind: 'stale' } as const);
      }
      return okAsync(buildConfirmMeltResult(result, data, context));
    })
    .orElse((failure) => {
      if (isStale('executeMelt.catch')) {
        logger.info('effects.confirmMelt.stale', { op: 'executeMelt.catch' });
        return okAsync({ kind: 'stale' } as const);
      }
      logger.warn('effects.confirmMelt.failed', {
        ...mintUrlFields(data.mintUrl),
        amount: data.amount,
        unit: data.unit,
        error: errField(failure.cause),
      });
      return errAsync(failure);
    });
}

/**
 * Create the melt quote for the preview screen (BTC-05 quote-first). The
 * quote's `fee_reserve` and mint-quoted amount are what the confirm screen
 * displays; `confirmMelt` later executes against the same quote. Best-effort
 * by contract of the caller: a failure must NOT block navigation — the
 * preview opens without a quote and Pay creates one as it executes.
 */
export function runMeltQuotePreviewEffect({
  data,
  operation,
  isStale,
}: RunMeltQuotePreviewEffectConfig): ResultAsync<
  MeltQuotePreviewEffectSuccess,
  MeltQuotePreviewEffectError
> {
  logger.info('effects.meltQuotePreview.start', {
    ...mintUrlFields(data.mintUrl),
    amount: data.amount,
    unit: data.unit,
    meltTargetLength: data.meltTarget.length,
  });

  return ResultAsync.fromThrowable(
    () =>
      operation({
        mintUrl: data.mintUrl,
        meltTarget: data.meltTarget,
        amount: data.amount,
        unit: data.unit,
      }),
    (cause): MeltQuotePreviewEffectError => {
      logger.warn('effects.meltQuotePreview.threw', {
        ...mintUrlFields(data.mintUrl),
        amount: data.amount,
        unit: data.unit,
        error: errField(cause),
      });
      return { kind: 'failed', cause };
    },
  )()
    .andThen((quote) => {
      if (isStale('quoteMelt')) {
        logger.info('effects.meltQuotePreview.stale', { op: 'quoteMelt' });
        return okAsync({ kind: 'stale' } as const);
      }
      logger.info('effects.meltQuotePreview.completed', {
        ...mintUrlFields(data.mintUrl),
        quoteId: quote.quoteId,
        quoteAmount: quote.quoteAmount,
        feeReserve: quote.feeReserve,
        unit: quote.unit,
        method: quote.method,
      });
      return okAsync({ kind: 'completed' as const, quote });
    })
    .orElse((failure) => {
      if (isStale('quoteMelt.catch')) {
        logger.info('effects.meltQuotePreview.stale', { op: 'quoteMelt.catch' });
        return okAsync({ kind: 'stale' } as const);
      }
      logger.warn('effects.meltQuotePreview.failed', {
        ...mintUrlFields(data.mintUrl),
        error: errField(failure.cause),
      });
      return errAsync(failure);
    });
}

export function runConfirmPaymentRequestEffect({
  data,
  operation,
  context,
  isStale,
}: RunConfirmPaymentRequestEffectConfig): ResultAsync<
  ConfirmPaymentRequestEffectSuccess,
  ConfirmPaymentRequestEffectError
> {
  logger.info('effects.paymentRequest.start', {
    ...mintUrlFields(data.mintUrl),
    amount: data.amount,
    unit: data.unit,
    paymentRequestLength: data.paymentRequest.length,
    context: summarizeContext(context),
  });

  return ResultAsync.fromThrowable(
    () =>
      operation({
        mintUrl: data.mintUrl,
        paymentRequest: data.paymentRequest,
        amount: data.amount,
        unit: data.unit,
      }),
    (cause): ConfirmPaymentRequestEffectError => {
      logger.warn('effects.paymentRequest.threw', {
        ...mintUrlFields(data.mintUrl),
        amount: data.amount,
        unit: data.unit,
        error: errField(cause),
      });
      return {
        kind: 'failed',
        cause,
      };
    },
  )()
    .andThen((result) => {
      if (isStale('executePaymentRequest')) {
        logger.info('effects.paymentRequest.stale', {
          op: 'executePaymentRequest',
        });
        return okAsync({ kind: 'stale' } as const);
      }

      if (result.rolledBack) {
        logger.warn('effects.paymentRequest.rolledBack', {
          ...mintUrlFields(data.mintUrl),
          amount: data.amount,
          unit: data.unit,
          hasErrorMessage: !!result.errorMessage,
          ...summarizeHistoryEntry(result.historyEntry),
        });
        // The send was created and taken back: its failure names it.
        const cause = new Error(result.errorMessage ?? 'Delivery failed');
        const operationId = parseHistoryEntryOnce(result.historyEntry)?.operationId;
        if (typeof operationId === 'string') {
          tagFailedOperation(cause, { mintUrl: data.mintUrl, operationId });
        }
        return okAsync({
          kind: 'rolledBack' as const,
          cause,
          ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
        });
      }

      return okAsync(buildConfirmPaymentRequestResult(result, data, context));
    })
    .orElse((failure) => {
      if (isStale('executePaymentRequest.catch')) {
        logger.info('effects.paymentRequest.stale', {
          op: 'executePaymentRequest.catch',
        });
        return okAsync({ kind: 'stale' } as const);
      }
      logger.warn('effects.paymentRequest.failed', {
        ...mintUrlFields(data.mintUrl),
        amount: data.amount,
        unit: data.unit,
        error: errField(failure.cause),
      });
      return errAsync(failure);
    });
}

export function runMintReviewInfoEffect({
  step,
  data,
  operation,
  getLocale,
  isStale,
}: RunMintReviewInfoEffectConfig): ResultAsync<
  MintReviewInfoEffectSuccess,
  MintReviewInfoEffectError
> {
  const locale = getLocale();
  const mintUrl =
    step === 'reviewMint'
      ? (data as StepDataMap['reviewMint']).mintUrl
      : (data as StepDataMap['openMint']).url;

  logger.info('effects.mintReviewInfo.start', {
    step,
    ...mintUrlFields(mintUrl),
    hasReviewToken: step === 'reviewMint',
  });

  return ResultAsync.fromThrowable(
    () => operation(mintUrl),
    (cause) => toMintReviewInfoEffectError(cause, locale),
  )()
    .andThen((info) => {
      if (isStale('buildMintReviewInfo')) {
        logger.info('effects.mintReviewInfo.stale', {
          op: 'buildMintReviewInfo',
          step,
          ...mintUrlFields(mintUrl),
        });
        return okAsync({ kind: 'stale' } as const);
      }

      logger.info('effects.mintReviewInfo.completed', {
        step,
        ...mintUrlFields(mintUrl),
        hasMintInfo: !!info,
      });

      if (step === 'reviewMint') {
        return okAsync({
          kind: 'completed' as const,
          step: 'reviewMint' as const,
          data: {
            ...(data as StepDataMap['reviewMint']),
            mintInfo: info,
          },
        });
      }

      return okAsync({
        kind: 'completed' as const,
        step: 'openMint' as const,
        data: {
          ...(data as StepDataMap['openMint']),
          mintInfo: info,
        },
      });
    })
    .orElse((failure) => {
      if (isStale('buildMintReviewInfo.catch')) {
        logger.info('effects.mintReviewInfo.stale', {
          op: 'buildMintReviewInfo.catch',
          step,
          ...mintUrlFields(mintUrl),
        });
        return okAsync({ kind: 'stale' } as const);
      }
      logger.warn('effects.mintReviewInfo.failed', {
        step,
        ...mintUrlFields(mintUrl),
        error: errField(failure.cause),
      });
      return errAsync(failure);
    });
}

export function runMintListEnrichmentEffect({
  data,
  operation,
  isStale,
}: RunMintListEnrichmentEffectConfig): ResultAsync<
  MintListEnrichmentEffectSuccess,
  MintListEnrichmentEffectError
> {
  logger.info('effects.mintListEnrichment.start', {
    candidateCount: data.candidates.length,
    supportedMintCount: data.supportedMintUrls?.length ?? 0,
    amount: data.amount ?? null,
    unit: data.unit,
    destination: data.destination ?? null,
    scope: data.scope ?? 'selected',
    mintListItemsStatus: data.mintListItemsStatus ?? null,
  });

  return ResultAsync.fromThrowable(
    async () => {
      const items = await operation(data);
      if (isStale('buildMintListItems')) {
        logger.info('effects.mintListEnrichment.stale', {
          op: 'buildMintListItems',
          itemCount: items.length,
        });
        return { kind: 'stale' } as const;
      }
      logger.info('effects.mintListEnrichment.completed', {
        itemCount: items.length,
        candidateCount: data.candidates.length,
      });
      return { kind: 'completed' as const, items };
    },
    (cause): MintListEnrichmentEffectError => {
      logger.warn('effects.mintListEnrichment.threw', {
        candidateCount: data.candidates.length,
        error: errField(cause),
      });
      return {
        kind: 'failed',
        cause,
      };
    },
  )().orElse((failure) => {
    if (isStale('buildMintListItems.catch')) {
      logger.info('effects.mintListEnrichment.stale', {
        op: 'buildMintListItems.catch',
      });
      return okAsync({ kind: 'stale' } as const);
    }
    logger.warn('effects.mintListEnrichment.failed', {
      candidateCount: data.candidates.length,
      error: errField(failure.cause),
    });
    return errAsync(failure);
  });
}

export function runNfcWriteBackEffect({
  data,
  executeNfcSend,
  rollbackSend,
  nfcAdapter,
  context,
  onProgress,
  isStale,
  locale = 'en',
}: RunNfcWriteBackEffectConfig): ResultAsync<
  NfcWriteBackEffectSuccess,
  NfcWriteBackEffectError
> {
  logger.info('effects.nfcWriteBack.start', {
    ...mintUrlFields(data.mintUrl),
    amount: data.amount,
    unit: data.unit,
    paymentRequestLength: data.paymentRequest.length,
    hasRollback: !!rollbackSend,
    context: summarizeContext(context),
  });

  // The write-back holds the tag session from here and lets it go on every
  // way out, a stale one included: no one else releases it. A release that
  // fails is logged; the session is gone either way.
  const releaseSession = async (failurePath: boolean): Promise<void> => {
    try {
      await nfcAdapter.releaseSession();
      logger.info('effects.nfcWriteBack.release.completed', { failurePath });
    } catch (releaseErr) {
      logger.warn('effects.nfcWriteBack.release.failed', {
        failurePath,
        error: errField(releaseErr),
      });
    }
  };

  // Takes back a token that never reached the tag. Best-effort: a failure is
  // logged, and whether it worked is what the caller can report. A take-back
  // that could not tell what happened leaves the token outstanding.
  const rollBack = async (
    operationId: string,
    stale: boolean,
  ): Promise<boolean> => {
    if (!rollbackSend) return false;
    try {
      const take = () => rollbackSend(operationId);
      // An overtaken tap's token taken back is the wallet's own step, and the
      // person has moved on: not a failed payment to tell them about.
      const result = stale
        ? await withRollbackIntent(operationId, 'internal', take)
        : await take();
      logger.info('effects.nfcWriteBack.rollback.completed', {
        stale,
        operationIdPresent: operationId.length > 0,
        result: result.kind,
        ...(result.kind === 'unknown' ? { reason: result.reason } : {}),
      });
      return result.kind !== 'unknown';
    } catch (rollbackErr) {
      logger.warn('effects.nfcWriteBack.rollback.failed', {
        stale,
        operationIdPresent: operationId.length > 0,
        error: errField(rollbackErr),
      });
      return false;
    }
  };

  // How an overtaken tap ends. Nothing else on screen is about this tap now,
  // so what it left behind is said aloud. `held`: ecash it set aside is still
  // held, and the send is in history under Pending with its Cancel.
  // `unknown`: a write that began and failed may have reached the terminal.
  const staleEnd = (left: 'nothing' | 'held' | 'unknown', operationId?: string) => {
    if (left === 'nothing') return { kind: 'stale', delivered: false } as const;
    logger.warn(`effects.nfcWriteBack.stale.${left}`);
    return {
      kind: 'stale',
      delivered: false,
      notifications: [
        {
          type: 'onNfcWriteFailed',
          data: {
            ...(left === 'held'
              ? { message: RESERVATION_HELD, stage: 'prepare' as const }
              : { message: t('NFC_WRITE_OUTCOME_UNKNOWN', locale), stage: 'write' as const }),
            authored: true,
            rolledBack: false,
            // The send is in history: the notice can open it.
            ...(operationId ? { operationId } : {}),
          },
        },
      ] satisfies MachineEffectNotification[],
    } as const;
  };

  return ResultAsync.fromPromise(
    (async () => {
      let nfcSendResult: NfcSendOperationResult | null = null;
      // From here the terminal may hold the token, whatever the write reports.
      let writeStarted = false;

      try {
        logger.info('effects.nfcWriteBack.progress', { phase: 'creating' });
        onProgress?.({ phase: 'creating' });
        nfcSendResult = await executeNfcSend({
          mintUrl: data.mintUrl,
          amount: data.amount,
          unit: data.unit,
          // The send is told which request it answers, so it refuses one it
          // cannot honour (a lock, supported methods the mint does not meet),
          // and it reserves nothing once this tap is no longer the machine's.
          paymentRequest: data.paymentRequest,
          isCurrent: () => !isStale('executeNfcSend.beforeReserve'),
        });
        logger.info('effects.nfcWriteBack.tokenCreated', {
          operationIdPresent: nfcSendResult.operationId.length > 0,
          ...summarizeHistoryEntry(nfcSendResult.historyEntry),
        });
        // Overtaken with a token that is not on the tag: take it back, as a
        // failed write does, and leave the machine to whoever overtook it.
        if (isStale('executeNfcSend')) {
          logger.info('effects.nfcWriteBack.stale', { op: 'executeNfcSend' });
          const released = await rollBack(nfcSendResult.operationId, true);
          await releaseSession(false);
          return released ? staleEnd('nothing') : staleEnd('held', nfcSendResult.operationId);
        }

        logger.info('effects.nfcWriteBack.progress', { phase: 'writing' });
        onProgress?.({ phase: 'writing' });
        // Re-check staleness after the synchronous progress callback: a host
        // listener may have reset the flow before native write I/O begins.
        if (isStale('nfc.beforeWrite')) {
          logger.info('effects.nfcWriteBack.stale', { op: 'nfc.beforeWrite' });
          const released = await rollBack(nfcSendResult.operationId, true);
          await releaseSession(false);
          return released ? staleEnd('nothing') : staleEnd('held', nfcSendResult.operationId);
        }
        // Check session ownership BEFORE marking writeStarted = true so a
        // refused pre-write never prevents rollback.
        if (nfcAdapter.ownsSession && !nfcAdapter.ownsSession()) {
          throw new Error('NFC tag session was replaced by a newer read');
        }
        writeStarted = true;
        await nfcAdapter.writeToken(nfcSendResult.token);
      } catch (cause) {
        if (isStale('executeNfcSend.catch')) {
          logger.info('effects.nfcWriteBack.stale', {
            op: 'executeNfcSend.catch',
            writeStarted,
          });
          // A write that began and then failed may still have reached the
          // terminal (its last acknowledgement can be lost): the outcome is
          // unknown, and taking the token back could undo a payment made.
          // The reset that overtook the tap already left nothing that could
          // rebuild it, so the person is told to look before paying again.
          if (writeStarted) {
            await releaseSession(true);
            return staleEnd('unknown', nfcSendResult?.operationId);
          }
          // Otherwise a token that never reached the tag is taken back; with
          // no token, the send says whether it left a reservation it could
          // not cancel (it stopped itself, or it failed and its rescue did).
          const held = nfcSendResult
            ? (await rollBack(nfcSendResult.operationId, true))
              ? undefined
              : nfcSendResult.operationId
            : heldOperationIdOf(cause);
          await releaseSession(true);
          return held ? staleEnd('held', held) : staleEnd('nothing');
        }

        logger.warn('effects.nfcWriteBack.failed', {
          hasPreparedSend: !!nfcSendResult,
          hasRollback: !!rollbackSend,
          error: errField(cause),
        });

        // Rollback is best-effort; the caller still needs the write failure.
        const rolledBack = nfcSendResult
          ? await rollBack(nfcSendResult.operationId, false)
          : false;

        await releaseSession(true);

        // The send that may still hold ecash: a token not taken back, or a
        // reservation the failed send could not cancel.
        const left = rolledBack
          ? undefined
          : (nfcSendResult?.operationId ?? heldOperationIdOf(cause));
        // Overtaken during the cleanup: the failure is no longer this
        // machine's to show as a step, but what was left still is the payer's
        // to know, once, with the send it is about.
        if (isStale('executeNfcSend.cleanup')) {
          logger.info('effects.nfcWriteBack.stale', { op: 'executeNfcSend.cleanup' });
          return left
            ? staleEnd(writeStarted ? 'unknown' : 'held', left)
            : staleEnd('nothing');
        }

        const failed = nfcSendResult
          ? { mintUrl: data.mintUrl, operationId: nfcSendResult.operationId }
          : failedOperationOf(cause);
        throw buildNfcWriteBackError({
          cause,
          rolledBack,
          stage: nfcSendResult ? 'write' : 'prepare',
          locale,
          operationId: left,
          ...(failed ? { failed } : {}),
        });
      }

      // The tag holds the token and the receiver may already have redeemed
      // it: the payment is delivered, also when a reset overtook the write. A
      // session that will not close undoes nothing; taking the ecash back now
      // could fail and leave the payment unrecorded, for Pay to send again.
      await releaseSession(false);
      if (isStale('nfc.writeToken')) {
        logger.info('effects.nfcWriteBack.stale', { op: 'nfc.writeToken' });
        return { kind: 'stale', delivered: true } as const;
      }

      return buildNfcWriteBackResult(nfcSendResult, data, context);
    })(),
    (cause) => cause as NfcWriteBackEffectError,
  );
}

export function runRecipientPubkeyEffect({
  target,
  operation,
  isStale,
}: RunRecipientPubkeyEffectConfig): ResultAsync<
  RecipientPubkeyEffectSuccess,
  RecipientPubkeyEffectError
> {
  logger.info('effects.recipientPubkey.start', {
    targetLength: target.length,
  });

  return ResultAsync.fromThrowable(
    async () => {
      const pubkey = await operation(target);
      if (isStale('resolveRecipientPubkey')) {
        logger.info('effects.recipientPubkey.stale', {
          op: 'resolveRecipientPubkey',
          targetLength: target.length,
        });
        return { kind: 'stale' as const, target };
      }
      if (!pubkey) {
        logger.info('effects.recipientPubkey.empty', {
          targetLength: target.length,
        });
        return { kind: 'empty' as const, target };
      }
      logger.info('effects.recipientPubkey.resolved', {
        targetLength: target.length,
        pubkeyLength: pubkey.length,
      });
      return { kind: 'resolved' as const, target, pubkey };
    },
    (cause): RecipientPubkeyEffectError => {
      logger.warn('effects.recipientPubkey.threw', {
        targetLength: target.length,
        error: errField(cause),
      });
      return {
        kind: 'failed',
        target,
        cause,
      };
    },
  )().orElse((failure) => {
    if (isStale('resolveRecipientPubkey.catch')) {
      logger.info('effects.recipientPubkey.stale', {
        op: 'resolveRecipientPubkey.catch',
        targetLength: target.length,
      });
      return okAsync({ kind: 'stale' as const, target });
    }
    logger.warn('effects.recipientPubkey.failed', {
      targetLength: target.length,
      error: errField(failure.cause),
    });
    return errAsync(failure);
  });
}

export function runRecipientProfileEffect({
  pubkey,
  operation,
  isStale,
}: RunRecipientProfileEffectConfig): ResultAsync<
  RecipientProfileEffectSuccess,
  RecipientProfileEffectError
> {
  logger.info('effects.recipientProfile.start', {
    pubkeyLength: pubkey.length,
  });

  return ResultAsync.fromThrowable(
    async () => {
      const profile = await operation(pubkey);
      if (isStale('resolveRecipientProfile')) {
        logger.info('effects.recipientProfile.stale', {
          op: 'resolveRecipientProfile',
          pubkeyLength: pubkey.length,
        });
        return { kind: 'stale' as const, pubkey };
      }
      if (!profile) {
        logger.info('effects.recipientProfile.empty', {
          pubkeyLength: pubkey.length,
        });
        return { kind: 'empty' as const, pubkey };
      }
      logger.info('effects.recipientProfile.resolved', {
        pubkeyLength: pubkey.length,
        hasDisplayName: profile.displayName.length > 0,
        hasAvatarUrl: !!profile.avatarUrl,
        hasNip05: !!profile.nip05,
      });
      return { kind: 'resolved' as const, pubkey, profile };
    },
    (cause): RecipientProfileEffectError => {
      logger.warn('effects.recipientProfile.threw', {
        pubkeyLength: pubkey.length,
        error: errField(cause),
      });
      return {
        kind: 'failed',
        pubkey,
        cause,
      };
    },
  )().orElse((failure) => {
    if (isStale('resolveRecipientProfile.catch')) {
      logger.info('effects.recipientProfile.stale', {
        op: 'resolveRecipientProfile.catch',
        pubkeyLength: pubkey.length,
      });
      return okAsync({ kind: 'stale' as const, pubkey });
    }
    logger.warn('effects.recipientProfile.failed', {
      pubkeyLength: pubkey.length,
      error: errField(failure.cause),
    });
    return errAsync(failure);
  });
}

export function runConfirmSendEffect({
  data,
  operations,
  context,
  proofAmounts,
  getOffline,
  getLocale,
  isStale,
}: RunConfirmSendEffectConfig): ResultAsync<
  ConfirmSendEffectSuccess,
  ConfirmSendEffectError
> {
  const locale = getLocale();
  // P2PK-locked sends require a mint swap (P2pkSendHandler always swaps) —
  // every local/offline token path would silently produce a bearer token
  // instead of a locked one, so all of them are disabled for locked sends.
  const p2pkLocked = isLockedSend(context);
  const localProofs = buildProofSuggestions(proofAmounts, data.amount);
  const hasExactLocalProofs = proofAmounts.length > 0 && localProofs.exactMatch;
  const appOffline = getOffline() || context.offline === true;
  const forceLocalSend =
    !p2pkLocked &&
    (appOffline ||
      context.localProofSend === true ||
      context.mintUnreachableConfirmed === true);
  // Exact bearer proofs become a token with nothing from the mint. Locked
  // sends must still swap.
  const shouldCreateLocalTokenFirst =
    !p2pkLocked && hasExactLocalProofs && !!operations.executeOfflineSend;
  const config: RunConfirmSendEffectConfig = {
    data,
    operations,
    context,
    proofAmounts,
    getOffline,
    getLocale,
    isStale,
  };

  logger.info('effects.confirmSend.start', {
    ...mintUrlFields(data.mintUrl),
    amount: data.amount,
    unit: context.unit,
    p2pkLocked,
    appOffline,
    forceLocalSend,
    hasExactLocalProofs,
    shouldCreateLocalTokenFirst,
    proofCount: proofAmounts.length,
    hasOfflineSend: !!operations.executeOfflineSend,
    hasMemo: !!data.memo,
    context: summarizeContext(context),
  });

  // Locked + offline fails fast: there is no offline shape of a locked send,
  // so don't even attempt the operation or any fallback routing.
  if (p2pkLocked && appOffline) {
    logger.warn('effects.confirmSend.blocked', {
      reason: 'p2pk_locked_offline',
      ...mintUrlFields(data.mintUrl),
      amount: data.amount,
      proofCount: proofAmounts.length,
    });
    return errAsync({
      kind: 'failed',
      cause: createOfflineError(locale, 'effects.send.offlineErrorCreated'),
      data: {
        code: 'SEND_FAILED',
        message: t('MINT_UNREACHABLE', locale),
        data: { mintUnreachable: true, p2pkLocked: true },
      },
    } satisfies ConfirmSendEffectError);
  }

  if (shouldCreateLocalTokenFirst && operations.executeOfflineSend) {
    return executeSendOperation(
      operations.executeOfflineSend,
      data,
      context.unit,
      undefined,
      'localFirst',
    )
      .andThen((result) => {
        if (isStale('executeOfflineSend.localFirst')) {
          logger.info('effects.confirmSend.stale', {
            op: 'executeOfflineSend.localFirst',
            path: 'localFirst',
          });
          return okAsync({ kind: 'stale' } as const);
        }

        return okAsync(
          buildSendCompleteResult({
            path: 'localFirst',
            result,
            data,
            context,
            createdOffline: true,
            mintWasOffline: context.mintUnreachableConfirmed === true,
          }),
        );
      })
      .orElse((cause) =>
        handleConfirmSendFailure({
          cause,
          config,
          locale,
          forceLocalSend,
          shouldCreateLocalTokenFirst,
          localFailure: cause,
        }),
      );
  }

  if (forceLocalSend && operations.executeOfflineSend) {
    logger.info('effects.confirmSend.forcedLocal', {
      ...mintUrlFields(data.mintUrl),
      amount: data.amount,
      appOffline,
      contextOffline: context.offline === true,
      localProofSend: context.localProofSend === true,
    });
    return handleConfirmSendFailure({
      cause: createOfflineError(locale, 'effects.send.offlineErrorCreated'),
      config,
      locale,
      forceLocalSend,
      shouldCreateLocalTokenFirst,
    });
  }

  return executeSendOperation(
    operations.executeSend,
    data,
    context.unit,
    p2pkLocked
      ? {
          ...(context.p2pkLockPubkey
            ? { p2pkLockPubkey: context.p2pkLockPubkey }
            : {}),
          ...(context.p2pkLock ? { p2pkLock: context.p2pkLock } : {}),
        }
      : undefined,
    'online',
  )
    .andThen((result) => {
      if (isStale('executeSend')) {
        logger.info('effects.confirmSend.stale', {
          op: 'executeSend',
          path: 'online',
        });
        return okAsync({ kind: 'stale' } as const);
      }

      return okAsync(
        buildSendCompleteResult({
          path: 'online',
          result,
          data,
          context,
          createdOffline: false,
          mintWasOffline: false,
        }),
      );
    })
    .orElse((cause) =>
      handleConfirmSendFailure({
        cause,
        config,
        locale,
        forceLocalSend,
        shouldCreateLocalTokenFirst,
      }),
    );
}
