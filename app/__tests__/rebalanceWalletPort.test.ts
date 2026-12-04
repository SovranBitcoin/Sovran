/**
 * @jest-environment node
 *
 * Characterization of `createRebalanceWalletPort`: delegates single-hop swaps
 * directly to Coco's `manager.ops.mintSwap`, alongside balance reads, worst-case
 * input fee pricing, and temporary intermediary trust management.
 */

import { createRebalanceWalletPort } from '@/features/mint/lib/rebalanceWalletPort';

jest.mock('@/features/mint/components/rebalance', () => ({
  releaseTrustWindow: jest.requireActual('@/features/mint/components/rebalance/releaseTrustWindow')
    .releaseTrustWindow,
}));

// The atomic check against Coco's repositories is exercised in releaseRunTrust.test.
jest.mock('@/shared/lib/cashu/managerInternals', () => ({
  ...jest.requireActual('@/shared/lib/cashu/managerInternals'),
  runTrustStorage: (manager: unknown) => manager,
}));
jest.mock('@/shared/lib/cashu/releaseRunTrust', () => ({
  releaseRecordedMint: async (
    manager: ReturnType<typeof createFakeManager>['manager'],
    url: string
  ) => {
    await manager.mint.untrustMint(url);
    return true;
  },
}));

const A = 'https://a.example';
const B = 'https://b.example';

function createFakeManager() {
  const wallet = {
    getFeesForProofs: jest.fn(() => 3),
  };
  const mintSwap = {
    prepare: jest.fn(),
    execute: jest.fn(),
    get: jest.fn(),
    listActive: jest.fn(() => Promise.resolve([])),
    refresh: jest.fn(),
    cancel: jest.fn(),
    waitForOutcome: jest.fn(),
  };
  const manager = {
    wallet: {
      balances: {
        byMint: jest.fn(() =>
          Promise.resolve({
            [A]: { total: 1200, spendable: 1000 },
            [B]: { total: 0, spendable: 0 },
          })
        ),
      },
    },
    // The pinned Coco's shape: notes are read from the proof repository.
    proofRepository: { getAvailableProofs: jest.fn(() => Promise.resolve([{ amount: 8 }])) },
    walletService: { getWallet: jest.fn(() => Promise.resolve(wallet)) },
    ops: { mintSwap },
    mint: {
      addMint: jest.fn((_url: string, _options?: { trusted: boolean }) => Promise.resolve()),
      untrustMint: jest.fn((_url: string) => Promise.resolve()),
    },
  };
  return { manager, wallet, mintSwap };
}

/** The saved record of the mints a run trusted, as the port is given it. */
function createRunTrust() {
  return { save: jest.fn(async (_mintUrl: string) => {}), clear: jest.fn() };
}

function port(
  fake: ReturnType<typeof createFakeManager>,
  unit: string,
  runTrust = createRunTrust(),
  sessionSignal?: AbortSignal
) {
  return createRebalanceWalletPort(
    fake.manager as unknown as Parameters<typeof createRebalanceWalletPort>[0],
    unit,
    runTrust,
    sessionSignal
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'debug').mockImplementation(() => undefined);
  jest.spyOn(console, 'info').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('createRebalanceWalletPort', () => {
  it.each(['usd', 'eur', 'gbp', 'tusd'])('rejects the %s account', (unit) => {
    expect(() => port(createFakeManager(), unit)).toThrow(/sat/i);
  });

  it.each(['sat', 'tsat'])('reads sat totals for the %s account', async (unit) => {
    const fake = createFakeManager();

    await expect(port(fake, unit).balancesByMint()).resolves.toEqual({ [A]: 1200, [B]: 0 });
    expect(fake.manager.wallet.balances.byMint).toHaveBeenCalledWith({ units: ['sat'] });
  });

  it('prices the input fee from the available proofs of the sat wallet', async () => {
    const fake = createFakeManager();

    await expect(port(fake, 'sat').worstCaseInputFee(A)).resolves.toBe(3);

    expect(fake.manager.proofRepository.getAvailableProofs).toHaveBeenCalledWith(A, {
      units: ['sat'],
    });
    expect(fake.manager.walletService.getWallet).toHaveBeenCalledWith(A, 'sat');
    expect(fake.wallet.getFeesForProofs).toHaveBeenCalledWith([{ amount: 8 }]);
  });

  it('exposes Coco manager.ops.mintSwap directly', () => {
    const fake = createFakeManager();

    expect(port(fake, 'sat').mintSwap).toBe(fake.mintSwap);
  });

  it('trusts a mint by adding it as trusted', async () => {
    const fake = createFakeManager();

    await port(fake, 'sat').trustMint(B);

    expect(fake.manager.mint.addMint).toHaveBeenCalledWith(B, { trusted: true });
  });

  it('saves that the run trusts a mint before it trusts it', async () => {
    const fake = createFakeManager();
    const runTrust = createRunTrust();
    const order: string[] = [];
    runTrust.save.mockImplementation(async () => {
      await Promise.resolve();
      order.push('saved');
    });
    fake.manager.mint.addMint.mockImplementation(() => {
      order.push('trusted');
      return Promise.resolve();
    });

    await port(fake, 'sat', runTrust).trustMint(B);

    expect(runTrust.save).toHaveBeenCalledWith(B);
    expect(order).toEqual(['saved', 'trusted']);
  });

  it('does not trust a mint when that cannot be saved', async () => {
    const fake = createFakeManager();
    const runTrust = createRunTrust();
    runTrust.save.mockRejectedValue(new Error('storage is full'));

    await expect(port(fake, 'sat', runTrust).trustMint(B)).rejects.toThrow('storage is full');

    expect(fake.manager.mint.addMint).not.toHaveBeenCalled();
  });

  it('does not trust a mint once the session closed while its record was saved', async () => {
    const fake = createFakeManager();
    const runTrust = createRunTrust();
    const session = new AbortController();
    runTrust.save.mockImplementation(async () => session.abort());

    await expect(port(fake, 'sat', runTrust, session.signal).trustMint(B)).rejects.toThrow();

    expect(fake.manager.mint.addMint).not.toHaveBeenCalled();
  });

  it('leaves the record of a mint Coco refused to trust to the later release pass', async () => {
    const fake = createFakeManager();
    const runTrust = createRunTrust();
    fake.manager.mint.addMint.mockImplementation(() => Promise.reject(new Error('mint offline')));

    await expect(port(fake, 'sat', runTrust).trustMint(B)).rejects.toThrow('mint offline');

    // Clearing here would also drop an earlier run's record of the same mint,
    // which may still be trusted; the pass drops a record of an untrusted mint.
    expect(runTrust.clear).not.toHaveBeenCalled();
  });

  it('untrusts every temporarily trusted mint and reports the ones still holding funds', async () => {
    const fake = createFakeManager();
    const runTrust = createRunTrust();
    await expect(port(fake, 'sat', runTrust).releaseTrust([A, B])).resolves.toEqual({
      stranded: [{ url: A, balance: 1200 }],
      untrustErrors: [],
    });
    expect(fake.manager.mint.untrustMint).toHaveBeenCalledWith(A);
    expect(fake.manager.mint.untrustMint).toHaveBeenCalledWith(B);
    expect(runTrust.clear).toHaveBeenCalledWith([A, B]);
  });

  it('keeps the record of a mint it could not untrust', async () => {
    const fake = createFakeManager();
    const runTrust = createRunTrust();
    fake.manager.mint.untrustMint.mockImplementation((url) =>
      url === A ? Promise.reject(new Error('database is busy')) : Promise.resolve()
    );

    await port(fake, 'sat', runTrust).releaseTrust([A, B]);

    expect(runTrust.clear).toHaveBeenCalledWith([B]);
  });

  it('keeps every record, and every mint trusted, when the balance cannot be read', async () => {
    const fake = createFakeManager();
    const runTrust = createRunTrust();
    fake.manager.wallet.balances.byMint.mockImplementation(() =>
      Promise.reject(new Error('database is busy'))
    );

    await port(fake, 'sat', runTrust).releaseTrust([A, B]);

    expect(fake.manager.mint.untrustMint).not.toHaveBeenCalled();
    expect(runTrust.clear).toHaveBeenCalledWith([]);
  });
});
