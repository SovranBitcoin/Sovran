import type { ReactNode } from 'react';
import { popupLog } from '../../logger';
import { showToast, showSheet, type ToastConfig } from './bridge';
import type { PopupIcon } from '../icons';
import type { PopupTextSegment } from '../format';
import { flattenSegments } from '../format';
import { describeError, type ServiceFailure } from '@/shared/lib/errors';
import { outcomeHaptic } from '@/shared/ui/primitives/Haptics';

type PopupVariant = 'toast' | 'sheet';
type PopupSeverity = 'success' | 'error' | 'warning' | 'info';

const TOAST_VARIANT_MAP: Record<PopupSeverity, ToastConfig['variant']> = {
  success: 'success',
  error: 'danger',
  warning: 'warning',
  info: 'default',
};

type PopupText = string | ReactNode | PopupTextSegment[];

type PopupButton = {
  text: string;
  onPress?: () => void;
  /** e2e selector for the sheet button, derived from the action's meaning. */
  testID?: string;
};

interface PopupConfig {
  message: string;
  text?: PopupText;
  failure?: ServiceFailure;
  icon?: PopupIcon;
  variant?: PopupVariant;
  durationMs?: number;
  buttons?: PopupButton[];
  type?: PopupSeverity;
}

/** A warning or error repeated before this much quiet buzzes once. */
const REPEAT_WARNING_QUIET_MS = 2000;
let lastWarning: { key: string; at: number } | null = null;

/**
 * Fire a popup's outcome haptic. The same warning or error raised again and
 * again (a QR code held in view re-reporting "Unsupported input" on every
 * frame it is read) buzzes once, until it has been quiet for a moment.
 */
function popupOutcomeHaptic(severity: PopupSeverity, message: string): void {
  if (severity !== 'warning' && severity !== 'error') {
    outcomeHaptic(severity);
    return;
  }
  const key = `${severity}:${message}`;
  const now = Date.now();
  const repeat = lastWarning?.key === key && now - lastWarning.at < REPEAT_WARNING_QUIET_MS;
  lastWarning = { key, at: now };
  if (!repeat) outcomeHaptic(severity);
}

export const popup = (config: PopupConfig) => {
  const {
    message,
    text: suppliedText,
    failure,
    icon,
    buttons,
    type,
    variant: explicitVariant,
    durationMs,
  } = config;

  const errorPresentation = failure ? describeError(failure.error, failure.service) : undefined;
  const text = errorPresentation?.text ?? suppliedText;

  const resolvedButtons = buttons ?? [];
  const severity: PopupSeverity = type ?? (failure ? 'error' : 'info');
  const variant: PopupVariant = explicitVariant ?? (resolvedButtons.length > 0 ? 'sheet' : 'toast');

  popupLog.info('popup.engine.invoke', {
    message,
    variant,
    type: severity,
    buttonCount: resolvedButtons.length,
    durationMs,
    hasIcon: !!icon,
    errorId: errorPresentation?.id,
    errorService: failure?.service,
  });

  // The one notification haptic for every popup outcome (success, warning,
  // error; info is silent), so call sites never fire their own.
  popupOutcomeHaptic(severity, message);

  if (variant === 'sheet') {
    showSheet({ message, submessage: text, icon, buttons: resolvedButtons });
    return;
  }

  const description = resolveToastDescription(text);

  const toastConfig: ToastConfig = {
    variant: TOAST_VARIANT_MAP[severity],
    label: message,
    description,
    icon,
    durationMs,
  };
  showToast(toastConfig);
};

function resolveToastDescription(text: PopupText | undefined): string | undefined {
  if (text == null) return undefined;
  if (typeof text === 'string') return text;
  if (Array.isArray(text)) return flattenSegments(text as PopupTextSegment[]);
  return undefined;
}
