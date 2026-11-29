/**
 * The wallet behind a melt screen, real from `useScreenActions` down: action
 * manager, default handlers, payment machine, operations. Only coco's manager
 * is a stand-in. A test hands `colada` to the mocked `useColadaContext`.
 */
import type { Manager } from '@cashu/coco-core';
import { act } from 'react-test-renderer';
import {
  createPaymentMachine,
  defaultDetectors,
  type MachineOperations,
  type StepDataMap,
} from 'wallet';
import type { JsonRecord } from 'wallet';
import { createDefaultOperations } from 'wallet/operations';

import { INPUTS, WALLETS } from '../../../wallet/__tests__/_harness/fixtures';
import { deriveMintMethodCapabilityMapFromTrustedMints } from '../../../wallet/src/mint-capabilities';
import {
  preparedMelts,
  publishPreparedMelt,
} from '../../../wallet/src/screen-actions/preparedMelts';
import {
  createSubscriptionBus,
  type ColadaSubscriptionBus,
} from '../../../wallet/src/subscriptions';

export const MELT_MINT = 'https://mint.example.com';
const AMOUNT = 5_000;

export type MeltEntry = Record<string, unknown> & { id: string };

export function createMeltScreenWallet() {
  let quotes = 0;
  const coco = {
    quotes: {
      melt: {
        /** The mint's answer to a quote request. */
        create: jest.fn(async ({ method }: { method: string }) => quote({ method })),
        /** The local quote row. */
        get: jest.fn(async (): Promise<unknown> => null),
      },
    },
    ops: {
      melt: {
        prepare: jest.fn(async (): Promise<Record<string, unknown>> => operation()),
        execute: jest.fn(async () => ({
          id: 'op-1',
          quoteId: 'quote-1',
          createdAt: 1_800_000_000_000,
          mintUrl: MELT_MINT,
          amount: AMOUNT,
          state: 'executing',
        })),
        /** The operation once its execute threw: reversed, so it did not pay. */
        get: jest.fn(async () => operation({ state: 'rolled_back' })),
        cancel: jest.fn(async (..._args: unknown[]) => undefined),
      },
    },
    history: { getHistoryEntryById: jest.fn(async () => null) },
  };
  /** coco's operation, as `prepare` returns it. */
  function operation(fields: Record<string, unknown> = {}) {
    return {
      id: 'op-1',
      quoteId: 'quote-1',
      createdAt: 1_800_000_000_000,
      mintUrl: MELT_MINT,
      unit: 'sat',
      amount: AMOUNT,
      state: 'prepared',
      ...fields,
    };
  }
  function quote(fields: Record<string, unknown> = {}) {
    quotes += 1;
    return {
      quoteId: `quote-${quotes}`,
      method: 'bolt11',
      amount: AMOUNT,
      fee_reserve: 2,
      unit: 'sat',
      ...fields,
    };
  }
  const stub: unknown = coco;
  const operations = createDefaultOperations({ getManager: () => stub as Manager });
  const previews: StepDataMap['navigateToMeltPreview'][] = [];
  const notifications = {
    onPaymentNotCurrent: jest.fn(),
    onMeltCancelled: jest.fn(),
    onMeltCancelFailed: jest.fn(),
  };
  const bus = createSubscriptionBus();
  const machine = createPaymentMachine({
    handlers: {
      navigateToMeltPreview: (data) => {
        previews.push(data);
      },
    },
    detectors: defaultDetectors,
    getContext: () => ({
      ...WALLETS.default,
      trustedMintUrls: [MELT_MINT],
      mintBalances: { [MELT_MINT]: 1_000_000 },
      preferredMintUrl: MELT_MINT,
      proofAmounts: { [MELT_MINT]: Array.from({ length: 19 }, (_, bit) => 2 ** bit) },
      mintMethodCapabilities: deriveMintMethodCapabilityMapFromTrustedMints([
        {
          mintUrl: MELT_MINT,
          mintInfo: {
            nuts: {
              '4': { methods: [{ method: 'bolt11', unit: 'sat' }] },
              '5': {
                methods: ['bolt11', 'bolt12', 'onchain'].map((method) => ({ method, unit: 'sat' })),
              },
            },
          },
        },
      ]),
    }),
    getUnit: () => 'sat',
    operations: operations as MachineOperations,
    notifications,
    onMeltPrepared: (...prepared) => publishPreparedMelt(bus, ...prepared),
  });

  /** The entry the app's preview screen is opened with (`sovranPaymentConfig`). */
  function shown(): MeltEntry {
    const data = previews.at(-1);
    if (!data) throw new Error('no preview');
    const { meltQuote } = data;
    return {
      id: data.localPreviewId,
      type: 'melt',
      source: 'legacy',
      legacyHistoryId: data.localPreviewId,
      createdAt: 1_800_000_000_000,
      mintUrl: data.mintUrl,
      unit: data.unit,
      quoteId: '',
      state: 'UNPAID',
      amount: data.amount,
      metadata: {
        phase: 'preview',
        meltTarget: data.meltTarget,
        ...(meltQuote
          ? {
              meltQuoteId: meltQuote.quoteId,
              ...(meltQuote.expiresAt != null
                ? { meltQuoteExpiresAt: String(meltQuote.expiresAt) }
                : {}),
            }
          : {}),
      },
    };
  }

  return {
    coco,
    machine,
    notifications,
    quote,
    operation,
    shown,
    /** How many payments are linked to the preview they were made from. */
    linked: () => preparedMelts.get(bus)?.size ?? 0,
    /** A melt update from coco, of this payment or any other. */
    deliver: (entry: JsonRecord, type: 'melt.updated' | 'history.updated' = 'melt.updated') =>
      bus.publish({ type, entry }),
    /** Puts the machine on a new preview, and returns the entry its screen shows. */
    async preview(rail: 'lightning' | 'onchain' = 'lightning'): Promise<MeltEntry> {
      // A screen may be mounted: it follows the machine.
      await act(async () => {
        await machine.execute(rail === 'onchain' ? INPUTS.onchainAddress : INPUTS.bolt12Offer, {
          reset: true,
        });
        if (machine.getStep() === 'enterAmount') {
          await machine.enterAmount({ value: AMOUNT, unit: 'sat' }, MELT_MINT);
        }
      });
      expect(machine.getStep()).toBe('navigateToMeltPreview');
      return shown();
    },
    colada: {
      machine,
      screenActionHandlers: {},
      screenActionsBridge: {
        // What the app's bridge hands a melt screen: every melt, not only its own.
        subscribeEntryUpdates: (
          _screen: string,
          callback: (entry: Record<string, unknown>) => void,
          on: ColadaSubscriptionBus
        ) =>
          on.subscribe({ type: ['history.updated', 'melt.updated'] }, (event) =>
            callback(event.entry)
          ),
      },
      getLocaleRef: { current: () => 'en' },
      getOfflineRef: { current: () => false },
      getBtcPriceRef: { current: undefined },
      getDisplayCurrencyRef: { current: undefined },
      adaptersRef: { current: undefined },
      subscriptionBusRef: { current: bus },
      notificationsRef: { current: notifications },
      operationsRef: { current: operations },
      navigationRef: { current: { goBack: jest.fn() } },
      writeClipboardRef: { current: jest.fn() },
      shareContentRef: { current: jest.fn() },
    },
  };
}

/** The preview once coco's operation took it over: an id and a quote of its own. */
export const takenOver = (preview: MeltEntry, quoteId: string): MeltEntry => ({
  ...preview,
  id: 'op-1',
  operationId: 'op-1',
  localPreviewId: preview.id,
  quoteId,
});

export type MeltScreenWallet = ReturnType<typeof createMeltScreenWallet>;
