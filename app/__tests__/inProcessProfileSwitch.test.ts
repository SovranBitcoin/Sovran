/* eslint-disable @typescript-eslint/no-require-imports */
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { nsecEncode } from 'nostr-tools/nip19';
import { getPublicKey } from 'nostr-tools/pure';
import type { persistRegistry as Registry } from '@/shared/lib/persist/persistConfig';
import type * as AccountRegistry from '@/shared/lib/account/accountRegistry';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('@/shared/lib/nostr/accountIntegrity', () => ({
  ...jest.requireActual('@/shared/lib/nostr/accountIntegrity'),
  storedPhraseDerivesAccount: jest.fn(async () => true),
}));
jest.mock('@/shared/lib/nostr/secureStorage', () => ({
  readSensitiveValue: jest.fn().mockResolvedValue(null),
  writeSensitiveValue: jest.fn().mockResolvedValue(undefined),
  retrieveMnemonic: jest.fn().mockResolvedValue(null),
  storeMnemonic: jest.fn(),
  storeImportedNsec: jest.fn().mockResolvedValue(true),
  prepareSecureDataReset: jest.fn(),
  getMnemonic: jest.fn().mockResolvedValue(null),
  getNostrKeys: jest.fn().mockResolvedValue(null),
  getAccountKeys: jest.fn().mockResolvedValue(null),
  getPrivateKey: jest.fn().mockResolvedValue(null),
}));
jest.mock('@/shared/providers/NostrKeysProvider', () => ({ useNostrKeysContext: jest.fn() }));
// No relay sockets: the client under test opens none.
jest.mock('@/shared/ndk', () => ({ relays: [] }));
jest.mock('@/shared/lib/nostr/outbox/useOwnRelayListSync', () => ({
  useOwnRelayListSync: jest.fn(),
}));
jest.mock('@/runtime/initializationStages', () => ({
  useInitializationStage: jest.fn(),
}));
jest.mock('expo-image-manipulator', () => ({
  SaveFormat: { JPEG: 'jpeg' },
  ImageManipulator: {
    manipulate: jest.fn(() => ({
      resize: jest.fn(),
      renderAsync: async () => ({
        saveAsync: async () => ({ base64: 'ACCOUNT_A_CANARY_5d71', width: 1, height: 1 }),
      }),
    })),
  },
}));
jest.mock('expo-asset', () => ({ Asset: { fromModule: () => ({ uri: 'mock-asset' }) } }));
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn().mockResolvedValue(null),
  setItemAsync: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/shared/lib/profile/appRestart', () => ({ restartApp: jest.fn(() => true) }));
jest.mock('@/shared/lib/cashu/manager', () => ({
  CocoManager: {
    cleanup: jest.fn().mockResolvedValue(undefined),
    isReadyForCleanup: jest.fn(() => true),
    getCleanupReadiness: jest.fn(() => ({ ready: true })),
  },
}));
jest.mock('@/shared/lib/logger', () => {
  const noop = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    isLevelEnabled: () => false,
  };
  const logger = { ...noop, child: () => noop };
  return {
    log: logger,
    storeLog: noop,
    nostrLog: noop,
    cashuLog: noop,
    apiLog: noop,
    bitchatLog: noop,
    wnLog: noop,
    paymentLog: noop,
    aiLog: noop,
    walletLog: noop,
    initLog: jest.fn(),
    applyFileLogging: jest.fn(),
    redactError: () => 'redacted',
    monotonicNow: () => Date.now(),
  };
});

async function setup() {
  jest.resetModules();
  const storage = require('@react-native-async-storage/async-storage');
  const { useProfileStore } = require('@/shared/stores/global/profileStore');
  const { useSettingsStore } = require('@/shared/stores/global/settingsStore');
  const scoped = require('@/shared/lib/cashu/profileScopedStorage');
  const protocol = {
    ...require('@/shared/lib/profile/inProcessProfileSwitch'),
    ...require('@/shared/lib/account/accountRegistry'),
  };
  const { persistRegistry } = require('@/shared/lib/persist/persistConfig') as {
    persistRegistry: typeof Registry;
  };
  const { liveStores, declaredStores, accountHolders } =
    require('@/shared/lib/account/accountRegistry') as typeof AccountRegistry;
  const {
    switchToExistingProfile,
    createAndSwitchProfile,
    importAndSwitchProfile,
  } = require('@/shared/lib/profile/profileSessionOrchestrator');
  const { restartApp } = require('@/shared/lib/profile/appRestart');
  const { CocoManager } = require('@/shared/lib/cashu/manager');
  const suspend = jest.fn().mockResolvedValue(undefined);
  const resume = jest.fn().mockResolvedValue(undefined);
  protocol.registerProfileSwitchBoundary({ suspend, resume });
  await storage.clear();
  await useProfileStore.persist.rehydrate();
  await useSettingsStore.persist.rehydrate();
  useProfileStore.setState({
    activeAccountIndex: 0,
    profiles: [
      { accountIndex: 0, pubkey: 'a'.repeat(64), addedAt: 1 },
      { accountIndex: 1, pubkey: 'b'.repeat(64), addedAt: 2 },
    ],
  });
  scoped.signalMigrationsComplete();
  return {
    storage,
    useProfileStore,
    useSettingsStore,
    scoped,
    protocol,
    persistRegistry,
    liveStores,
    declaredStores,
    accountHolders,
    switchToExistingProfile,
    createAndSwitchProfile,
    importAndSwitchProfile,
    restartApp,
    CocoManager,
    suspend,
    resume,
  };
}

afterEach(() => jest.useRealTimers());

it('still parses missing and invalid legacy fields', async () => {
  const { useSettingsStore, storage } = await setup();
  const options = useSettingsStore.persist.getOptions();
  const old = options.partialize(useSettingsStore.getInitialState());
  delete old.inProcessProfileSwitch;
  old.hasSeenOnboarding = true;
  for (const state of [old, { ...old, inProcessProfileSwitch: 'invalid' }]) {
    await storage.setItem('settings-store', JSON.stringify({ state, version: options.version }));
    await useSettingsStore.persist.rehydrate();
    expect(useSettingsStore.getState().inProcessProfileSwitch).toBe(false);
    expect(useSettingsStore.getState().hasSeenOnboarding).toBe(true);
  }
});

it('switches in process after hydrating an upgrade with the old opt-in off', async () => {
  const env = await setup();
  const { asyncStorage } = require('./releaseFixtures/E20-0.1.4.upgraded.json');
  const savedSettings = asyncStorage['settings-store'];
  expect(savedSettings.state.inProcessProfileSwitch).toBe(false);
  expect(savedSettings.state.restartOnProfileSwitch).toBeUndefined();
  await env.storage.setItem('settings-store', JSON.stringify(savedSettings));
  await env.useSettingsStore.persist.rehydrate();

  expect(await env.switchToExistingProfile({ accountIndex: 1 })).toBe(true);
  expect(env.CocoManager.cleanup).toHaveBeenCalledWith({ requireSuccess: true });
  expect(env.useProfileStore.getState().activeAccountIndex).toBe(1);
  expect(env.useSettingsStore.getState().restartOnProfileSwitch).toBe(false);
  expect(env.resume).toHaveBeenCalledTimes(1);
  expect(env.restartApp).not.toHaveBeenCalled();
});

it.each([false, true])('creates a profile with teardown failure = %s', async (fails) => {
  const env = await setup();
  if (fails) env.CocoManager.cleanup.mockRejectedValueOnce(new Error('close failed'));
  const controls = { resetStages: jest.fn(), cancelResetStages: jest.fn() };
  require('@/shared/lib/profile/profileTransition').registerTransitionControls(controls);
  const pubkey = 'c'.repeat(64);

  expect(await env.createAndSwitchProfile({ getKeysForAccount: async () => ({ pubkey }) })).toBe(
    true
  );
  expect(controls.resetStages).toHaveBeenCalledWith({ keepStagesThatOutliveAccount: true });
  expect(env.CocoManager.cleanup).toHaveBeenCalledWith({ requireSuccess: true });
  expect(env.useProfileStore.getState().activeAccountIndex).toBe(fails ? 0 : 2);
  expect(JSON.parse(await env.storage.getItem('profile-store')).state).toMatchObject({
    activeAccountIndex: 2,
    profiles: expect.arrayContaining([expect.objectContaining({ accountIndex: 2, pubkey })]),
  });
  expect(env.restartApp).toHaveBeenCalledTimes(fails ? 1 : 0);
  expect(env.resume).toHaveBeenCalledTimes(fails ? 0 : 1);
  expect(controls.cancelResetStages).toHaveBeenCalledTimes(fails ? 0 : 1);
});

it('imports a profile and releases the in-process transition', async () => {
  const env = await setup();
  const key = new Uint8Array(32).fill(7);
  const pubkeyHex = getPublicKey(key);
  const accountIndex = Number(BigInt(`0x${pubkeyHex}`) % 0x80000000n);
  const nsec = nsecEncode(key);

  expect(await env.importAndSwitchProfile({ accountIndex, pubkeyHex, nsec })).toBe('switching');
  expect(env.useProfileStore.getState().activeAccountIndex).toBe(accountIndex);
  expect(env.CocoManager.cleanup).toHaveBeenCalledWith({ requireSuccess: true });
  expect(env.resume).toHaveBeenCalledTimes(1);
  expect(env.restartApp).not.toHaveBeenCalled();
  expect(await env.switchToExistingProfile({ accountIndex: 0 })).toBe(true);
  expect(env.useProfileStore.getState().activeAccountIndex).toBe(0);
});

it.each(['developer setting', 'stopped account'])(
  'restarts when requested by the %s',
  async (reason) => {
    const env = await setup();
    const fromStoppedAccount = reason === 'stopped account';
    if (!fromStoppedAccount) env.useSettingsStore.getState().setRestartOnProfileSwitch(true);

    expect(await env.switchToExistingProfile({ accountIndex: 1, fromStoppedAccount })).toBe(true);
    expect(env.restartApp).toHaveBeenCalledTimes(1);
    expect(env.useProfileStore.getState().activeAccountIndex).toBe(0);
    expect(JSON.parse(await env.storage.getItem('profile-store')).state.activeAccountIndex).toBe(1);
  }
);

it.each(['disposer', 'coco', 'rehydrate'] as const)(
  '%s failure restarts with no partial B session',
  async (failure) => {
    jest.useFakeTimers();
    const env = await setup();
    if (failure === 'disposer')
      env.accountHolders.push({
        name: 'failing',
        dispose: () => {
          throw new Error('fail');
        },
      });
    if (failure === 'coco') env.CocoManager.cleanup.mockReturnValue(new Promise(() => {}));
    if (failure === 'rehydrate') {
      const { useThemeStore } = require('@/shared/stores/profile/themeStore');
      jest.spyOn(useThemeStore.persist, 'rehydrate').mockRejectedValue(new Error('fail'));
    }
    const pending = env.switchToExistingProfile({ accountIndex: 1 });
    // One step timeout, then the bounded wait for the wallet database to close
    // that precedes every restart. A cleanup that never resolves spends both.
    await jest.advanceTimersByTimeAsync(11_000);
    expect(await pending).toBe(true);
    expect(env.restartApp).toHaveBeenCalledTimes(1);
    expect(env.useProfileStore.getState().activeAccountIndex).toBe(0);
    expect(env.resume).not.toHaveBeenCalled();
    expect(JSON.parse(await env.storage.getItem('profile-store')).state.activeAccountIndex).toBe(1);
  }
);

it('drains admitted writes to A and suppresses writes while switching', async () => {
  const env = await setup();
  await env.useProfileStore.persist.rehydrate();
  const adapter = env.scoped.createProfileScopedStorage();
  const write = adapter.setItem('drain-canary', 'A');
  const block = env.scoped.blockProfilePersistWrites();
  env.useProfileStore.setState({ activeAccountIndex: 1 });
  await Promise.all([write, block]);
  await adapter.setItem('drain-canary', 'blocked');
  expect(await env.storage.getItem(`drain-canary:profile:${'a'.repeat(64)}`)).toBe('A');
  expect(await env.storage.getItem(`drain-canary:profile:${'b'.repeat(64)}`)).toBeNull();
});

it('canary resets every registered profile/session store and invokes every reachable holder', async () => {
  const env = await setup();
  for (const file of new Set(
    env.declaredStores.filter((entry) => entry.scope !== 'global').map((entry) => entry.file)
  )) {
    require(`../${file.replace(/\.tsx?$/, '')}`);
  }
  function loadHolderModules(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) loadHolderModules(path);
      else if (
        /\.tsx?$/.test(path) &&
        !/\.test\./.test(path) &&
        /registerAccountScoped\(/.test(readFileSync(path, 'utf8'))
      )
        require(path);
    }
  }
  loadHolderModules(join(__dirname, '../shared'));
  loadHolderModules(join(__dirname, '../features'));
  // Import registrations without creating a manager or opening any native database.
  jest.requireActual('@/shared/lib/cashu/manager');
  // Owner-bound budget instances are tested separately without mutating the schema canary.
  const entries = env.liveStores.filter((entry) => entry.scope !== 'global');
  const sentinel = 'ACCOUNT_A_CANARY_5d71';
  const zaps = require('@/shared/stores/runtime/pendingZapStore');
  zaps.registerPendingZap({
    meltTarget: sentinel,
    eventId: sentinel,
    eventKind: 1,
    authorPubkey: sentinel,
    contentPreview: sentinel,
    emoji: sentinel,
    comment: sentinel,
    createdAt: Date.now(),
  });
  const { nip04Cache } = require('@/shared/lib/nostr/nip04Cache');
  nip04Cache.put('a'.repeat(64), sentinel, sentinel);
  const { giftWrapCache } = require('@/shared/lib/nostr/giftWrapCache');
  giftWrapCache.cache.put('a'.repeat(64), sentinel, { senderPubkey: sentinel });
  await env.useProfileStore.persist.rehydrate();
  for (const entry of entries) {
    if (entry.store.persist) await entry.store.persist.rehydrate();
  }
  // A payment toast of account A that has left the screen and still waits for
  // its result (parked), one on screen, and one remembered as shown.
  const { paymentToasts } =
    require('@/shared/stores/runtime/paymentStatusStore') as typeof import('@/shared/stores/runtime/paymentStatusStore');
  const toastOfA = (subtitle: string) => ({
    kind: 'payment' as const,
    variant: 'receive-ecash' as const,
    mintUrl: 'https://mint.example',
    amount: 21,
    unit: 'sat',
    subtitle,
  });
  paymentToasts.start('receive:parked-of-a', toastOfA(sentinel));
  paymentToasts.report('receive:parked-of-a', 'slow', toastOfA(sentinel));
  paymentToasts.userDismissed(
    paymentToasts.views().find((view) => view.key === 'receive:parked-of-a')!.id
  );
  paymentToasts.report('receive:shown-of-a', 'done', toastOfA(sentinel));
  expect(paymentToasts.tracked().map((toast) => toast.key)).toEqual([
    'receive:parked-of-a',
    'receive:shown-of-a',
  ]);
  const originals = new Map<string, string>();
  for (const entry of entries) {
    const state = {
      ...Object(entry.store.getState()),
      __profileSwitchCanary: sentinel,
    };
    // Preserve container shapes: projections can inspect rows before the storage gate.
    for (const [key, value] of Object.entries(state)) {
      if (typeof value === 'string') state[key] = sentinel;
    }
    env.scoped.withSkippedPersistWrites(() => entry.store.setState(state as never, true));
    if (entry.persisted) {
      const config = env.persistRegistry.find((config) => config.name === entry.name)!;
      const key = `${entry.name}:profile:${'a'.repeat(64)}`;
      const blob = JSON.stringify({
        state: {
          ...Object(config.partialize(entry.store.getState() as never)),
          __profileSwitchCanary: sentinel,
        },
        version: config.version,
      });
      await env.storage.setItem(key, blob);
      originals.set(key, blob);
    }
  }
  const theme = require('@/shared/stores/profile/themeStore').useThemeStore;
  await env.storage.setItem(
    `theme-store:profile:${'b'.repeat(64)}`,
    JSON.stringify({
      state: { activeAlbumSlug: null, unitWallpapers: {}, mode: 'light' },
      version: 2,
    })
  );
  const uninspectable: Record<string, string> = {
    'cache.session-epoch':
      'A monotonic generation, not an account-data holder; disposal is observed.',
    'wallet.reusable-quote-flights': 'Package-private flights; wallet package edits are excluded.',
    'wallet.melt-target': 'Wallet closure; manager and wallet edits are excluded.',
    'wallet.cashu-seed': 'Manager-private seed; manager edits are excluded.',
  };
  const holders = [...env.accountHolders];
  for (const holder of holders) {
    expect(Boolean(holder.inspect) || Boolean(uninspectable[holder.name])).toBe(true);
  }
  expect(
    holders
      .filter((holder) => !holder.inspect)
      .map((holder) => holder.name)
      .sort()
  ).toEqual(Object.keys(uninspectable).sort());
  const holderCanaries = new Set(env.accountHolders);
  for (const holder of holderCanaries) {
    const dispose = holder.dispose;
    holder.dispose = async () => {
      await dispose();
      holderCanaries.delete(holder);
    };
  }
  expect(await env.switchToExistingProfile({ accountIndex: 1 })).toBe(true);
  expect(env.restartApp).not.toHaveBeenCalled();
  expect(env.resume).toHaveBeenCalledTimes(1);
  expect(holderCanaries.size).toBe(0);
  for (const holder of holders) if (holder.inspect) expect(holder.inspect()).toBe(true);
  require('expo-image-manipulator').ImageManipulator.manipulate.mockReturnValue({
    renderAsync: async () => ({
      saveAsync: async () => ({ base64: 'ACCOUNT_B', width: 1, height: 1 }),
    }),
  });
  // Account B never finds A's toasts: a receipt of the same amount at the same
  // mint, even under the same key, is B's own and shows B's content.
  expect(paymentToasts.tracked()).toEqual([]);
  paymentToasts.report('receive:parked-of-a', 'done', toastOfA('of account B'));
  expect(JSON.stringify(paymentToasts.tracked())).not.toContain(sentinel);
  paymentToasts.dismissAll();
  expect(zaps.peekPendingZap(sentinel)).toBeUndefined();
  expect(nip04Cache.get('a'.repeat(64), sentinel)).toBeUndefined();
  expect(giftWrapCache.cache.get('a'.repeat(64), sentinel)).toBeUndefined();
  expect(theme.getState().mode).toBe('light');
  process.stdout.write(
    JSON.stringify({
      stores: entries.length,
      holders: env.accountHolders.length,
      seededHolders: 8,
      inspectedHolders: holders.filter((holder) => holder.inspect).length,
      inspectedNames: holders.filter((holder) => holder.inspect).map((holder) => holder.name),
      uninspectable: Object.keys(uninspectable),
    }) + '\n'
  );
  for (const entry of entries) {
    expect(JSON.stringify(entry.store.getState())).not.toContain(sentinel);
    entry.store.setState(entry.store.getState() as never, true);
  }
  await env.scoped.blockProfilePersistWrites();
  for (const [key, value] of originals) expect(await env.storage.getItem(key)).toBe(value);
  for (const key of await env.storage.getAllKeys()) {
    if (key.endsWith(`:profile:${'b'.repeat(64)}`))
      expect(await env.storage.getItem(key)).not.toContain(sentinel);
  }
  expect(entries.length).toBeGreaterThan(40);
});

it('refuses captured storage without a registered disposal and restarts', async () => {
  const env = await setup();
  const { createVertexBudgetStore } = require('@/shared/stores/profile/vertexBudgetStore');
  createVertexBudgetStore('a'.repeat(64));
  const captured = env.persistRegistry.find((entry) => entry.name === 'vertex-budget-store');
  if (!captured) throw new Error('Missing budget registration');
  env.persistRegistry.push({ ...captured, store: undefined, name: 'unsupported-owner' });
  expect(await env.switchToExistingProfile({ accountIndex: 1 })).toBe(true);
  expect(env.restartApp).toHaveBeenCalledTimes(1);
  expect(env.useProfileStore.getState().activeAccountIndex).toBe(0);
  expect(env.resume).not.toHaveBeenCalled();
});

it('treats a swallowed storage rejection as failed hydration', async () => {
  const env = await setup();
  require('@/shared/stores/profile/themeStore');
  const getItem = env.storage.getItem.getMockImplementation();
  env.storage.getItem.mockImplementation((key: string) => {
    if (key === `theme-store:profile:${'b'.repeat(64)}`)
      return Promise.reject(new Error('storage unavailable'));
    return getItem(key);
  });
  expect(await env.switchToExistingProfile({ accountIndex: 1 })).toBe(true);
  expect(env.restartApp).toHaveBeenCalledTimes(1);
  expect(env.useProfileStore.getState().activeAccountIndex).toBe(0);
  expect(env.resume).not.toHaveBeenCalled();
});

it.each(['unavailable', 'throws'])(
  'keeps the switch held when the fallback restart is %s',
  async (failure) => {
    const env = await setup();
    if (failure === 'throws') {
      env.restartApp.mockImplementation(() => {
        throw new Error('reload failed');
      });
    } else {
      env.restartApp.mockReturnValue(false);
    }
    const controls = { resetStages: jest.fn(), cancelResetStages: jest.fn() };
    require('@/shared/lib/profile/profileTransition').registerTransitionControls(controls);
    env.protocol.registerProfileSwitchService('unsafe-service', () => {
      throw new Error('no teardown');
    });
    expect(await env.switchToExistingProfile({ accountIndex: 1 })).toBe(false);
    expect(env.resume).not.toHaveBeenCalled();
    expect(controls.cancelResetStages).not.toHaveBeenCalled();
    await env.scoped.createProfileScopedStorage().setItem('held-canary', 'must not write');
    expect(await env.storage.getItem(`held-canary:profile:${'a'.repeat(64)}`)).toBeNull();
  }
);

it('reports leak locations without logging payloads', async () => {
  const env = await setup();
  const { useThemeStore } = require('@/shared/stores/profile/themeStore');
  await useThemeStore.persist.rehydrate();
  const previous = 'a'.repeat(64);
  const payload = `message-content-must-not-log-${previous}`;
  env.scoped.withSkippedPersistWrites(() =>
    useThemeStore.setState({ unitWallpapers: { sat: payload } })
  );
  await env.storage.setItem('leak-fixture', payload);
  const { log } = require('@/shared/lib/logger');
  log.warn.mockClear();
  await env.protocol.checkProfileSwitchLeaks(previous);
  expect(log.warn).toHaveBeenCalledWith('profile.switch.leak', { store: 'theme-store' });
  expect(log.warn).toHaveBeenCalledWith('profile.switch.leak', { key: 'leak-fixture' });
  expect(JSON.stringify(log.warn.mock.calls)).not.toContain(payload);
  expect(JSON.stringify(log.warn.mock.calls)).not.toContain(previous);
});

/** Renders the account's Nostr client provider, ready, with a real key; returns what it exposes. */
function renderNostrClient() {
  const React = require('react');
  const { generateSecretKey, getPublicKey } = require('nostr-tools/pure');
  require('@/shared/lib/logger').useInitMount = jest.fn();
  require('@/runtime/initializationStages').useInitializationStage.mockReturnValue({
    canStart: true,
    log: jest.fn(),
    complete: jest.fn(),
    error: jest.fn(),
  });
  const privateKey = generateSecretKey();
  require('@/shared/providers/NostrKeysProvider').useNostrKeysContext.mockReturnValue({
    keys: { privateKey, pubkey: getPublicKey(privateKey) },
  });
  const { useNostrClient, useNostrClientLifecycle } = require('@/runtime/nostrClient');
  function NostrClientProvider({
    accountIndex,
    children,
  }: {
    accountIndex: number;
    children: React.ReactNode;
  }) {
    useNostrClientLifecycle(accountIndex);
    return children;
  }
  const seen: { client?: import('nostr/client').NostrClient } = {};
  function Probe() {
    seen.client = useNostrClient().client ?? seen.client;
    return null;
  }
  const element = () =>
    React.createElement(NostrClientProvider, { accountIndex: 0 }, React.createElement(Probe));
  return { seen, element };
}

it('Nostr client provider unmount closes the client and zeroes its signer', async () => {
  await setup();
  const renderer = require('react-test-renderer');
  const { seen, element } = renderNostrClient();
  let tree: ReturnType<typeof renderer.create>;
  await renderer.act(async () => {
    tree = renderer.create(element());
  });
  const client = seen.client!;
  expect(client.signer).toBeDefined();
  await renderer.act(async () => {
    tree.unmount();
  });
  expect(client.disposed).toBe(true);
  expect(client.signer).toBeUndefined();
});

it('does not merge a late account-A hydration into an empty account B', async () => {
  const env = await setup();
  const getItem = env.storage.getItem.getMockImplementation();
  let resolveOld: (blob: string) => void = () => {};
  const oldRead = new Promise<string>((resolve) => {
    resolveOld = resolve;
  });
  env.storage.getItem.mockImplementation(async (key: string) => {
    if (key === `theme-store:profile:${'a'.repeat(64)}`) return oldRead;
    if (key === `mint-store:profile:${'b'.repeat(64)}`) {
      for (let turn = 0; turn < 10; turn++) await Promise.resolve();
      return null;
    }
    return getItem(key);
  });
  require('@/shared/stores/profile/mintStore');
  const { useThemeStore } = require('@/shared/stores/profile/themeStore');
  const unsubscribe = env.useProfileStore.subscribe((state: { activeAccountIndex: number }) => {
    if (state.activeAccountIndex === 1)
      resolveOld(
        JSON.stringify({
          state: { activeAlbumSlug: 'ACCOUNT_A_CANARY', unitWallpapers: {}, mode: 'dark' },
          version: 2,
        })
      );
  });
  try {
    expect(await env.switchToExistingProfile({ accountIndex: 1 })).toBe(true);
    expect(env.restartApp).not.toHaveBeenCalled();
    expect(useThemeStore.getState().activeAlbumSlug).toBeNull();
  } finally {
    unsubscribe();
  }
});

it('strict Coco cleanup rejects swallowed teardown failures while default cleanup stays best-effort', async () => {
  await setup();
  const { CocoManager } = jest.requireActual('@/shared/lib/cashu/manager');
  const dispose = jest.fn().mockRejectedValue(new Error('dispose failed'));
  const instance = {
    dispose,
  };
  // Synthetic manager only: no native database, proofs, wallet or network.
  const open = () =>
    Reflect.set(CocoManager, 'life', {
      phase: 'ready',
      instance,
      db: { closeAsync: jest.fn().mockResolvedValue(undefined) },
    });
  open();
  await expect(CocoManager.cleanup({ requireSuccess: true })).rejects.toThrow(
    'Coco teardown incomplete'
  );
  expect(dispose).toHaveBeenCalledTimes(1);
  open();
  await expect(CocoManager.cleanup()).resolves.toBeUndefined();
  expect(dispose).toHaveBeenCalledTimes(2);
  open();
  const defaultPending = CocoManager.cleanup();
  const joinedAssertion = expect(CocoManager.cleanup({ requireSuccess: true })).rejects.toThrow(
    'Coco teardown incomplete'
  );
  await expect(defaultPending).resolves.toBeUndefined();
  await joinedAssertion;
  expect(dispose).toHaveBeenCalledTimes(3);
});

it('restarts without exposing account B when persisting the active index fails', async () => {
  const env = await setup();
  const setItem = env.storage.setItem.getMockImplementation();
  env.storage.setItem.mockImplementation((key: string, value: string) => {
    if (key === 'profile-store') return Promise.reject(new Error('write failed'));
    return setItem(key, value);
  });
  expect(await env.switchToExistingProfile({ accountIndex: 1 })).toBe(true);
  expect(env.restartApp).toHaveBeenCalledTimes(1);
  expect(env.useProfileStore.getState().activeAccountIndex).toBe(0);
  expect(env.resume).not.toHaveBeenCalled();
});

it('flushes and unregisters Vertex instances without allowing retained handles to write as B', async () => {
  const env = await setup();
  const {
    createVertexBudgetStore,
    getVertexBudgetStore,
  } = require('@/shared/stores/profile/vertexBudgetStore');
  const stores = [createVertexBudgetStore('a'.repeat(64)), getVertexBudgetStore('a'.repeat(64))];
  await Promise.all(stores.map((store) => store.persist.rehydrate()));
  stores[0].getState().reserve();
  expect(env.scoped.hasCapturedProfileStorage()).toBe(true);
  expect(await env.switchToExistingProfile({ accountIndex: 1 })).toBe(true);
  expect(env.restartApp).not.toHaveBeenCalled();
  expect(env.scoped.hasCapturedProfileStorage()).toBe(false);
  expect(env.liveStores.some((entry) => entry.name === 'vertex-budget-store')).toBe(false);
  expect(
    JSON.parse(await env.storage.getItem(`vertex-budget-store:profile:${'a'.repeat(64)}`)).state
      .used
  ).toBe(1);
  for (const store of stores) {
    expect(store.getState().reserve()).toBe(false);
    store.setState({ used: 10 });
  }
  expect(await env.storage.getItem(`vertex-budget-store:profile:${'b'.repeat(64)}`)).toBeNull();
});

it('persists a final teardown write under A before raising the reset barrier', async () => {
  const env = await setup();
  const { useThemeStore } = require('@/shared/stores/profile/themeStore');
  await useThemeStore.persist.rehydrate();
  env.CocoManager.cleanup.mockImplementation(async () => {
    useThemeStore.setState({ activeAlbumSlug: 'final-A-write' });
  });
  expect(await env.switchToExistingProfile({ accountIndex: 1 })).toBe(true);
  expect(env.restartApp).not.toHaveBeenCalled();
  expect(
    JSON.parse(await env.storage.getItem(`theme-store:profile:${'a'.repeat(64)}`)).state
      .activeAlbumSlug
  ).toBe('final-A-write');
  expect(useThemeStore.getState().activeAlbumSlug).toBeNull();
  expect(await env.storage.getItem(`theme-store:profile:${'b'.repeat(64)}`)).toBeNull();
});

it('stops the old Nostr client through its switch service and account holder before exposing B', async () => {
  const env = await setup();
  const renderer = require('react-test-renderer');
  const { seen, element } = renderNostrClient();
  let tree: ReturnType<typeof renderer.create>;
  try {
    await renderer.act(async () => {
      tree = renderer.create(element());
    });
    const client = seen.client!;
    await env.protocol.profileSwitchServices().get('nostr.client')!();
    expect(client.disposed).toBe(true);
    expect(client.signer).toBeUndefined();
    const holder = env.accountHolders.find((entry) => entry.name === 'nostr.client:0');
    expect(holder?.inspect?.()).toBe(true);
    await renderer.act(async () => {
      tree.unmount();
    });
    await holder?.dispose();
    expect(env.accountHolders.find((entry) => entry.name === 'nostr.client:0')).toBeUndefined();
  } finally {
    await renderer.act(async () => {
      tree?.unmount();
    });
  }
});

it('disposes a Nostr client started after quiescence has taken the service snapshot', async () => {
  const env = await setup();
  const renderer = require('react-test-renderer');
  const { seen, element } = renderNostrClient();
  let tree: ReturnType<typeof renderer.create>;
  env.protocol.registerProfileSwitchService('deferred-provider', async () => {
    await renderer.act(async () => {
      tree = renderer.create(element());
    });
  });
  env.suspend.mockImplementation(async () => {
    await renderer.act(async () => {
      tree.unmount();
    });
  });
  expect(await env.switchToExistingProfile({ accountIndex: 1 })).toBe(true);
  expect(env.restartApp).not.toHaveBeenCalled();
  expect(seen.client?.disposed).toBe(true);
  expect(seen.client?.signer).toBeUndefined();
});

it('alerts the user to reopen when an in-process switch fallback cannot restart', async () => {
  const env = await setup();
  const { Alert } = require('react-native');
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  env.CocoManager.cleanup.mockRejectedValueOnce(new Error('close failed'));
  env.restartApp.mockReturnValueOnce(false);

  expect(await env.switchToExistingProfile({ accountIndex: 1 })).toBe(false);
  expect(env.restartApp).toHaveBeenCalledTimes(1);
  expect(alertSpy).toHaveBeenCalledWith(
    'Restart Required',
    'Please close and reopen the app to finish switching profiles.',
    [{ text: 'OK' }]
  );
  alertSpy.mockRestore();
});

it('refuses createAndSwitchProfile up front while the wallet is not ready for cleanup', async () => {
  const env = await setup();
  env.CocoManager.isReadyForCleanup.mockReturnValueOnce(false);
  const derive = jest.fn(async () => ({ pubkey: 'c'.repeat(64) }));

  expect(await env.createAndSwitchProfile({ getKeysForAccount: derive })).toBe(false);
  expect(derive).not.toHaveBeenCalled();
  expect(env.CocoManager.cleanup).not.toHaveBeenCalled();
  expect(env.useProfileStore.getState().profiles).toHaveLength(2);
});
