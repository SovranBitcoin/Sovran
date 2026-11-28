import { popup } from './engine';

export const GENERAL_ERROR = {
  message: 'Something went wrong',
  text: 'Please try again.',
  icon: 'icon:mdi:alert-circle',
  type: 'error',
} as const;

/** `staticPopup('general-error')` without the whole popup catalogue: for an
 *  action that failed after the sheet it was picked from had closed. */
export function generalErrorPopup(): void {
  popup({ ...GENERAL_ERROR, e2eProbeKey: 'general-error' });
}
