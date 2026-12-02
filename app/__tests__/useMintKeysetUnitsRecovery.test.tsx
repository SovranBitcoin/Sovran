/**
 * @jest-environment node
 *
 * Several screens each hold `useMintKeysetUnits`. Mint refreshes that arrive
 * during a recovery are held and replayed once at its end, and every holder
 * has to be replayed: the units decide what the wallet offers.
 */

import { act, renderHook } from '@testing-library/react-native';

import { useMintKeysetUnits } from '@/features/wallet/hooks/useMintKeysetUnits';
import { beginRecoverySuppression } from '@/shared/lib/cashu/recoverySuppression';

const MINT = 'https://mint.example';

type Handler = () => void;
const mockHandlers = new Set<Handler>();
const mockManager = {
  on: (_event: string, handler: Handler) => {
    mockHandlers.add(handler);
    return () => mockHandlers.delete(handler);
  },
};
let mockTrustedMints = [{ mintUrl: MINT }];
let mockUnits = ['sat'];

jest.mock('@cashu/coco-react', () => ({
  useManager: () => mockManager,
  useMints: () => ({ trustedMints: mockTrustedMints }),
}));
const mockRead = jest.fn(async (_manager: unknown, _mintUrl: string) => mockUnits);
jest.mock('@/shared/lib/cashu/managerInternals', () => ({
  getMintKeysetUnits: (manager: unknown, mintUrl: string) => mockRead(manager, mintUrl),
}));
jest.mock('@/shared/lib/logger', () => ({
  walletLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn() },
  cashuLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn() },
}));

const settle = () => act(async () => void (await Promise.resolve()));

test('every holder re-reads its units when a recovery ends', async () => {
  const first = renderHook(() => useMintKeysetUnits());
  const second = renderHook(() => useMintKeysetUnits());
  await settle();
  expect(first.result.current).toEqual({ [MINT]: ['sat'] });
  expect(second.result.current).toEqual({ [MINT]: ['sat'] });

  const endRecovery = beginRecoverySuppression();
  mockUnits = ['sat', 'usd'];
  await act(async () => mockHandlers.forEach((handler) => handler()));
  await settle();
  // Held while the recovery runs.
  expect(first.result.current).toEqual({ [MINT]: ['sat'] });
  expect(second.result.current).toEqual({ [MINT]: ['sat'] });

  await act(async () => endRecovery());
  await settle();
  expect(first.result.current).toEqual({ [MINT]: ['sat', 'usd'] });
  expect(second.result.current).toEqual({ [MINT]: ['sat', 'usd'] });

  first.unmount();
  second.unmount();
});

test('a holder that left during the recovery is not read for when it ends', async () => {
  mockUnits = ['sat'];
  const stays = renderHook(() => useMintKeysetUnits());
  const leaves = renderHook(() => useMintKeysetUnits());
  await settle();

  const endRecovery = beginRecoverySuppression();
  await act(async () => mockHandlers.forEach((handler) => handler()));
  leaves.unmount();
  mockRead.mockClear();
  await act(async () => endRecovery());
  await settle();

  expect(mockRead).toHaveBeenCalledTimes(1);
  stays.unmount();
});

test('a holder whose mint list changed during the recovery still re-reads at its end', async () => {
  const MINT_B = 'https://mint-b.example';
  mockUnits = ['sat'];
  mockTrustedMints = [{ mintUrl: MINT }];
  const holder = renderHook(() => useMintKeysetUnits());
  await settle();

  const endRecovery = beginRecoverySuppression();
  await act(async () => mockHandlers.forEach((handler) => handler()));
  mockTrustedMints = [{ mintUrl: MINT }, { mintUrl: MINT_B }];
  await act(async () => holder.rerender({}));
  await settle();
  // The keysets change after the holder's own re-read, with no further event.
  mockUnits = ['sat', 'usd'];
  await act(async () => endRecovery());
  await settle();

  expect(holder.result.current).toEqual({ [MINT]: ['sat', 'usd'], [MINT_B]: ['sat', 'usd'] });
  holder.unmount();
  mockTrustedMints = [{ mintUrl: MINT }];
});
