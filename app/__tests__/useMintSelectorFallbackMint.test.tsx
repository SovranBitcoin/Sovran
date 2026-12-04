/**
 * When the stored selection is missing or no longer trusted, the mint pill
 * shows the trusted mint with the highest balance in its unit, the first one
 * on a tie, and never a mint the caller did not ask for when it pinned one,
 * nor one from the other side of the testnut split.
 */
import { renderHook } from '@testing-library/react-native';

import { useMintSelector } from '@/features/wallet/components/MintSelector/useMintSelector';

const A = 'https://a.example';
const B = 'https://b.example';
const C = 'https://c.example';
let mockBalances: { byMintAndUnit: Record<string, Record<string, { total: number }>> } = {
  byMintAndUnit: {},
};
let mockSelected: string | undefined;
let mockActiveUnit = 'sat';
let mockTestnuts: string[] = [];

jest.mock('@cashu/coco-react', () => ({
  useBalanceContext: () => ({ balances: mockBalances }),
}));
jest.mock('@/features/mint', () => ({
  useMintManagement: () => ({
    mints: [{ mintUrl: A }, { mintUrl: B }, { mintUrl: C }],
    isLoading: false,
  }),
}));
jest.mock('@/shared/stores/profile/mintStore', () => ({
  useMintStore: (selector: (state: { selectedMint?: string; activeUnit: string }) => unknown) =>
    selector({ selectedMint: mockSelected, activeUnit: mockActiveUnit }),
}));
jest.mock('@/shared/stores/global/mintTestnutStore', () => ({
  useIsTestnutMint: () => (mintUrl: string) => mockTestnuts.includes(mintUrl),
}));
jest.mock('@/shared/stores/global/settingsStore', () => ({
  useSettingsStore: (selector: (state: { mockMode: boolean }) => unknown) =>
    selector({ mockMode: false }),
}));
jest.mock('@/shared/stores/runtime/mockDataStore', () => ({ getMockMintBalance: () => 0 }));
jest.mock('@/shared/lib/logger', () => ({
  walletLog: { debug: jest.fn() },
  cashuLog: { debug: jest.fn() },
  mintUrlLogFields: () => ({}),
}));

beforeEach(() => {
  mockSelected = undefined;
  mockActiveUnit = 'sat';
  mockTestnuts = [];
  mockBalances = {
    byMintAndUnit: {
      [A]: { sat: { total: 5 }, usd: { total: 50 } },
      [B]: { sat: { total: 40 } },
      [C]: { sat: { total: 40 } },
    },
  };
});

it('shows the highest sat balance, the first of a tie', () => {
  const { result } = renderHook(() => useMintSelector({ unit: 'sat' }));
  expect(result.current.mintUrl).toBe(B);
  expect(result.current.balance).toBe(40);
});

it('ranks by the given unit', () => {
  const { result } = renderHook(() => useMintSelector({ unit: 'usd' }));
  expect(result.current.mintUrl).toBe(A);
});

it('replaces a stored selection that is no longer trusted', () => {
  mockSelected = 'https://removed.example';
  const { result } = renderHook(() => useMintSelector({ unit: 'sat' }));
  expect(result.current.mintUrl).toBe(B);
});

it('keeps a stored trusted selection and a pinned mint', () => {
  mockSelected = A;
  expect(renderHook(() => useMintSelector({ unit: 'sat' })).result.current.mintUrl).toBe(A);
  expect(
    renderHook(() => useMintSelector({ unit: 'sat', selectedMintUrl: C })).result.current.mintUrl
  ).toBe(C);
});

it('respects an explicitly empty selection while the wallet resolves its default', () => {
  mockSelected = 'https://removed.example';
  const { result } = renderHook(() => useMintSelector({ unit: 'usd', selectedMintUrl: null }));
  expect(result.current.mintUrl).toBeUndefined();
});

// Callers hand the pill the mint unit (`sat`) on a test account too, so the
// side of the split comes from the active account.
it('never falls back to a mint on the other side of the testnut split', () => {
  mockTestnuts = [B, C];
  const real = renderHook(() => useMintSelector({ unit: 'sat' })).result.current;
  expect(real.mintUrl).toBe(A);
  expect(real.balance).toBe(5);

  mockActiveUnit = 'tsat';
  const test = renderHook(() => useMintSelector({ unit: 'sat' })).result.current;
  expect(test.mintUrl).toBe(B);
  expect(test.balance).toBe(40);
});

// A unit switch can leave the other account's mint saved (no mint of the new
// account to move to), and its sats are not this account's balance.
it('sets aside a stored selection on the other side of the testnut split', () => {
  mockTestnuts = [B, C];
  mockSelected = B;
  const real = renderHook(() => useMintSelector({ unit: 'sat' })).result.current;
  expect(real.mintUrl).toBe(A);
  expect(real.balance).toBe(5);

  mockTestnuts = [A, B, C];
  const none = renderHook(() => useMintSelector({ unit: 'sat' })).result.current;
  expect(none.mintUrl).toBeUndefined();
  expect(none.balance).toBe(0);

  mockActiveUnit = 'tsat';
  expect(renderHook(() => useMintSelector({ unit: 'sat' })).result.current.mintUrl).toBe(B);
});
