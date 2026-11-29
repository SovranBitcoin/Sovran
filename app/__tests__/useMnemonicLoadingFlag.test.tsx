/* eslint-disable import/first */

const VALID_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(() => Promise.resolve(VALID_MNEMONIC)),
  setItemAsync: jest.fn(() => Promise.resolve()),
  deleteItemAsync: jest.fn(() => Promise.resolve()),
}));

jest.mock('@/shared/lib/logger', () => ({
  nostrLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  redactError: (error: unknown) => error,
}));

const mockValidate = jest.fn<boolean, []>(() => true);
jest.mock('@scure/bip39', () => ({
  ...jest.requireActual('@scure/bip39'),
  validateMnemonic: () => mockValidate(),
}));

import { act, renderHook } from '@testing-library/react-native';

import { nostrLog } from '@/shared/lib/logger';
import { useMnemonic } from '@/shared/lib/nostr/secureStorage';
import { useSecureStoreState } from '@/shared/stores/runtime/secureStoreState';

describe('useMnemonic.refresh', () => {
  it('clears loading when the read throws', async () => {
    mockValidate.mockImplementationOnce(() => {
      throw new Error('word list failed');
    });
    const hook = renderHook(() => useMnemonic(false));

    await act(async () => {
      await expect(hook.result.current.refresh()).rejects.toThrow('word list failed');
    });

    expect(hook.result.current.loading).toBe(false);
  });

  it('does not report locked keys when only checking the phrase fails on mount', async () => {
    mockValidate.mockImplementationOnce(() => {
      throw new Error('word list failed');
    });
    const hook = renderHook(() => useMnemonic());

    await act(async () => {});

    expect(hook.result.current.loading).toBe(false);
    expect(useSecureStoreState.getState().secureStoreState).toBe('available');
    expect(nostrLog.warn).toHaveBeenCalledWith(
      'nostr.secure.mnemonic_autoload_failed',
      expect.anything()
    );
  });

  it('loads the stored phrase', async () => {
    const hook = renderHook(() => useMnemonic(false));

    await act(async () => {
      await hook.result.current.refresh();
    });

    expect(hook.result.current).toMatchObject({ value: VALID_MNEMONIC, loading: false });
  });
});
