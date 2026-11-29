import { useNearPaySessionStore } from '@/shared/stores/runtime/nearPayStore';
import { useNearbyRadio } from '../lib/nearbyRadio';

/**
 * Keeps wallet discovery running on a step between picking a nearby person and
 * the delivery journal taking the payment, which needs that person verified
 * still (owner's decision, 2026-11-29). `isEcashSend` is whether this step
 * belongs to an ecash send, the only kind a nearby person is paid with.
 */
export function useNearbySendRadio(isEcashSend: boolean): void {
  const paying = useNearPaySessionStore((state) => !!state.active && !state.active.handedOver);
  useNearbyRadio(isEcashSend && paying);
}
