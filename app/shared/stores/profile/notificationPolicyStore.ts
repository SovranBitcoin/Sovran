import { defineStore as create } from '@/shared/lib/persist/defineStore';
import { persist } from 'zustand/middleware';
import { z } from 'zod';

import { createProfileScopedStorage } from '@/shared/lib/cashu/profileScopedStorage';
import { persistConfig } from '@/shared/lib/persist/persistConfig';

type FeedNotificationPolicy = 'STRICT' | 'MODERATE' | 'RELAXED' | 'NONE';
type FeedNotificationReplyScope = 'DIRECT' | 'THREAD' | 'ALL';

const DEFAULT_NOTIFICATION_POLICY: FeedNotificationPolicy = 'RELAXED';
const DEFAULT_NOTIFICATION_REPLY_SCOPE: FeedNotificationReplyScope = 'DIRECT';

type NotificationPolicyState = {
  policy: FeedNotificationPolicy;
  replyScope: FeedNotificationReplyScope;
};

// `.default` rescues MISSING; `.catch` rescues INVALID. Both needed: a policy
// value written by a newer build must reset only this preference to its
// default, not fail the whole-blob parse (which would reset both fields
// anyway, so the catch strictly narrows the loss).
const PersistedNotificationPolicyStore = z.object({
  policy: z
    .enum(['RELAXED', 'MODERATE', 'STRICT', 'FOLLOWS'])
    .default(DEFAULT_NOTIFICATION_POLICY)
    .catch(DEFAULT_NOTIFICATION_POLICY),
  replyScope: z
    .enum(['DIRECT', 'THREAD'])
    .default(DEFAULT_NOTIFICATION_REPLY_SCOPE)
    .catch(DEFAULT_NOTIFICATION_REPLY_SCOPE),
});

/** A feed build's notification filter. Nothing reads it any more; it stays registered. */
export const useNotificationPolicyStore = create<NotificationPolicyState>({
  name: 'notification-policy-store',
  scope: 'profile',
})(
  persist(
    (): NotificationPolicyState => ({
      policy: DEFAULT_NOTIFICATION_POLICY,
      replyScope: DEFAULT_NOTIFICATION_REPLY_SCOPE,
    }),
    persistConfig({
      name: 'notification-policy-store',
      storage: createProfileScopedStorage(),
      schema: PersistedNotificationPolicyStore,
      logKey: 'notification_policy',
      partialize: (state) => ({
        policy: state.policy,
        replyScope: state.replyScope,
      }),
    })
  )
);
