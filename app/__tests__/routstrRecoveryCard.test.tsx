/**
 * The "Collect AI leftovers" card on the recovery screen.
 *
 * Runs the real hook over the real pass and sweeps, with the wallet, the node
 * and storage stood in. The button is disabled while a pass runs, but two
 * presses can land before the render that disables it.
 */

import { act, renderHook, waitFor } from '@testing-library/react-native';

import { useRoutstrRecoveryCard } from '@/features/settings/lib/useRoutstrRecoveryCard';
import { useRoutstrStore } from '@/shared/stores/profile/routstrStore';

jest.mock('@/shared/stores/global/profileStore', () => {
  const state = { activeAccountIndex: 0, profiles: [{ accountIndex: 0, pubkey: 'a'.repeat(64) }] };
  const useProfileStore = Object.assign(
    (selector: (current: typeof state) => unknown) => selector(state),
    { getState: () => state }
  );
  return {
    useProfileStore,
    ...jest
      .requireActual<typeof import('./helpers/profileStoreMock')>('./helpers/profileStoreMock')
      .activeAccountReaders(() => state),
  };
});
jest.mock('@/shared/lib/routstr/sdk/driver', () => ({
  createSdkStorageDriver: () => ({
    getItem: async (_key: string, fallback: unknown) => fallback,
    setItem: async () => undefined,
    removeItem: async () => undefined,
    flush: async () => undefined,
  }),
}));
jest.mock('@/shared/lib/routstr/securePersistence', () => ({
  createRoutstrPersistence: () => ({
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
  }),
}));
jest.mock('@/shared/lib/logger', () => {
  const noop = { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return {
    apiLog: noop,
    cashuLog: noop,
    storeLog: noop,
    log: noop,
    redactError: (e: unknown) => e,
  };
});
jest.mock('@/shared/lib/http/requestSignal', () => ({
  DEFAULT_TIMEOUT_MS: 10_000,
  buildAbortSignal: () => undefined,
}));
jest.mock('@/shared/lib/cashu/manager', () => {
  const manager = {
    ops: {
      receive: {
        prepare: jest.fn(async ({ token }: { token: string }) => ({ id: 'op', token })),
        execute: jest.fn(async () => ({ id: 'op', state: 'completed' })),
      },
    },
  };
  return { CocoManager: { peekInstance: () => manager } };
});

const NODE = 'https://old.example';

// eslint-disable-next-line no-restricted-properties -- restore seam for the stub
const realFetch = global.fetch;
afterEach(() => {
  // eslint-disable-next-line no-restricted-properties -- restore seam for the stub
  global.fetch = realFetch;
});

it('ignores a second press while a pass runs, and reports what that pass did', async () => {
  useRoutstrStore.setState({
    legacyAccounts: {
      [NODE]: {
        apiKey: 'sk-old',
        lastKnownBalanceMsats: 250_000,
        archivedAt: 1,
        reclaimedAt: null,
      },
    },
  });
  let answer: (response: Response) => void = () => {};
  const transport = jest.fn(() => new Promise<Response>((resolve) => (answer = resolve)));
  // eslint-disable-next-line no-restricted-properties -- test seam for the sweep
  global.fetch = transport as unknown as typeof fetch;

  const { result } = renderHook(() => useRoutstrRecoveryCard(true));
  await waitFor(() => expect(result.current.card.kind).toBe('pending'));

  // Both presses come from one render: neither sees the other's `collecting`.
  const press = result.current.collect;
  let passes: Promise<void>[] = [];
  act(() => {
    passes = [press(), press()];
  });
  await waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
  expect(result.current.card.kind).toBe('collecting');

  answer(
    new Response(JSON.stringify({ token: 'cashuB-refund', sats: '250' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  );
  await act(async () => {
    await Promise.all(passes);
  });

  // The node was asked once, its refund is in the wallet, and the card says so.
  expect(result.current.card).toEqual({
    kind: 'settled',
    message: 'Collected leftover AI ecash into your wallet.',
  });
  expect(useRoutstrStore.getState().legacyAccounts[NODE].reclaimedAt).toEqual(expect.any(Number));
  expect(transport).toHaveBeenCalledTimes(1);
});
