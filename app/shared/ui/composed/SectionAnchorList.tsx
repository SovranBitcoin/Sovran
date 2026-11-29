/**
 * @fileoverview Section-anchored virtualized list.
 *
 * A generic section list where tapping an anchor pill in the horizontal
 * bar above the content scrolls to that section, and the active anchor
 * highlights as the user scrolls. The top chrome (anchor bar + optional
 * `aboveAnchors` block) sits transparently over the scroll viewport —
 * rows scrolling past fade out via a `ScrollEdgeFade` before passing
 * "behind" the chrome.
 *
 * For a sticky bottom region (Generate/Import buttons, a Next CTA, etc.)
 * compose `<BottomButtons>` as a *sibling* — same shape that screens
 * like Receive use (`<Screen footer={<BottomButtons>...}>`). Pass the
 * measured footer height back via `contentBottomInset` so the scroll
 * content clears it.
 *
 * Internals:
 *   - The body uses `@shopify/flash-list` (FlashList v2) under the hood for
 *     virtualization with item recycling. FlashList recycles cells and
 *     measures synchronously, so this handles 400+ equal-cell grids
 *     (emoji picker) at 60fps even on older devices with no size hints.
 *   - Sections are flattened into a single typed data array of
 *     rows of `rowChunkSize` items, which `renderRow` lays out.
 *   - Active-anchor tracking uses `onViewableItemsChanged` (smallest
 *     visible index wins) with a ~400ms suppression window after a
 *     programmatic `scrollToIndex` to avoid feedback loops.
 *   - `overrideContent` lets callers swap the body wholesale (e.g.
 *     search-results mode). When non-null, the FlashList unmounts and
 *     the anchor bar hides — caller is responsible for any inner
 *     virtualization in this branch (typically another list).
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { LayoutChangeEvent, ScrollView, StyleSheet } from 'react-native';
import { Pressable } from '@/shared/ui/primitives/Pressable';
import {
  FlashList,
  type FlashListRef,
  type ListRenderItemInfo,
  type ViewToken,
} from '@shopify/flash-list';
import { withAlpha } from '@/shared/lib/color';

import { ScrollEdgeFade } from './ScrollEdgeFade';
import { Text } from '@/shared/ui/primitives/Text';
import { View } from '@/shared/ui/primitives/View/View';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { log, useMountLog, useRenderLogger } from '@/shared/lib/logger';
import { zIndex } from '@/shared/styles/tokens';
import { ScrollHapticsBoundary } from '@/shared/ui/primitives/Haptics';

const sectionListLog = log.child({ module: 'sectionAnchorList' });

// "Any pixel of the row is visible" — flips the active anchor the moment a new
// section's first row enters the viewport. Module-level so the prop reference is
// stable across renders (RN warns on a changing viewabilityConfig).
const ANCHOR_VIEWABILITY_CONFIG = { itemVisiblePercentThreshold: 1, minimumViewTime: 0 } as const;

export interface AnchorSection<T> {
  id: string;
  /** What renders in the anchor pill. */
  anchor: { label: string; testID?: string };
  data: T[];
}

interface SectionAnchorListProps<T> {
  sections: AnchorSection<T>[];
  /** Lays out one row's items horizontally (e.g. a 6-cell flex row). */
  renderRow: (items: T[], sectionId: string, rowIndex: number) => ReactNode;
  /** Items per row: the *row* is the unit of virtualization, not the cell. */
  rowChunkSize: number;
  keyExtractor: (item: T, sectionId: string) => string;
  /**
   * Content rendered above the anchor bar (HistoryEntryHeader,
   * SheetHeader, etc.). Rendered transparently over the top of the
   * scroll area so rows fade behind it as they scroll past.
   */
  aboveAnchors?: ReactNode;
  /**
   * When non-null, the sections view is replaced wholesale by this node
   * and the anchor bar hides. Used for search-results mode in the emoji
   * picker. Callers that need virtualization in this branch should
   * compose their own `FlashList` here.
   */
  overrideContent?: ReactNode;
  /** Bottom footer spacer — clears a floating bottom bar. */
  contentBottomInset?: number;
  testID?: string;
  /** Color the top fade tapers to. Defaults to theme `background`. */
  topFadeColor?: string;
}

const PROGRAMMATIC_SCROLL_SUPPRESS_MS = 400;
/** Breathing room between the bottom of the chrome (tabs) and the first
 *  visible content row at scroll offset 0. */
const HEADROOM = 12;
/** Portion of the anchor bar used for the gradient taper. */
const FADE_RATIO = 0.5;

function listKeyExtractor<T>(item: FlatRow<T>): string {
  return item.rowKey;
}

type FlatRow<T> = { sectionId: string; items: T[]; rowIndex: number; rowKey: string };

/**
 * Flatten sections into a single virtualizable row stream: each section's
 * `data` split into `rowChunkSize`-sized chunks. `sectionFirstIndex` maps a sectionId to the index of its first row in `flatItems` — used by
 * `scrollToIndex` on anchor-pill taps.
 */
function flattenSections<T>(
  sections: AnchorSection<T>[],
  rowChunkSize: number,
  keyExtractor: (item: T, sectionId: string) => string
): { flatItems: FlatRow<T>[]; sectionFirstIndex: Record<string, number> } {
  const start = Date.now();
  const items: FlatRow<T>[] = [];
  const firstIndex: Record<string, number> = {};
  for (const section of sections) {
    let firstRowForSection: number | undefined;
    const chunkSize = Math.max(1, rowChunkSize);
    for (let i = 0; i < section.data.length; i += chunkSize) {
      const chunk = section.data.slice(i, i + chunkSize);
      const rowIndex = i / chunkSize;
      const firstKey = keyExtractor(chunk[0]!, section.id);
      const rowKey = `${section.id}-row-${rowIndex}-${firstKey}`;
      if (firstRowForSection === undefined) firstRowForSection = items.length;
      items.push({
        sectionId: section.id,
        items: chunk,
        rowIndex,
        rowKey,
      });
    }
    if (firstRowForSection !== undefined) {
      firstIndex[section.id] = firstRowForSection;
    }
  }
  const elapsedMs = Date.now() - start;
  // Recomputed every render this component makes (the compiler may cache it
  // while `sections` / `rowChunkSize` / `keyExtractor` are stable). If this
  // logs hot, it's almost always because the caller is rebuilding `sections`
  // every render.
  sectionListLog.debug('sectionList.flatten', {
    sectionsIn: sections.length,
    flatRowsOut: items.length,
    elapsedMs,
  });
  return { flatItems: items, sectionFirstIndex: firstIndex };
}

export function SectionAnchorList<T>({
  sections,
  renderRow,
  rowChunkSize,
  keyExtractor,
  aboveAnchors,
  overrideContent,
  contentBottomInset = 24,
  testID,
  topFadeColor,
}: SectionAnchorListProps<T>) {
  // Track render count + per-render timing so a stress run shows up as
  // either lots of renders (state churn) or as a slow single render
  // (heavy `flatItems` rebuild). Threshold 50: tabbed pickers should
  // not exceed that during normal use, so a higher count escalates to
  // `warn` automatically.
  useRenderLogger('SectionAnchorList', 50, sectionListLog);

  const [foreground, surfaceTertiary] = useThemeColor(['foreground', 'surface-tertiary'] as const);

  const [activeAnchor, setActiveAnchor] = useState<string | undefined>(sections[0]?.id);
  const listRef = useRef<FlashListRef<FlatRow<T>>>(null);
  const tabScrollRef = useRef<ScrollView | null>(null);
  const tabOffsets = useRef<Record<string, { x: number; width: number }>>({});
  const programmaticScroll = useRef(false);
  // Timestamp when a programmatic scroll began — paired with the
  // suppression-window timeout to log scrollToIndex round-trip duration.
  const programmaticScrollStart = useRef(0);

  // Measure the chrome (aboveAnchors + anchorBar) so the scroll
  // content padding can clear it. The chrome is absolute-positioned
  // over the scroll viewport and carries a `ScrollEdgeFade` backdrop.
  const [aboveAnchorsHeight, setAboveAnchorsHeight] = useState(0);
  const [anchorBarHeight, setAnchorBarHeight] = useState(0);
  // Keep the anchor bar visible during the override path (e.g. emoji
  // search results) so the chrome stays visually continuous as the
  // body content flips. The tabs are not actionable while the override
  // is active — tapping one is a no-op since `scrollToIndex` only
  // operates on the section flatlist — but the visual continuity is
  // worth more than hiding them. Caller can clear the override (close
  // the search) to re-enable tab interaction.

  const showAnchors = sections.length > 1;
  const visibleAnchorBarHeight = showAnchors ? anchorBarHeight : 0;
  const chromeHeight = aboveAnchorsHeight + visibleAnchorBarHeight;

  const handleAboveAnchorsLayout = (e: LayoutChangeEvent) => {
    const h = e.nativeEvent.layout.height;
    setAboveAnchorsHeight((prev) => {
      if (Math.abs(prev - h) <= 1) return prev;
      sectionListLog.debug('sectionList.chrome.aboveAnchors', { from: prev, to: h });
      return h;
    });
  };

  const handleAnchorBarLayout = (e: LayoutChangeEvent) => {
    const h = e.nativeEvent.layout.height;
    setAnchorBarHeight((prev) => {
      if (Math.abs(prev - h) <= 1) return prev;
      sectionListLog.debug('sectionList.chrome.anchorBar', { from: prev, to: h });
      return h;
    });
  };

  // Keep the active anchor valid when the section list itself changes
  // (e.g. a section empties out and disappears from `sections`). If the
  // currently-active section is gone, fall back to the first available.
  const firstSectionId = sections[0]?.id;
  useEffect(() => {
    if (!activeAnchor) {
      if (firstSectionId) setActiveAnchor(firstSectionId);
      return;
    }
    if (!sections.some((s) => s.id === activeAnchor)) {
      setActiveAnchor(firstSectionId);
    }
  }, [sections, activeAnchor, firstSectionId]);

  // When the active anchor changes, scroll the anchor bar horizontally
  // to keep it in view. Matches emoji-picker tab-centering behaviour.
  useEffect(() => {
    if (!activeAnchor) return;
    const tab = tabOffsets.current[activeAnchor];
    if (tab && tabScrollRef.current) {
      const x = Math.max(0, tab.x - 18);
      tabScrollRef.current.scrollTo({ x, animated: true });
    }
  }, [activeAnchor]);

  // KEPT as an explicit useMemo — identity contract, not an optimization.
  // The compiler declines to cache this (the scope would span the hooks
  // above), so without it every viewability flip mid-scroll re-chunks the
  // whole dataset and hands FlashList a new `data` identity.
  // ast-grep-ignore: no-manual-memo-tsx
  const { flatItems, sectionFirstIndex } = useMemo(
    () => flattenSections(sections, rowChunkSize, keyExtractor),
    [sections, rowChunkSize, keyExtractor]
  );

  // One-shot mount log + the inverse for unmount. Captures the size of
  // the dataset, so later events can be read against the picker config. Mount-only refire semantics + the compiler-seam
  // rationale live in useMountLog (an inline exhaustive-deps suppression
  // would make the compiler skip this whole component).
  useMountLog(
    'sectionList.mount',
    {
      sections: sections.length,
      totalDataItems: sections.reduce((acc, s) => acc + s.data.length, 0),
      flatRows: flatItems.length,
      rowChunkSize,
      hasOverride: overrideContent != null,
    },
    'sectionList.unmount',
    sectionListLog
  );

  // Viewport "top" for list-reading purposes is just below the chrome
  // + headroom — same offset value drives the FlashList's scroll
  // content paddingTop AND the `viewOffset` on `scrollToIndex`.
  const viewportTopOffset = chromeHeight + HEADROOM;

  const activeAnchorRef = useRef(activeAnchor);
  useEffect(() => {
    activeAnchorRef.current = activeAnchor;
  }, [activeAnchor]);

  // Active-anchor: pick the topmost visible row's sectionId. FlashList
  // sorts `viewableItems` by index, so [0] is the topmost in-view row.
  // Suppressed during programmatic scrolls so the animation doesn't
  // trip self-reinforcing setActiveAnchor() updates.
  //
  // Ref-pattern for `activeAnchor` so the callback reads only stable refs:
  // reading the state directly would give the handler a fresh identity on
  // every anchor flip → FlashList sees a new `onViewableItemsChanged` prop →
  // re-runs viewability tracking. Empirically that added ~1 FlashList
  // re-render per flip and amplified scroll-time JS thread blocks.
  const handleViewableItemsChanged = ({
    viewableItems,
  }: {
    viewableItems: ViewToken<FlatRow<T>>[];
  }) => {
    if (programmaticScroll.current) return;
    if (viewableItems.length === 0) return;
    const top = viewableItems[0]!;
    const row = top.item;
    const sectionId = row?.sectionId;
    if (sectionId && sectionId !== activeAnchorRef.current) {
      sectionListLog.debug('sectionList.viewable.flip', {
        from: activeAnchorRef.current,
        to: sectionId,
        viewableCount: viewableItems.length,
        topIndex: top.index,
      });
      setActiveAnchor(sectionId);
    }
  };

  const handleAnchorPress = (id: string) => {
    setActiveAnchor(id);
    const idx = sectionFirstIndex[id];
    if (idx == null) {
      sectionListLog.warn('sectionList.scrollTo.miss', { sectionId: id });
      return;
    }
    programmaticScroll.current = true;
    programmaticScrollStart.current = Date.now();
    sectionListLog.info('sectionList.scrollTo', {
      sectionId: id,
      index: idx,
      viewOffset: viewportTopOffset,
    });
    // viewOffset shifts the destination so the target row settles
    // BELOW the chrome (at y = viewportTopOffset from the viewport
    // top edge), instead of behind it.
    void listRef.current?.scrollToIndex({
      index: idx,
      animated: true,
      viewOffset: viewportTopOffset,
    });
    setTimeout(() => {
      programmaticScroll.current = false;
      sectionListLog.debug('sectionList.scrollTo.complete', {
        sectionId: id,
        durationMs: Date.now() - programmaticScrollStart.current,
      });
    }, PROGRAMMATIC_SCROLL_SUPPRESS_MS);
  };

  // Counter incremented every time FlashList invokes `renderListItem`
  // — i.e. every time a row enters the recycling pool with new data.
  // Logged in a throttled effect below so we can see "recycler invokes
  // per second" without flooding the log on each call.
  const recycleCount = useRef(0);
  const lastRecycleLog = useRef(0);

  const renderListItem = ({ item }: ListRenderItemInfo<FlatRow<T>>) => {
    recycleCount.current += 1;
    const now = Date.now();
    // Throttle to one log per second so a burst of recycling shows
    // up as a single rate-summary entry instead of N entries.
    if (now - lastRecycleLog.current >= 1000) {
      const rate = recycleCount.current;
      recycleCount.current = 0;
      lastRecycleLog.current = now;
      if (rate > 0) {
        sectionListLog.debug('sectionList.recycle.rate', { invokesLastSec: rate });
      }
    }
    return <>{renderRow(item.items, item.sectionId, item.rowIndex)}</>;
  };

  return (
    <View className="flex-1" testID={testID}>
      {/* Body — virtualized FlashList for sections, or wholesale
          `overrideContent` (e.g. search-results mode). Chrome is
          absolute-positioned over the top edge regardless. */}
      {overrideContent != null ? (
        // The override path needs the same paddingTop the FlashList
        // would have applied, so caller-rendered content also clears
        // the chrome.
        <View style={{ flex: 1, paddingTop: viewportTopOffset }}>{overrideContent}</View>
      ) : (
        <ScrollHapticsBoundary>
          <FlashList
            ref={listRef}
            data={flatItems}
            renderItem={renderListItem}
            keyExtractor={listKeyExtractor}
            extraData={{ contentBottomInset }}
            ListFooterComponent={<View style={{ height: contentBottomInset }} />}
            // Tuned down from 250 → 150 after a stress test showed that
            // continuous fast scroll across many sections caused 6s+ JS
            // thread blocks: the bigger the over-render buffer, the more
            // rows the list synchronously reconciles per scroll frame.
            // 150px = ~4 rows ahead of the viewport at 40px row height —
            // enough to avoid blank flashes at typical scroll velocities,
            // small enough that fast flicks don't pre-render a long tail.
            drawDistance={150}
            contentContainerStyle={{ paddingTop: viewportTopOffset }}
            onViewableItemsChanged={handleViewableItemsChanged}
            viewabilityConfig={ANCHOR_VIEWABILITY_CONFIG}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          />
        </ScrollHapticsBoundary>
      )}

      {/* Top chrome — absolute over the body. ScrollEdgeFade is the
          backdrop (frosted-glass blur with eased mask + color gradient
          so the bottom edge tapers into the scroll). aboveAnchors +
          tab bar render on top. */}
      <View pointerEvents="box-none" style={styles.chromeAbsolute}>
        <ScrollEdgeFade
          edge="top"
          height={chromeHeight > 0 ? chromeHeight : 1}
          fadeSize={
            visibleAnchorBarHeight > 0
              ? Math.max(1, Math.round(visibleAnchorBarHeight * FADE_RATIO))
              : chromeHeight
          }
          color={topFadeColor}
          zIndex={0}
        />
        <View pointerEvents="box-none" style={{ zIndex: zIndex.raised }}>
          {aboveAnchors != null && <View onLayout={handleAboveAnchorsLayout}>{aboveAnchors}</View>}
          {showAnchors && (
            <View onLayout={handleAnchorBarLayout} style={styles.anchorBarOuter}>
              <ScrollHapticsBoundary>
                <ScrollView
                  ref={tabScrollRef}
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  style={styles.anchorBarWrapper}
                  contentContainerStyle={styles.anchorBarContent}>
                  {sections.map((s) => {
                    const isSelected = activeAnchor === s.id;
                    return (
                      <Pressable
                        key={s.id}
                        testID={s.anchor.testID ?? `section-anchor-${s.id}`}
                        accessibilityRole="tab"
                        accessibilityLabel={s.anchor.label}
                        accessibilityState={{ selected: isSelected }}
                        onPress={() => handleAnchorPress(s.id)}
                        onLayout={(e) => {
                          tabOffsets.current[s.id] = {
                            x: e.nativeEvent.layout.x,
                            width: e.nativeEvent.layout.width,
                          };
                        }}
                        activeOpacity={0.7}
                        style={[
                          styles.anchorPill,
                          { backgroundColor: isSelected ? surfaceTertiary : 'transparent' },
                        ]}>
                        <Text
                          size={12}
                          bold
                          style={{ color: isSelected ? foreground : withAlpha(foreground, 0.7) }}>
                          {s.anchor.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              </ScrollHapticsBoundary>
            </View>
          )}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  chromeAbsolute: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: zIndex.sticky,
  },
  anchorBarOuter: {
    paddingTop: 12,
  },
  anchorBarWrapper: {
    marginHorizontal: -18,
    flexGrow: 0,
  },
  anchorBarContent: {
    gap: 4,
    paddingHorizontal: 18,
  },
  anchorPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 1000,
  },
});
