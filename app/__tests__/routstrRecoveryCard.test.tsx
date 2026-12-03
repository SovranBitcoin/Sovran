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
const mockKeepBothCopies = jest.fn(async (_name: string) => undefined);
jest.mock('@/shared/lib/routstr/securePersistence', () => ({
  RoutstrCredentialConflictError: class extends Error {},
  createRoutstrPersistence: () => ({
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
    keepBothCopies: (name: string) => mockKeepBothCopies(name),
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

describe('credentials saved in two copies that differ', () => {
  const NOTE =
    "This account's AI credentials are saved in two copies that don't match. Fix keeps everything from both.";
  beforeEach(() => {
    mockKeepBothCopies.mockReset();
    mockKeepBothCopies.mockResolvedValue(undefined);
    useRoutstrStore.setState({ legacyAccounts: {}, credentialCopiesDisagree: false });
  });

  it('shows nothing about it while the copies agree', async () => {
    const { result } = renderHook(() => useRoutstrRecoveryCard(true));
    await waitFor(() => expect(result.current.card.kind).toBe('hidden'));
    expect(mockKeepBothCopies).not.toHaveBeenCalled();
  });

  it('offers the fix when they differ, joins them on one press, and then steps aside', async () => {
    // The store did not load, so it has no rows to count.
    useRoutstrStore.setState({ credentialCopiesDisagree: true });
    let finish: () => void = () => {};
    mockKeepBothCopies.mockImplementation(
      () => new Promise<undefined>((resolve) => (finish = () => resolve(undefined)))
    );

    const { result } = renderHook(() => useRoutstrRecoveryCard(true));
    expect(result.current.card).toEqual({ kind: 'conflict', message: NOTE, fixing: false });
    expect(mockKeepBothCopies).not.toHaveBeenCalled();

    const press = result.current.fix;
    let fixes: Promise<void>[] = [];
    act(() => {
      fixes = [press(), press()];
    });
    await waitFor(() =>
      expect(result.current.card).toEqual({ kind: 'conflict', message: NOTE, fixing: true })
    );
    await act(async () => {
      finish();
      await Promise.all(fixes);
    });

    expect(mockKeepBothCopies).toHaveBeenCalledTimes(1);
    expect(mockKeepBothCopies).toHaveBeenCalledWith('routstr-store');
    // The store loaded again and no longer reports a difference.
    expect(result.current.card.kind).toBe('hidden');
  });

  it('says so and offers the fix again when the keychain cannot be written', async () => {
    useRoutstrStore.setState({ credentialCopiesDisagree: true });
    mockKeepBothCopies.mockRejectedValue(new Error('full'));

    const { result } = renderHook(() => useRoutstrRecoveryCard(true));
    await act(async () => {
      await result.current.fix();
    });

    expect(result.current.card).toEqual({
      kind: 'conflict',
      message: "Couldn't fix the AI credentials. Both copies are kept — try again later.",
      fixing: false,
    });
  });

  it('is not offered on a screen where the card is off', () => {
    useRoutstrStore.setState({ credentialCopiesDisagree: true });
    const { result } = renderHook(() => useRoutstrRecoveryCard(false));
    expect(result.current.card.kind).toBe('hidden');
  });
});
