/**
 * @jest-environment node
 *
 * The split of money across mints, in basis points: every change the Balance
 * split screen can make leaves the shares totalling 10,000, and a saved split
 * that does not is repaired when the screen opens it.
 */
import {
  TOTAL_BASIS_POINTS,
  useMintDistributionStore,
} from '@/shared/stores/profile/mintDistributionStore';

jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  }),
}));
jest.mock('@/shared/lib/logger', () => ({
  storeLog: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
  log: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
  redactError: (error: unknown) => error,
}));

const [A, B, C, D] = ['https://a.mint', 'https://b.mint', 'https://c.mint', 'https://d.mint'];
const ALL = [A, B, C];

const store = () => useMintDistributionStore.getState();
const split = () => store().getDistribution('sat');
const saved = (distribution: Record<string, number>) =>
  useMintDistributionStore.setState({ distributions: { sat: distribution } });
const total = () => Object.values(split()).reduce((sum, bp) => sum + bp, 0);

beforeEach(() => useMintDistributionStore.setState({ distributions: {} }));

describe('opening the split for a set of mints', () => {
  it('starts with equal shares, the first mints taking the odd basis points', () => {
    store().initializeDistribution('sat', ALL);
    expect(split()).toEqual({ [A]: 3334, [B]: 3333, [C]: 3333 });

    const seven = Array.from({ length: 7 }, (_, index) => `https://mint-${index}.example`);
    store().initializeDistribution('usd', seven);
    expect(Object.values(store().getDistribution('usd'))).toEqual([
      1429, 1429, 1429, 1429, 1428, 1428, 1428,
    ]);
  });

  it('drops a mint that is gone, adds a new one at 0 and keeps the others in proportion', () => {
    saved({ [A]: 5000, [B]: 3000, [C]: 2000 });

    store().initializeDistribution('sat', [A, B, D]);

    expect(split()).toEqual({ [A]: 6250, [B]: 3750, [D]: 0 });
  });

  it('shares equally when the mints that are left all had 0', () => {
    saved({ [A]: 0, [B]: 0, [C]: 10_000 });

    store().initializeDistribution('sat', [A, B]);

    expect(split()).toEqual({ [A]: 5000, [B]: 5000 });
  });

  it('leaves a split that adds up, for the same mints, as it is', () => {
    saved({ [A]: 5000, [B]: 3000, [C]: 2000 });
    const before = useMintDistributionStore.getState().distributions;

    store().initializeDistribution('sat', ALL);

    expect(useMintDistributionStore.getState().distributions).toBe(before);
  });

  it.each([
    ['a share was lost', { [A]: 3000, [B]: 3000, [C]: 0 }, { [A]: 5000, [B]: 5000, [C]: 0 }],
    [
      'the shares add up to more',
      { [A]: 8000, [B]: 8000, [C]: 0 },
      { [A]: 5000, [B]: 5000, [C]: 0 },
    ],
    ['every share is 0', { [A]: 0, [B]: 0, [C]: 0 }, { [A]: 3334, [B]: 3333, [C]: 3333 }],
  ])('repairs a saved split for the same mints when %s', (_name, broken, repaired) => {
    saved(broken);

    store().initializeDistribution('sat', ALL);

    expect(split()).toEqual(repaired);
  });
});

describe('moving one mint’s slider', () => {
  it('takes from, and gives to, the other active mints in proportion', () => {
    saved({ [A]: 5000, [B]: 3000, [C]: 2000 });

    store().setMintDistribution('sat', A, 6000, ALL);
    expect(split()).toEqual({ [A]: 6000, [B]: 2400, [C]: 1600 });

    store().setMintDistribution('sat', A, 4000, ALL);
    expect(split()).toEqual({ [A]: 4000, [B]: 3600, [C]: 2400 });
  });

  it('leaves a mint at 0 where it is', () => {
    saved({ [A]: 6000, [B]: 4000, [C]: 0 });

    store().setMintDistribution('sat', A, 5000, ALL);

    expect(split()).toEqual({ [A]: 5000, [B]: 5000, [C]: 0 });
  });

  it('wakes every other mint when the one at 100% is lowered', () => {
    saved({ [A]: 10_000, [B]: 0, [C]: 0 });

    store().setMintDistribution('sat', A, 7000, ALL);

    expect(split()).toEqual({ [A]: 7000, [B]: 1500, [C]: 1500 });
  });

  it('takes a re-enabled mint’s share from the active ones, largest remainder first', () => {
    saved({ [A]: 6000, [B]: 4000, [C]: 0 });

    store().setMintDistribution('sat', C, 3333, ALL);

    expect(split()).toEqual({ [A]: 4000, [B]: 2667, [C]: 3333 });
  });

  it('always leaves 10,000 basis points, whatever is moved and to where', () => {
    for (const count of [2, 3, 4, 5]) {
      const mints = Array.from({ length: count }, (_, index) => `https://mint-${index}.example`);
      store().initializeDistribution('sat', mints);
      // A fixed sequence of pseudo-random moves.
      let seed = count * 7919;
      for (let move = 0; move < 400; move++) {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        const mint = mints[seed % count];
        const bp = [0, TOTAL_BASIS_POINTS, (seed >> 8) % (TOTAL_BASIS_POINTS + 1)][move % 3];
        if (move % 11 === 0) store().minMint('sat', mint, mints);
        else if (move % 13 === 0) store().equalizeMints('sat', mints);
        else store().setMintDistribution('sat', mint, bp, mints);
        expect(total()).toBe(TOTAL_BASIS_POINTS);
        expect(Object.values(split()).every((value) => Number.isInteger(value) && value >= 0)).toBe(
          true
        );
      }
    }
  });

  it('keeps a lone mint at 100%: there is no other mint to take the rest', () => {
    store().initializeDistribution('sat', [A]);

    store().setMintDistribution('sat', A, 5000, [A]);

    expect(split()).toEqual({ [A]: TOTAL_BASIS_POINTS });
  });

  it('brings a saved split that adds up to more back to 10,000, over as many mints as it takes', () => {
    saved({ [A]: 9000, [B]: 3000, [C]: 3000 });

    store().setMintDistribution('sat', A, 10_000, ALL);

    expect(split()).toEqual({ [A]: 10_000, [B]: 0, [C]: 0 });
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'ignores %s',
    (value) => {
      saved({ [A]: 5000, [B]: 3000, [C]: 2000 });

      store().setMintDistribution('sat', A, value, ALL);

      expect(split()).toEqual({ [A]: 5000, [B]: 3000, [C]: 2000 });
    }
  );
});

describe('switching a mint off', () => {
  it('gives its share to the other active mints in proportion', () => {
    saved({ [A]: 5000, [B]: 3000, [C]: 2000 });

    store().minMint('sat', C, ALL);

    expect(split()).toEqual({ [A]: 6250, [B]: 3750, [C]: 0 });
  });

  it('shares it equally among all the others when it held 100%', () => {
    saved({ [A]: 10_000, [B]: 0, [C]: 0 });

    store().minMint('sat', A, ALL);

    expect(split()).toEqual({ [A]: 0, [B]: 5000, [C]: 5000 });
  });

  it('keeps a lone mint on: there is no other mint to take its share', () => {
    store().initializeDistribution('sat', [A]);

    store().minMint('sat', A, [A]);

    expect(split()).toEqual({ [A]: TOTAL_BASIS_POINTS });
  });

  it('leaves the split alone when the mint is already at 0', () => {
    saved({ [A]: 6000, [B]: 4000, [C]: 0 });
    const before = useMintDistributionStore.getState().distributions;

    store().minMint('sat', C, ALL);

    expect(useMintDistributionStore.getState().distributions).toBe(before);
  });
});

describe('Split evenly', () => {
  it('equalizes the active mints and leaves the others at 0', () => {
    saved({ [A]: 7000, [B]: 3000, [C]: 0 });

    store().equalizeMints('sat', ALL);

    expect(split()).toEqual({ [A]: 5000, [B]: 5000, [C]: 0 });
  });

  it('equalizes every mint when none is active', () => {
    saved({ [A]: 0, [B]: 0, [C]: 0 });

    store().equalizeMints('sat', ALL);

    expect(split()).toEqual({ [A]: 3334, [B]: 3333, [C]: 3333 });
  });
});
