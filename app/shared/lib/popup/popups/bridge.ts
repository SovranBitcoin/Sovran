import React from 'react';
import type { ReactNode } from 'react';
import { popupLog } from '../../logger';
import type { PopupIcon } from '../icons';
import type { PopupTextSegment } from '../format';
import { usePopupStore } from '@/shared/stores/runtime/popupStore';
import type { SheetCloseEvent } from '@/shared/stores/runtime/popupStore';
import type { ActionSheetPayloads } from '../actionSheetTypes';
import { CompactToast } from '../CompactToast';
import { E2EStaticToastRenderMarker } from '../E2EToastProbe';
import type { LiveSheetConfig } from '../liveSheetTypes';

/** Best-effort first stack frame outside the popup module — gives "where did this come from" without a full trace. */
function getCallerFrame(): string | undefined {
  const stack = new Error().stack;
  if (!stack) return undefined;
  const lines = stack.split('\n');
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    if (line.includes('getCallerFrame')) continue;
    if (line.includes('/popup/bridge')) continue;
    if (line.includes('/popup/engine')) continue;
    return line.replace(/^at\s+/, '').slice(0, 200);
  }
  return undefined;
}

function describeSubmessage(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value === 'string') return value.slice(0, 160);
  if (Array.isArray(value)) return `[segments x${value.length}]`;
  return '[node]';
}

type ToastVariant = 'default' | 'accent' | 'success' | 'warning' | 'danger';

/**
 * Why a toast left the stack: the person swiped or tapped it away (`gesture`),
 * its time ran out, the stack needed room, whoever showed it hid it (`owner`),
 * or the stack itself was unmounted. Only the first is the person's doing, and
 * an unmounted stack has dismissed nothing.
 */
export type ToastHideReason = 'gesture' | 'timeout' | 'room' | 'owner' | 'unmount';

type ToastManager = {
  show: (options: Record<string, unknown>) => string;
  /** Hides the toast `show` returned this id for; a no-op once it is gone. */
  hide: (id: string) => void;
};

let toastManagerRef: ToastManager | null = null;
let toastSequence = 0;

function nextToastId(): string {
  toastSequence += 1;
  return `toast-${Date.now().toString(36)}-${toastSequence.toString(36)}`;
}

const toastStackListeners = new Set<() => void>();

/** Connects the toast stack; pass `null` when it unmounts so later toasts warn instead of vanishing. */
export function registerToast(manager: ToastManager | null) {
  toastManagerRef = manager;
  if (manager) for (const listener of [...toastStackListeners]) listener();
}

/** Called each time a toast stack connects: a toast dropped while there was none can be shown. */
export function onToastStackConnected(listener: () => void): () => void {
  toastStackListeners.add(listener);
  return () => void toastStackListeners.delete(listener);
}

export type ToastConfig = {
  variant: ToastVariant;
  label: string;
  description?: string;
  /** Declarative icon — resolved inside CompactToast so the icon color
   * tracks the (theme-aware) toast foreground. */
  icon?: PopupIcon;
  durationMs?: number | 'persistent';
  onShow?: () => void;
  onHide?: () => void;
  debugLabel?: string;
  debugFields?: Record<string, unknown>;
  /** Closed static-popup key; never a toast message or payment value. */
  e2eProbeKey?: string;
};

type CustomToastConfig = {
  component: (
    props: Record<string, unknown> & { hide: (ids?: string | string[] | 'all') => void }
  ) => React.ReactElement;
  durationMs?: number | 'persistent';
  onShow?: () => void;
  /** `reason` says why it left the stack (`ToastHideReason`): an unmounted stack dismissed nothing. */
  onHide?: (reason: ToastHideReason) => void;
  /** Told when this toast becomes the one in front of the stack, and when it no longer is. */
  onFront?: (front: boolean) => void;
  /** Answers true while the stack must not take this toast down to make room. */
  keep?: () => boolean;
  debugLabel?: string;
  debugFields?: Record<string, unknown>;
};

export type SheetConfig = {
  message: string;
  submessage?: ReactNode | PopupTextSegment[];
  icon?: PopupIcon;
  dismissable?: boolean;
  durationMs?: number;
  buttons?: { text: string; onPress?: () => void; testID?: string }[];
  buttonLayout?: 'row' | 'stack';
  onClose?: (event: SheetCloseEvent) => void;
  live?: LiveSheetConfig;
  /** DEV-only e2e probe key mirrored into AX by the sheet body. */
  e2eProbeKey?: string;
};

/**
 * Hands a toast to the registered host and logs `shown`/`hidden` with the ids,
 * `fields` and the caller's debug fields; with no host, warns with
 * `refusalFields` and drops it. Returns a function that hides the toast, or
 * null when it was dropped.
 */
function submitToast(
  config: Pick<
    CustomToastConfig,
    'durationMs' | 'onShow' | 'onHide' | 'onFront' | 'keep' | 'debugFields'
  >,
  toastId: string,
  component: (props: Record<string, unknown>) => React.ReactElement,
  [shown, hidden]: [string, string],
  fields: Record<string, unknown>,
  refusalFields: Record<string, unknown>
): (() => void) | null {
  const manager = toastManagerRef;
  if (!manager) {
    popupLog.warn('popup.toast.manager_not_registered', refusalFields);
    return null;
  }

  let managerToastId: string | undefined;
  const lifecycle =
    <A extends unknown[]>(event: string, callback: ((...args: A) => void) | undefined) =>
    (...args: A) => {
      popupLog.info(event, { toastId, managerToastId, ...fields, ...(config.debugFields ?? {}) });
      callback?.(...args);
    };
  managerToastId = manager.show({
    component,
    duration: config.durationMs,
    onShow: lifecycle(shown, config.onShow),
    onHide: lifecycle(hidden, config.onHide),
    ...(config.keep ? { keep: config.keep } : {}),
    ...(config.onFront ? { onFront: config.onFront } : {}),
  });
  const shownId = managerToastId;
  return () => manager.hide(shownId);
}

export function showToast(config: ToastConfig) {
  const caller = getCallerFrame();
  const toastId = nextToastId();
  popupLog.info('popup.toast.show', {
    toastId,
    variant: config.variant,
    label: config.label,
    debugLabel: config.debugLabel,
    description: config.description?.slice(0, 160),
    durationMs: config.durationMs,
    hasIcon: !!config.icon,
    caller,
    ...(config.debugFields ?? {}),
  });

  submitToast(
    config,
    toastId,
    (props: Record<string, unknown>) =>
      React.createElement(
        React.Fragment,
        null,
        React.createElement(E2EStaticToastRenderMarker, {
          probeKey: config.e2eProbeKey,
        }),
        React.createElement(CompactToast, {
          ...props,
          label: config.label,
          description: config.description,
          icon: config.icon,
        })
      ),
    ['popup.toast.shown', 'popup.toast.hidden'],
    { label: config.label, variant: config.variant, debugLabel: config.debugLabel },
    { toastId, label: config.label, caller }
  );
}

/** Shows a custom toast; the returned function hides it (null when no host took it). */
export function showCustomToast(config: CustomToastConfig): (() => void) | null {
  const caller = getCallerFrame();
  const toastId = nextToastId();
  const componentName =
    (config.component as { displayName?: string; name?: string }).displayName ||
    (config.component as { displayName?: string; name?: string }).name ||
    'anonymous';
  popupLog.info('popup.toast.custom_show', {
    toastId,
    componentName,
    debugLabel: config.debugLabel,
    durationMs: config.durationMs,
    caller,
    ...(config.debugFields ?? {}),
  });

  return submitToast(
    config,
    toastId,
    (props: Record<string, unknown>) =>
      config.component({
        ...props,
        toastId,
        debugLabel: config.debugLabel,
        toastDebugFields: config.debugFields,
      } as unknown as Record<string, unknown> & {
        hide: (ids?: string | string[] | 'all') => void;
      }),
    ['popup.toast.custom_shown', 'popup.toast.custom_hidden'],
    { componentName, debugLabel: config.debugLabel },
    { toastId, componentName, caller }
  );
}

export function showSheet(config: SheetConfig) {
  const caller = getCallerFrame();
  popupLog.info('popup.sheet.show', {
    message: config.message,
    submessage: describeSubmessage(config.submessage),
    buttonCount: config.buttons?.length ?? 0,
    buttonLabels: config.buttons?.map((b) => b.text),
    dismissable: config.dismissable ?? true,
    durationMs: config.durationMs,
    hasIcon: !!config.icon,
    hasLive: !!config.live,
    caller,
  });
  usePopupStore.getState().open(config);
}

export function showActionSheet<K extends keyof ActionSheetPayloads>(
  sheetId: K,
  payload: ActionSheetPayloads[K]
): void {
  const caller = getCallerFrame();
  popupLog.info('popup.sheet.action_show', { sheetId, caller });
  usePopupStore.getState().open({ sheetId, payload });
}
