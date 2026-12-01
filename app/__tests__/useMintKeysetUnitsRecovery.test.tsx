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
const mockTrustedMints = [{ mintUrl: MINT }];
let mockUnits = ['sat'];

jest.mock('@cashu/coco-react', () => ({
  useManager: () => mockManager,
  useMints: () => ({ trustedMints: mockTrustedMints }),
}));
jest.mock('@/shared/lib/cashu/managerInternals', () => ({
  getMintKeysetUnits: async () => mockUnits,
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
