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
    log: stub,
    redactError: (err: unknown) => err,
  };
});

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

import {
  applyMintItemAddedUpdate,
  buildAddedMintItem,
  mintInfoDisplayName,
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
