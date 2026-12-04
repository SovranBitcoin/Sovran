import { Text } from '@/shared/ui/primitives/Text';
import { normalizeIgnoreHex, useFeedIgnoreStore } from '@/shared/stores/profile/ignoreStore';

/**
 * How the person's blocks and DM word filter (`wordFilter`, for `ModeratedDmBubble`) apply to one
 * conversation; never blocked without `pubkey`. While `blocked` the screen shows no messages and no
 * composer, `banner` says how to unblock, and `guardSend` drops a send that lands after the block.
 */
export function useBlockedConversation(pubkey: string | undefined) {
  // Blocks are saved lowercase; a route can carry the key in capitals.
  const key = normalizeIgnoreHex(pubkey);
  const isBlocked = (ignored: readonly string[]) => !!key && ignored.includes(key);
  const blocked = useFeedIgnoreStore((s) => isBlocked(s.ignoredPubkeys));
  return {
    blocked,
    banner: blocked ? (
      <Text>This person is blocked. Open “Block or report” to unblock them.</Text>
    ) : undefined,
    guardSend: (send: (text: string) => unknown) => (text: string) =>
      isBlocked(useFeedIgnoreStore.getState().ignoredPubkeys) ? undefined : send(text),
    wordFilter: {
      enabled: useFeedIgnoreStore((s) => s.dmFilterEnabled),
      words: useFeedIgnoreStore((s) => s.dmFilterWords),
    },
  };
}
