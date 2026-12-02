import React, { useCallback, useMemo, useState } from 'react';
import { Keyboard, StyleSheet, View as RNView } from 'react-native';
import { useHeaderHeight } from 'expo-router/react-navigation';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  KeyboardStickyView,
  useReanimatedKeyboardAnimation,
} from 'react-native-keyboard-controller';
import Reanimated, { FadeIn, useAnimatedStyle } from 'react-native-reanimated';
import { FlashList } from '@shopify/flash-list';

import { Pressable } from '@/shared/ui/primitives/Pressable';
import { View } from '@/shared/ui/primitives/View/View';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import type { Logger } from '@/shared/lib/logger';

import { LiquidChatComposer } from './LiquidChatComposer';
import { ChatMessageBubble } from './ChatMessageBubble';
import { ChatSkeleton } from './ChatSkeleton';
import { MESSAGE_ROW_STYLE } from './chatLayout';
import { duration } from '@/shared/styles/tokens';
import { useComposerHeight, useLoggedChatSend } from './chatSend';
import { useMessageGrouping } from './useMessageGrouping';
import type { ChatBubbleMessage, ChatBubbleRenderArgs } from './types';
import { ScrollHapticsBoundary } from '@/shared/ui/primitives/Haptics';

interface ChatScreenProps {
  surface: string;
  log: Logger;
  messages: ChatBubbleMessage[];
  onSend: (text: string) => Promise<unknown> | unknown;
  composerDisabled?: boolean;
  composerPlaceholder?: string;
  composerTestID?: string;
  banner?: React.ReactNode;
  isLoading?: boolean;
  loadingContent?: React.ReactNode;
  emptyContent?: React.ReactNode;
  /**
   * Render override for individual messages. Default is `ChatMessageBubble`
   * (sender/own colored bubble pair). The AI surface passes its own renderer
   * to keep assistant replies bubble-less while user pills stay bubbled.
   */
  renderBubble?: (args: ChatBubbleRenderArgs) => React.ReactNode;
  /**
   * Avatar override for non-own messages. Pass `null` to hide the avatar
   * column entirely (e.g. ephemeral group chats with no identity). Forwarded
   * through the render args when `renderBubble` is supplied.
   */
  counterpartyAvatar?: React.ReactNode | null;
}

/**
 * Shared chat surface backed by `@shopify/flash-list`. Used by BitChat, Nostr
 * DM, WhiteNoise, geohash — every DM-like chat surface. Architecture mirrors
 * `AiChatScreen` (which uses FlashList directly): forward-ordered data,
 * FlashList `maintainVisibleContentPosition` with `startRenderingFromBottom`
 * for the chat-style bottom dock and `autoscrollToBottomThreshold` for
 * stay-at-latest on append, plus a single shared Reanimated translate that
 * lifts both the list wrapper and the (absolutely-positioned) composer in
 * lock-step with the keyboard.
 *
 * Previously this surface was built on `react-native-gifted-chat` (inverted
 * FlatList + internal KeyboardAvoidingView). Two reasons we switched:
 *   1. iOS 26 applies a soft `UIScrollEdgeEffect` to RN `FlatList` /
 *      `VirtualizedList` instances by default — visible as a blur/fade band
 *      where the list meets the composer. FlashList's separate
 *      virtualization sidesteps it entirely, matching the AI surface.
 *   2. GiftedChat's KAV interaction with our `position:'absolute'` composer
 *      was unreliable across border-box positioning and modal-stack contexts
 *      — sometimes lifting it under the keyboard, sometimes double-lifting
 *      it. Owning the lift on our side via a Reanimated translate makes the
 *      math identical across full-screen and modal-stack surfaces.
 *
 * Each consumer is responsible for mapping its native event into
 * `ChatBubbleMessage[]`; everything below that is shared.
 */
export function ChatScreen({
  surface,
  log,
  messages,
  onSend,
  composerDisabled,
  composerPlaceholder,
  composerTestID,
  banner,
  isLoading,
  loadingContent,
  emptyContent,
  renderBubble,
  counterpartyAvatar,
}: ChatScreenProps) {
  const headerHeight = useHeaderHeight();
  const safeAreaInsets = useSafeAreaInsets();
  const surfaceColor = useThemeColor('surface');

  // A real `headerHeight` already includes the status-bar inset; without a nav
  // header the list clears the top inset itself.
  const bottomInset = safeAreaInsets.bottom;
  const topInset = headerHeight > 0 ? headerHeight : safeAreaInsets.top;

  const [draft, setDraft] = useState('');

  // Measured composer height. Used to pad the FlashList's content so the
  // newest bubble rests just above the composer's top edge while the
  // composer itself is absolutely positioned over the chat — older bubbles
  // slide *under* the composer's translucent glass on scroll-up (the
  // iMessage / Telegram bleed-under-input look).
  const [composerHeight, handleComposerLayout] = useComposerHeight();

  // Keyboard avoidance split across two mechanisms:
  //
  //   - Composer: wrapped in `<KeyboardStickyView />` from
  //     `react-native-keyboard-controller`, which slides the composer up to
  //     the keyboard top when focused and back to its laid-out position
  //     when dismissed.
  //
  //   - List: Reanimated `translateY` on the FlashList wrapper, same as
  //     AiChatScreen — physically translates the list up so items
  //     (which are positioned in absolute content coordinates inside
  //     FlashList) shift with the keyboard. Padding-based avoidance on the
  //     wrapper doesn't move the items (it just shrinks the viewport), so
  //     the conversation stays put and only the composer rides up.
  //
  //   - The wrapper has an explicit `backgroundColor: surfaceColor`. AiChatScreen
  //     gets away without one because it mounts a `<PatternBackground />` that
  //     paints the screen behind its transformed wrapper; without a solid
  //     backing under a transformed Reanimated layer, iOS 26 has been
  //     observed painting a soft backdrop material across the area the
  //     wrapper traversed during the keyboard animation — visible as a
  //     keyboard-height blur band that persists after dismissal. Giving
  //     the wrapper a solid backing matches the AiChatScreen condition.
  //
  // `keyboardHeight.value` is negative when the keyboard is shown (RNKC
  // convention: negative = up). The composer is handled by
  // `KeyboardStickyView`, so this style only drives the list lift.
  //
  // Uses `top` (layout property) rather than `transform: translateY`
  // (CALayer transform). `translateY` promoted the wrapper to its own
  // compositor layer, which iOS 26 was capturing a backdrop snapshot of
  // during keyboard dismissal — leaving a keyboard-height blur band
  // after the unfocus animation completed. `top` flows through Yoga
  // re-layout instead of CALayer compositing, so no snapshot. Costs a
  // little perf (re-layout per frame) but chat content is light.
  const { height: keyboardHeight } = useReanimatedKeyboardAnimation();
  const listKeyboardLiftStyle = useAnimatedStyle(() => ({
    top: keyboardHeight.value,
  }));

  const groupingMap = useMessageGrouping(messages);

  const dispatchSend = useLoggedChatSend({
    log,
    surface,
    send: onSend,
    dispatchExtras: (text: string) => ({ textLen: text.length, historyCount: messages.length }),
  });

  const handleSubmit = useCallback(() => {
    const text = draft.trim();
    if (!text) return;
    setDraft('');
    // A send dropped (another is still in flight) or rejected gives the text
    // back, unless the person has already started typing something new.
    // Errors are already logged by dispatchSend.
    const restore = () => setDraft((current) => current || draft);
    void dispatchSend(text).then((sent) => {
      if (!sent) restore();
    }, restore);
  }, [draft, dispatchSend]);

  const renderItem = useCallback(
    ({ item }: { item: ChatBubbleMessage; index: number }) => {
      const group = groupingMap.get(item.id);
      const isFirstInGroup = group?.isFirst ?? true;
      const isLastInGroup = group?.isLast ?? true;
      return (
        <RNView style={MESSAGE_ROW_STYLE}>
          {renderBubble ? (
            renderBubble({ message: item, isFirstInGroup, isLastInGroup, counterpartyAvatar })
          ) : (
            <ChatMessageBubble
              message={item}
              isFirstInGroup={isFirstInGroup}
              isLastInGroup={isLastInGroup}
              counterpartyAvatar={counterpartyAvatar}
            />
          )}
        </RNView>
      );
    },
    [counterpartyAvatar, groupingMap, renderBubble]
  );

  const keyExtractor = useCallback((m: ChatBubbleMessage) => m.id, []);

  // Tap-to-dismiss-keyboard wrapper around the consumer-provided empty
  // placeholder. Mounted in place of the list when there are no messages;
  // the composer stays mounted on top, ready to accept the first send.
  const wrappedEmptyContent = useMemo(
    () =>
      emptyContent ? (
        <Pressable
          onPress={Keyboard.dismiss}
          haptics={false}
          style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 16 }}
          accessible={false}
          importantForAccessibility="no">
          {emptyContent}
        </Pressable>
      ) : null,
    [emptyContent]
  );

  // Pad bottom of the list so the newest bubble rests just above the
  // composer's top edge. No `paddingTop` here: adding one breaks
  // `alignItemsAtEnd`'s "content < viewport → dock to bottom" math (the
  // contentContainer's own paddingTop counts toward effective content
  // height, so FlashList thinks the viewport is already filled and skips
  // the auto-bottom padding it would otherwise insert).
  // `topInset` clearance against a transparent floating header is
  // already accounted for at the screen level by consumers that need it
  // (Screen primitive's `safeArea` / header inset handling).
  const listContentContainerStyle = useMemo(
    () => ({
      paddingBottom: composerHeight + bottomInset + 16,
    }),
    [composerHeight, bottomInset]
  );

  return (
    <View style={{ backgroundColor: surfaceColor, flex: 1 }}>
      {/* Static absolute-fill backdrop behind every transformed child.
          AiChatScreen mounts a `<PatternBackground />` with the same
          `StyleSheet.absoluteFill` shape — without this sibling, the
          transformed Reanimated.View below was leaving an iOS 26 backdrop
          material snapshot after keyboard dismissal (visible as a
          keyboard-height blur band). Putting `backgroundColor` on the
          Reanimated.View itself doesn't work — iOS still perceives the
          transformed layer as "translucent moving content." A static
          absolute-fill sibling is what suppresses the snapshot. */}
      <RNView
        style={[StyleSheet.absoluteFill, { backgroundColor: surfaceColor }]}
        pointerEvents="none"
      />
      {banner}
      {/* List wrapper. Layout-based keyboard lift (`top: -keyboardH`)
              shifts the whole wrapper up so FlashList's items — which it
              positions in absolute content coordinates — ride along.
              Padding-based avoidance only shrinks the viewport without
              moving items, and `translateY` creates a compositor-layer
              transform that iOS 26 captures backdrop snapshots of during
              keyboard dismissal. `top` is a Yoga property — no separate
              layer, no snapshot. */}
      <Reanimated.View
        style={[
          {
            flex: 1,
            paddingTop: topInset,
          },
          listKeyboardLiftStyle,
        ]}>
        {isLoading ? (
          (loadingContent ?? (
            <ChatSkeleton bottomPadding={listContentContainerStyle.paddingBottom} />
          ))
        ) : (
          <Reanimated.View className="flex-1" entering={FadeIn.duration(duration.quick)}>
            {messages.length === 0 ? (
              <RNView style={{ flex: 1 }}>{wrappedEmptyContent}</RNView>
            ) : (
              <ScrollHapticsBoundary>
                <FlashList
                  testID="chat-message-list"
                  data={messages}
                  // Android form-sheet: top-edge drag dismisses, mid-scroll scrolls.
                  nestedScrollEnabled
                  keyExtractor={keyExtractor}
                  renderItem={renderItem}
                  // Chat-bottom behavior via FlashList v2's maintainVisibleContentPosition:
                  // - `startRenderingFromBottom` lands the first paint at the latest
                  //   message AND docks short histories to the bottom (replacing
                  //   FlashList's `initialScrollAtEnd` + `alignItemsAtEnd`).
                  // - `autoscrollToBottomThreshold` keeps the viewport pinned to the
                  //   latest when new messages append, as long as the user is near the
                  //   bottom (replacing `maintainScrollAtEnd` + threshold).
                  // mVCP also keeps the visible item anchored when items above the
                  // viewport resize/load late (bubble-height measurements, etc.).
                  maintainVisibleContentPosition={{
                    startRenderingFromBottom: true,
                    autoscrollToBottomThreshold: 0.1,
                  }}
                  showsVerticalScrollIndicator={false}
                  contentContainerStyle={listContentContainerStyle}
                />
              </ScrollHapticsBoundary>
            )}
          </Reanimated.View>
        )}
      </Reanimated.View>

      {/* Composer rides the keyboard via `<KeyboardStickyView />` from
              react-native-keyboard-controller — replaces the previous
              Reanimated `translateY` on a `position: 'absolute'` wrapper,
              which (combined with the list-wrapper transform) was painting
              an iOS 26 backdrop material across the keyboard region during
              dismissal. The View itself is absolutely positioned at
              `bottom: bottomInset` so the composer rests above the
              home indicator when the keyboard is closed; `KeyboardStickyView`
              slides it up to the keyboard top when focused and back to rest
              on dismiss. The list bubbles can scroll *under* its translucent
              glass instead of clipping at a hard cut-off. */}
      <KeyboardStickyView
        offset={{ closed: 0, opened: 0 }}
        style={{ position: 'absolute', left: 0, right: 0, bottom: bottomInset }}>
        <RNView onLayout={handleComposerLayout}>
          <LiquidChatComposer
            value={draft}
            onChangeText={setDraft}
            onSend={handleSubmit}
            disabled={composerDisabled}
            placeholder={composerPlaceholder}
            bottomPadding={8}
            testID={composerTestID}
            surface={surface}
          />
        </RNView>
      </KeyboardStickyView>
    </View>
  );
}
