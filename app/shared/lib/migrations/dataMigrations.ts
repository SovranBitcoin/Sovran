/**
 * @fileoverview Cross-store DATA migration registry.
 *
 * Ordered list of migration steps that reconcile data across stores / into
 * colada's model — the tier zustand's per-store `migrate` cannot serve (it only
 * sees one store's blob). `runDataMigrations()` runs every step above the
 * profile's stored level, advancing the level after each one.
 *
 * ## Adding the next migration
 * Append one `DataMigrationStep` to `DATA_MIGRATIONS`. That's it — no new flag,
 * no new useEffect. Completing `DATA_MIGRATIONS[i]` raises the level to `i + 1`.
 *
 * ## Contract
 * Each step MUST be idempotent: the level is written only AFTER `run()`
 * resolves, so a crash in between re-runs the step on next launch. Steps must
 * await hydration of any stores they read.
 */

import { useDataMigrationStore } from '@/shared/stores/profile/dataMigrationStore';
import {
  type AnnotationRecord,
  decodeAnnotation,
  encodeAnnotation,
  rawAnnotationKey,
} from 'wallet';
import {
  keepableAnnotationFields,
  useTransactionAnnotationStore,
} from '@/shared/stores/profile/transactionAnnotationStore';
import {
  holdsPrivateKeyText,
  isSensitiveScanInput,
  isTokenScan,
  useScanHistoryStore,
} from '@/shared/stores/profile/scanHistoryStore';
import { useTransactionDistributionStore } from '@/shared/stores/profile/transactionDistributionStore';
import { useTransactionLocationStore } from '@/shared/stores/profile/transactionLocationStore';
import { useSwapTransactionsStore } from '@/shared/stores/profile/swapTransactionsStore';
import { createProfileScopedStorage } from '@/shared/lib/cashu/profileScopedStorage';
import { withSkippedPersistWrites } from '@/shared/lib/persist/profileWriteBarrier';
import { activePubkey } from '@/shared/stores/global/profileStore';
import { storeLog } from '@/shared/lib/logger';
import { whenLoaded } from '@/shared/lib/persist/hydrationOutcome';

interface DataMigrationStep {
  /** Stable, human-readable name (logging only; ordering is by array index). */
  name: string;
  /** Idempotent: safe to re-run if a crash lands between run() and persisting its level. */
  run: (assertActiveProfile: () => void) => Promise<void>;
}

/**
 * Ordered registry. Index i, once complete, sets the profile's level to i + 1.
 * NEVER reorder or remove a shipped step — only append.
 */
const DATA_MIGRATIONS: DataMigrationStep[] = [
  // 0 → 1: import the four legacy per-transaction side-data stores into colada
  // annotation keys. (The legacy stores are still dual-written today; a future
  // appended step can re-sweep + delete them once that's retired.)
  { name: 'import-legacy-tx-side-data', run: importLegacyTransactionSideData },
  // 1 → 2: releases 0.1.0 to 0.1.3 saved the text of every scan, a scanned
  // private key included. Blank that text; keep the rest.
  { name: 'blank-saved-private-key-text', run: blankSavedPrivateKeyText },
];

/**
 * Run all pending cross-store data migrations for the active profile. Safe to
 * call on every ColadaProvider mount — already-completed steps are skipped via
 * the persisted level. A failing step stops the run (never advances past it) so
 * ordering is preserved; it retries next launch.
 */
export async function runDataMigrations(): Promise<void> {
  const pubkey = activePubkey();
  const assertActiveProfile = () => {
    if (activePubkey() !== pubkey) {
      throw new Error('Active profile changed during data migration');
    }
  };
  await whenLoaded(useDataMigrationStore);
  const start = useDataMigrationStore.getState().level;
  for (let i = start; i < DATA_MIGRATIONS.length; i++) {
    const step = DATA_MIGRATIONS[i];
    try {
      assertActiveProfile();
      await step.run(assertActiveProfile);
      assertActiveProfile();
      await useDataMigrationStore.setState({ level: i + 1 });
      storeLog.info('migrations.data.completed', { name: step.name, level: i + 1 });
    } catch (error) {
      storeLog.warn('migrations.data.failed', {
        name: step.name,
        fromLevel: i,
        error: error instanceof Error ? error.message : String(error),
      });
      break; // strict order — don't skip a failed step
    }
  }
}

// v0.1.0 stored these fields separately. Fill gaps; current annotations win.
async function importLegacyTransactionSideData(assertActiveProfile: () => void): Promise<void> {
  await Promise.all([
    whenLoaded(useTransactionAnnotationStore),
    whenLoaded(useScanHistoryStore),
    whenLoaded(useTransactionDistributionStore),
    whenLoaded(useTransactionLocationStore),
    whenLoaded(useSwapTransactionsStore),
  ]);

  assertActiveProfile();
  const next: Record<string, AnnotationRecord> = {
    ...useTransactionAnnotationStore.getState().annotations,
  };
  const mergeInto = (key: string, record: AnnotationRecord) => {
    // An old scan may be longer than the annotation store reads back.
    const fields = keepableAnnotationFields(record);
    if (Object.keys(fields).length === 0) return;
    next[key] = { ...fields, ...next[key] };
  };

  let scans = 0;
  for (const entry of useScanHistoryStore.getState().entries) {
    if (!entry.transactionId) continue;
    mergeInto(
      `id:${entry.transactionId}`,
      encodeAnnotation({
        scan: {
          method: entry.source,
          // As for a new scan: key text and token text are not copied anywhere.
          raw: isSensitiveScanInput(entry.raw) || isTokenScan(entry) ? undefined : entry.raw,
          container: entry.container,
          optionKinds: entry.optionKinds,
          inputType: entry.inputType,
        },
      })
    );
    scans += 1;
  }

  let distributions = 0;
  for (const [key, value] of Object.entries(
    useTransactionDistributionStore.getState().distributions
  )) {
    const record = encodeAnnotation({ distribution: { source: value.source } });
    mergeInto(`quote:${key}`, record);
    mergeInto(`id:${key}`, record);
    distributions += 1;
  }

  let locations = 0;
  for (const [entryId, value] of Object.entries(useTransactionLocationStore.getState().locations)) {
    mergeInto(
      `id:${entryId}`,
      encodeAnnotation({ location: { lat: value.latitude, lng: value.longitude } })
    );
    locations += 1;
  }

  let swaps = 0;
  for (const [quoteId, ref] of Object.entries(useSwapTransactionsStore.getState().quoteIdToGroup)) {
    mergeInto(
      `quote:${quoteId}`,
      encodeAnnotation({ swap: { groupId: ref.groupId, role: ref.kind } })
    );
    swaps += 1;
  }

  // Zustand persist returns the storage write; do not checkpoint before it settles.
  await useTransactionAnnotationStore.setState({ annotations: next });
  storeLog.info('store.tx_annotation.migrated_legacy', {
    scans,
    distributions,
    locations,
    swaps,
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The scan entries with private-key text blanked, or null when none holds any.
 * Every text field is looked at: releases up to 0.1.1 saved the scan twice,
 * under `raw` and `processed`. The entry and its other fields stay. A token's
 * entry is never touched: its text may be money nobody has claimed.
 *
 * Also run over what is on disk, so an entry of any shape is passed through.
 */
function blankKeyTextInScans<T>(entries: readonly T[]): T[] | null {
  let changed = false;
  const next = entries.map((entry) => {
    if (!isRecord(entry) || isTokenScan(entry)) return entry;
    const keyed = Object.entries(entry).filter(
      ([, value]) => typeof value === 'string' && holdsPrivateKeyText(value)
    );
    if (keyed.length === 0) return entry;
    changed = true;
    return Object.assign({}, entry, Object.fromEntries(keyed.map(([field]) => [field, ''])));
  });
  return changed ? next : null;
}

/** The payment options a saved annotation record lists for its scan. */
function scanOptionKinds(record: Record<string, unknown>): string[] | undefined {
  const { scanOptionKinds: kinds } = record;
  return typeof kinds === 'string'
    ? decodeAnnotation({ scanOptionKinds: kinds }).scan?.optionKinds
    : undefined;
}

/**
 * The annotations with private-key text removed, or null when none holds any.
 * A field holding it is dropped, as a new scan of a token writes no `scanRaw`.
 * 0.1.1 keyed a scan by its own text (`raw:<text>`): such a record moves to the
 * key later releases give that text, a hash, and one already there wins. A
 * token's record is never touched.
 */
function blankKeyTextInAnnotations<T>(
  annotations: Readonly<Record<string, T>>
): Record<string, T> | null {
  let changed = false;
  const next: Record<string, T> = Object.create(null);
  const moved: [string, T][] = [];
  for (const [key, record] of Object.entries(annotations)) {
    if (!isRecord(record) || isTokenScan({ optionKinds: scanOptionKinds(record) })) {
      next[key] = record;
      continue;
    }
    const dropped = Object.keys(record).filter((field) => {
      const value = record[field];
      return typeof value === 'string' && holdsPrivateKeyText(value);
    });
    const fields: T = dropped.length === 0 ? record : { ...record };
    for (const field of dropped) Reflect.deleteProperty(fields as object, field);
    const keyed = key.startsWith('raw:') && holdsPrivateKeyText(key);
    if (keyed) moved.push([rawAnnotationKey(key.slice('raw:'.length)), fields]);
    else next[key] = fields;
    changed ||= keyed || dropped.length > 0;
  }
  for (const [key, fields] of moved) next[key] = Object.assign({}, fields, next[key]);
  return changed ? next : null;
}

/**
 * Edit the persisted envelope so fields filtered from memory survive the scrub.
 * Reading through the hydration guard would also reset its rejection verdict.
 */
async function scrubSavedState(
  owner: string,
  store: {
    getState: () => object;
    setState: (state: object) => unknown;
    persist: { getOptions: () => { name?: string } };
  },
  patch: (state: Record<string, unknown>) => object | null,
  assertActiveProfile: () => void
): Promise<boolean> {
  const name = store.persist.getOptions().name;
  if (!name) throw new Error('Missing store name');
  const storage = createProfileScopedStorage(owner);
  const live = store.getState();
  const check = () => {
    assertActiveProfile();
    if (live !== store.getState()) throw new Error(`${name} changed during cleanup`);
  };
  const raw = await storage.getItem(name);
  check();
  if (raw === null) return false;
  const saved: unknown = JSON.parse(raw);
  if (!isRecord(saved) || !isRecord(saved.state)) return false;
  const changes = patch(saved.state);
  if (changes) {
    const cleaned = JSON.stringify({ ...saved, state: { ...saved.state, ...changes } });
    await storage.setItem(name, cleaned);
    if ((await storage.getItem(name)) !== cleaned)
      throw new Error(`${name} cleanup did not read back`);
    check();
  }
  // Also handles a retry after the disk write landed but memory was not updated.
  const liveChanges = isRecord(live) && patch(live);
  if (liveChanges) withSkippedPersistWrites(() => store.setState(liveChanges));
  return changes !== null;
}

async function blankSavedPrivateKeyText(assertActiveProfile: () => void): Promise<void> {
  await Promise.all([whenLoaded(useScanHistoryStore), whenLoaded(useTransactionAnnotationStore)]);
  assertActiveProfile();
  const owner = activePubkey();
  if (!owner) throw new Error('No profile for saved scan cleanup');
  const scans = await scrubSavedState(
    owner,
    useScanHistoryStore,
    (state) => {
      const entries = Array.isArray(state.entries) && blankKeyTextInScans(state.entries);
      return entries ? { entries } : null;
    },
    assertActiveProfile
  );
  assertActiveProfile();
  const annotations = await scrubSavedState(
    owner,
    useTransactionAnnotationStore,
    (state) => {
      const cleaned = isRecord(state.annotations) && blankKeyTextInAnnotations(state.annotations);
      return cleaned ? { annotations: cleaned } : null;
    },
    assertActiveProfile
  );
  storeLog.info('migrations.data.key_text_blanked', { scans, annotations });
}
