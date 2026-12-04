import { act, renderHook } from '@testing-library/react-native';

import { useBlockedConversation } from '@/shared/hooks/useBlockedConversation';
import { useFeedIgnoreStore } from '@/shared/stores/profile/ignoreStore';

jest.mock('@sovranbitcoin/schemas', () => ({ loggableIssues: () => [] }), { virtual: true });
jest.mock('@/shared/lib/logger', () => ({
  storeLog: { info: jest.fn() },
  log: { warn: jest.fn() },
  redactError: () => '',
}));
jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  }),
}));

// The store keeps keys lowercase; a route can carry the same key in capitals.
const MIXED = 'AbCd'.repeat(16);

beforeEach(() => useFeedIgnoreStore.setState(useFeedIgnoreStore.getInitialState(), true));

it('drops a send that lands after the person was blocked, whatever the key case', () => {
  const { result } = renderHook(() => useBlockedConversation(MIXED));
  const send = jest.fn();
  const guarded = result.current.guardSend(send);

  act(() => useFeedIgnoreStore.getState().ignorePubkey(MIXED));
  guarded('hello');

  expect(send).not.toHaveBeenCalled();
});

it('shows the conversation as blocked for a key saved in another case', () => {
  useFeedIgnoreStore.getState().ignorePubkey(MIXED.toLowerCase());
  const { result } = renderHook(() => useBlockedConversation(MIXED));
  expect(result.current.blocked).toBe(true);
});

it('still sends to someone not blocked', () => {
  const { result } = renderHook(() => useBlockedConversation(MIXED));
  const send = jest.fn();
  result.current.guardSend(send)('hello');
  expect(send).toHaveBeenCalledWith('hello');
});
