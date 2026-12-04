import { getMintQuoteRemoteState } from '@cashu/coco-core';
import type { BalancesByMint, HistoryEntry } from '@cashu/coco-core';

import type {
  ColadaSubscriptionBus,
  ColadaSubscriptionEvent,
  JsonRecord,
  Manager,
  MeltOperationLike,
  MintReviewInfo,
  ScreenActionsBridge,
  ScreenType,
} from 'wallet';
import {
  candidateKeys,
  decodeAnnotation,
  isMintQuotePaymentObserved,
  isTestnutUnit,
  meltOperationToScreenActionEntry,
  mergeAnnotationRecords,
  mergeEntryUpdate as defaultMerge,
  normalizeContractState,
  normalizeHistoryEntry,
  shouldApplyEntryUpdate as defaultShouldApply,
} from 'wallet';

import { projectMintMeta } from '@/features/mint/lib/auditInfo';
import { amountToNumber } from 'wallet/amount';
import { describeError } from '@/shared/lib/errors';
import { paymentLog, mintUrlLogFields } from '@/shared/lib/logger';
import { newReadId, readErrorType, readEvents, readKeyHash } from '@/shared/lib/read/readLog';
import { normalizeMintUrlKey } from '@/shared/lib/url';
import { getCachedMintInfo, useMintMetadataStore } from '@/shared/stores/global/mintMetadataStore';
import { isTestnutMint } from '@/shared/stores/global/mintTestnutStore';
import { useSettingsStore } from '@/shared/stores/global/settingsStore';
import { useMintStore } from '@/shared/stores/profile/mintStore';
import { useNpcMintStore } from '@/shared/stores/profile/npcMintStore';
import { useScanHistoryStore } from '@/shared/stores/profile/scanHistoryStore';
import { useTransactionDistributionStore } from '@/shared/stores/profile/transactionDistributionStore';
import {
  setDistributionAnnotation,
  transactionAnnotationAdapter,
} from '@/shared/stores/profile/transactionAnnotationStore';

type EntryRecord = Record<string, unknown>;

const HISTORY_TYPE_BY_SCREEN: Partial<Record<ScreenType, string>> = {
  meltQuote: 'melt',
  mintQuote: 'mint',
  paymentRequest: 'send',
  receive: 'receive',
  receiveToken: 'receive',
  sendToken: 'send',
};

const SOURCE_LABELS: Record<string, string> = {
  qr: 'QR Code',
  nfc: 'NFC',
  ble: 'Bluetooth',
  paste: 'Clipboard',
  deeplink: 'Deep Link',
  copy: 'Copied',
  share: 'Shared',
  airdrop: 'AirDrop',
  displayed: 'QR Code',
};

function asEntryRecord(value: unknown): EntryRecord | null {
  return typeof value === 'object' && value !== null ? (value as EntryRecord) : null;
}

function getStringField(entry: EntryRecord | null, key: string): string | undefined {
  const value = entry?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function getHistoryType(
  entry: EntryRecord | null
): 'send' | 'receive' | 'melt' | 'mint' | undefined {
  const type = getStringField(entry, 'type');
  return type === 'send' || type === 'receive' || type === 'melt' || type === 'mint'
    ? type
    : undefined;
}

function publishHistoryUpdated(bus: ColadaSubscriptionBus, updated: unknown): void {
  const raw = asEntryRecord(updated);
  if (!raw) return;
  // Normalize the raw coco entry to the legacy state vocabulary AND a numeric
  // amount before it hits the bus. coco v2 entries carry `amount` as an Amount
  // OBJECT and operation-family states (prepared/finalized/rolled_back); the
  // screen-actions preview match (shouldApplyEntryUpdate) compares amounts by
  // strict equality, so without this every live melt update was silently
  // dropped and the timeline never advanced past UNPAID. This mirrors the
  // transaction-list read model, which normalizes at its own boundary.
  // Untyped bus EntryRecord crossing colada's normalizeHistoryEntry seam; the
  // shape is unknowable at this boundary.
  // ast-grep-ignore: double-assertion-ts
  const entry = normalizeHistoryEntry(raw as unknown as HistoryEntry) as unknown as EntryRecord;
  bus.publish({
    type: 'history.updated',
    entry: entry as JsonRecord,
    historyType: getHistoryType(entry),
    entryId: getStringField(entry, 'id'),
    quoteId: getStringField(entry, 'quoteId'),
    operationId: getStringField(entry, 'operationId'),
    mintUrl: getStringField(entry, 'mintUrl'),
  });
}

function publishMeltUpdated(
  bus: ColadaSubscriptionBus,
  operation: MeltOperationLike | unknown
): void {
  // meltOperationToScreenActionEntry already emits the normalized contract
  // (legacy state vocabulary + numeric amount) — same guarantee as
  // publishHistoryUpdated's normalizeHistoryEntry. Belt-and-braces: run the
  // entry through normalizeHistoryEntry anyway so this publisher can never
  // regress into the object-amount/raw-state drop again.
  // Untyped bus operation record; see publishHistoryUpdated's boundary note.
  // ast-grep-ignore: double-assertion-ts
  const mapped = meltOperationToScreenActionEntry(operation as unknown as MeltOperationLike);
  const entry = mapped
    ? // Same untyped-bus boundary as above.
      // ast-grep-ignore: double-assertion-ts
      (normalizeHistoryEntry(mapped as unknown as HistoryEntry) as unknown as EntryRecord)
    : null;
  const operationRecord = asEntryRecord(operation);
  const operationId = getStringField(operationRecord, 'id');
  const mintUrl = getStringField(operationRecord, 'mintUrl');
  const state = getStringField(operationRecord, 'state');
  if (!entry) {
    bus.publish({
      type: 'melt.updated',
      entry: {
        type: 'melt',
        ...(operationId ? { operationId } : {}),
        ...(state ? { state: normalizeContractState('melt', state) } : {}),
      },
      operationId,
      mintUrl,
    });
    return;
  }
  bus.publish({
    type: 'melt.updated',
    entry: entry as JsonRecord,
    entryId: getStringField(entry, 'id'),
    quoteId: getStringField(entry, 'quoteId'),
    operationId: getStringField(entry, 'operationId') ?? operationId,
    mintUrl: getStringField(entry, 'mintUrl') ?? mintUrl,
  });
}

function subscriptionEventToEntryUpdate(
  screenType: ScreenType,
  event: ColadaSubscriptionEvent
): EntryRecord | null {
  const expectedHistoryType = HISTORY_TYPE_BY_SCREEN[screenType];

  if (event.type === 'history.updated') {
    if (expectedHistoryType !== undefined && event.historyType !== expectedHistoryType) return null;
    paymentLog.info('send.entry_updated', {
      screenType,
      type: event.historyType,
      id: event.entryId,
      state: event.entry.state,
      quoteId: event.quoteId,
    });
    return event.entry as EntryRecord;
  }

  if (screenType === 'meltQuote' && event.type === 'melt.updated') {
    return event.entry as EntryRecord;
  }

  if (screenType === 'mintQuote' && event.type === 'mint.updated') {
    return event.entry as EntryRecord;
  }

  if (screenType === 'receive' && event.type === 'receive.npcMintChanged') {
    return { _npcMintUpdate: true, mintUrl: event.mintUrl ?? undefined };
  }

  if (screenType === 'receive' && event.type === 'receive.p2pkKeyChanged') {
    return { _p2pkKeyUpdate: true, p2pkKey: event.p2pkKey };
  }

  if (screenType === 'mintInfo' && event.type === 'mintInfo.enrichmentChanged') {
    return { _mintEnrichment: true };
  }

  if (screenType === 'mintInfo' && event.type === 'mintInfo.fetched') {
    return { _mintInfoFetched: true, ...event.entry };
  }

  if (screenType === 'mintSelector' && event.type === 'mintSelector.itemAdded') {
    return { _mintItemAdded: true, _newMintItem: event.item };
  }

  return null;
}

export function getSovranMintEnrichment(mintUrl: string): Partial<MintReviewInfo> {
  const normalized = normalizeMintUrlKey(mintUrl);
  const meta = useMintMetadataStore.getState().getCached(normalized);

  const enrichment: Partial<MintReviewInfo> = {};
  if (!meta) return enrichment;

  // One owner for the cache-entry → scalars projection (shared with the
  // catalog reader): keeps the audit-score formula and discover-scalar
  // fallback from being hand-coded a second time here.
  const p = projectMintMeta(meta);

  if (p.kymScore !== undefined) enrichment.kymScore = p.kymScore;
  if (p.reviewCount !== undefined) enrichment.reviewCount = p.reviewCount;
  if (p.contactFollowers !== undefined) enrichment.contactFollowers = p.contactFollowers;
  if (p.contactReputation !== undefined) enrichment.contactReputation = p.contactReputation;

  if (p.audit) {
    // Assigned explicitly (not guarded): the result is spread over the existing
    // entry, so a now-scoreless mint (no recorded operations → `score`
    // undefined) must CLEAR a stale score rather than silently preserve it.
    enrichment.auditScore = p.audit.score;
    enrichment.auditState = p.audit.state;
    enrichment.totalMints = p.audit.mints;
    enrichment.totalMelts = p.audit.melts;
    enrichment.avgTimeMs = p.audit.avgLatencyMs;
  }

  return enrichment;
}

export function shouldApplySovranEntryUpdate(
  current: EntryRecord | null,
  updated: EntryRecord
): boolean {
  if (!current) return false;
  if (updated._npcMintUpdate && current.type === 'receive') return true;
  if (updated._p2pkKeyUpdate && current.type === 'receive') return true;
  if (updated._mintEnrichment && typeof current.mintUrl === 'string') return true;
  // A read's answer is for the mint it asked, which a reseeded entry may no longer be.
  if (updated._mintInfoFetched && typeof current.mintUrl === 'string') {
    return updated._mintInfoUrl === undefined || updated._mintInfoUrl === current.mintUrl;
  }
  if (updated._mintItemAdded && Array.isArray(current.items)) return true;
  return defaultShouldApply(current, updated);
}

export function applyMintItemAddedUpdate(current: EntryRecord, newItem: EntryRecord): EntryRecord {
  if (!Array.isArray(current.items)) return current;

  const exists = (current.items as EntryRecord[]).some((item) => item.mintUrl === newItem.mintUrl);
  if (exists) return current;

  const item = { ...newItem };
  const destination = typeof current.destination === 'string' ? current.destination : undefined;
  const scope = typeof current.scope === 'string' ? current.scope : undefined;
  const needsBalance =
    destination === 'paymentRequest' || destination === 'meltQuote' || destination === 'sendEcash';
  const skipBalance = !needsBalance || scope === 'selected' || scope === 'npc';
  // Test and real funds never meet in one payment (wallet `mint-list-rows`).
  // Only the wallet's own picker, which has no destination and moves the wallet
  // to the picked mint's account, offers a mint from the other account.
  const flowPicker = !!destination || scope === 'npc' || scope === 'bolt12' || scope === 'onchain';
  const otherAccount =
    isTestnutMint(String(item.mintUrl)) !== isTestnutUnit(useMintStore.getState().activeUnit);

  const balance = typeof item.balance === 'number' ? item.balance : 0;
  if (flowPicker && otherAccount) {
    item.status = 'disabled';
    item.reason = {
      code: 'MINT_OUTSIDE_ACCOUNT',
      message: 'Mint belongs to a different account (test vs real funds)',
    };
  } else if (!skipBalance && balance <= 0) {
    item.status = 'disabled';
    item.reason = { code: 'NO_BALANCE', message: 'No balance' };
  }

  return { ...current, items: [...(current.items as EntryRecord[]), item] };
}

/** The `mintSelector.itemAdded` row for a newly added mint; coco reports balances as `Amount`s. */
export function buildAddedMintItem(
  mintUrl: string,
  info: { name?: string; icon_url?: string } | null,
  balances: BalancesByMint
): JsonRecord {
  return {
    mintUrl,
    displayName: info?.name ?? mintUrl,
    ...(info?.icon_url ? { iconUrl: info.icon_url } : {}),
    balance: amountToNumber(balances[mintUrl]?.total),
    unit: 'sat',
    status: 'available',
    reason: null,
    isPreferred: false,
  };
}

/**
 * Where the transaction came from, read as its row reads it: the
 * transaction's annotations over every key it could have been written under.
 * Scan history and the distribution store are the fallback; scan history
 * keeps only the newest scans and skips very long inputs.
 */
function getSourceLabel(entry: EntryRecord | null): string | null {
  const entryId = entry && typeof entry.id === 'string' ? entry.id : undefined;
  if (!entryId) return null;

  const record = mergeAnnotationRecords(
    transactionAnnotationAdapter.getMany(
      candidateKeys({
        id: entryId,
        type: getStringField(entry, 'type'),
        quoteId: getStringField(entry, 'quoteId'),
        operationId:
          getStringField(entry, 'operationId') ??
          getStringField(asEntryRecord(entry?.metadata), 'operationId'),
      })
    )
  );
  const annotation = record ? decodeAnnotation(record) : null;

  const scan = useScanHistoryStore
    .getState()
    .entries.find((item) => item.transactionId === entryId);
  const distributionKey =
    entry?.type === 'mint' && typeof entry?.quoteId === 'string'
      ? (entry.quoteId as string)
      : entryId;
  const distribution = useTransactionDistributionStore.getState().distributions[distributionKey];
  const source =
    annotation?.scan?.method ??
    annotation?.distribution?.source ??
    scan?.source ??
    distribution?.source ??
    null;
  return source ? (SOURCE_LABELS[source] ?? null) : null;
}

interface CreateSovranScreenActionsBridgeConfig {
  manager: Manager;
  /**
   * Register for p2pk-keypair regeneration; returns an unsubscribe.
   *
   * A function, not the provider's `Set` ref: handing a mutable collection
   * across this boundary let the callee reach into the caller's storage, and
   * passing the ref itself is also what kept the provider off React Compiler.
   */
  subscribeP2pkKeyRefreshed: (listener: (newKey: string | null) => void) => () => void;
  /** Fires when the device goes on or offline, so menus that depend on it re-evaluate. */
  subscribeOfflineChanged: (listener: () => void) => () => void;
}

/**
 * One mounted mint-info screen. Mint pages stack (a mint's operator section
 * opens another mint), so each keeps its own: where its NUT-06 read is
 * delivered, and its current read (the mint it asks and whether it failed),
 * whose object identity is the token an answer must match. `null` once the
 * screen has gone, so a late answer lands nowhere.
 */
interface MintInfoSubscription {
  callback: (entry: EntryRecord) => void;
  read: { url: string; failed: boolean } | null;
}

// Each mounted mint-info screen's "fetch NUT-06 again" hook, held while its
// entry subscription is live; a screen's Retry calls the exported
// `retryMintInfoFetch` after a failed identity read.
const mintInfoRetries = new Set<(mintUrl: string) => boolean>();

/**
 * The name a mint page shows once the mint's own info arrives. A mint that
 * leaves its name blank keeps the name the list showed for it (the route's
 * seed) rather than turning into its URL a moment after opening.
 */
export function mintInfoDisplayName(
  infoName: string | undefined,
  seedName: unknown,
  mintUrl: string
): string {
  return infoName?.trim() || (typeof seedName === 'string' && seedName.trim()) || mintUrl;
}

/**
 * Re-run the NUT-06 read of the mounted mint-info screens on `mintUrl` whose
 * read failed; a read still running or one that succeeded is left alone.
 * Returns false when there was none to re-run.
 */
export function retryMintInfoFetch(mintUrl: string): boolean {
  let retried = false;
  for (const retry of [...mintInfoRetries]) retried = retry(mintUrl) || retried;
  return retried;
}

export function createSovranScreenActionsBridge({
  manager,
  subscribeP2pkKeyRefreshed,
  subscribeOfflineChanged,
}: CreateSovranScreenActionsBridgeConfig): ScreenActionsBridge {
  return {
    getExtraContext: () => ({ manager }),
    bindSubscriptionBus: (bus) => {
      const unsubscribes: (() => void)[] = [];

      unsubscribes.push(
        manager.on('history:updated', ({ entry: updated }: { mintUrl: string; entry: unknown }) =>
          publishHistoryUpdated(bus, updated)
        )
      );

      const subscribeMeltOperation = (
        eventName:
          'melt-op:prepared' | 'melt-op:pending' | 'melt-op:finalized' | 'melt-op:rolled-back'
      ) =>
        manager.on(eventName, ({ operation }) => {
          publishMeltUpdated(bus, operation);
        });
      unsubscribes.push(subscribeMeltOperation('melt-op:prepared'));
      unsubscribes.push(subscribeMeltOperation('melt-op:pending'));
      unsubscribes.push(subscribeMeltOperation('melt-op:finalized'));
      unsubscribes.push(subscribeMeltOperation('melt-op:rolled-back'));

      unsubscribes.push(
        // v2: quote state lives on the canonical quote row (mint-quote:updated),
        // decoupled from operations — the payload carries no operationId; bus
        // consumers match by quoteId.
        manager.on('mint-quote:updated', ({ quoteId, quote }) => {
          const state = getMintQuoteRemoteState(quote);
          paymentLog.info('send.mint_quote_updated', {
            quoteId,
            state: state ?? null,
            method: quote.method,
          });
          if (isMintQuotePaymentObserved({ state }) && quoteId) {
            useTransactionDistributionStore.getState().setDistribution(quoteId, 'displayed');
            setDistributionAnnotation(`quote:${quoteId}`, 'displayed');
            bus.publish({ type: 'screenActions.changed', reason: 'transactionDistribution' });
            paymentLog.debug('payment.mint_quote.displayed_inference.applied', {
              quoteId,
              state,
            });
          }
          bus.publish({
            type: 'mint.updated',
            entry: {
              type: 'mint',
              quoteId,
              state: state ?? null,
              remoteState: state ?? null,
            },
            quoteId,
          });
        })
      );
      unsubscribes.push(
        manager.on(
          'mint-op:finalized',
          ({ operationId }: { mintUrl: string; operationId: string }) => {
            paymentLog.info('send.mint_op_finalized', { operationId });
            bus.publish({
              type: 'mint.updated',
              // Contract vocabulary ('finalized' → ISSUED) so bus consumers and
              // the merge rank guard see one vocabulary.
              entry: {
                type: 'mint',
                operationId,
                state: normalizeContractState('mint', 'finalized'),
              },
              operationId,
            });
          }
        )
      );

      unsubscribes.push(
        useNpcMintStore.subscribe(
          (state) => state.mintUrl,
          (mintUrl) => bus.publish({ type: 'receive.npcMintChanged', mintUrl: mintUrl ?? null })
        )
      );

      const p2pkSubscriber = (newKey: string | null) => {
        bus.publish({ type: 'receive.p2pkKeyChanged', p2pkKey: newKey });
      };
      unsubscribes.push(subscribeP2pkKeyRefreshed(p2pkSubscriber));

      const publishMintEnrichment = () => bus.publish({ type: 'mintInfo.enrichmentChanged' });
      unsubscribes.push(
        useMintMetadataStore.subscribe((state) => state.byMintUrl, publishMintEnrichment)
      );

      unsubscribes.push(
        manager.on('mint:added', ({ mint }: { mint: { mintUrl: string } }) => {
          const mintUrl = mint.mintUrl;
          void (async () => {
            try {
              const [info, balances] = await Promise.all([
                getCachedMintInfo((u) => manager.mint.getMintInfo(u), mintUrl).catch(() => null),
                manager.wallet.balances
                  .byMint({ mintUrls: [mintUrl] })
                  .catch((): BalancesByMint => ({})),
              ]);
              bus.publish({
                type: 'mintSelector.itemAdded',
                mintUrl,
                item: buildAddedMintItem(mintUrl, info, balances),
              });
            } catch {
              bus.publish({
                type: 'mintSelector.itemAdded',
                mintUrl,
                item: {
                  mintUrl,
                  displayName: mintUrl,
                  balance: 0,
                  unit: 'sat',
                  status: 'available',
                  reason: null,
                  isPreferred: false,
                },
              });
            }
          })();
        })
      );

      unsubscribes.push(
        useScanHistoryStore.subscribe(
          (state) => state.entries,
          () => bus.publish({ type: 'screenActions.changed', reason: 'scanHistory' })
        )
      );
      unsubscribes.push(
        useTransactionDistributionStore.subscribe(
          (state) => state.distributions,
          () => bus.publish({ type: 'screenActions.changed', reason: 'transactionDistribution' })
        )
      );
      unsubscribes.push(
        transactionAnnotationAdapter.subscribe(() =>
          bus.publish({ type: 'screenActions.changed', reason: 'transactionAnnotation' })
        )
      );
      unsubscribes.push(
        useSettingsStore.subscribe(
          (state) => state.language,
          () => bus.publish({ type: 'screenActions.changed', reason: 'settings' })
        )
      );
      unsubscribes.push(
        subscribeOfflineChanged(() =>
          bus.publish({ type: 'screenActions.changed', reason: 'offline' })
        )
      );

      return () => {
        unsubscribes.forEach((unsubscribe) => unsubscribe());
      };
    },
    subscribeEntryUpdates: (screenType, callback, bus) => {
      const unsubscribes: (() => void)[] = [];

      // An enrichment pass carries the screen it is for: the merge below is
      // shared by every screen and starts that screen's NUT-06 read.
      const mintInfo: MintInfoSubscription | null =
        screenType === 'mintInfo' ? { callback, read: null } : null;
      const deliver = (update: EntryRecord) =>
        callback(
          mintInfo && update._mintEnrichment
            ? { ...update, _mintInfoSubscription: mintInfo }
            : update
        );

      if (mintInfo) {
        deliver({ _mintEnrichment: true });
        // Retry after a failed identity read: drop the failed read and
        // re-enter the enrichment merge, which refetches because the failed
        // read left `displayName` unset.
        const retry = (mintUrl: string) => {
          const { read } = mintInfo;
          if (!read?.failed || normalizeMintUrlKey(read.url) !== normalizeMintUrlKey(mintUrl)) {
            return false;
          }
          mintInfo.read = null;
          deliver({ _mintEnrichment: true });
          return true;
        };
        mintInfoRetries.add(retry);
        unsubscribes.push(() => {
          mintInfo.read = null;
          mintInfoRetries.delete(retry);
        });
      }

      const eventTypesByScreen: Partial<Record<ScreenType, ColadaSubscriptionEvent['type'][]>> = {
        meltQuote: ['history.updated', 'melt.updated'],
        mintQuote: ['history.updated', 'mint.updated'],
        paymentRequest: ['history.updated'],
        receive: ['history.updated', 'receive.npcMintChanged', 'receive.p2pkKeyChanged'],
        receiveToken: ['history.updated'],
        sendToken: ['history.updated'],
        mintInfo: ['mintInfo.enrichmentChanged', 'mintInfo.fetched'],
        mintSelector: ['mintSelector.itemAdded'],
      };

      const types = eventTypesByScreen[screenType];
      if (!types) return () => {};

      unsubscribes.push(
        bus.subscribe({ type: types }, (event) => {
          const update = subscriptionEventToEntryUpdate(screenType, event);
          if (update) deliver(update);
        })
      );

      return () => {
        unsubscribes.forEach((unsubscribe) => unsubscribe());
      };
    },
    shouldApplyEntryUpdate: shouldApplySovranEntryUpdate,
    mergeEntryUpdate: (current, updated) => {
      if (!current) return updated;
      if (updated._npcMintUpdate && current.type === 'receive') {
        const npcMintUrl = useNpcMintStore.getState().getActiveMintUrl();
        return { ...current, selectedMintUrl: npcMintUrl, mintUrl: npcMintUrl ?? '' };
      }
      if (updated._p2pkKeyUpdate && current.type === 'receive') {
        return { ...current, p2pkKey: updated.p2pkKey ?? undefined };
      }
      if (updated._mintEnrichment && typeof current.mintUrl === 'string') {
        const enrichment = getSovranMintEnrichment(current.mintUrl);
        const merged = { ...current, ...enrichment };
        const mintUrl = current.mintUrl;
        const screen = updated._mintInfoSubscription as MintInfoSubscription | undefined;

        if (
          !current.displayName &&
          !current._mintInfoFetched &&
          screen &&
          screen.read?.url !== mintUrl
        ) {
          const read = { url: mintUrl, failed: false };
          screen.read = read;
          // Only while this is the screen's current read, tagged with the mint
          // it asked so an entry reseeded since refuses it.
          const cb = (answer: EntryRecord) => {
            if (screen.read !== read) return;
            read.failed = typeof answer._mintInfoError === 'string';
            screen.callback({ ...answer, _mintInfoUrl: mintUrl });
          };
          const readId = newReadId('mintDetail');
          const keyHash = readKeyHash(normalizeMintUrlKey(mintUrl));
          const hadCachedInfo = !!useMintMetadataStore.getState().getCached(mintUrl)?.info;
          const t0 = Date.now();
          readEvents.request({
            readId,
            surface: 'mintDetail',
            keyHash,
            mode: 'initial',
            trigger: 'mount',
            action: hadCachedInfo ? 'serve-stale-revalidate' : 'fetch',
            strategy: 'sequential',
            cached: hadCachedInfo,
            stale: !hadCachedInfo,
            coldStart: !hadCachedInfo,
            gen: 0,
          });
          void (async () => {
            let failure: unknown = null;
            try {
              const [mintInfo, isTrusted] = await Promise.all([
                getCachedMintInfo((u) => manager.mint.getMintInfo(u), mintUrl).catch((error) => {
                  failure = error;
                  return undefined;
                }),
                manager.mint.isTrustedMint(mintUrl).catch(() => false),
              ]);
              if (!mintInfo) {
                // The screen keeps whatever it already has (enrichment scalars)
                // and shows an inline error with Retry instead of a mint named
                // by its URL that looks like a finished read.
                paymentLog.warn('send.mint_info_fetch_failed', {
                  ...mintUrlLogFields(mintUrl),
                  error: failure instanceof Error ? failure : new Error(String(failure)),
                });
                readEvents.failed({
                  readId,
                  surface: 'mintDetail',
                  keyHash,
                  gen: 0,
                  durationMs: Date.now() - t0,
                  errorType: readErrorType(failure),
                  retained: hadCachedInfo,
                });
                cb({
                  _mintInfoFetched: true,
                  _mintInfoError: describeError(failure, 'cashu').text,
                  isTrusted,
                });
                return;
              }
              readEvents.done({
                readId,
                surface: 'mintDetail',
                keyHash,
                gen: 0,
                durationMs: Date.now() - t0,
                source: hadCachedInfo ? 'cache' : 'network',
                count: 1,
                empty: false,
                degraded: false,
                complete: true,
              });
              cb({
                _mintInfoFetched: true,
                _mintInfoError: null,
                displayName: mintInfoDisplayName(mintInfo.name, current.seedDisplayName, mintUrl),
                iconUrl: mintInfo.icon_url,
                description: mintInfo.description,
                longDescription: mintInfo.description_long,
                motd: mintInfo.motd,
                contact: mintInfo.contact,
                isTrusted,
              });
            } catch (error) {
              read.failed = true;
              paymentLog.warn('send.mint_info_fetch_failed', {
                ...mintUrlLogFields(mintUrl),
                error: error instanceof Error ? error : new Error(String(error)),
              });
            }
          })();
        }

        return merged;
      }
      if (updated._mintInfoFetched && typeof current?.mintUrl === 'string') {
        const { _mintInfoFetched, _mintInfoUrl, ...rest } = updated;
        // A failed read stays retryable: `_mintInfoFetched` is left false so the
        // next enrichment pass (Retry) fetches again.
        const failed = typeof rest._mintInfoError === 'string';
        return { ...current, ...rest, _mintInfoFetched: !failed };
      }
      if (updated._mintItemAdded && updated._newMintItem && Array.isArray(current.items)) {
        return applyMintItemAddedUpdate(current, updated._newMintItem as EntryRecord);
      }
      return defaultMerge(current, updated);
    },
    getLocale: () => useSettingsStore.getState().language || 'en',
    getSourceLabel,
  };
}
