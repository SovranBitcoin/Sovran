/**
 * @jest-environment node
 *
 * A swap routed through a middleman mint trusts that mint for the run, and
 * saves that it did on its swap group. When no run is left to give the trust
 * back (the app was closed, the account was switched, a swap was still on its
 * way), a later pass does: only for a mint that holds nothing and has no swap
 * unfinished, so it never takes a mint that may hold money out of the mint list.
 */

import { Amount } from '@cashu/coco-core';
import { ExpoSqliteRepositories } from '@cashu/coco-expo-sqlite';
import type { RepositoryTransactionScope } from '@cashu/coco-core/adapter';
import { releaseTrustWindow } from '@/features/mint/components/rebalance/releaseTrustWindow';
import { ExpoSqliteOnNode } from './cocoDatabases/expoSqliteOnNode';
import { openLocalCocoManager, runTrustStorage } from '@/shared/lib/cashu/managerInternals';
import { releaseRecordedMint, releaseRunTrust } from '@/shared/lib/cashu/releaseRunTrust';
import { holdSwapGroup } from '@/shared/lib/cashu/swapGroupPhase';
import { persistRegistry } from '@/shared/lib/persist/persistConfig';
import { useSwapTransactionsStore } from '@/shared/stores/profile/swapTransactionsStore';

const mockSaves: { value: string; landed: () => void }[] = [];
let mockHoldSaves = false;
jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async () => null,
    setItem: (_name: string, value: string) =>
      new Promise<void>((resolve) => {
        mockSaves.push({ value, landed: resolve });
        if (!mockHoldSaves) resolve();
      }),
    removeItem: async () => {},
  }),
}));

jest.mock('@/shared/lib/logger', () => ({
  storeLog: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
  cashuLog: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
  initPhase: (_label: string, run: () => Promise<unknown>) => run(),
  redactError: (error: unknown) => error,
  mintUrlLogFields: () => ({}),
}));

const SOURCE = 'https://source.example';
const MIDDLE = 'https://middle.example';
const DESTINATION = 'https://destination.example';

type Balances = Record<string, Record<string, { total: number | string }>>;

/** A wallet where `MIDDLE` is trusted, empty and has no swap unfinished, unless told otherwise. */
function wallet(
  state: {
    trusted?: string[];
    balances?: Balances;
    swaps?: { sourceMintUrl: string; destinationMintUrl: string }[];
  } = {}
) {
  const trusted = new Set(
    (state.trusted ?? [SOURCE, MIDDLE, DESTINATION]).map((url) => url.replace(/\/$/, ''))
  );
  const mint = {
    isTrustedMint: jest.fn(async (url: string) => trusted.has(url)),
    untrustMint: jest.fn(async (url: string) => {
      trusted.delete(url);
    }),
  };
  const listActive = jest.fn(async () => state.swaps ?? []);
  const listInFlight = jest.fn(async (): Promise<{ mintUrl: string }[]> => []);
  const getReadyProofs = jest.fn(async (key: string) =>
    Object.entries(state.balances?.[key] ?? {})
      .filter(([, { total }]) => Number(total) !== 0)
      .map(([unit, { total }]) => ({ unit, amount: total }))
  );
  const scope = {
    mintRepository: {
      ...mint,
      setMintTrusted: mint.untrustMint,
      getMintByUrl: async (mintUrl: string) => ({ mintUrl }),
    },
    keysetRepository: { getKeysetsByMintUrl: async () => [] },
    mintSwap: { operationRepository: { listActive } },
    mintOperationRepository: { getPending: listInFlight },
    proofRepository: { getReadyProofs },
  };
  return {
    trusted,
    mint,
    listActive,
    listInFlight,
    getReadyProofs,
    notifyUntrusted: jest.fn(async () => {}),
    repo: {
      withTransaction: async <T>(work: (tx: RepositoryTransactionScope) => Promise<T>) =>
        work(scope as unknown as RepositoryTransactionScope),
    },
  };
}

/** A swap group whose run trusted `mintUrls` and is no longer there to give them back. */
async function groupThatTrusted(...mintUrls: string[]) {
  const groupId = useSwapTransactionsStore.getState().startGroup({ unit: 'sat', title: 'Swap' });
  for (const url of mintUrls) {
    await useSwapTransactionsStore.getState().recordRunTrust(groupId, url);
  }
  return groupId;
}

const recorded = (groupId: string) =>
  useSwapTransactionsStore.getState().groups[groupId].trustedForRun;

beforeEach(() => {
  mockSaves.length = 0;
  mockHoldSaves = false;
  useSwapTransactionsStore.setState({ groups: {}, quoteIdToGroup: {} });
});

describe('the record a run saves', () => {
  it('names each mint once, on its own group', async () => {
    const first = await groupThatTrusted(MIDDLE, MIDDLE);
    const second = await groupThatTrusted();

    expect(recorded(first)).toEqual([MIDDLE]);
    expect(recorded(second)).toBeUndefined();
  });

  it('is on disk before the run is told it was saved', async () => {
    const groupId = useSwapTransactionsStore.getState().startGroup({ unit: 'sat', title: 'Swap' });
    mockHoldSaves = true;
    mockSaves.length = 0;
    let saved = false;

    const save = useSwapTransactionsStore
      .getState()
      .recordRunTrust(groupId, MIDDLE)
      .then(() => (saved = true));
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

    expect(saved).toBe(false);
    expect(mockSaves.length).toBeGreaterThan(0);
    expect(JSON.parse(mockSaves[mockSaves.length - 1].value).state.groups[groupId]).toMatchObject({
      trustedForRun: [MIDDLE],
    });
    mockSaves.forEach((write) => write.landed());
    await save;
    expect(saved).toBe(true);
  });

  it('is refused for a swap that is not there, so the mint is not trusted', async () => {
    await expect(
      useSwapTransactionsStore.getState().recordRunTrust('no-such-group', MIDDLE)
    ).rejects.toThrow();
  });

  it('is refused once a group holds as many as the reader accepts', async () => {
    const groupId = await groupThatTrusted(
      ...Array.from({ length: 64 }, (_, index) => `https://mint-${index}.example`)
    );

    await expect(
      useSwapTransactionsStore.getState().recordRunTrust(groupId, MIDDLE)
    ).rejects.toThrow();
    expect(recorded(groupId)).toHaveLength(64);
  });

  it('is forgotten for every group that names the mint', async () => {
    const first = await groupThatTrusted(MIDDLE, SOURCE);
    const second = await groupThatTrusted(MIDDLE);

    useSwapTransactionsStore.getState().forgetRunTrust([MIDDLE]);

    expect(recorded(first)).toEqual([SOURCE]);
    expect(recorded(second)).toEqual([]);
  });
});

describe('what is saved, read back', () => {
  const schema = () => {
    const entry = persistRegistry.find((candidate) => candidate.name === 'swap-transactions-store');
    if (!entry) throw new Error('swap-transactions-store missing from persistRegistry');
    return entry.schema;
  };
  const group = (extra: Record<string, unknown>) => ({
    groups: {
      g: {
        id: 'g',
        unit: 'sat',
        createdAt: 1,
        title: 'Swap',
        state: 'running',
        legs: [],
        ...extra,
      },
    },
    quoteIdToGroup: {},
  });
  const read = (extra: Record<string, unknown>) =>
    (schema().parse(group(extra)) as { groups: Record<string, { trustedForRun?: string[] }> })
      .groups.g;

  it('rejects an unreadable mint URL before saving, preserving earlier mints', async () => {
    const groupId = await groupThatTrusted(MIDDLE);
    await expect(
      useSwapTransactionsStore.getState().recordRunTrust(groupId, SOURCE + 'a'.repeat(2048))
    ).rejects.toThrow();
    expect(read({ trustedForRun: recorded(groupId) }).trustedForRun).toEqual([MIDDLE]);
  });

  it('keeps the record', () => {
    expect(read({ trustedForRun: [MIDDLE] }).trustedForRun).toEqual([MIDDLE]);
  });

  it('reads a group saved by an older build, which has no record', () => {
    expect(read({})).toMatchObject({ id: 'g', state: 'running' });
    expect(read({}).trustedForRun).toBeUndefined();
  });

  it('keeps the group when its record cannot be read', () => {
    expect(read({ trustedForRun: 'https://middle.example' })).toMatchObject({ id: 'g' });
    expect(read({ trustedForRun: 'https://middle.example' }).trustedForRun).toBeUndefined();
  });
});

describe('giving back trust no run is left to give back', () => {
  it('untrusts an empty mint with no swap unfinished, and forgets the record', async () => {
    const groupId = await groupThatTrusted(MIDDLE);
    const coco = wallet();

    await releaseRunTrust(coco);

    expect(coco.mint.untrustMint.mock.calls).toEqual([[MIDDLE, false]]);
    expect(recorded(groupId)).toEqual([]);
  });

  it.each(['finished', 'cancelled'] as const)(
    'does so for a group whose run %s with the mint still trusted',
    async (end) => {
      const groupId = await groupThatTrusted(MIDDLE);
      useSwapTransactionsStore.getState().finalizeGroup(groupId, end);
      const coco = wallet();

      await releaseRunTrust(coco);

      expect(coco.trusted.has(MIDDLE)).toBe(false);
    }
  );

  it('never touches a mint no run recorded', async () => {
    await groupThatTrusted(MIDDLE);
    const coco = wallet();

    await releaseRunTrust(coco);

    expect([...coco.trusted]).toEqual([SOURCE, DESTINATION]);
  });

  it('reads nothing when no group has a record', async () => {
    useSwapTransactionsStore.getState().startGroup({ unit: 'sat', title: 'Swap' });
    const coco = wallet();

    await releaseRunTrust(coco);

    expect(coco.listActive).not.toHaveBeenCalled();
    expect(coco.mint.untrustMint).not.toHaveBeenCalled();
  });

  it.each([
    ['holds money', { [MIDDLE]: { sat: { total: 21 } } }],
    ['holds money in another unit', { [MIDDLE]: { sat: { total: 0 }, usd: { total: 5 } } }],
    ['has a balance that cannot be read as a number', { [MIDDLE]: { sat: { total: 'much' } } }],
    // Coco files the mint without the slash the record was saved with.
    [
      'holds money under the address as Coco writes it',
      { 'https://middle.example': { sat: { total: 21 } } },
    ],
  ] as [string, Balances][])(
    'keeps a mint that %s trusted and recorded',
    async (_name, balances) => {
      const middle = _name.includes('as Coco writes it') ? 'https://middle.example/' : MIDDLE;
      const groupId = await groupThatTrusted(middle);
      const coco = wallet({ trusted: [middle], balances });

      await releaseRunTrust(coco);

      expect(coco.mint.untrustMint).not.toHaveBeenCalled();
      expect(recorded(groupId)).toEqual([middle]);
    }
  );

  it('keeps a mint with an unissued invoice even when it has no proofs or swaps', async () => {
    const groupId = await groupThatTrusted(MIDDLE);
    const coco = wallet();
    coco.listInFlight.mockResolvedValue([{ mintUrl: MIDDLE }]);
    await releaseRunTrust(coco);
    expect(coco.trusted.has(MIDDLE)).toBe(true);
    expect(recorded(groupId)).toEqual([MIDDLE]);
  });

  it('keeps a mint credited while the trust lookup is resolving', async () => {
    const groupId = await groupThatTrusted(MIDDLE);
    const balances: Balances = {};
    const coco = wallet({ balances });
    coco.mint.isTrustedMint.mockImplementationOnce(async () => {
      balances[MIDDLE] = { sat: { total: 80 } };
      return true;
    });
    await releaseRunTrust(coco);
    expect(coco.trusted.has(MIDDLE)).toBe(true);
    expect(recorded(groupId)).toEqual([MIDDLE]);
  });

  it('releases a mint that held money on the pass after it was emptied', async () => {
    const groupId = await groupThatTrusted(MIDDLE);
    const balances: Balances = { [MIDDLE]: { sat: { total: 21 } } };
    const coco = wallet({ balances });

    await releaseRunTrust(coco);
    expect(coco.trusted.has(MIDDLE)).toBe(true);
    balances[MIDDLE].sat.total = 0;
    await releaseRunTrust(coco);

    expect(coco.trusted.has(MIDDLE)).toBe(false);
    expect(recorded(groupId)).toEqual([]);
  });

  it.each([
    ['to it', { sourceMintUrl: SOURCE, destinationMintUrl: MIDDLE }],
    ['out of it', { sourceMintUrl: MIDDLE, destinationMintUrl: DESTINATION }],
  ])('keeps a mint trusted while a swap %s is unfinished', async (_name, swap) => {
    const groupId = await groupThatTrusted(MIDDLE);
    const coco = wallet({ swaps: [swap] });

    await releaseRunTrust(coco);

    expect(coco.mint.untrustMint).not.toHaveBeenCalled();
    expect(recorded(groupId)).toEqual([MIDDLE]);
  });

  it('keeps every mint trusted when the swaps cannot be listed, and releases once they can', async () => {
    const groupId = await groupThatTrusted(MIDDLE);
    const coco = wallet();
    coco.listActive.mockRejectedValueOnce(new Error('database is busy'));

    await releaseRunTrust(coco);
    expect(coco.mint.untrustMint).not.toHaveBeenCalled();
    expect(recorded(groupId)).toEqual([MIDDLE]);

    await releaseRunTrust(coco);
    expect(coco.trusted.has(MIDDLE)).toBe(false);
  });

  it('keeps every mint trusted when the balances cannot be read, and releases once they can', async () => {
    const groupId = await groupThatTrusted(MIDDLE);
    const coco = wallet();
    coco.getReadyProofs.mockRejectedValueOnce(new Error('database is busy'));

    await releaseRunTrust(coco);
    expect(coco.mint.untrustMint).not.toHaveBeenCalled();
    expect(recorded(groupId)).toEqual([MIDDLE]);

    await releaseRunTrust(coco);
    expect(coco.trusted.has(MIDDLE)).toBe(false);
  });

  it('forgets a record whose mint was never trusted: the app closed between saving and trusting', async () => {
    const groupId = await groupThatTrusted(MIDDLE);
    const coco = wallet({ trusted: [SOURCE, DESTINATION] });

    await releaseRunTrust(coco);

    expect(coco.mint.untrustMint).not.toHaveBeenCalled();
    expect(recorded(groupId)).toEqual([]);
  });

  it('keeps the record of a mint Coco would not untrust, for the next pass', async () => {
    const groupId = await groupThatTrusted(MIDDLE);
    const coco = wallet();
    coco.mint.untrustMint.mockRejectedValueOnce(new Error('database is busy'));

    await releaseRunTrust(coco);

    expect(recorded(groupId)).toEqual([MIDDLE]);
  });

  it('releases nothing while a run owns a swap group: it may be about to route through the mint', async () => {
    const groupId = await groupThatTrusted(MIDDLE);
    const release = holdSwapGroup(groupId);
    const coco = wallet();

    await releaseRunTrust(coco);
    expect(coco.mint.untrustMint).not.toHaveBeenCalled();

    release();
    await releaseRunTrust(coco);
    expect(coco.trusted.has(MIDDLE)).toBe(false);
  });

  it('does not untrust a mint a run took up while the wallet was being read', async () => {
    const groupId = await groupThatTrusted(MIDDLE);
    const coco = wallet();
    let release = () => {};
    coco.mint.isTrustedMint.mockImplementationOnce(async () => {
      release = holdSwapGroup(groupId);
      return true;
    });

    await releaseRunTrust(coco);
    release();

    expect(coco.mint.untrustMint).not.toHaveBeenCalled();
    expect(recorded(groupId)).toEqual([MIDDLE]);
  });

  it('writes nothing once the pass has been replaced', async () => {
    const groupId = await groupThatTrusted(MIDDLE);
    const coco = wallet();

    await releaseRunTrust(coco, () => false);

    expect(coco.mint.untrustMint).not.toHaveBeenCalled();
    expect(recorded(groupId)).toEqual([MIDDLE]);
  });
});

it('serializes restart cleanup behind a proof credit and publishes the eventual release through Coco', async () => {
  const db = new ExpoSqliteOnNode(':memory:');
  const repo = new ExpoSqliteRepositories({ database: db as never });
  const manager = await openLocalCocoManager({ repo, seedGetter: async () => new Uint8Array(64) });
  try {
    const group = await groupThatTrusted(MIDDLE + '/');
    await repo.mintRepository.addNewMint({
      mintUrl: MIDDLE,
      name: 'Middle',
      mintInfo: {
        name: 'Middle',
        version: 'test',
        pubkey: '',
        contact: [],
        nuts: { 4: { methods: [], disabled: false }, 5: { methods: [], disabled: false } },
      },
      trusted: true,
      createdAt: 1,
      updatedAt: 1,
    });
    const coreUntrusted = jest.fn();
    const coreUpdated = jest.fn();
    manager.on('mint:untrusted', coreUntrusted);
    manager.on('mint:updated', coreUpdated);
    let credit!: () => void;
    const gate = new Promise<void>((resolve) => {
      credit = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const writer = repo.withTransaction(async (tx) => {
      entered();
      await gate;
      await tx.proofRepository.saveProofs(MIDDLE, [
        {
          amount: Amount.from(80),
          mintUrl: MIDDLE,
          unit: 'sat',
          state: 'ready',
          id: '009a1f293253e41e',
          C: '02' + 'c'.repeat(64),
          secret: 'synthetic-credit',
        },
      ]);
    });
    await started;
    const cleanup = releaseRunTrust(runTrustStorage(manager));
    credit();
    await Promise.all([writer, cleanup]);
    expect(await manager.mint.isTrustedMint(MIDDLE)).toBe(true);
    expect(recorded(group)).toEqual([MIDDLE + '/']);
    expect(coreUntrusted).not.toHaveBeenCalled();

    const storage = runTrustStorage(manager);
    const invoice = {
      id: 'separate-invoice',
      mintUrl: MIDDLE,
      method: 'bolt11' as const,
      methodData: {},
      quoteId: 'synthetic-quote',
      amount: Amount.from(1),
      unit: 'sat',
      state: 'pending' as const,
      request: 'synthetic-invoice',
      expiry: null,
      outputData: { keep: [], send: [] },
      createdAt: 1,
      updatedAt: 1,
    };
    await repo.mintOperationRepository.create(invoice);
    expect(await releaseRecordedMint(storage, MIDDLE, () => true, 80)).toBe(false);
    await repo.mintOperationRepository.update({ ...invoice, state: 'executing' });
    expect(await releaseRecordedMint(storage, MIDDLE, () => true, 80)).toBe(false);
    await repo.mintOperationRepository.delete(invoice.id);
    expect(await releaseRecordedMint(storage, MIDDLE, () => true, 40)).toBe(false);
    const live = await releaseTrustWindow(manager, [MIDDLE + '/']);
    expect(live.stranded).toEqual([{ url: MIDDLE + '/', balance: 80 }]);
    expect(live.released).toEqual([MIDDLE + '/']);
    expect(await manager.mint.isTrustedMint(MIDDLE)).toBe(false);
    await repo.mintRepository.setMintTrusted(MIDDLE, true);
    await repo.proofRepository.setProofState(MIDDLE, ['synthetic-credit'], 'spent');
    await releaseRunTrust(runTrustStorage(manager));
    expect(await manager.mint.isTrustedMint(MIDDLE)).toBe(false);
    expect(recorded(group)).toEqual([]);
    expect(coreUntrusted).toHaveBeenCalledWith({ mintUrl: MIDDLE });
    expect(coreUpdated).toHaveBeenCalledWith(
      expect.objectContaining({ mint: expect.objectContaining({ trusted: false }) })
    );
  } finally {
    await manager.dispose();
    db.native.close();
  }
});
