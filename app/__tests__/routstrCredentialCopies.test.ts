/**
 * @jest-environment node
 */

/* eslint-disable @typescript-eslint/no-require-imports */

/**
 * An AI wallet whose plain copy and keychain copy hold different keys.
 *
 * A release from before the keychain vault (0.1.3) that runs again after a
 * later one saves its own key in plain text beside a vault it cannot see. The
 * store then refuses to load, so neither copy is replaced unseen, and says so;
 * nothing is joined until the person taps Fix on the recovery screen. These
 * run the real store, adapter, vault, scoped storage, migrations and sweep
 * over in-memory storage, with the wallet and the nodes stood in.
 */
import { ACCOUNTS } from './releaseFixtures/format';

const mockAsync = new Map<string, string>();
const mockSecure = new Map<string, string>();
let mockFailSecureWrite = false;

jest.mock('@react-native-async-storage/async-storage', () => {
  const storage = {
    getItem: async (key: string) => mockAsync.get(key) ?? null,
    setItem: async (key: string, value: string) => void mockAsync.set(key, value),
    removeItem: async (key: string) => void mockAsync.delete(key),
    getAllKeys: async () => [...mockAsync.keys()],
  };
  return { __esModule: true, default: storage, ...storage };
});
jest.mock('expo-secure-store', () => ({
  getItemAsync: async (key: string) => mockSecure.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    if (mockFailSecureWrite) throw new Error('full');
    mockSecure.set(key, value);
  },
  deleteItemAsync: async (key: string) => void mockSecure.delete(key),
}));
jest.mock('@/shared/lib/loggerFile', () => ({
  applyFileLogging: () => {},
  exportLogFile: async () => null,
  clearLogFile: () => {},
  getLogFileInfo: () => null,
}));
jest.mock('@/shared/lib/cashu/manager', () => {
  const manager = { ops: { receive: { prepare: jest.fn(), execute: jest.fn() } } };
  return { CocoManager: { peekInstance: () => manager } };
});

// The first cold start compiles the whole store graph.
jest.setTimeout(60_000);

const OWNER = ACCOUNTS[0].pubkey;
const OWN_KEY = `routstr-store:profile:${OWNER}`;
const NODE_A = 'https://a.example';
const NODE_B = 'https://b.example';
const RELEASED_DEFAULT_NODE = 'https://api.routstr.com';

/** Saves are not awaited by zustand; every double here settles on microtasks. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 40; turn++) await new Promise((resolve) => setImmediate(resolve));
}

async function coldStart() {
  jest.resetModules();
  const routstr =
    require('@/shared/stores/profile/routstrStore') as typeof import('@/shared/stores/profile/routstrStore');
  const { runGlobalMigrations } =
    require('@/shared/lib/migrations/globalMigrations') as typeof import('@/shared/lib/migrations/globalMigrations');
  const { signalMigrationsComplete } =
    require('@/shared/lib/cashu/profileScopedStorage') as typeof import('@/shared/lib/cashu/profileScopedStorage');
  const { whenLoaded } =
    require('@/shared/lib/persist/hydrationOutcome') as typeof import('@/shared/lib/persist/hydrationOutcome');
  const { useProfileStore } =
    require('@/shared/stores/global/profileStore') as typeof import('@/shared/stores/global/profileStore');
  const { collectRoutstrLeftovers } =
    require('@/shared/lib/routstr/recovery') as typeof import('@/shared/lib/routstr/recovery');

  await runGlobalMigrations();
  signalMigrationsComplete();
  const loaded = await whenLoaded(routstr.useRoutstrStore, { orFailed: true });
  await settle();
  return {
    store: routstr.useRoutstrStore,
    fix: routstr.keepBothRoutstrCredentialCopies,
    loaded,
    addAccountZero: async () => {
      useProfileStore.getState().addProfile(0, OWNER);
      await settle();
    },
    /** One "Collect AI leftovers" pass with every node unreachable: who was asked, with what. */
    sweep: async () => {
      const asked: string[] = [];
      // eslint-disable-next-line no-restricted-properties -- restore seam for the stub
      const realFetch = global.fetch;
      // eslint-disable-next-line no-restricted-properties -- test seam for the sweep
      global.fetch = (async (url: string, init: { headers: Record<string, string> }) => {
        asked.push(`${init.headers.Authorization ?? init.headers['X-Cashu']} -> ${url}`);
        return new Response('{}', { status: 503 });
      }) as unknown as typeof fetch;
      try {
        await collectRoutstrLeftovers();
      } finally {
        // eslint-disable-next-line no-restricted-properties -- restore seam for the stub
        global.fetch = realFetch;
      }
      return asked.sort();
    },
  };
}

type Row = Record<string, unknown>;

/**
 * What a later release saved (the keys in the vault), then what 0.1.3 wrote
 * over the plain copy when it ran again: a version-1 blob with its own keys.
 *
 * The later release is launched twice. A load files the live key under its
 * node as a recovery row, and the next save puts that row in the vault.
 */
async function copiesThatDisagree(laterRelease: Row, olderRelease: Row) {
  const first = await coldStart();
  await first.addAccountZero();
  first.store.setState(laterRelease);
  await settle();
  (await coldStart()).store.setState({ selectedModel: 'gpt-4o' });
  await settle();
  const older = JSON.stringify({ version: 1, state: { sessions: [], ...olderRelease } });
  mockAsync.set(OWN_KEY, older);
  return { older, vault: new Map(mockSecure) };
}

const archived = (apiKey: string, more: Row = {}) => ({
  apiKey,
  lastKnownBalanceMsats: 7,
  archivedAt: 1,
  reclaimedAt: null,
  ...more,
});
const issuers = (
  store: {
    getState: () => {
      legacyAccounts: Record<string, { apiKey: string; nodeBaseUrl?: string | null }>;
    };
  },
  key: string
) =>
  Object.entries(store.getState().legacyAccounts)
    .filter(([, row]) => row.apiKey === key)
    .map(([mapKey, row]) => row.nodeBaseUrl ?? mapKey);

beforeEach(() => {
  mockAsync.clear();
  mockSecure.clear();
  mockFailSecureWrite = false;
  // The logger prints every entry.
  for (const method of ['log', 'info', 'debug', 'warn', 'error'] as const) {
    jest.spyOn(console, method).mockImplementation(() => {});
  }
});
afterEach(() => jest.restoreAllMocks());

it('says the copies disagree, and joins nothing until asked', async () => {
  const { older, vault } = await copiesThatDisagree(
    { apiKey: 'sk-later', nodeBaseUrl: NODE_A },
    { apiKey: 'sk-older', nodeBaseUrl: NODE_B }
  );

  const { store, loaded, sweep } = await coldStart();

  expect(loaded).toBe(false);
  expect(store.getState().credentialCopiesDisagree).toBe(true);
  expect(store.getState().apiKey).toBeNull();
  expect(await sweep()).toEqual([]);
  expect(mockAsync.get(OWN_KEY)).toBe(older);
  expect(new Map(mockSecure)).toEqual(vault);
});

it('does not say so for an AI wallet whose copies agree', async () => {
  const first = await coldStart();
  await first.addAccountZero();
  first.store.setState({ apiKey: 'sk-later', nodeBaseUrl: NODE_A });
  await settle();

  const { store, loaded } = await coldStart();

  expect(loaded).toBe(true);
  expect(store.getState().credentialCopiesDisagree).toBe(false);
});

it('keeps both live keys after the fix, each asked only at the node its own copy names', async () => {
  await copiesThatDisagree(
    { apiKey: 'sk-later', nodeBaseUrl: NODE_A },
    { apiKey: 'sk-older', nodeBaseUrl: NODE_B }
  );
  const { store, fix, sweep } = await coldStart();

  await fix();
  await settle();

  expect(store.getState().credentialCopiesDisagree).toBe(false);
  expect(store.getState()).toMatchObject({ apiKey: 'sk-older', nodeBaseUrl: NODE_B });
  expect(issuers(store, 'sk-older')).toEqual([NODE_B]);
  // The later release archived its live key under its node when it loaded.
  expect(issuers(store, 'sk-later')).toEqual([NODE_A]);
  expect(await sweep()).toEqual([
    `Bearer sk-later -> ${NODE_A}/v1/balance/refund`,
    `Bearer sk-older -> ${NODE_B}/v1/balance/refund`,
  ]);
  expect(mockAsync.get(OWN_KEY)).not.toContain('sk-older');
});

it('never sends the vault’s live key to the plain copy’s node, or to the old default node', async () => {
  // The plain copy has recovery rows, no live key, and names another node.
  await copiesThatDisagree(
    { apiKey: 'sk-later', nodeBaseUrl: NODE_A },
    { nodeBaseUrl: NODE_B, legacyAccounts: { [NODE_B]: archived('sk-old') } }
  );
  let next = await coldStart();
  await next.fix();
  await settle();

  expect(next.store.getState().apiKey).toBeNull();
  expect(issuers(next.store, 'sk-later')).toEqual([NODE_A]);
  expect(await next.sweep()).toEqual([
    `Bearer sk-later -> ${NODE_A}/v1/balance/refund`,
    `Bearer sk-old -> ${NODE_B}/v1/balance/refund`,
  ]);

  // The same, with a plain copy that names no node: 0.1.3 meant its default by that.
  mockAsync.clear();
  mockSecure.clear();
  await copiesThatDisagree(
    { apiKey: 'sk-later', nodeBaseUrl: NODE_A },
    { nodeBaseUrl: null, legacyAccounts: { [NODE_B]: archived('sk-old') } }
  );
  next = await coldStart();
  await next.fix();
  await settle();

  expect(issuers(next.store, 'sk-later')).toEqual([NODE_A]);
  expect((await next.sweep()).join()).not.toContain(RELEASED_DEFAULT_NODE);
});

it('keeps a vault key that no row names under no node, and sends it nowhere', async () => {
  // Written straight to the vault: a live key saved before any load archived it.
  const first = await coldStart();
  await first.addAccountZero();
  const { createSecureVault } =
    require('@/shared/lib/persist/secureVault') as typeof import('@/shared/lib/persist/secureVault');
  await createSecureVault(OWNER, 'routstr-store').write(
    JSON.stringify({ apiKey: 'sk-later', legacyAccounts: {}, pendingPayments: {} })
  );
  mockAsync.set(
    OWN_KEY,
    JSON.stringify({ version: 1, state: { sessions: [], apiKey: 'sk-older', nodeBaseUrl: NODE_B } })
  );
  const { store, fix, sweep } = await coldStart();

  await fix();
  await settle();

  expect(issuers(store, 'sk-later')).toEqual(['unknown']);
  expect(await sweep()).toEqual([`Bearer sk-older -> ${NODE_B}/v1/balance/refund`]);
});

it('still asks for a key that only one copy marks collected', async () => {
  await copiesThatDisagree(
    { legacyAccounts: { [NODE_A]: archived('sk-old', { reclaimedAt: 5 }) } },
    { legacyAccounts: { [NODE_A]: archived('sk-old') } }
  );
  const { store, fix, sweep } = await coldStart();

  await fix();
  await settle();

  expect(store.getState().legacyAccounts[NODE_A]).toMatchObject({ reclaimedAt: null });
  expect(await sweep()).toEqual([`Bearer sk-old -> ${NODE_A}/v1/balance/refund`]);
});

it('keeps the unfinished payments of both copies', async () => {
  const payment = (encoded: string, nodeBaseUrl: string) => ({
    encoded,
    nodeBaseUrl,
    operationId: `op-${encoded}`,
    startedAt: 1,
  });
  await copiesThatDisagree(
    { pendingPayments: { one: payment('cashuB-later', NODE_A) } },
    { pendingPayments: { one: payment('cashuB-older', NODE_B) } }
  );
  const { fix, sweep } = await coldStart();

  await fix();
  await settle();

  expect(await sweep()).toEqual([
    `cashuB-later -> ${NODE_A}/v1/balance/refund`,
    `cashuB-older -> ${NODE_B}/v1/balance/refund`,
  ]);
});

it('saves again after the fix, and loads without it on the next launch', async () => {
  await copiesThatDisagree(
    { apiKey: 'sk-later', nodeBaseUrl: NODE_A },
    { apiKey: 'sk-older', nodeBaseUrl: NODE_B }
  );
  const { store, fix } = await coldStart();
  await fix();
  await settle();

  store.getState().markAccountReclaimed(NODE_B);
  await settle();

  const next = await coldStart();
  expect(next.loaded).toBe(true);
  expect(next.store.getState().credentialCopiesDisagree).toBe(false);
  expect(next.store.getState().legacyAccounts[NODE_B]).toMatchObject({
    apiKey: 'sk-older',
    reclaimedAt: expect.any(Number),
  });
  expect(issuers(next.store, 'sk-later')).toEqual([NODE_A]);
});

it('changes neither copy when the keychain cannot be written, and still says they disagree', async () => {
  const { older, vault } = await copiesThatDisagree(
    { apiKey: 'sk-later', nodeBaseUrl: NODE_A },
    { apiKey: 'sk-older', nodeBaseUrl: NODE_B }
  );
  const { store, fix } = await coldStart();
  mockFailSecureWrite = true;

  await expect(fix()).rejects.toThrow();
  await settle();

  expect(store.getState().credentialCopiesDisagree).toBe(true);
  expect(mockAsync.get(OWN_KEY)).toBe(older);
  expect(new Map(mockSecure)).toEqual(vault);
});

it.each([
  ['explicit', NODE_A, NODE_A],
  ['version-1 default', null, RELEASED_DEFAULT_NODE],
] as const)(
  'asks the %s issuer again for the plain live key after Fix and restart',
  async (_, savedNode, issuer) => {
    await copiesThatDisagree(
      {
        legacyAccounts: {
          [issuer]: archived('sk-live', { reclaimedAt: 5 }),
          [NODE_B]: archived('sk-live', { reclaimedAt: 7 }),
        },
      },
      { apiKey: 'sk-live', nodeBaseUrl: savedNode }
    );
    const app = await coldStart();
    expect(app.loaded).toBe(false);
    await app.fix();
    await settle();
    app.store.setState({ selectedModel: 'saved' });
    await settle();

    const next = await coldStart();
    expect(next.loaded).toBe(true);
    expect(await next.sweep()).toEqual([`Bearer sk-live -> ${issuer}/v1/balance/refund`]);
    expect(next.store.getState().legacyAccounts[NODE_B].reclaimedAt).toBe(7);
  }
);

it('retains every collected credential from both copies on migration and later saves', async () => {
  const accounts = (prefix: string) =>
    Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [
        `https://${prefix}-${i}.example`,
        archived(`sk-${prefix}-${i}`, { reclaimedAt: i }),
      ])
    );
  const vault = accounts('vault');
  const plain = accounts('plain');
  await copiesThatDisagree({ legacyAccounts: vault }, { legacyAccounts: plain });
  const app = await coldStart();
  expect(app.loaded).toBe(false);
  await app.fix();
  await settle();
  const expected = { ...vault, ...plain };
  const afterFix = await coldStart();
  expect(afterFix.loaded).toBe(true);
  expect(afterFix.store.getState().legacyAccounts).toMatchObject(expected);

  afterFix.store.setState({ selectedModel: 'saved' });
  await settle();
  const afterSave = await coldStart();
  expect(afterSave.loaded).toBe(true);
  expect(afterSave.store.getState()).toMatchObject({
    selectedModel: 'saved',
    legacyAccounts: expected,
  });
});

it('loads equivalent nonempty credential copies with different map and field order', async () => {
  const a = archived('sk-a');
  const b = archived('sk-b');
  await copiesThatDisagree(
    { legacyAccounts: { [NODE_A]: a, [NODE_B]: b } },
    {
      legacyAccounts: {
        [NODE_B]: { nodeBaseUrl: null, ...b },
        [NODE_A]: { nodeBaseUrl: null, ...a },
      },
    }
  );
  const next = await coldStart();
  expect(next.loaded).toBe(true);
  expect(next.store.getState().credentialCopiesDisagree).toBe(false);
  expect(await next.sweep()).toEqual([
    `Bearer sk-a -> ${NODE_A}/v1/balance/refund`,
    `Bearer sk-b -> ${NODE_B}/v1/balance/refund`,
  ]);
});
