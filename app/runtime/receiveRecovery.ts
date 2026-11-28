/**
 * Periodic receive recovery while the app stays open.
 *
 * A receive whose mint response was lost stays `executing` until something
 * runs Coco's receive recovery. Startup runs it once; this owner runs
 * `recoverPendingPaymentRequestReceiveAttempts` (which also sweeps ordinary
 * executing receives) every 30 s while Coco has an executing receive or an
 * unfinished payment-request attempt, and on a return to the foreground or to
 * the network. With no receive work it schedules nothing.
 *
 * Coco emits no event when a receive enters execution, so while one is
 * prepared the loop keeps looking, every 5 s at first and then every 30 s.
 */
import type { Manager } from '@cashu/coco-core';
import { AppState } from 'react-native';

import { getOfflineStatus, subscribeOfflineStatus } from '@/runtime/connectivity';
import { hasPendingReceiveAttempts } from '@/shared/lib/cashu/managerInternals';
import { log, redactError } from '@/shared/lib/logger';
import { useWalletLifecycleStore } from '@/shared/stores/global/walletLifecycleStore';
import { isSafeToMint } from '@/shared/stores/global/walletRestorePhase';

/** How often a pass reads Coco while there is receive work (main's pump). */
const RECEIVE_RECOVERY_TICK_MS = 5_000;
/** The least time between two recovery runs (main's cooldown). */
const RECEIVE_RECOVERY_COOLDOWN_MS = 30_000;

/** Starts the loop for `manager`; returns its stop. */
export function startReceiveRecovery(manager: Manager, isLive: () => boolean): () => void {
  let stopped = false;
  let running = false;
  let again: { force: boolean } | null = null;
  let timer: { handle: ReturnType<typeof setTimeout>; due: number } | null = null;
  // Startup recovery has just run.
  let lastRecoveryAt = Date.now();
  let lastPreparedAt = Date.now();

  const schedule = (delay: number) => {
    const due = Date.now() + delay;
    if (stopped || (timer && timer.due <= due)) return;
    if (timer) clearTimeout(timer.handle);
    const handle = setTimeout(() => {
      timer = null;
      void pass(false);
    }, delay);
    timer = { handle, due };
  };

  const pass = async (force: boolean): Promise<void> => {
    if (stopped || !isLive()) return;
    if (running) {
      again = { force: force || !!again?.force };
      return;
    }
    if (AppState.currentState !== 'active') return; // the foreground listener resumes
    running = true;
    let next: number | null = null;
    try {
      const [inFlight, attempts, prepared] = await Promise.all([
        manager.ops.receive.listInFlight(),
        hasPendingReceiveAttempts(manager),
        manager.ops.receive.listPrepared(),
      ]);
      const work = inFlight.length > 0 || attempts;
      const recent = Date.now() - lastPreparedAt < RECEIVE_RECOVERY_COOLDOWN_MS;
      if (work || (prepared.length > 0 && recent)) next = RECEIVE_RECOVERY_TICK_MS;
      else if (prepared.length > 0) next = RECEIVE_RECOVERY_COOLDOWN_MS;
      if (
        work &&
        !stopped &&
        isLive() &&
        isSafeToMint(useWalletLifecycleStore.getState().restoreStatus) &&
        (force || Date.now() - lastRecoveryAt >= RECEIVE_RECOVERY_COOLDOWN_MS)
      ) {
        lastRecoveryAt = Date.now();
        await manager.recoverPendingPaymentRequestReceiveAttempts();
      }
    } catch (error) {
      next = RECEIVE_RECOVERY_TICK_MS;
      log.warn('coco.receive_recovery.failed', { error: redactError(error) });
    } finally {
      running = false;
    }
    if (again) {
      const rerun = again;
      again = null;
      void pass(rerun.force);
    } else if (next !== null) schedule(next);
  };

  const offPrepared = manager.on('receive-op:prepared', () => {
    lastPreparedAt = Date.now();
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
    if (timer) clearTimeout(timer.handle);
    timer = null;
    offPrepared();
    foreground.remove();
    offOffline();
  };
}
