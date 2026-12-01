/**
 * Switching units lands on the mint the person picked last that fits the unit,
 * and coming back lands where they were. What the app picks on its own is not
 * remembered as a pick.
 */
import { act, renderHook } from '@testing-library/react-native';

import { useActiveUnit } from '@/features/wallet/hooks/useActiveUnit';
import { persistRegistry } from '@/shared/lib/persist/persistConfig';
import { useMintStore } from '@/shared/stores/profile/mintStore';

const MINIBITS = 'https://minibits.example';
const COINOS = 'https://coinos.example';
const DOLLARS = 'https://dollars.example';
const TESTNUT_1 = 'https://testnut1.example';
const TESTNUT_2 = 'https://testnut2.example';

const mockInfo = (...units: string[]) => ({
  nuts: { '4': { methods: units.map((unit) => ({ method: 'bolt11', unit })) } },
});
let mockTrusted: { mintUrl: string; mintInfo: unknown }[] = [];
let mockBalances: Record<string, Record<string, { total: number }>> = {};

jest.mock('@cashu/coco-react', () => ({
  useMints: () => ({ trustedMints: mockTrusted }),
  useBalanceContext: () => ({ balances: { byMintAndUnit: mockBalances } }),
}));
jest.mock('@/features/wallet/hooks/useMintKeysetUnits', () => ({
  useMintKeysetUnits: () => ({}),
}));
jest.mock('@/shared/stores/global/mintTestnutStore', () => ({
  useIsTestnutMint: () => (url: string) => url.includes('testnut'),
}));
jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  }),
}));

const selected = () => useMintStore.getState().selectedMint;
const pick = (url: string) => act(() => useMintStore.getState().pickMint(url));
function open() {
  const { result } = renderHook(() => useActiveUnit());
  return (unit: 'sat' | 'usd' | 'tsat') => act(() => result.current.selectUnit(unit));
}

beforeEach(() => {
  mockTrusted = [
    { mintUrl: COINOS, mintInfo: mockInfo('sat', 'usd') },
    { mintUrl: MINIBITS, mintInfo: mockInfo('sat') },
    { mintUrl: DOLLARS, mintInfo: mockInfo('usd') },
    { mintUrl: TESTNUT_1, mintInfo: mockInfo('sat') },
    { mintUrl: TESTNUT_2, mintInfo: mockInfo('sat') },
  ];
  mockBalances = {
    [COINOS]: { sat: { total: 900 }, usd: { total: 1 } },
    [MINIBITS]: { sat: { total: 10 } },
    [TESTNUT_1]: { sat: { total: 500 } },
  };
  useMintStore.setState({ selectedMint: undefined, recentMints: [], activeUnit: 'sat' });
});

it('comes back to the picked mint after a unit it does not have', () => {
  const unit = open();
  pick(MINIBITS);
  unit('tsat');
  expect(selected()).toBe(TESTNUT_1); // nothing picked there yet: the highest balance
  unit('sat');
  expect(selected()).toBe(MINIBITS);
});

it('remembers a pick per unit it fits', () => {
  const unit = open();
  pick(MINIBITS);
  unit('tsat');
  pick(TESTNUT_2);
  unit('sat');
  expect(selected()).toBe(MINIBITS);
  unit('tsat');
  expect(selected()).toBe(TESTNUT_2);
});

it('leaves a mint the app chose for the one the person picked, when both fit', () => {
  const unit = open();
  pick(MINIBITS);
  unit('usd');
  expect(selected()).toBe(COINOS); // chosen by balance; it has sat too
  unit('sat');
  expect(selected()).toBe(MINIBITS);
});

it('stays on the last pick when it fits the new unit', () => {
  const unit = open();
  pick(MINIBITS);
  pick(COINOS);
  unit('usd');
  expect(selected()).toBe(COINOS);
  unit('sat');
  expect(selected()).toBe(COINOS);
});

it('skips a pick that is no longer trusted', () => {
  const unit = open();
  pick(MINIBITS);
  pick(DOLLARS);
  mockTrusted = mockTrusted.filter(({ mintUrl }) => mintUrl !== MINIBITS);
  const again = open();
  again('usd');
  expect(selected()).toBe(DOLLARS);
  again('sat');
  expect(selected()).toBe(COINOS);
  void unit;
});

it('keeps the mint an older install had selected', () => {
  useMintStore.setState({ selectedMint: MINIBITS });
  const unit = open();
  unit('tsat');
  unit('sat');
  expect(selected()).toBe(MINIBITS);
});

it('uses the highest balance when switching units and no explicit pick fits', () => {
  useMintStore.setState({
    selectedMint: COINOS,
    recentMints: [DOLLARS],
    activeUnit: 'usd',
  });
  mockBalances[MINIBITS] = { sat: { total: 1000 } };
  const unit = open();
  unit('sat');
  expect(selected()).toBe(MINIBITS);
});

it('keeps each mint once, newest first, and a bounded number', () => {
  pick(MINIBITS);
  pick(COINOS);
  pick(MINIBITS);
  expect(useMintStore.getState().recentMints).toEqual([MINIBITS, COINOS]);
  for (let i = 0; i < 60; i += 1) pick(`https://m${i}.example`);
  expect(useMintStore.getState().recentMints).toHaveLength(20);
  expect(useMintStore.getState().recentMints[0]).toBe('https://m59.example');
});

it('loads a blob without it, or with a broken one, and keeps the rest', () => {
  const schema = persistRegistry.find((entry) => entry.name === 'mint-store')!.schema;
  expect(schema.parse({ selectedMint: MINIBITS })).toMatchObject({
    selectedMint: MINIBITS,
    recentMints: [],
  });
  expect(schema.parse({ selectedMint: MINIBITS, recentMints: 7 })).toMatchObject({
    selectedMint: MINIBITS,
    recentMints: [],
  });
});
