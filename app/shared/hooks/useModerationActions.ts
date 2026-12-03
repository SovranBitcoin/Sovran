import { useNostrClient } from '@/runtime/nostrClient';
import { actionMenuPopup, replaceActionMenuPopup, popup } from '@/shared/lib/popup';
import { getActionMenuSnapshot } from '@/shared/lib/popup/popups/actionMenu';
import { useNostrKeysContext } from '@/shared/providers/NostrKeysProvider';
import {
  BlockListFullError,
  BlockSyncError,
  publishReport,
  setPersonBlocked,
  syncMuteList,
} from '@/shared/lib/nostr/moderation';
import { NostrEventIdSchema, NostrPubkeyHexSchema } from '@/shared/lib/protocolIds';
import { REPORT_REASONS, type ReportReason } from '@/shared/lib/nostr/moderationHelpers';
import { useFeedIgnoreStore } from '@/shared/stores/profile/ignoreStore';

export function useModerationActions() {
  const { client, isInitialized } = useNostrClient();
  const ownPubkey = useNostrKeysContext().keys?.pubkey;

  const block = async (pubkey: string, blocked: boolean) => {
    if (!isInitialized || !client || !ownPubkey) {
      popup({ message: 'Account is still loading', type: 'error' });
      return;
    }
    await setPersonBlocked(client, ownPubkey, pubkey, blocked).then(
      () => {
        popup({
          message: blocked ? 'Person blocked' : 'Person unblocked',
          type: 'success',
          variant: 'toast',
        });
      },
      (error: unknown) => {
        if (error instanceof BlockListFullError) {
          popup({
            message: 'Block list is full',
            text: 'You can block up to 5,000 people. Unblock someone to block another.',
            type: 'error',
          });
          return;
        }
        if (error instanceof BlockSyncError) {
          // The change is sent again only when the person asks: a send carries the whole block list.
          popup({
            message: blocked ? 'Blocked on this device' : 'Unblocked on this device',
            text: 'Could not sync this change to your other apps.',
            type: 'error',
            buttons: [
              {
                text: 'Try again',
                testID: 'block-sync-retry',
                onPress: () => void block(pubkey, blocked),
              },
            ],
          });
          return;
        }
        popup({
          message: blocked ? 'Could not block this person' : 'Could not unblock this person',
          text: 'Try again once your account has finished loading.',
          type: 'error',
        });
      }
    );
  };

  const report = (pubkey: string, publicEventId?: string) => {
    // The menu this was picked from; a swap keeps its request number.
    const { seq } = getActionMenuSnapshot();
    replaceActionMenuPopup(seq, {
      title: 'Report reason',
      buttons: Object.entries(REPORT_REASONS).map(([reason, label]) => ({
        text: label,
        testID: `report-reason-${reason}`,
        icon: 'material-symbols:report-rounded',
        keepOpen: true,
        onPress: () =>
          replaceActionMenuPopup(seq, {
            title: 'Publish a public report?',
            buttons: [
              {
                text: 'Publish report',
                testID: 'report-publish',
                icon: 'material-symbols:report-rounded',
                variant: 'dangerous',
                description:
                  'Your account, the reported account, reason, and public post ID (if selected) will be public on Nostr. Private message text is never included. Relay delivery does not guarantee moderator review or removal.',
                onPress: (close) => {
                  close();
                  if (!isInitialized || !client || !ownPubkey) {
                    popup({ message: 'Account is still loading', type: 'error' });
                    return;
                  }
                  const target = NostrPubkeyHexSchema.safeParse(pubkey);
                  const eventId = NostrEventIdSchema.optional().safeParse(publicEventId);
                  if (!target.success || !eventId.success) {
                    popup({ message: 'Report could not be published', type: 'error' });
                    return;
                  }
                  void publishReport(
                    client,
                    ownPubkey,
                    target.data,
                    reason as ReportReason,
                    eventId.data
                  ).then(
                    () => popup({ message: 'Report published to Nostr', type: 'success' }),
                    () =>
                      popup({
                        message: 'Report could not be published',
                        text: 'Try again when connected.',
                        type: 'error',
                      })
                  );
                },
              },
            ],
          }),
      })),
    });
  };

  const personMenu = (pubkey: string) => {
    if (pubkey === ownPubkey) return;
    const blocked = useFeedIgnoreStore.getState().ignoredPubkeys.includes(pubkey);
    actionMenuPopup({
      title: 'Block or report',
      buttons: [
        {
          text: blocked ? 'Unblock person' : 'Block person',
          icon: 'mdi:account-cancel-outline',
          description: blocked
            ? 'Show their posts and messages again.'
            : 'Hide their posts and messages. They can still see your public posts.',
          testID: blocked ? 'person-menu-unblock' : 'person-menu-block',
          onPress: (close) => {
            close();
            void block(pubkey, !blocked);
          },
        },
        {
          text: 'Report person',
          icon: 'material-symbols:report-rounded',
          keepOpen: true,
          testID: 'person-menu-report',
          onPress: () => report(pubkey),
        },
      ],
    });
  };
  const refresh = async () => {
    if (!isInitialized || !client || !ownPubkey) {
      popup({ message: 'Account is still loading', type: 'error' });
      return;
    }
    try {
      await syncMuteList(client, ownPubkey);
      popup({ message: 'Blocked people updated', type: 'success', variant: 'toast' });
    } catch {
      popup({
        message: 'Could not update blocked people',
        text: 'Check your connection and try again. Your current blocks are still in place.',
        type: 'error',
      });
    }
  };
  return { block, report, personMenu, refresh };
}
