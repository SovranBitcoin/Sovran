/**
 * Periodic receive recovery while the app stays open.
 *
 * A receive whose mint response was lost stays `executing` until something
 * runs Coco's receive recovery. Startup runs it once; this owner runs
 * `recoverPendingPaymentRequestReceiveAttempts` (which also sweeps ordinary
 * executing receives) every 30 s while Coco has a receive in flight, and on
 * a return to the foreground or to the network. With nothing in flight it
 * schedules nothing.
 *
 * Coco emits no event when a receive enters execution, so a receive seen being
 * prepared is watched every 5 s until it leaves `prepared` (or for at most two
 * minutes); one that went `executing` is then in flight.
 */
import type { Manager } from '@cashu/coco-core';
import { AppState } from 'react-native';

import { getOfflineStatus, subscribeOfflineStatus } from '@/runtime/connectivity';
import { log, redactError } from '@/shared/lib/logger';
import { useWalletLifecycleStore } from '@/shared/stores/global/walletLifecycleStore';
import { isSafeToMint } from '@/shared/stores/global/walletRestorePhase';

/** How often a pass reads Coco while there is receive work (main's pump). */
export const RECEIVE_RECOVERY_TICK_MS = 5_000;
/** The least time between two recovery runs (main's cooldown). */
export const RECEIVE_RECOVERY_COOLDOWN_MS = 30_000;
/** How long a receive seen being prepared is watched for silent execution. */
const PREPARED_WATCH_MS = 120_000;

/** Starts the loop for `manager`; returns its stop. */
export function startReceiveRecovery(manager: Manager, isLive: () => boolean): () => void {
  let stopped = false;
  let running = false;
  let again = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  // Startup recovery has just run.
  let lastRecoveryAt = Date.now();
  const watched = new Map<string, number>();

  const schedule = (delay: number) => {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = null;
      void pass(false);
    }, delay);
  };

  const pass = async (force: boolean): Promise<void> => {
    if (stopped || !isLive()) return;
    if (running) {
      again = true;
      return;
    }
    if (AppState.currentState !== 'active') return; // the foreground listener resumes
    running = true;
    let busy = false;
    try {
      const inFlight = await manager.ops.receive.listInFlight();
      for (const [id, since] of watched) {
        const operation = await manager.ops.receive.get(id);
        if (operation?.state !== 'prepared' || Date.now() - since > PREPARED_WATCH_MS)
          watched.delete(id);
      }
      busy = inFlight.length > 0 || watched.size > 0;
      if (
        inFlight.length > 0 &&
        isLive() &&
        isSafeToMint(useWalletLifecycleStore.getState().restoreStatus) &&
        (force || Date.now() - lastRecoveryAt >= RECEIVE_RECOVERY_COOLDOWN_MS)
      ) {
        lastRecoveryAt = Date.now();
        await manager.recoverPendingPaymentRequestReceiveAttempts();
      }
    } catch (error) {
      busy = true;
      log.warn('coco.receive_recovery.failed', { error: redactError(error) });
    } finally {
      running = false;
    }
    if (again) {
      again = false;
      void pass(force);
    } else if (busy) schedule(RECEIVE_RECOVERY_TICK_MS);
  };

  const offPrepared = manager.on('receive-op:prepared', ({ operationId }) => {
    watched.set(operationId, Date.now());
    schedule(RECEIVE_RECOVERY_TICK_MS);
  });
  const foreground = AppState.addEventListener('change', (state) => {
    if (state === 'active') void pass(true);
  });
  let wasOffline = getOfflineStatus().isOffline;
  const offOffline = subscribeOfflineStatus(() => {
    const offline = getOfflineStatus().isOffline;
    if (wasOffline && !offline) void pass(true);
    wasOffline = offline;
  });
  void pass(false);

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    offPrepared();
    foreground.remove();
    offOffline();
  };
}
