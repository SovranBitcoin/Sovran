/**
 * Runtime store for the unified Swap status toast.
 *
 * A swap is a sequence of N legs (mint → melt pairs, possibly chained through
 * middlemen). Without this store each leg's mint-op:* / melt-op:* event would
 * get a payment toast of its own, drowning the user in a stack of
 * receive-and-send notifications. The orchestrator declares the legs upfront,
 * `useSwapStatusListener` turns this store into the swap's one toast, and the
 * listener in `usePaymentStatusListener` skips the toasts of that swap's own
 * legs while it runs (other payments are still shown).
 *
 * The leg state machine lives in `createLegProgressStore`; this module only
 * pins the swap-specific meta (unit/totalAmount/groupId) and the
 * `isSwapStatusActive` gate.
 *
 * Not persisted — swaps are per-session and tied to the in-memory
 * MintRebalancePlanScreen state.
 */

import { paymentLog } from '@/shared/lib/logger';

import { createLegProgressStore } from './legProgress';

interface SwapMeta {
  unit: string;
  /** Total amount being swapped, in `unit`. Shown in the header when present. */
  totalAmount?: number;
  /** SwapTransactions group id — backs the toast's "View" button. */
  groupId?: string;
}

export const useSwapStatusStore = createLegProgressStore<SwapMeta>({
  name: 'swap',
  log: paymentLog,
});

/**
 * Whether a swap is running. While one is, `usePaymentStatusListener` leaves
 * the events of that swap's own legs to the unified Swap toast; it decides
 * which events those are by the leg ids, never by this alone.
 */
export function isSwapStatusActive(): boolean {
  const s = useSwapStatusStore.getState().active;
  return !!s && s.state === 'running';
}
