/**
 * @fileoverview ButtonHandler Component - Multi-button layout with overflow handling
 *
 * @module shared/ui/composed/ButtonHandler
 *
 * @description
 * **Advanced button layout component with intelligent overflow management**
 * - Displays up to 2 buttons directly, with overflow handling for more
 * - Integrates with SheetManager for additional button actions
 * - Supports conditional button visibility
 * - Theme-aware gradient backgrounds
 * - Context-aware styling (tab vs sheet)
 * - Loading state management across all buttons
 *
 * **Features:**
 * - Smart button overflow (2 visible + "More" button)
 * - Sheet integration for additional actions
 * - Conditional button rendering
 * - Gradient background support
 * - Context-aware spacing and styling
 * - Global loading state management
 *
 * **Usage:**
 * ```typescript
 * // Basic button handler
 * <ButtonHandler
 *   buttons={[
 *     { text: 'Save', variant: 'primary', onPress: handleSave },
 *     { text: 'Cancel', variant: 'secondary', onPress: handleCancel }
 *   ]}
 * />
 *
 * // With context and gradient
 * <ButtonHandler
 *   context="sheet"
 *   gradientColor={color}
 *   buttons={[
 *     { text: 'Confirm', variant: 'primary', onPress: handleConfirm },
 *     { text: 'Close', variant: 'secondary', onPress: handleClose },
 *     { text: 'Delete', variant: 'dangerous', onPress: handleDelete }
 *   ]}
 * />
 *
 * // With conditional buttons
 * <ButtonHandler
 *   buttons={[
 *     { text: 'Save', variant: 'primary', onPress: handleSave, condition: hasChanges },
 *     { text: 'Reset', variant: 'secondary', onPress: handleReset, condition: hasChanges }
 *   ]}
 * />
 * ```
 *
 * @see {@link ./Button}
 * @see {@link ./View}
 */

import React, { useMemo, useState } from 'react';
import { StyleProp, ViewStyle } from 'react-native';
import { Log, log } from '@/shared/lib/logger';
import { Button } from '@/shared/ui/primitives/Button';
import type { PressHaptics } from '@/shared/ui/primitives/Haptics';
import { FOOTER_GAP } from '@/shared/ui/composed/footerInset';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import { View } from '@/shared/ui/primitives/View/View';
import Icon from '@/assets/icons';
import { actionMenuSheet } from '@/shared/lib/popup/popups/actionMenuSheet';
import { generalErrorPopup } from '@/shared/lib/popup/popups/generalError';

/**
 * Configuration for individual buttons in ButtonHandler
 *
 * @interface ButtonHandlerButton
 * @description
 * Defines the properties for each button in the ButtonHandler component.
 * Supports conditional rendering, loading states, and async operations.
 */
interface ButtonHandlerButton {
  /** Test identifier for automated testing */
  testID: string;
  /** Whether the button is disabled */
  disabled?: boolean;
  /** Whether the button is in loading state */
  loading?: boolean;
  /** Button variant determining visual style */
  variant: 'primary' | 'secondary' | 'dangerous';
  /** Icon name for the button (optional) */
  icon?: string;
  /** Text content for the button. Accepts a plain string (rendered in
   *  the button's default OxygenBold 14 wrapper) or a ReactNode (rendered
   *  inline — use this to compose primitives like `AmountFormatter`
   *  alongside static text). */
  text: string | React.ReactNode;
  /** VoiceOver/TalkBack name. Defaults to `text` when it is a string; set it
   *  when `text` is a ReactNode, or the button renders icon-only (the third of
   *  exactly three), since neither carries readable text. */
  accessibilityLabel?: string;
  /** Optional secondary caption shown under the button text in the overflow
   *  Menu (has no effect on inline buttons). */
  description?: string;
  /** Press event handler. ButtonHandler renders inline buttons (and an
   *  overflow Menu); neither host owns a dismissal seam to forward, so the
   *  handler takes no arguments. Callers that need to dismiss a parent
   *  surface should do it explicitly inside the body. */
  onPress?: () => void | Promise<void>;
  /** Behind the dots, start `onPress` only once the overflow sheet has
   *  finished closing (an NFC session must not open over it). Inline, it
   *  starts at once. */
  startsAfterSheetCloses?: boolean;
  /** Whether the button should be visible (default: true) */
  condition?: boolean;
  /** Press haptic, as on `Button`: `false` where the action's own outcome
   *  (a copy's success) is its one haptic. */
  haptics?: PressHaptics;
  /**
   * A supporting action that gives up its place to the others. With two or
   * more other buttons showing it is listed behind the three dots, so the
   * footer's two full-width slots go to what the screen is for. With fewer, it
   * takes the free slot as usual.
   */
  prefersOverflow?: boolean;
}

type ButtonHandlerActionButton = ButtonHandlerButton;

function buttonLabel(button: ButtonHandlerActionButton): string | undefined {
  return button.accessibilityLabel ?? (typeof button.text === 'string' ? button.text : undefined);
}

// Keep async action failures contained so overflow actions do not surface as
// unhandled promise rejections on Android. The sheet has closed by the time a
// slow action fails, so the failure reaches the user as the error popup.
async function runMenuItemAction(button: ButtonHandlerActionButton): Promise<void> {
  if (button.disabled) return;
  try {
    await button.onPress?.();
  } catch (error) {
    log.error('ui.button_handler.menu_action_failed', {
      testID: button.testID,
      error: error instanceof Error ? error.message : String(error),
    });
    generalErrorPopup();
  }
}

// The inner shared `Button` already routes its onPress through
// `useSingleFlight`, so a rapid second tap is dropped before reaching
// this wrapper. We track the in-flight button by its visible-array index
// so siblings keep their own visual state while one action runs.
async function runButtonAction(
  button: ButtonHandlerActionButton,
  idx: number,
  setLoadingIdx: React.Dispatch<React.SetStateAction<number | null>>
): Promise<void> {
  if (button.disabled) return;
  setLoadingIdx(idx);
  try {
    await button.onPress?.();
  } catch (error) {
    log.error('ui.button_handler.action_failed', {
      testID: button.testID,
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    setLoadingIdx((current) => (current === idx ? null : current));
  }
}

/**
 * Props for the ButtonHandler component
 *
 * @interface ButtonHandlerProps
 * @description
 * Configuration object for the ButtonHandler component supporting
 * multiple buttons, context-aware styling, and overflow handling.
 */
export interface ButtonHandlerProps {
  /** Context for styling adjustments ('tab' or 'sheet') */
  context?: 'tab' | 'sheet';
  /** Array of button configurations */
  buttons: ButtonHandlerActionButton[];
  /** Additional style overrides */
  style?: StyleProp<ViewStyle>;
  /** Additional CSS classes */
  className?: string;
}

/**
 * ButtonHandler component with intelligent overflow management
 *
 * @component
 * @param {ButtonHandlerProps} props - Component props
 * @returns {JSX.Element}
 *
 * @description
 * **Process:** Filter visible buttons → render first 2 buttons → handle overflow → apply gradient background
 * **Effects:** Renders button layout with overflow handling and gradient background
 *
 * @example
 * // Basic two-button layout
 * <ButtonHandler
 *   buttons={[
 *     { text: 'Save', variant: 'primary', onPress: handleSave },
 *     { text: 'Cancel', variant: 'secondary', onPress: handleCancel }
 *   ]}
 * />
 *
 * // Sheet context with overflow
 * <ButtonHandler
 *   context="sheet"
 *   buttons={[
 *     { text: 'Confirm', variant: 'primary', onPress: handleConfirm },
 *     { text: 'Close', variant: 'secondary', onPress: handleClose },
 *     { text: 'Delete', variant: 'dangerous', onPress: handleDelete }
 *   ]}
 * />
 */
export function ButtonHandler({
  context: _context,
  buttons,
  style,
  className,
}: ButtonHandlerProps) {
  const [loadingIdx, setLoadingIdx] = useState<number | null>(null);

  // Filter buttons based on condition
  const shown = buttons.filter((button) => button.condition !== false);
  // Supporting actions go last, whatever order they were written in.
  const visibleButtons = [
    ...shown.filter((button) => !button.prefersOverflow),
    ...shown.filter((button) => button.prefersOverflow),
  ];
  // Three buttons normally show the third as an icon of its own. A supporting
  // action is not worth a third icon in the row: it goes behind the dots.
  const menuForThird = visibleButtons.length === 3 && !!visibleButtons[2].prefersOverflow;

  // Overflow Menu contents — items 3+ only. The first two are already
  // rendered inline so we'd double-list them otherwise. Preserve the
  // "Next last" reorder so a flow-continuation button (if any) anchors the
  // bottom of the sheet.
  const overflowMenuButtons = useMemo(() => {
    const overflow = visibleButtons.slice(2);
    return [
      ...overflow.filter((b) => b.text !== 'Next'),
      ...overflow.filter((b) => b.text === 'Next'),
    ];
  }, [visibleButtons]);

  // The overflow sheet is the `actionMenuSheet()` lane on PopupHost, so it
  // is sequenced with the popups ButtonHandler footers raise.
  const openMoreMenu = () => {
    actionMenuSheet({
      title: 'Select option',
      buttons: overflowMenuButtons.map((button) => ({
        text: buttonLabel(button) ?? 'Action',
        icon: button.icon,
        description: button.description,
        disabled: button.disabled,
        variant: button.variant,
        // Only the caller's semantic testID: a fallback built from the label or
        // the menu position would shift whenever copy or order changes.
        testID: button.testID,
        startAfterClose: button.startsAfterSheetCloses,
        // The sheet closes before this runs; failures are contained here.
        onPress: () => runMenuItemAction(button),
      })),
    });
  };

  const handleButtonPress = (button: ButtonHandlerActionButton, idx: number) =>
    runButtonAction(button, idx, setLoadingIdx);

  return (
    <Log name="ButtonHandler">
      <HStack
        align="center"
        justify="space-between"
        className={`flex-row ${className || ''}`}
        style={[{ gap: FOOTER_GAP }, style]}>
        {visibleButtons.slice(0, 2).map((button, index) => (
          // Equal shares of the row whatever the labels say: a basis of zero,
          // not `auto`, or the longer label takes more room and two buttons
          // stop lining up. The dots button beside them keeps its own width.
          <View key={button.testID} className="min-w-0 flex-1 basis-0">
            <Button
              testID={button.testID}
              accessibilityLabel={button.accessibilityLabel}
              onPress={() => handleButtonPress(button, index)}
              text={button.text}
              variant={button.variant}
              loading={loadingIdx === index || button.loading}
              disabled={button.disabled}
              haptics={button.haptics}
            />
          </View>
        ))}

        {/* Exactly 3 buttons: render the third inline as an icon-only button. */}
        {visibleButtons.length === 3 && !menuForThird && (
          <View>
            <Button
              testID={visibleButtons[2].testID}
              accessibilityLabel={buttonLabel(visibleButtons[2]) ?? 'More actions'}
              icon={
                visibleButtons[2].icon ? (
                  <Icon name={visibleButtons[2].icon} />
                ) : (
                  <Icon name="tabler:dots" />
                )
              }
              onPress={() => handleButtonPress(visibleButtons[2], 2)}
              variant="secondary"
              loading={loadingIdx === 2 || visibleButtons[2].loading}
              disabled={visibleButtons[2].disabled}
              haptics={visibleButtons[2].haptics}
            />
          </View>
        )}

        {/* 4+ buttons: "More" opens the app-wide actionMenuSheet listing items 3+. */}
        {(visibleButtons.length > 3 || menuForThird) && (
          <View>
            <Button
              testID="more-button"
              accessibilityLabel="More actions"
              accessibilityHint="Opens a menu with the remaining actions"
              icon={<Icon name="tabler:dots" />}
              onPress={openMoreMenu}
              variant="secondary"
            />
          </View>
        )}
      </HStack>
    </Log>
  );
}
