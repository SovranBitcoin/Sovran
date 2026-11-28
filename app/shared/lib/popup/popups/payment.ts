import React from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { onToastStackConnected, showCustomToast } from './bridge';
import { PaymentStatusToast } from '../PaymentStatusToast';
import { popupLog } from '@/shared/lib/logger';
import {
  paymentToasts,
  usePaymentStatusStore,
  type PaymentToastView,
} from '@/shared/stores/runtime/paymentStatusStore';
import { makeStaticPopup, makeParamPopup } from './factory';

/** Payment toasts on the stack, by toast id, with the function that takes each off. */
const mounted = new Map<string, () => void>();

/**
 * Keep the toast stack in step with the payment toast machine: put up each
 * toast it says is on screen, take down each it no longer lists. The toast
 * itself re-draws from the store, so a change of phase never remounts it.
 *
 * A toast the person swipes away (or the stack closes for room, which it may
 * only once the machine says so: `keep`) is reported back, so the machine
 * knows it is no longer on screen. The stack being unmounted is not that: the
 * toast is still the machine's, and is put up again when a stack connects.
 */
function syncOnce(toasts: readonly PaymentToastView[]): void {
  const listed = new Set(toasts.map((toast) => toast.id));
  for (const [id, takeDown] of [...mounted]) {
    if (listed.has(id)) continue;
    mounted.delete(id);
    takeDown();
  }
  for (const toast of toasts) {
    if (mounted.has(toast.id)) continue;
    const { id } = toast;
    popupLog.info('popup.payment_status.show', { paymentToastId: id, phase: toast.phase });
    // Recorded before the stack is asked: showing it can take another toast
    // down, and that toast's report must find this one already accounted for.
    mounted.set(id, () => undefined);
    // Not to be seen until the stack says it is the toast in front.
    paymentToasts.setObscured(id, true);
    const takeDown = showCustomToast({
      component: (toastProps) =>
        React.createElement(PaymentStatusToast, { ...toastProps, paymentToastId: id }),
      // The machine owns every timer: the stack only holds the toast.
      durationMs: 'persistent',
      // The stack makes room by taking down a success the person has had
      // time to see, never a payment still in flight or a failure.
      keep: () => paymentToasts.kept(id),
      onFront: (front) => paymentToasts.setObscured(id, !front),
      debugLabel: 'payment-status',
      debugFields: { paymentToastId: id },
      onHide: (reason) => {
        // Taken down by the sync above: nothing to report.
        if (!mounted.delete(id)) return;
        popupLog.info('popup.payment_status.hidden', { paymentToastId: id, reason });
        // The stack went away, the toast did not: nobody dismissed it.
        if (reason === 'unmount') return;
        paymentToasts.userDismissed(id);
      },
    });
    // With no stack mounted the toast was dropped; the next change retries.
    if (takeDown) mounted.set(id, takeDown);
    else mounted.delete(id);
  }
}

let syncing = false;
let syncAgain = false;

/**
 * One sync at a time. Putting a toast up or taking one down can change the
 * machine's list from inside the stack (an eviction, a hide): that change is
 * applied as its own step once this one is done, never in the middle of it.
 */
function syncPaymentToasts(): void {
  if (syncing) {
    syncAgain = true;
    return;
  }
  syncing = true;
  try {
    do {
      syncAgain = false;
      syncOnce(usePaymentStatusStore.getState().toasts);
    } while (syncAgain);
  } finally {
    syncing = false;
  }
}

// Installed once, when the popup module loads (the app's root imports it).
usePaymentStatusStore.subscribe(syncPaymentToasts);
onToastStackConnected(syncPaymentToasts);

/**
 * A result's time on screen runs only while the app is in front: the toasts
 * follow the phone's app state. Installed once with the real `AppState`.
 */
export function followAppState(
  appState: {
    currentState: AppStateStatus;
    addEventListener: (
      event: 'change',
      listener: (state: AppStateStatus) => void
    ) => { remove: () => void };
  } = AppState
): void {
  // Anything but a known "not in front" state counts as in front (the state
  // is briefly unknown at launch).
  const inFront = (state: AppStateStatus) => state !== 'background' && state !== 'inactive';
  paymentToasts.setActive(inFront(appState.currentState));
  appState.addEventListener('change', (state) => paymentToasts.setActive(inFront(state)));
}
followAppState();

export const paymentCancelledPopup = makeStaticPopup({
  message: 'Payment cancelled',
  text: 'Reserved proofs have been freed.',
  icon: 'icon:mdi:close-circle',
  type: 'success',
});

export const nfcEcashSharedPopup = makeStaticPopup({
  message: 'Ecash Token Shared via NFC',
  text: 'Ecash token has been shared via NFC.',
  icon: 'icon:lucide:nfc',
  type: 'success',
});

export const nfcConnectionLostPopup = makeStaticPopup({
  message: 'NFC connection lost. Send was rolled back.',
  icon: 'icon:feather:wifi',
  type: 'warning',
});

export const nfcSendFailedPopup = makeParamPopup<
  { text?: string; rollbackFailed?: boolean } | undefined
>((options) => ({
  message: options?.rollbackFailed ? 'NFC send failed and rollback failed' : 'NFC send failed',
  text: options?.text,
  icon: 'icon:lucide:nfc',
  type: 'error',
}));
