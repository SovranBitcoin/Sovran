import React, { useCallback, useEffect, useRef, useState } from 'react';
import { log } from '@/shared/lib/logger';
import { TouchIndicatorLayer } from '@/shared/ui/composed/TouchIndicator';
import { Keyboard, Text as RNText, View } from 'react-native';
import { Button } from '@/shared/ui/primitives/Button';
import { PillButton } from '@/shared/ui/primitives/PillButton';
import { Text } from '@/shared/ui/primitives/Text';
import { AmountFormatter } from '@/shared/ui/composed/AmountFormatter';
import { Sheet } from '@/shared/ui/composed/Sheet';
import { ToastHost } from '@/shared/ui/composed/ToastHost';
import {
  usePopupStore,
  isCustomSheetPayload,
  type StandardSheetPayload,
} from '@/shared/stores/runtime/popupStore';
import {
  resolvePopupIcon,
  isAmountSegment,
  type PopupTextSegment,
  type ActionSheetPayloads,
} from '@/shared/lib/popup';
import { useSingleFlight } from '@/shared/hooks/useSingleFlight';
import { alpha } from '@/shared/styles/tokens';
import { ActionMenuSheetContent } from '@/shared/lib/popup/popups/actionMenuSheet';
import { generalErrorPopup } from '@/shared/lib/popup/popups/generalError';
import { NfcTapContent } from '@/shared/lib/popup/popups/nfcTapSheet';
import { SendMemoContent } from '@/shared/lib/popup/popups/sendMemoSheet';
import type {
  CustomSheetFooterConfig,
  CustomSheetSharedProps,
} from '@/shared/lib/popup/sheets/types';

function SubmessageRenderer({ submessage }: { submessage: StandardSheetPayload['submessage'] }) {
  if (!submessage) return null;

  if (typeof submessage === 'string') {
    return <RNText className="text-muted text-center text-base">{submessage}</RNText>;
  }

  if (Array.isArray(submessage)) {
    return (
      <View className="flex-row items-center justify-center">
        {(submessage as PopupTextSegment[]).map((segment, i) =>
          isAmountSegment(segment) ? (
            <AmountFormatter
              key={i}
              size={12}
              weight="heavy"
              amount={segment.amount}
              unit={segment.unit}
            />
          ) : (
            <Text key={i} size={12} weight="heavy">
              {segment}
            </Text>
          )
        )}
      </View>
    );
  }

  return <>{submessage}</>;
}

type CustomSheetRenderer = React.ComponentType<CustomSheetSharedProps & { payload: unknown }>;

// Custom-sheet registry: surfaces that need their own body inside the popup
// lane's sheet. For a plain pick-one-of-N list prefer `actionMenuPopup`.
const CUSTOM_SHEET_CONTENT: Record<keyof ActionSheetPayloads, CustomSheetRenderer> = {
  'action-menu': ActionMenuSheetContent as CustomSheetRenderer,
  'send-memo': SendMemoContent as CustomSheetRenderer,
  'nfc-tap': NfcTapContent as CustomSheetRenderer,
};

function StandardContent({
  payload,
  close,
  openSeq,
}: {
  payload: StandardSheetPayload;
  close: () => void;
  openSeq: number;
}) {
  return (
    <View className="items-center gap-2 px-1 pb-1">
      <View key={`sheet-icon-${openSeq}`}>{resolvePopupIcon(payload.icon, 88)}</View>
      <RNText className="text-foreground text-center text-lg font-medium">
        {payload.message || ''}
      </RNText>
      <SubmessageRenderer submessage={payload.submessage} />

      {(payload.buttons?.length ?? 0) > 0 ? (
        <View className="mt-4 gap-2">
          {payload.buttons?.map((button, index) => (
            <SheetActionButton
              key={`${button.text}-${index}`}
              button={button}
              variant={index === 0 ? 'primary' : 'tertiary'}
              close={close}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

// Each sheet button owns a single-flight slot (a component, for the hook): a
// fast double-tap would otherwise navigate twice and double-stack the route.
// Close (scoped to this sheet) before the action so a slow one never holds it
// up; so a failure, which lands after the close, reaches the person as the
// error popup.
type SheetActionButtonProps = {
  button: { text: string; onPress?: () => void | Promise<void>; testID?: string };
  variant: 'primary' | 'tertiary';
  close: () => void;
};

function SheetActionButton({ button, variant, close }: SheetActionButtonProps) {
  const handlePress = useSingleFlight(async () => {
    close();
    try {
      if (button.onPress) await button.onPress();
    } catch (error) {
      popupHostLog.error('popupHost.button_action_failed', {
        testID: button.testID,
        error: error instanceof Error ? error.message : String(error),
      });
      generalErrorPopup();
    }
  });

  return (
    <PillButton
      testID={button.testID}
      variant={variant}
      className={variant === 'primary' ? 'bg-foreground' : ''}
      onPress={handlePress}>
      <PillButton.Label className={variant === 'primary' ? 'text-background' : undefined}>
        {button.text}
      </PillButton.Label>
    </PillButton>
  );
}

function FooterButtons({ config }: { config: CustomSheetFooterConfig }) {
  return (
    <View className="bg-surface pb-4 pt-4">
      <View className="gap-2.5">
        {config.buttons.map((button, index) => {
          const variant = button.variant ?? (index === 0 ? 'primary' : 'tertiary');
          return (
            <Button
              key={`${button.label}-${index}`}
              testID={button.testID}
              variant={variant === 'primary' ? 'primary' : 'secondary'}
              text={button.label}
              onPress={button.onPress}
              disabled={button.isDisabled}
            />
          );
        })}
      </View>
    </View>
  );
}

const popupHostLog = log.child({ module: 'popupHost' });

function SheetPopup() {
  const current = usePopupStore((s) => s.current);
  const isOpen = usePopupStore((s) => s.isOpen);
  const openSeq = usePopupStore((s) => s.openSeq);
  const destroyed = usePopupStore((s) => s.destroyed);
  const close = usePopupStore((s) => s.close);

  // Unmounted at rest; each open() nonce mounts a fresh instance (keyed below).
  // `shown` is the request it draws, kept through the exit animation.
  const [shown, setShown] = useState<{ seq: number; payload: NonNullable<typeof current> } | null>(
    null
  );
  if (isOpen && current && (shown?.seq !== openSeq || !Object.is(shown.payload, current))) {
    setShown({ seq: openSeq, payload: current });
  }

  const payload = shown?.payload ?? null;
  const isCustom = isCustomSheetPayload(payload);
  const standardPayload = !isCustom ? (payload as StandardSheetPayload | null) : null;
  // Keyed by `shown.seq` so switching to a new sheet clears the previous sheet's
  // footer synchronously without a parent effect overwriting a child's mount effect
  // (e.g. NfcTapContent registering its Close button on mount).
  const [customFooterState, setCustomFooterState] = useState<{
    seq: number;
    config: CustomSheetFooterConfig | null;
  } | null>(null);
  const customFooterConfig =
    shown && customFooterState?.seq === shown.seq ? customFooterState.config : null;
  const shownSeq = shown?.seq;
  const setCustomFooterConfig = useCallback(
    (config: CustomSheetFooterConfig | null) => {
      if (shownSeq == null) return;
      setCustomFooterState({ seq: shownSeq, config });
    },
    [shownSeq]
  );
  // Close bound to this instance's request: a button that opens a follow-on
  // sheet (the onchain chooser → "Network fee") still closes after onPress,
  // and that stale close must not tear the new sheet down. Memoized on
  // `shownSeq` so custom bodies (e.g. NfcTapContent) that depend on `close`
  // in their footer effect never re-fire in a loop.
  const scopedClose = useCallback(() => {
    if (shownSeq != null) close(shownSeq);
  }, [close, shownSeq]);
  // Work each sheet instance asked to start once it has finished closing.
  const afterClosed = useRef(new Map<number, (() => void)[]>());
  const runAfterClosed = useCallback((seq: number) => {
    const pending = afterClosed.current.get(seq);
    afterClosed.current.delete(seq);
    pending?.forEach((run) => run());
  }, []);
  const whenClosed = useCallback(
    (run: () => void): void => {
      if (shownSeq == null) return run();
      afterClosed.current.set(shownSeq, [...(afterClosed.current.get(shownSeq) ?? []), run]);
    },
    [shownSeq]
  );
  // The instance is gone once its exit lands (`shown` clears) or a newer
  // sheet replaces it (which unmounts it without landing its exit).
  useEffect(() => {
    for (const seq of [...afterClosed.current.keys()]) if (seq !== shownSeq) runAfterClosed(seq);
  }, [shownSeq, runAfterClosed]);

  const [isKeyboardVisible, setIsKeyboardVisible] = useState(false);
  useEffect(() => {
    const show = () => setIsKeyboardVisible(true);
    const hide = () => setIsKeyboardVisible(false);
    const subscriptions = [
      Keyboard.addListener('keyboardWillShow', show),
      Keyboard.addListener('keyboardDidShow', show),
      Keyboard.addListener('keyboardWillHide', hide),
      Keyboard.addListener('keyboardDidHide', hide),
    ];
    return () => subscriptions.forEach((subscription) => subscription.remove());
  }, []);

  if (destroyed || !shown || !payload) return null;

  const sheetId = isCustomSheetPayload(payload) ? payload.sheetId : 'standard';
  const ContentComponent = isCustomSheetPayload(payload)
    ? CUSTOM_SHEET_CONTENT[payload.sheetId]
    : null;
  const instanceOpen = isOpen && shown.seq === openSeq;

  return (
    <Sheet
      key={shown.seq}
      open={instanceOpen}
      onDismissRequest={() => {
        Keyboard.dismiss();
        scopedClose();
      }}
      onPresented={() => {
        popupHostLog.info('popupHost.presented', { openSeq: shown.seq, sheetId });
      }}
      onClosed={() => setShown((value) => (value?.seq === shown.seq ? null : value))}
      detached={!isCustom}
      scrimColor={`rgba(0,0,0,${alpha.strong})`}
      scrimTestID="popup-sheet-overlay"
      backgroundClassName={isCustom ? 'bg-overlay' : 'bg-surface'}
      contentClassName={
        !isCustom
          ? undefined
          : // With the memo input focused the sheet already rides above the
            // keyboard; drop the safe-area bottom padding so `Skip` doesn't
            // float over an empty band.
            sheetId === 'send-memo' && isKeyboardVisible
            ? 'px-3 pb-0'
            : 'px-3'
      }>
      <>
        {ContentComponent && isCustomSheetPayload(payload) ? (
          // A sheet draws in its own overlay window, so it carries its own
          // layer for the "Show taps" recording setting.
          <TouchIndicatorLayer fill={false}>
            <ContentComponent
              payload={payload.payload}
              close={scopedClose}
              whenClosed={whenClosed}
              setFooterConfig={setCustomFooterConfig}
            />
            {customFooterConfig && customFooterConfig.buttons.length > 0 ? (
              <FooterButtons config={customFooterConfig} />
            ) : null}
          </TouchIndicatorLayer>
        ) : standardPayload ? (
          <StandardContent payload={standardPayload} close={scopedClose} openSeq={shown.seq} />
        ) : null}
      </>
    </Sheet>
  );
}

export default function PopupHost() {
  return (
    <>
      <SheetPopup />
      <ToastHost />
    </>
  );
}
