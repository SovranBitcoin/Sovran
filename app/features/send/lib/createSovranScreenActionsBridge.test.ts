/* eslint-disable import/first */

jest.mock('wallet', () => ({
  isTestnutUnit: (unit: string) => unit.startsWith('t'),
  meltOperationToScreenActionEntry: jest.fn(),
  mergeEntryUpdate: (
    current: Record<string, unknown> | null,
    updated: Record<string, unknown>
  ) => ({
    ...(current ?? {}),
    ...updated,
  }),
  shouldApplyEntryUpdate: (
    current: Record<string, unknown> | null,
    updated: Record<string, unknown>
  ) => current?.type === updated.type && current?.quoteId === updated.quoteId,
}));

jest.mock('@/shared/lib/logger', () => {
  const noop = () => {};
  const stub = {
    info: noop,
    debug: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    trace: noop,
    child: () => stub,
  };
  return {
    paymentLog: stub,
    storeLog: stub,
    cashuLog: stub,
    log: stub,
    redactError: (err: unknown) => err,
    mintUrlLogFields: () => ({}),
  };
});

jest.mock('@/shared/lib/read/readLog', () => ({
  newReadId: () => 'read',
  readKeyHash: () => 'key',
  readErrorType: () => 'unknown',
  readEvents: { request: jest.fn(), failed: jest.fn(), done: jest.fn() },
}));

jest.mock('@/shared/stores/global/mintMetadataStore', () => ({
  useMintMetadataStore: {
    getState: () => ({ getCached: () => undefined }),
    subscribe: jest.fn(() => () => {}),
  },
  getCachedMintInfo: jest.fn(),
}));

let mockActiveUnit = 'sat';
jest.mock('@/shared/stores/profile/mintStore', () => ({
  useMintStore: { getState: () => ({ activeUnit: mockActiveUnit }) },
}));
jest.mock('@/shared/stores/global/mintTestnutStore', () => ({
  isTestnutMint: (mintUrl: string) => mintUrl.includes('testnut'),
}));

jest.mock('@/shared/stores/global/settingsStore', () => ({
  useSettingsStore: {
    getState: () => ({ language: 'en' }),
    subscribe: jest.fn(() => () => {}),
  },
}));

jest.mock('@/shared/stores/profile/npcMintStore', () => ({
  useNpcMintStore: {
    getState: () => ({ getActiveMintUrl: () => 'https://npc.example' }),
    subscribe: jest.fn(() => () => {}),
  },
}));

jest.mock('@/shared/stores/profile/scanHistoryStore', () => ({
  useScanHistoryStore: {
    getState: () => ({ entries: [] }),
    subscribe: jest.fn(() => () => {}),
  },
}));

jest.mock('@/shared/stores/profile/transactionDistributionStore', () => ({
  useTransactionDistributionStore: {
    getState: () => ({ distributions: {} }),
    subscribe: jest.fn(() => () => {}),
  },
}));

import { Amount } from '@cashu/cashu-ts';
import type { BalancesByMint } from '@cashu/coco-core';

import type { ColadaSubscriptionBus, ColadaSubscriptionEvent, Manager } from 'wallet';

import { getCachedMintInfo } from '@/shared/stores/global/mintMetadataStore';
import {
  applyMintItemAddedUpdate,
  buildAddedMintItem,
  createSovranScreenActionsBridge,
  mintInfoDisplayName,
  retryMintInfoFetch,
  shouldApplySovranEntryUpdate,
} from './createSovranScreenActionsBridge';

function cocoBalances(mintUrl: string, total: number): BalancesByMint {
  return {
    [mintUrl]: {
      spendable: Amount.from(total),
      reserved: Amount.zero(),
      total: Amount.from(total),
      unit: 'sat',
    },
  };
}

describe('shouldApplySovranEntryUpdate', () => {
  it('accepts receive-only sentinel updates', () => {
    expect(shouldApplySovranEntryUpdate({ type: 'receive' }, { _npcMintUpdate: true })).toBe(true);
    expect(shouldApplySovranEntryUpdate({ type: 'send' }, { _npcMintUpdate: true })).toBe(false);
    expect(
      shouldApplySovranEntryUpdate({ type: 'receive' }, { _p2pkKeyUpdate: true, p2pkKey: 'pub' })
    ).toBe(true);
  });

  it('accepts mint info and mint selector sentinel updates only for matching entry shapes', () => {
    expect(
      shouldApplySovranEntryUpdate({ mintUrl: 'https://mint.example' }, { _mintEnrichment: true })
    ).toBe(true);
    expect(shouldApplySovranEntryUpdate({ items: [] }, { _mintItemAdded: true })).toBe(true);
    expect(shouldApplySovranEntryUpdate({ type: 'mint' }, { _mintEnrichment: true })).toBe(false);
  });

  it('delegates normal history matching to colada', () => {
    expect(
      shouldApplySovranEntryUpdate(
        { type: 'mint', quoteId: 'quote-1' },
        { type: 'mint', quoteId: 'quote-1', state: 'ISSUED' }
      )
    ).toBe(true);
  });
});

describe('applyMintItemAddedUpdate', () => {
  it('adds a new mint item and disables it when the flow requires a spendable balance', () => {
    const updated = applyMintItemAddedUpdate(
      { destination: 'sendEcash', items: [] },
      {
        mintUrl: 'https://empty.example',
        displayName: 'Empty',
        balance: 0,
        unit: 'sat',
        status: 'available',
        reason: null,
      }
    );

    expect(updated.items).toHaveLength(1);
    expect((updated.items as Record<string, unknown>[])[0]).toMatchObject({
      mintUrl: 'https://empty.example',
      status: 'disabled',
      reason: { code: 'NO_BALANCE', message: 'No balance' },
    });
  });

  it('keeps selected-scope mint rows available even with zero balance', () => {
    const updated = applyMintItemAddedUpdate(
      { destination: 'sendEcash', scope: 'selected', items: [] },
      {
        mintUrl: 'https://selected.example',
        balance: 0,
        status: 'available',
      }
    );

    const item = (updated.items as Record<string, unknown>[])[0];
    expect(item).toMatchObject({
      mintUrl: 'https://selected.example',
      status: 'available',
    });
    expect(item).not.toHaveProperty('reason');
  });

  it('does not duplicate an existing mint row', () => {
    const current = {
      items: [{ mintUrl: 'https://mint.example', balance: 1 }],
    };

    expect(applyMintItemAddedUpdate(current, { mintUrl: 'https://mint.example' })).toBe(current);
  });
});

describe('applyMintItemAddedUpdate across the testnut split', () => {
  const REAL = 'https://real.example';
  const TESTNUT = 'https://testnut.example';
  const outside = { status: 'disabled', reason: { code: 'MINT_OUTSIDE_ACCOUNT' } };
  const added = (entry: Record<string, unknown>, mintUrl: string) =>
    (
      applyMintItemAddedUpdate(
        { items: [], ...entry },
        buildAddedMintItem(mintUrl, null, cocoBalances(mintUrl, 21))
      ).items as Record<string, unknown>[]
    )[0];

  afterEach(() => {
    mockActiveUnit = 'sat';
  });

  // The entry of a flow picker carries the default scope ('selected') beside
  // its destination; the receive-rail and npub.cash pickers carry their own.
  it.each([
    { destination: 'sendEcash', scope: 'selected' },
    { destination: 'mintQuote', scope: 'selected' },
    { scope: 'onchain' },
    { scope: 'npc' },
  ])('a picker for $destination $scope cannot pick a mint from the other account', (entry) => {
    expect(added(entry, TESTNUT)).toMatchObject(outside);
    expect(added(entry, REAL)).toMatchObject({ status: 'available' });

    mockActiveUnit = 'tsat';
    expect(added(entry, REAL)).toMatchObject(outside);
    expect(added(entry, TESTNUT)).toMatchObject({ status: 'available' });
  });

  it("keeps both accounts pickable in the wallet's own picker, which moves the wallet to the mint", () => {
    expect(added({ scope: 'selected' }, TESTNUT)).toMatchObject({ status: 'available' });
    expect(added({ scope: 'selected' }, REAL)).toMatchObject({ status: 'available' });
  });
});

describe('buildAddedMintItem', () => {
  it("publishes coco's Amount balance as a plain number", () => {
    const funded = 'https://funded.example';

    expect(buildAddedMintItem(funded, { name: 'Funded' }, cocoBalances(funded, 21))).toEqual({
      mintUrl: funded,
      displayName: 'Funded',
      balance: 21,
      unit: 'sat',
      status: 'available',
      reason: null,
      isPreferred: false,
    });
    expect(buildAddedMintItem(funded, null, {}).balance).toBe(0);
  });

  it('feeds the zero-balance check: an empty mint is disabled, a funded one stays available', () => {
    const entry = { destination: 'sendEcash', items: [] };
    const empty = 'https://empty.example';
    const funded = 'https://funded.example';

    const [emptyRow] = applyMintItemAddedUpdate(
      entry,
      buildAddedMintItem(empty, null, cocoBalances(empty, 0))
    ).items as Record<string, unknown>[];
    const [fundedRow] = applyMintItemAddedUpdate(
      entry,
      buildAddedMintItem(funded, null, cocoBalances(funded, 21))
    ).items as Record<string, unknown>[];

    expect(emptyRow).toMatchObject({ balance: 0, status: 'disabled' });
    expect(fundedRow).toMatchObject({ balance: 21, status: 'available' });
  });
});

describe('mintInfoDisplayName', () => {
  it("prefers the mint's own name, then the name the list showed, then the URL", () => {
    const url = 'https://mint.example';
    expect(mintInfoDisplayName('Own Name', 'Listed Name', url)).toBe('Own Name');
    expect(mintInfoDisplayName(undefined, 'Listed Name', url)).toBe('Listed Name');
    expect(mintInfoDisplayName('  ', 'Listed Name', url)).toBe('Listed Name');
    expect(mintInfoDisplayName(undefined, undefined, url)).toBe(url);
    expect(mintInfoDisplayName('', '', url)).toBe(url);
  });
});

describe('mint info pages open at the same time', () => {
  const X = 'https://x.example';
  const Y = 'https://y.example';

  /** Each NUT-06 read the bridge starts, for the test to answer. */
  type Read = { mintUrl: string; answer: (name: string) => void; fail: () => void };
  const reads: Read[] = [];
  /** Every page a test opened, so none outlives its test. */
  const pages: { close: () => void }[] = [];
  const readsOf = (mintUrl: string) => reads.filter((read) => read.mintUrl === mintUrl);
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  function bus(): ColadaSubscriptionBus {
    const listeners = new Set<(event: ColadaSubscriptionEvent) => void>();
    return {
      subscribe: (filter, listener) => {
        const types = ([] as string[]).concat(filter.type ?? []);
        const filtered = (event: ColadaSubscriptionEvent) => {
          if (types.includes(event.type)) (listener as (e: ColadaSubscriptionEvent) => void)(event);
        };
        listeners.add(filtered);
        return () => listeners.delete(filtered);
      },
      subscribeAll: () => () => {},
      publish: (event) => listeners.forEach((listener) => listener(event)),
    };
  }

  function setup() {
    const manager = { mint: { isTrustedMint: async () => true } } as unknown as Manager;
    const bridge = createSovranScreenActionsBridge({
      manager,
      subscribeP2pkKeyRefreshed: () => () => {},
      subscribeOfflineChanged: () => () => {},
    });
    const events = bus();
    /** One mounted mint info page: its entry, kept the way a screen-action session keeps it. */
    const open = (mintUrl: string) => {
      const entry: Record<string, unknown> = { mintUrl };
      const page = { entry, close: () => {} };
      pages.push(page);
      page.close = bridge.subscribeEntryUpdates!(
        'mintInfo',
        (updated) => {
          if (!bridge.shouldApplyEntryUpdate!(page.entry, updated)) return;
          page.entry = bridge.mergeEntryUpdate!(page.entry, updated);
        },
        events
      );
      return page;
    };
    const metadataChanged = () => events.publish({ type: 'mintInfo.enrichmentChanged' });
    return { open, metadataChanged };
  }

  beforeEach(() => {
    reads.length = 0;
    jest.mocked(getCachedMintInfo).mockImplementation(
      (_fetcher, mintUrl) =>
        new Promise((resolve, reject) => {
          reads.push({
            mintUrl,
            answer: (name) => {
              const info = { name };
              resolve(info as unknown as Awaited<ReturnType<typeof getCachedMintInfo>>);
            },
            fail: () => reject(new Error('The mint did not respond.')),
          });
        })
    );
  });
  afterEach(() => {
    for (const page of pages.splice(0)) page.close();
  });

  it('gives each page its own mint, whichever answers first', async () => {
    const { open } = setup();
    const x = open(X);
    const y = open(Y);

    readsOf(Y)[0]!.answer('Mint Y');
    await flush();
    expect(y.entry.displayName).toBe('Mint Y');
    expect(x.entry.displayName).toBeUndefined();

    readsOf(X)[0]!.answer('Mint X');
    await flush();
    expect(x.entry.displayName).toBe('Mint X');
    expect(y.entry.displayName).toBe('Mint Y');
  });

  it('never shows the mint of the page beneath on the page above', async () => {
    const { open, metadataChanged } = setup();
    const x = open(X);
    readsOf(X)[0]!.fail();
    await flush();
    expect(x.entry._mintInfoError).toEqual(expect.any(String));

    const y = open(Y);
    readsOf(Y)[0]!.answer('Mint Y');
    await flush();
    // Anything the store learns about any mint reaches both pages.
    metadataChanged();
    for (const read of readsOf(X).slice(1)) read.answer('Mint X');
    await flush();

    expect(y.entry.displayName).toBe('Mint Y');
    // A failed read waits for Retry; it is not asked again behind the page above.
    expect(readsOf(X)).toHaveLength(1);
    expect(x.entry.displayName).toBeUndefined();
  });

  it('keeps Retry working on the page beneath once the page above has closed', async () => {
    const { open } = setup();
    const x = open(X);
    readsOf(X)[0]!.fail();
    await flush();
    const y = open(Y);
    readsOf(Y)[0]!.answer('Mint Y');
    await flush();
    y.close();

    expect(retryMintInfoFetch(X)).toBe(true);
    expect(readsOf(X)).toHaveLength(2);
    readsOf(X)[1]!.answer('Mint X');
    await flush();

    expect(x.entry).toMatchObject({ displayName: 'Mint X', _mintInfoError: null });
  });

  it('leaves the read of the page beneath running when the page above closes first', async () => {
    const { open } = setup();
    const x = open(X);
    const y = open(Y);
    y.close();

    readsOf(Y)[0]!.answer('Mint Y');
    readsOf(X)[0]!.answer('Mint X');
    await flush();

    expect(x.entry.displayName).toBe('Mint X');
    expect(y.entry.displayName).toBeUndefined();
  });

  it('has nothing to retry once every page has closed', () => {
    const { open } = setup();
    open(X).close();

    expect(retryMintInfoFetch(X)).toBe(false);
  });

  it('retries only the page whose read failed, not one still loading', async () => {
    const { open } = setup();
    const x = open(X);
    const y = open(Y);
    readsOf(Y)[0]!.fail();
    await flush();

    expect(retryMintInfoFetch(Y)).toBe(true);
    expect(readsOf(X)).toHaveLength(1);
    expect(readsOf(Y)).toHaveLength(2);

    readsOf(X)[0]!.answer('Mint X');
    readsOf(Y)[1]!.answer('Mint Y');
    await flush();
    expect(x.entry.displayName).toBe('Mint X');
    expect(y.entry.displayName).toBe('Mint Y');
  });

  it('never gives a page the answer for the mint it showed before it was given another', async () => {
    const { open } = setup();
    const page = open(X);
    // The session replaces the entry in place (`setEntrySeed`) and keeps its subscription.
    page.entry = { mintUrl: Y };

    readsOf(X)[0]!.answer('Mint X');
    await flush();

    expect(page.entry).toEqual({ mintUrl: Y });
  });
});
