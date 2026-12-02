import { renderHook } from '@testing-library/react-native';
import { useModerationActions } from '@/shared/hooks/useModerationActions';
import {
  BlockListFullError,
  BlockSyncError,
  setPersonBlocked,
} from '@/shared/lib/nostr/moderation';
import { popup } from '@/shared/lib/popup';

jest.mock('@/runtime/nostrClient', () => ({
  useNostrClient: () => ({ client: {}, isInitialized: true }),
}));
jest.mock('@/shared/providers/NostrKeysProvider', () => ({
  useNostrKeysContext: () => ({ keys: { pubkey: 'viewer' } }),
}));
jest.mock('@/shared/lib/nostr/moderation', () => ({
  BlockSyncError: class extends Error {},
  BlockListFullError: class extends Error {},
  setPersonBlocked: jest.fn(),
}));
jest.mock('@/shared/lib/popup', () => ({ popup: jest.fn() }));
jest.mock('@/shared/stores/profile/ignoreStore', () => ({}));

it.each([true, false])('reports the local block setting when sync fails (%s)', async (blocked) => {
  jest.mocked(setPersonBlocked).mockRejectedValueOnce(new BlockSyncError());
  const { result } = renderHook(useModerationActions);
  await result.current.block('contact', blocked);
  expect(popup).toHaveBeenLastCalledWith({
    message: blocked ? 'Blocked on this device' : 'Unblocked on this device',
    text: 'Could not sync this change to your other apps.',
    type: 'error',
    variant: 'toast',
  });
});

it('says the list is full, and what to do, when the block list has no room', async () => {
  jest.mocked(setPersonBlocked).mockRejectedValueOnce(new BlockListFullError());
  const { result } = renderHook(useModerationActions);
  await result.current.block('contact', true);
  expect(popup).toHaveBeenLastCalledWith({
    message: 'Block list is full',
    text: 'You can block up to 5,000 people. Unblock someone to block another.',
    type: 'error',
  });
});
