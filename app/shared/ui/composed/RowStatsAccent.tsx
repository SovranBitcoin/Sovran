/**
 * @fileoverview `RowStatsAccent` — icon + value pills for the `accent` slot of
 * `ListRow`.
 *
 * Collapses the bespoke stats layout previously inlined in each row
 * component into one primitive so rows with reputation data read the same
 * across the app — same spacing, same bullet separator, same
 * icon-next-to-number visual rhythm.
 *
 * Shape:  [<icon> value] • [<icon> value] • [<check> handle…]  [optional note]
 *
 * The optional NIP-05 pill at the end takes remaining width and truncates
 * with ellipsis — short stat icons read first, the handle fits whatever
 * space is left.
 *
 * Returns `null` when there's nothing to render, so callers can pass it
 * unconditionally and let `ListRow` omit the third line automatically.
 *
 * Consumers own the color palette: follower counts are blue, scores are
 * warning-tinted, etc. The `STAT_ICONS` constant below names the canonical
 * iconify glyphs so every caller picks the same icon for the same semantic.
 */

import React from 'react';
import type { Nip05State } from '@/shared/hooks/useNip05Verification';
import { Nip05Identity, Nip05Status } from '@/shared/ui/composed/Nip05Identity';
import { useWindowDimensions, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { withAlpha } from '@/shared/lib/color';

import Icon from 'assets/icons';
import { Text } from '@/shared/ui/primitives/Text';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import { useCountRollIn } from '@/shared/ui/composed/AnimatedCountValue';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { staticColor } from '@/shared/lib/themeEngine';

/** Canonical iconify glyphs for row-accent stats. Use these names so a star
 *  is a star everywhere, an account-group is followers everywhere, etc. */
export const STAT_ICONS = {
  /** Reputation / KYM score. Tint: theme `warning`. */
  score: 'ic:round-star',
  /** Follower count (people following this pubkey). Tint:
   *  `STAT_COLOR_SOCIAL` (theme blue-300) across the app. */
  followers: 'mdi:account-group',
  /** Contact-reputation badge (distinct from score). Tint:
   *  `STAT_COLOR_SOCIAL`. */
  reputation: 'mdi:shield-check',
  /** Audit / activity signal. Tint: theme `success` or `STAT_COLOR_ERROR` on error. */
  audit: 'lucide:activity',
  /** Works-offline indicator. Tint: theme `success`. */
  offline: 'mdi:airplane',
  /** NIP-05 domain-to-key verification badge. */
  nip05: 'mdi:check-decagram',
} as const;

/** Shared tint for social / identity stats — the design-system blue ramp's
 *  anchor (Apple-blue hue at green-matched saturation). */
export const STAT_COLOR_SOCIAL = staticColor['blue-300'];

/** Shared tint for audit/error states — the design-system red ramp's anchor. */
export const STAT_COLOR_ERROR = staticColor['red-300'];

export interface RowStat {
  /** iconify name. Prefer a value from `STAT_ICONS` to stay on-palette. */
  icon: string;
  /** Short display string, e.g. "1.2k", "45", "85%". */
  value: string;
  /** Muted parenthetical suffix for paired values — e.g. `★ 4.5 (23)` where
   *  `23` is a review count behind the 4.5 score. Renders in the same tint
   *  at 70% opacity, tight against `value`. */
  meta?: string;
  /** Tint applied to both icon and value text. */
  color: string;
  /** Optional a11y description for the icon/value pair. */
  accessibilityLabel?: string;
}

interface RowStatsAccentProps {
  stats: RowStat[];
  /** Animate each stat value with the feed roll-in when it changes (cached→fresh).
   *  Off by default so non-mint rows stay byte-identical. The caller MUST key
   *  this element by a stable identity (e.g. mintUrl) so a recycled list cell
   *  remounts the pills instead of rolling a neighbour's value. */
  animate?: boolean;
  /** Trailing note appended below the stats (e.g. a disabled reason). */
  note?: string;
  /** Domain assertion is verified against this exact key before showing a check. */
  nip05?: { handle: string; pubkey: string; state?: Nip05State };
}

function AnimatedStatValue({ value, children }: React.PropsWithChildren<{ value: string }>) {
  const style = useCountRollIn(value);
  return <Animated.View style={style}>{children}</Animated.View>;
}

function RowStatPill({
  stat,
  animate,
  singleLine,
}: {
  stat: RowStat;
  animate?: boolean;
  singleLine?: boolean;
}) {
  const inner = (
    <Text
      size={12}
      bold
      color={stat.color}
      numberOfLines={singleLine ? 1 : undefined}
      className={singleLine ? 'shrink' : undefined}>
      {stat.value}
      {stat.meta ? (
        <Text size={12} color={withAlpha(stat.color, 0.7)}>
          {' ('}
          {stat.meta}
          {')'}
        </Text>
      ) : null}
    </Text>
  );
  return (
    <HStack align="center" style={{ gap: 3 }} accessibilityLabel={stat.accessibilityLabel}>
      <Icon name={stat.icon} size={12} color={stat.color} />
      {animate ? (
        <AnimatedStatValue value={`${stat.value}|${stat.meta ?? ''}`}>{inner}</AnimatedStatValue>
      ) : (
        inner
      )}
    </HStack>
  );
}

/** Stable columns for progressively enriched people, with a full domain line at large text sizes. */
export function PersonSearchStats({
  stats,
  nip05,
  loading,
  seed,
}: Pick<RowStatsAccentProps, 'stats' | 'nip05'> & { loading: boolean; seed?: string }) {
  const { fontScale } = useWindowDimensions();
  const stacked = fontScale >= 1.35;
  const domain = nip05?.state ? (
    <Nip05Status address={nip05.handle} state={nip05.state} />
  ) : nip05 ? (
    <Nip05Identity address={nip05.handle} pubkey={nip05.pubkey} />
  ) : null;
  const statsLine =
    stats.length || (domain && !stacked) ? (
      <HStack className="mt-0.5 gap-1">
        {!stacked && <View className="min-w-0 flex-1">{domain}</View>}
        {[STAT_ICONS.reputation, STAT_ICONS.followers].map((icon) => {
          const stat = stats.find((item) => item.icon === icon);
          return (
            <View key={icon} className={stacked ? 'min-w-0 flex-1' : 'w-1/5 min-w-0'}>
              {stat && <RowStatPill stat={stat} singleLine />}
            </View>
          );
        })}
      </HStack>
    ) : loading ? (
      <RowStatsAccentSkeleton seed={seed} />
    ) : (
      <RowStatsAccentSpacer />
    );

  return stacked ? (
    <View>
      {domain ? <View className="mt-0.5">{domain}</View> : <RowStatsAccentSpacer />}
      {statsLine}
    </View>
  ) : (
    statsLine
  );
}

export function RowStatsAccent({ stats, note, nip05, animate }: RowStatsAccentProps) {
  const [foreground] = useThemeColor(['foreground'] as const);

  const hasNip05 = !!nip05?.handle;
  if (stats.length === 0 && !note && !hasNip05) return null;

  const resolvedNoteColor = withAlpha(foreground, 0.6);

  return (
    <>
      {(stats.length > 0 || hasNip05) && (
        <HStack align="center" style={{ gap: 4, marginTop: 2 }}>
          {stats.map((stat, i) => (
            <React.Fragment key={`${stat.icon}-${i}`}>
              {i > 0 && (
                <Text size={9} color={withAlpha(foreground, 0.15)}>
                  {'•'}
                </Text>
              )}
              <RowStatPill stat={stat} animate={animate} />
            </React.Fragment>
          ))}
          {hasNip05 ? (
            <>
              {stats.length > 0 && (
                <Text size={9} color={withAlpha(foreground, 0.15)}>
                  {'•'}
                </Text>
              )}
              <Nip05Identity address={nip05!.handle} pubkey={nip05!.pubkey} />
            </>
          ) : null}
        </HStack>
      )}
      {note ? (
        <Text size={12} color={resolvedNoteColor}>
          {note}
        </Text>
      ) : null}
    </>
  );
}

/**
 * Loading placeholder for the accent line. Rendered by `ContactRow` while a
 * stats-bearing row (e.g. a mint result) is loading, so the accent's height is
 * reserved and the row doesn't grow when the real `RowStatsAccent` pills arrive.
 *
 * Co-located with `RowStatsAccent` so the geometry can't drift: it mirrors the
 * real pill's structure exactly — the same outer `HStack` (`gap: 4, marginTop:
 * 2`) and per-pill `HStack` (`gap: 3`) of a 12px icon box + a `Text` at the
 * same `size`/`bold`. The `Text loading` bar self-sizes to the real 12px line
 * box, so the accent line is the same height whether loading or loaded (a fixed
 * pixel bar previously under-shot the text line height by a couple of pixels).
 */
export function RowStatsAccentSkeleton({ seed }: { seed?: string }) {
  const foreground = useThemeColor('foreground');
  // Plain disc filled with the same low-opacity foreground tint that `Text`,
  // `Avatar`, and `MintIcon` loading placeholders use — NOT the darker
  // `bg-skeleton` token (nor its own `animate-pulse`, which those siblings lack)
  // — so every skeleton element in a row reads as one consistent shade and the
  // shared crossfade wave is the only motion.
  const dotColor = withAlpha(foreground, 0.07);
  return (
    <HStack align="center" style={{ gap: 4, marginTop: 2 }}>
      {[`accent:${seed ?? 'x'}`, `accent2:${seed ?? 'x'}`].map((key, i) => (
        <HStack key={key} align="center" style={{ gap: 3 }}>
          <View style={{ width: 12, height: 12, borderRadius: 6, backgroundColor: dotColor }} />
          <Text size={12} bold loading placeholder={i === 0 ? '4.5' : '98%'} />
        </HStack>
      ))}
    </HStack>
  );
}

/**
 * An empty accent line: the height of `RowStatsAccent`'s stats row and nothing
 * to see. For a row in a list that reserves the accent line (see
 * `ContactRow`'s `reserveAccentLine`) when the person turned out to have
 * neither stats nor a NIP-05: the row keeps the height it had while that was
 * still unknown, instead of shrinking under the reader's thumb.
 *
 * Co-located with `RowStatsAccent` for the same reason as the skeleton: the
 * same row (2px top margin) around a `Text` at the same `size`/`bold`, so the
 * line box matches at every font scale. A fixed pixel height would not.
 */
export function RowStatsAccentSpacer() {
  return (
    <View
      className="mt-0.5 flex-row items-center opacity-0"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      testID="row-stats-accent-spacer">
      <Text size={12} bold>
        {' '}
      </Text>
    </View>
  );
}
