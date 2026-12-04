/** @jest-environment node */
import {
  globalRowsWrittenByMigrations,
  runGlobalMigrations,
} from '@/shared/lib/migrations/globalMigrations';

import { RESTORE_STATUSES, needsRestoreDecision } from '@/shared/stores/global/walletRestorePhase';
import { z } from 'zod';

/** The two fields the restore gate reads, as the lifecycle store's schema reads them. */
const PersistedLifecycle = z.object({
  seedCreatedAt: z.number().int().nonnegative().nullable(),
  restoreStatus: z.enum(RESTORE_STATUSES),
});

type StorageMap = Record<string, string>;
let mockStorage: StorageMap = {};
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(async (key: string) => mockStorage[key] ?? null),
  setItem: jest.fn(async (key: string, value: string) => {
    mockStorage[key] = value;
  }),
  removeItem: jest.fn(async (key: string) => {
    delete mockStorage[key];
  }),
}));
jest.mock('@/shared/lib/logger', () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

/** Storage that loses the writes to `dropped` without an error. */
const AsyncStorage = jest.requireMock<{ setItem: jest.Mock }>(
  '@react-native-async-storage/async-storage'
);
function dropWritesTo(dropped: string) {
  AsyncStorage.setItem.mockImplementation(async (key: string, value: string) => {
    if (key !== dropped) mockStorage[key] = value;
  });
}
afterEach(() => {
  AsyncStorage.setItem.mockImplementation(async (key: string, value: string) => {
    mockStorage[key] = value;
  });
});

const COMPLETED_KEY = 'global-migrations-completed';
const STAMP = 'wallet-lifecycle-stamp-existing-users-v1';
const OTHERS_DONE = ['index-to-pubkey-keys-v2', 'legacy-global-theme-to-profile-v1'];
const onboarded = JSON.stringify({ state: { hasSeenOnboarding: true }, version: 4 });

/** Run with the stamp migration not yet recorded, as on first upgrade or a replay. */
async function runStamp(store: StorageMap): Promise<StorageMap> {
  mockStorage = { [COMPLETED_KEY]: JSON.stringify(OTHERS_DONE), ...store };
  await runGlobalMigrations();
  return mockStorage;
}

const lifecycle = (state: Record<string, unknown>) => JSON.stringify({ state, version: 1 });

it('stamps an upgrader who has no lifecycle record, so they skip the restore gate', async () => {
  const after = await runStamp({ 'settings-store': onboarded });

  const stamped = JSON.parse(after['wallet-lifecycle']!).state;
  expect(typeof stamped.seedCreatedAt).toBe('number');
  expect(stamped.restoreStatus).toBe('not-needed');
});

it('stamps an upgrader whose store wrote its defaults before the migration ran', async () => {
  const after = await runStamp({
    'settings-store': onboarded,
    'wallet-lifecycle': lifecycle({ seedCreatedAt: null, restoreStatus: 'unknown' }),
  });

  expect(JSON.parse(after['wallet-lifecycle']!).state.restoreStatus).toBe('not-needed');
});

it.each(['pending', 'in-progress', 'failed', 'complete'])(
  'leaves a wallet whose restore is %s exactly as it was when the migration is replayed',
  async (restoreStatus) => {
    // Recovery writes this record with `seedCreatedAt: null`. A replay happens
    // when the completion marker cannot be read. Stamping here would mark the
    // restore as not needed and let the wallet skip it.
    const recorded = lifecycle({ seedCreatedAt: null, restoreStatus, lastRestoreAt: null });

    const after = await runStamp({ 'settings-store': onboarded, 'wallet-lifecycle': recorded });

    expect(after['wallet-lifecycle']).toBe(recorded);
  }
);

describe('a lifecycle record that is not JSON', () => {
  // Half a record: what a write cut short leaves. The store cannot load it,
  // and the app would stop on the storage retry screen on every launch.
  const DAMAGED = '{"state":{"seedCreatedAt":null,"restoreStatus":"pend';
  const SIDE = 'wallet-lifecycle:unreadable';
  const SIDE_2 = 'wallet-lifecycle:unreadable:2';

  it.each([
    ['finished onboarding', { 'settings-store': onboarded }],
    ['has no saved settings', {}],
  ])(
    'is copied aside, then replaced by an undecided record, for a person who %s',
    async (_who, settings) => {
      const after = await runStamp({ ...settings, 'wallet-lifecycle': DAMAGED });

      expect(after[SIDE]).toBe(DAMAGED);
      // What the damaged record said is unknown, so nothing is claimed: no
      // seed date and no restore decision. The restore gate then decides, and
      // with a phrase in the keychain and no seed date it asks for a restore
      // (`restoreGateDecision.test.tsx`).
      const record = PersistedLifecycle.parse(JSON.parse(after['wallet-lifecycle']!).state);
      expect(record.seedCreatedAt).toBeNull();
      expect(needsRestoreDecision(record.restoreStatus)).toBe(true);
      expect([...globalRowsWrittenByMigrations()]).toContain('wallet-lifecycle');
    }
  );

  it('goes to the second place when an earlier copy holds other bytes', async () => {
    const after = await runStamp({
      'settings-store': onboarded,
      'wallet-lifecycle': DAMAGED,
      [SIDE]: 'an earlier unreadable record',
    });

    expect(after[SIDE]).toBe('an earlier unreadable record');
    expect(after[SIDE_2]).toBe(DAMAGED);
    expect(JSON.parse(after['wallet-lifecycle']!).state.restoreStatus).toBe('unknown');
  });

  it('is left as it is, and the migration fails, when the copy does not read back', async () => {
    dropWritesTo(SIDE);

    await expect(
      runStamp({ 'settings-store': onboarded, 'wallet-lifecycle': DAMAGED })
    ).rejects.toThrow('wallet-lifecycle');

    expect(mockStorage['wallet-lifecycle']).toBe(DAMAGED);
    // Not recorded as done: the next launch tries again.
    expect(JSON.parse(mockStorage[COMPLETED_KEY]!)).not.toContain(STAMP);
  });

  it('is left as it is, and the migration fails, when both places hold other bytes', async () => {
    const before = {
      'settings-store': onboarded,
      'wallet-lifecycle': DAMAGED,
      [SIDE]: 'an earlier unreadable record',
      [SIDE_2]: 'another unreadable record',
    };

    await expect(runStamp(before)).rejects.toThrow('wallet-lifecycle');

    const { [COMPLETED_KEY]: done, ...rest } = mockStorage;
    expect(rest).toEqual(before);
    expect(JSON.parse(done!)).not.toContain(STAMP);
  });
});

describe('an install from before the onboarding flag (0.0.61 and earlier)', () => {
  // stores/settingsStore.ts:386@a838d5bc3: the accepted terms, and no `hasSeenOnboarding` key.
  const accepted = { termsAccepted: true, date: '2025-03-02T10:00:00.000Z' };
  const settings = (state: Record<string, unknown>, version = 0) =>
    JSON.stringify({ state: { language: 'en', ...state }, version });

  it('is stamped from its accepted terms, and its settings are left as they were', async () => {
    const saved = settings({ termsAccepted: accepted });

    const after = await runStamp({ 'settings-store': saved });

    const stamped = JSON.parse(after['wallet-lifecycle']!).state;
    expect(typeof stamped.seedCreatedAt).toBe('number');
    expect(stamped.restoreStatus).toBe('not-needed');
    // The flag is the settings store's to add, in its own `migrate`.
    expect(after['settings-store']).toBe(saved);
  });

  it('reports the lifecycle row as written, for the caller to load again', async () => {
    await runStamp({ 'settings-store': settings({ termsAccepted: accepted }) });

    expect([...globalRowsWrittenByMigrations()]).toContain('wallet-lifecycle');
  });

  it('is not stamped when the terms were never accepted', async () => {
    const after = await runStamp({ 'settings-store': settings({ termsAccepted: null }) });

    expect(after['wallet-lifecycle']).toBeUndefined();
  });

  it('is left alone when a restore has already been asked for', async () => {
    const recorded = lifecycle({ seedCreatedAt: null, restoreStatus: 'pending' });

    const after = await runStamp({
      'settings-store': settings({ termsAccepted: accepted }),
      'wallet-lifecycle': recorded,
    });

    expect(after['wallet-lifecycle']).toBe(recorded);
  });
});

describe('an install that is not an existing wallet', () => {
  it('writes nothing for a reinstall: the keychain survived and storage is empty', async () => {
    const after = await runStamp({});

    expect(after['wallet-lifecycle']).toBeUndefined();
    expect(after['settings-store']).toBeUndefined();
  });

  it('does not stamp a release with the flag that accepted the terms and has not finished onboarding', async () => {
    // 0.0.62 on always saves the key. This is a new install part-way through
    // setup, or a reinstall the gate has yet to send to restore.
    const midSetup = JSON.stringify({
      state: {
        termsAccepted: { termsAccepted: true, date: '2026-01-01T00:00:00.000Z' },
        hasSeenOnboarding: false,
      },
      version: 4,
    });

    const after = await runStamp({ 'settings-store': midSetup });

    expect(after['wallet-lifecycle']).toBeUndefined();
    expect(after['settings-store']).toBe(midSetup);
  });
});
