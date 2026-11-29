import { defineStore as create } from '@/shared/lib/persist/defineStore';
import type { ReactNode } from 'react';
import { storeLog } from '@/shared/lib/logger';
import type { PopupIcon, PopupTextSegment } from '@/shared/lib/popup';
import type { ActionSheetPayloads } from '@/shared/lib/popup/actionSheetTypes';

type SheetButton = {
  text: string;
  onPress?: () => void;
};

/** Standard popup sheet: icon, title, submessage, buttons */
export type StandardSheetPayload = {
  message: string;
  submessage?: ReactNode | PopupTextSegment[];
  icon?: PopupIcon;
  buttons?: SheetButton[];
};

/** Custom action sheet: sheetId + typed payload */
type CustomSheetPayload<K extends keyof ActionSheetPayloads = keyof ActionSheetPayloads> = {
  sheetId: K;
  payload: ActionSheetPayloads[K];
};

type SheetPayload = StandardSheetPayload | CustomSheetPayload;

export function isCustomSheetPayload(p: SheetPayload | null): p is CustomSheetPayload {
  return p != null && 'sheetId' in p && 'payload' in p;
}

type PopupStore = {
  current: SheetPayload | null;
  isOpen: boolean;
  /**
   * Monotonic presentation nonce, bumped on every open(). PopupHost presents
   * on nonce changes rather than on `isOpen` edges alone, so a follow-on
   * open() while a sheet is still open mounts a fresh instance.
   */
  openSeq: number;
  /** When true, PopupHost unmounts its sheet (and its overlay window). */
  destroyed: boolean;
  open: (payload: SheetPayload) => void;
  /**
   * Close the current sheet. Pass the `openSeq` captured when THIS sheet was
   * presented to make the close a no-op if a newer sheet has since replaced it
   * — so a stale close (a torn-down sheet's late animation callback, or a
   * chooser's trailing close) can't clobber a freshly-opened follow-on sheet
   * (e.g. the onchain "Network fee" picker). Omit for an unconditional close.
   */
  close: (expectedSeq?: number) => void;
  /** Like close(), but also sets `destroyed` so PopupHost unmounts the BottomSheet (and its FullWindowOverlay). */
  destroySheet: () => void;
  updateActionMenu: (expectedSeq: number, payload: ActionSheetPayloads['action-menu']) => void;
};

export const usePopupStore = create<PopupStore>({ name: 'usePopupStore', scope: 'session' })((
  set,
  get
) => {
  return {
    current: null,
    isOpen: false,
    openSeq: 0,
    destroyed: false,
    open: (payload) => {
      storeLog.info(
        'store.popup.open',
        isCustomSheetPayload(payload) ? { sheetId: payload.sheetId } : { message: payload.message }
      );
      set({ current: payload, isOpen: true, destroyed: false, openSeq: get().openSeq + 1 });
    },
    updateActionMenu: (expectedSeq, payload) => {
      const { current, openSeq, isOpen } = get();
      if (
        !isOpen ||
        openSeq !== expectedSeq ||
        !isCustomSheetPayload(current) ||
        current.sheetId !== 'action-menu'
      )
        return;
      set({ current: { sheetId: 'action-menu', payload } });
    },
    close: (expectedSeq?: number) => {
      if (expectedSeq != null && expectedSeq !== get().openSeq) {
        storeLog.debug('store.popup.close.stale', {
          expectedSeq,
          currentSeq: get().openSeq,
        });
        return;
      }
      storeLog.debug('store.popup.close');
      set({ current: null, isOpen: false });
    },
    destroySheet: () => {
      storeLog.debug('store.popup.destroy');
      set({ current: null, isOpen: false, destroyed: true });
    },
  };
});
