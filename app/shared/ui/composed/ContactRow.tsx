/**
 * @fileoverview `ContactRow` — the unified identity row.
 *
 * One row for every contact-shaped thing in the app (nostr profiles, mints,
 * bluetooth peers, geohash channels) rendered through
 * `ListRow`. Accepts the native shapes coming out of our stores and APIs so
 * callers don't adapt anything: use the `*Identity` factories below and the
 * component derives avatar, title, subtitle, stats pills, and the NIP-05 badge.
 *
 * Shape:  [avatar/iconCircle] [title / subtitle / stats • NIP-05] [trailing]
 *
 * Multi-identity arrays handle composites — a mint that is also a nostr
 * profile (NUT-06 contact): pass `[mintIdentity(item), nostrIdentity(pubkey, profile)]`
 * and the row renders the mint's avatar/title/balance with the nostr identity
 * supplying reputation/followers pills + the NIP-05 pill at the end of the
 * accent line.
 */

import { avatarStateFor } from '@/shared/lib/imageLoadState';
import { ReactNode } from 'react';
import { withAlpha } from '@/shared/lib/color';
import type { MintListItem } from 'wallet';
import { accountUnitLabel } from 'wallet';

import Icon from 'assets/icons';
import { SelectableCheck } from '@/shared/ui/primitives/SelectableCheck';
import { Text } from '@/shared/ui/primitives/Text';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import { View } from '@/shared/ui/primitives/View/View';
import { ListRow, type ListRowAvatar, type ListRowIconCircle } from '@/shared/ui/composed/ListRow';
import { TOGGLE_ROW_HAPTICS } from '@/shared/ui/primitives/Haptics';
import { AmountFormatter } from '@/shared/ui/composed/AmountFormatter';
import { MintIcon } from '@/shared/ui/composed/MintIcon';
import {
  RowStatsAccent,
  PersonSearchStats,
  RowStatsAccentSkeleton,
  RowStatsAccentSpacer,
  STAT_ICONS,
  STAT_COLOR_SOCIAL,
  STAT_COLOR_ERROR,
  type RowStat,
} from '@/shared/ui/composed/RowStatsAccent';
import { useNip05Verification, type Nip05State } from '@/shared/hooks/useNip05Verification';
import { nip05Presentation } from '@/shared/ui/composed/Nip05Identity';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { formatCompact, formatRate } from '@/shared/lib/number';
import { resolveIdentityName } from '@/shared/lib/identity';
import { formatRelative } from '@/shared/lib/date';
import { BLUETOOTH_ACCENT, CONNECTED_ACCENT } from '@/shared/lib/brandColors';
import { PresenceDot } from '@/shared/ui/primitives/PresenceDot';
import { useCachedProfileStats } from '@/shared/lib/nostr/useEntityCache';

// ---------------------------------------------------------------------------
// Identity types
// ---------------------------------------------------------------------------

interface NostrProfileLike {
  name?: string;
  display_name?: string;
  displayName?: string;
  picture?: string;
  image?: string;
  nip05?: string;
  nip05Valid?: boolean;
  about?: string;
  lud16?: string;
  /** Vertex reputation (0-100). Present on Nagg profile-search profiles; sparse elsewhere. */
  score?: number | null;
  followers?: number | null;
  follows?: number | null;
}

interface NostrIdentity {
  kind: 'nostr';
  pubkey: string;
  profile?: NostrProfileLike;
  score?: number;
  followerCount?: number;
  followingCount?: number;
  isLoadingProfile?: boolean;
}

/** Stats that a mint may carry — present on `MintListItem` and on lighter
 *  mint shapes (NUT-06 info, search results). Gated per-field so a mint
 *  known only by URL + name still works. */
interface MintStatFields {
  balance?: number;
  unit?: string;
  status?: 'available' | 'disabled';
  kymScore?: number;
  /** Count of reviews behind `kymScore`. Rendered as `(23)` next to the star. */
  reviewCount?: number;
  auditScore?: number;
  auditState?: string;
  /** Total auditor-observed mint+melt operations. Rendered as `(123)` next
   *  to the audit %. */
  auditTotalOps?: number;
  worksOffline?: boolean;
  contactFollowers?: number;
  contactReputation?: number;
  /** Units the mint can actually issue (keyset-backed). Badge renders only
   *  when the mint issues more than sat — an all-sat list stays clean. */
  supportedUnits?: string[];
  /**
   * Is the mint answering `/v1/info` right now — the dot on its icon. Feedback while scrolling, never a gate: `status` above
   * is what decides whether the row can be picked, and an offline mint stays
   * pickable (a token sent to it is redeemed when it returns). `unknown` and
   * absent both draw nothing.
   */
  presence?: 'online' | 'offline' | 'unknown';
}

interface MintIdentity {
  kind: 'mint';
  mintUrl: string;
  displayName: string;
  iconUrl?: string;
  stats?: MintStatFields;
}

interface BleIdentity {
  kind: 'ble';
  peerID: string;
  nickname?: string;
  /** Omit these fields when the caller supplies its own `subtitle` / `trailing`. */
  /** Cached announce-time reachability (true if announce arrived directly or
   *  we had a direct link at announce time). Use `hasDirectLink` for truthful
   *  real-time reachability — `isConnected` can stay true after the BLE link
   *  silently dies. */
  isConnected?: boolean;
  /** Real-time peripheral/central link check. When false but `isConnected`
   *  is true, the peer is mesh-reachable only — DMs will mesh-flood with a
   *  15s spool fallback and may not arrive. */
  hasDirectLink?: boolean;
  lastSeen?: number;
  /** Preferred identicon/word-pair seed (e.g. the peer's announced noise
   *  key — stable across nickname changes); falls back to `peerID`. */
  identitySeed?: string;
}

interface GeohashIdentity {
  kind: 'geohash';
  geohash: string;
  label?: string;
  displayName?: string;
  /** Only `'ble'` triggers the "Nearby via Bluetooth mesh" subtitle; everything
   *  else is a geohash chat channel. */
  transport: 'ble' | 'nostr' | 'geohash';
  icon?: string;
}

type Identity = NostrIdentity | MintIdentity | BleIdentity | GeohashIdentity;

type StatKey = 'units' | 'score' | 'audit' | 'reputation' | 'followers' | 'offline';

// ---------------------------------------------------------------------------
// Factories — keep call sites from re-typing `kind:` + field plumbing.
// ---------------------------------------------------------------------------

export function nostrIdentity(
  pubkey: string,
  profile?: NostrProfileLike,
  opts?: { isLoadingProfile?: boolean }
): NostrIdentity {
  const score = typeof profile?.score === 'number' ? profile.score : undefined;
  const followerCount = typeof profile?.followers === 'number' ? profile.followers : undefined;
  const followingCount = typeof profile?.follows === 'number' ? profile.follows : undefined;

  return {
    kind: 'nostr',
    pubkey,
    profile,
    score,
    followerCount,
    followingCount,
    isLoadingProfile: opts?.isLoadingProfile,
  };
}

/** Overload: accept either a full `MintListItem` or a minimal shape. */
export function mintIdentity(
  item: MintListItem & { presence?: MintStatFields['presence'] }
): MintIdentity;
export function mintIdentity(input: {
  mintUrl: string;
  displayName: string;
  iconUrl?: string;
  stats?: MintStatFields;
}): MintIdentity;
export function mintIdentity(
  input:
    | (MintListItem & { presence?: MintStatFields['presence'] })
    | { mintUrl: string; displayName: string; iconUrl?: string; stats?: MintStatFields }
): MintIdentity {
  if ('balance' in input) {
    const {
      mintUrl,
      displayName,
      iconUrl,
      balance,
      unit,
      status,
      kymScore,
      reviewCount,
      auditScore,
      auditState,
      auditTotalOps,
      worksOffline,
      contactFollowers,
      contactReputation,
      supportedUnits,
      presence,
    } = input;
    return {
      kind: 'mint',
      mintUrl,
      displayName,
      iconUrl,
      stats: {
        balance,
        unit,
        status,
        kymScore,
        reviewCount,
        auditScore,
        auditState,
        auditTotalOps,
        worksOffline,
        contactFollowers,
        contactReputation,
        supportedUnits,
        presence,
      },
    };
  }
  return { kind: 'mint', ...input };
}

export function bleIdentity(peer: {
  peerID: string;
  nickname?: string;
  isConnected?: boolean;
  hasDirectLink?: boolean;
  lastSeen?: number;
  /** Preferred identicon/word-pair seed (e.g. the announced noise key). */
  identitySeed?: string;
}): BleIdentity {
  return { kind: 'ble', ...peer };
}

export function geohashIdentity(
  geohash: string,
  opts?: {
    label?: string;
    displayName?: string;
    transport?: 'ble' | 'nostr' | 'geohash';
    icon?: string;
  }
): GeohashIdentity {
  return {
    kind: 'geohash',
    geohash,
    label: opts?.label,
    displayName: opts?.displayName,
    transport: opts?.transport ?? 'geohash',
    icon: opts?.icon,
  };
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

interface ContactRowProps {
  /** One identity, or an array for composites (e.g. mint + nostr). */
  identity: Identity | Identity[];

  /** Rendered inline at the end of the title row, right-aligned next to the
   *  name (e.g. the follow badge). */
  titleTrailing?: ReactNode;
  /** `null` suppresses the subtitle entirely (pairs with `hideMetadata` for
   *  replies-mode: show the last message, hide the stat pills). */
  subtitle?: string | ReactNode | null;
  hideMetadata?: boolean;
  /**
   * For search results whose rows show a NIP-05 or stats line. Each
   * row then keeps that line's height from its first frame: a fixed-size
   * skeleton while the profile is still loading, the pills when they exist,
   * an empty line of the same height when the person has neither. Without it
   * a row grows when its NIP-05 or stats arrive, and pushes every row under it
   * down. Default `false`: rows elsewhere are unchanged.
   */
  reserveAccentLine?: boolean;
  /** When the parent knows the verdict, the whole row can announce it on focus. */
  nip05State?: Nip05State;

  /** Declarative stat picker. Omit to use the kind's default. Order preserved,
   *  stats with no data drop out silently. */
  stats?: readonly StatKey[];

  selectable?: boolean;
  selected?: boolean;
  onToggle?: () => void;

  /** Forwarded to ListRow. `'below'` moves the stats row beneath the
   *  main HStack, indented past the avatar — used by the Select Mint row. */
  accentPosition?: 'inline' | 'below';

  /** Full trailing override; beats every variant / kind default. */
  trailing?: ReactNode;
  /** Set when a `trailing` override is its own tappable control on a row
   *  that also has `onPress` — forwarded to ListRow so the row's ripple
   *  overlay doesn't swallow the button's taps. */
  trailingInteractive?: boolean;
  trailingVariant?: 'chevron' | 'none';

  onPress?: () => void;
  loading?: boolean;
  /** Animate the stat-accent values (cached→fresh roll-in). Mint rows only;
   *  the accent is keyed by mintUrl so a recycled cell never rolls a neighbour's
   *  value. Default off keeps every other row byte-identical. */
  animate?: boolean;
  disabled?: boolean;
  disabledReason?: string;

  testID?: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const AVATAR_SIZE = 44;

/**
 * Deterministic skeleton-width sets. Each entry is an invisible string
 * passed to `<Text loading placeholder>` to size the loading bar — its
 * actual characters never render, only the width matters. Real names and
 * NIP-05 handles vary in length, so picking from a few realistic widths
 * per row makes a list of skeletons feel like a real list rather than a
 * row of identical bars.
 */
const TITLE_PLACEHOLDER_WIDTHS = [
  'NameNm', // ~6 chars
  'Username', // ~8 chars
  'Casual Name', // ~11 chars
  'A longer display name', // ~21 chars
  'Twelve chars', // ~12 chars
  'Short ID', // ~8 chars
  'A medium length nm', // ~18 chars
] as const;

const SUBTITLE_PLACEHOLDER_WIDTHS = [
  'name@relay.example',
  'short note',
  'medium length subtitle text',
  'twentyfour char subtitle',
  'a longer last-message preview line',
  'short@nip05',
  'a NIP-05-ish handle@relay.example.com',
] as const;

/** Cheap, stable, non-cryptographic hash for picking deterministic skeleton
 *  widths from a seed (pubkey, mintUrl, etc.). Same seed → same widths
 *  across re-renders, so the skeletons don't flicker between sizes. */
function hashString(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i++) {
    h = (h * 31 + seed.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

function pickPlaceholder(seed: string | undefined, options: readonly string[]): string {
  if (!seed || options.length === 0) return options[0] ?? '';
  return options[hashString(seed) % options.length];
}

const DEFAULT_STATS_BY_KIND: Record<Identity['kind'], readonly StatKey[]> = {
  // `following` is intentionally absent: the count lands in a narrow accent
  // row where a second "people" number alongside followers doesn't earn its
  // space. UserProfileScreen still shows it on the full profile header.
  nostr: ['reputation', 'followers'],
  mint: ['units', 'score', 'audit', 'reputation', 'followers', 'offline'],
  ble: [],
  geohash: [],
};

// ---------------------------------------------------------------------------
// Derivation helpers
// ---------------------------------------------------------------------------

function find<K extends Identity['kind']>(
  ids: Identity[],
  kind: K
): Extract<Identity, { kind: K }> | undefined {
  return ids.find((i): i is Extract<Identity, { kind: K }> => i.kind === kind);
}

function resolvePicture(ids: Identity[]): string | undefined {
  return (
    find(ids, 'mint')?.iconUrl ??
    find(ids, 'nostr')?.profile?.picture ??
    find(ids, 'nostr')?.profile?.image
  );
}

function resolveAvatarSeed(ids: Identity[]): string | undefined {
  const mint = find(ids, 'mint');
  if (mint) return mint.mintUrl;
  const nostr = find(ids, 'nostr');
  if (nostr) return nostr.pubkey;
  const ble = find(ids, 'ble');
  if (ble) return ble.identitySeed ?? ble.peerID;
  const geohash = find(ids, 'geohash');
  if (geohash) return geohash.geohash;
  return undefined;
}

function resolveName(ids: Identity[]): string | undefined {
  const mint = find(ids, 'mint');
  const nostr = find(ids, 'nostr');
  const ble = find(ids, 'ble');
  const geohash = find(ids, 'geohash');

  const resolved = resolveIdentityName({
    mintName: mint?.displayName,
    nostrProfile: nostr?.profile,
    bleNickname: ble?.nickname,
    overrideName: geohash?.label ?? geohash?.displayName,
    pubkey: nostr?.pubkey ?? ble?.peerID,
  });

  // The helper always returns a string. When the row is a pure-geohash
  // row with no pubkey or label, return undefined so resolveTitleFallback
  // can produce the `#geohash` form.
  if (resolved === 'Unknown') return undefined;
  return resolved;
}

/** The full identifier shown when a row has no name. Never sliced: the title
 *  shortens it on screen with a middle ellipsis, so both ends stay readable. */
function resolveTitleFallback(ids: Identity[]): string | undefined {
  const nostr = find(ids, 'nostr');
  if (nostr?.pubkey) return nostr.pubkey;
  const ble = find(ids, 'ble');
  if (ble?.peerID) return ble.peerID;
  const geohash = find(ids, 'geohash');
  if (geohash?.geohash) return `#${geohash.geohash}`;
  return undefined;
}

/** BLE reachability caption. Three states the user actually cares about for
 *  DM reachability:
 *   - direct link → DM goes straight over BLE
 *   - mesh-only  → reachable but DMs may stall / drop in spool window
 *   - offline    → last-seen timestamp
 *  Returns undefined when the caller supplies no reachability. */
function resolveBleReachability(ble: BleIdentity): string | undefined {
  if (ble.isConnected === undefined) return undefined;
  if (!ble.isConnected) {
    return `seen ${typeof ble.lastSeen === 'number' ? formatRelative(ble.lastSeen, 'verbose') : 'recently'}`;
  }
  return ble.hasDirectLink ? 'connected' : 'mesh-only';
}

/** Default subtitle per kind. Nostr identities leave it empty — their
 *  second line is the NIP-05 pill on the accent row. Mint identities
 *  render balance via AmountFormatter in the component body, and BLE peers
 *  their id plus reachability in the component body. */
function resolveSubtitle(ids: Identity[]): string | undefined {
  const geohash = find(ids, 'geohash');
  if (geohash) {
    if (geohash.transport === 'ble') return 'Nearby via Bluetooth mesh';
    return geohash.displayName
      ? `~${geohash.displayName} · #${geohash.geohash}`
      : `#${geohash.geohash}`;
  }
  return undefined;
}

/** What a value that nobody has counted shows instead of a number. Never `0`:
 *  "nobody followed them" and "nobody looked" are different facts. */
const UNMEASURED = '—';

/** Detailed mint and contact rows pair these figures. Progressive search results
 * render each measured value as it arrives in its own column. */
function operatorStats(
  nostr: NostrIdentity | undefined,
  mintStats: MintStatFields | undefined,
  cached: CachedOperatorStats | undefined
): { known: boolean; reputation: number | undefined; followers: number | undefined } {
  const raw = (value: number | undefined) =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  // The row's own figures first, then the mint's cached operator figures, then
  // the single owner — where a search, a discovery row or an earlier profile
  // open may have left the number this row never got.
  const reputation = raw(nostr?.score) ?? raw(mintStats?.contactReputation) ?? raw(cached?.score);
  const followers =
    raw(nostr?.followerCount) ?? raw(mintStats?.contactFollowers) ?? raw(cached?.followersCount);
  return {
    known: reputation !== undefined || followers !== undefined,
    reputation,
    followers,
  };
}

/** Compose the accent pill list. Missing values drop out; in a mint+nostr
 *  composite, nostr fields take precedence over mint fallbacks (contactReputation,
 *  contactFollowers) for reputation / followers. */
/** The slice of the cached profile header the row's operator pills read. */
type CachedOperatorStats = { score?: number; followersCount?: number };

function buildStats(
  ids: Identity[],
  keys: readonly StatKey[],
  tints: { warning: string; success: string },
  cachedOperator: CachedOperatorStats | undefined,
  measuredOnly: boolean
): RowStat[] {
  const mintStats = find(ids, 'mint')?.stats;
  const nostr = find(ids, 'nostr');
  const operator = operatorStats(nostr, mintStats, cachedOperator);

  const out: RowStat[] = [];

  for (const key of keys) {
    switch (key) {
      case 'units': {
        // Only multi-currency mints get the badge — "BTC" on every row of an
        // all-sat list is noise. Keyset-backed, so an advertised-but-keyless
        // unit (chorus usd) never shows here.
        const units = mintStats?.supportedUnits;
        if (units && units.length > 1) {
          const label = units.map((unit) => accountUnitLabel(unit)).join('·');
          out.push({
            icon: 'ph:coins',
            value: label,
            color: STAT_COLOR_SOCIAL,
            accessibilityLabel: `Issues ${label}`,
          });
        }
        break;
      }
      case 'score':
        if (typeof mintStats?.kymScore === 'number') {
          const v = mintStats.kymScore;
          const count = mintStats.reviewCount;
          out.push({
            icon: STAT_ICONS.score,
            value: v % 1 === 0 ? String(v) : v.toFixed(1),
            meta: typeof count === 'number' && count > 0 ? formatCompact(count) : undefined,
            color: tints.warning,
            accessibilityLabel:
              typeof count === 'number'
                ? `Rating ${v} out of 5 from ${count} reviews`
                : `Rating ${v} out of 5`,
          });
        }
        break;
      case 'audit':
        if (typeof mintStats?.auditScore === 'number') {
          const pct = formatRate(mintStats.auditScore / 5);
          const total = mintStats.auditTotalOps;
          out.push({
            icon: STAT_ICONS.audit,
            value: pct,
            // Mirrors the score case: show the operation count in brackets so
            // the user knows whether the % comes from 12 ops or 12,000.
            meta: typeof total === 'number' && total > 0 ? formatCompact(total) : undefined,
            color: mintStats.auditState === 'ERROR' ? STAT_COLOR_ERROR : tints.success,
            accessibilityLabel:
              typeof total === 'number'
                ? `Audit success ${pct} across ${total} operations`
                : `Audit success ${pct}`,
          });
        }
        break;
      case 'reputation': {
        const r = operator.reputation;
        if (!operator.known || (measuredOnly && r === undefined)) break;
        out.push(
          r === undefined
            ? {
                icon: STAT_ICONS.reputation,
                value: UNMEASURED,
                color: STAT_COLOR_SOCIAL,
                accessibilityLabel: 'Reputation not measured',
              }
            : {
                icon: STAT_ICONS.reputation,
                value: `${Math.round(r)}`,
                color: STAT_COLOR_SOCIAL,
                accessibilityLabel: `Reputation score ${Math.round(r)}`,
              }
        );
        break;
      }
      case 'followers': {
        const f = operator.followers;
        if (!operator.known || (measuredOnly && f === undefined)) break;
        out.push(
          f === undefined
            ? {
                icon: STAT_ICONS.followers,
                value: UNMEASURED,
                color: STAT_COLOR_SOCIAL,
                accessibilityLabel: 'Follower count not measured',
              }
            : {
                icon: STAT_ICONS.followers,
                value: formatCompact(f),
                color: STAT_COLOR_SOCIAL,
                accessibilityLabel: f === 1 ? '1 follower' : `${f} followers`,
              }
        );
        break;
      }
      case 'offline':
        if (mintStats?.worksOffline === true) {
          out.push({ icon: STAT_ICONS.offline, value: 'Offline', color: tints.success });
        }
        break;
    }
  }

  return out;
}

// ---------------------------------------------------------------------------

/** A search hit keeps its measured facts visible while the rest of its identity arrives. */
export function PersonSearchResultRow(
  props: Pick<ContactRowProps, 'onPress' | 'testID' | 'titleTrailing'> & { identity: NostrIdentity }
) {
  const { state } = useNip05Verification(props.identity.profile?.nip05, props.identity.pubkey);
  return <ContactRow {...props} reserveAccentLine nip05State={state} />;
}

export function ContactRow({
  identity,
  titleTrailing,
  subtitle: subtitleOverride,
  hideMetadata = false,
  reserveAccentLine = false,
  nip05State,
  stats: statsOverride,
  selectable = false,
  selected = false,
  onToggle,
  accentPosition,
  trailing: trailingOverride,
  trailingInteractive = false,
  trailingVariant,
  onPress,
  loading,
  animate = false,
  disabled = false,
  disabledReason,
  testID,
}: ContactRowProps) {
  // Stat tints intentionally diverge from the theme `success` token: the
  // app-wide retint moved `--success` to blue (see themeEngine.ts), but the
  // audit-%/offline pills read more clearly as "good" in green. Other
  // success surfaces (StatusToast, Badge, etc.) still consume the blue tint.
  const [foreground, accent, success, warning] = useThemeColor([
    'foreground',
    'accent',
    'green-300',
    'yellow-300',
  ] as const);

  const identities = Array.isArray(identity) ? identity : [identity];
  const primary = identities[0];
  const nostr = find(identities, 'nostr');
  const mint = find(identities, 'mint');
  const ble = find(identities, 'ble');
  const geohash = find(identities, 'geohash');

  const resolvedLoading = loading ?? nostr?.isLoadingProfile ?? false;
  const holdsAccentLine = reserveAccentLine && !hideMetadata;
  const peopleSearch = holdsAccentLine && primary.kind === 'nostr' && !mint;
  const loadingTitle =
    resolvedLoading &&
    !(
      peopleSearch &&
      (nostr?.profile?.displayName?.trim() ||
        nostr?.profile?.display_name?.trim() ||
        nostr?.profile?.name?.trim())
    );
  const cachedOperator = useCachedProfileStats(nostr?.pubkey);

  // ---- Leading ----------------------------------------------------------

  const picture = resolvePicture(identities);
  const seed = resolveAvatarSeed(identities);
  const name = resolveName(identities);
  const avatarState = avatarStateFor(picture, !resolvedLoading);

  let leadingNode: ReactNode | undefined;
  let avatarProp: ListRowAvatar | undefined;
  let iconCircleProp: ListRowIconCircle | undefined;

  if (mint) {
    // The reachability dot rides on the icon, where it is read first and costs no width.
    const presence = mint.stats?.presence;
    leadingNode = (
      <View className="relative">
        <MintIcon
          iconUrl={mint.iconUrl}
          name={name}
          size={AVATAR_SIZE}
          isLoading={resolvedLoading}
        />
        {!resolvedLoading ? (
          <PresenceDot
            presence={presence === 'online' || presence === 'offline' ? presence : null}
            size={AVATAR_SIZE}
          />
        ) : null}
      </View>
    );
  } else if (nostr || ble || picture) {
    avatarProp = { picture, seed, name, size: AVATAR_SIZE, state: avatarState };
  } else if (geohash) {
    const isBleTier = geohash.transport === 'ble';
    iconCircleProp = {
      icon: geohash.icon ?? 'mdi:pound',
      color: isBleTier ? BLUETOOTH_ACCENT : accent,
    };
  }

  // ---- Title ------------------------------------------------------------

  const titleFallback = resolveTitleFallback(identities);

  // While loading, keep the title a plain string so ListRow renders the title
  // *skeleton* (a node title bypasses the placeholder, which would otherwise
  // leak the deterministic word-pair name as a fake "loaded" name).
  let titleNode: string | ReactNode | undefined = name;
  if (!loadingTitle && !name && titleFallback) {
    // A nameless row shows its full identifier, shortened only on screen.
    titleNode = (
      <Text size={16} bold numberOfLines={1} ellipsizeMode="middle" color={foreground}>
        {titleFallback}
      </Text>
    );
  } else if (!loadingTitle && titleTrailing != null && name) {
    // Name on the left (ellipsizes), titleTrailing pinned to the right edge of
    // the title column.
    titleNode = (
      <HStack align="center" style={{ justifyContent: 'space-between', gap: 8 }}>
        <Text size={16} bold numberOfLines={1} color={foreground} style={{ flexShrink: 1 }}>
          {name}
        </Text>
        {titleTrailing}
      </HStack>
    );
  }

  // ---- Subtitle ---------------------------------------------------------

  let subtitleNode: string | ReactNode | undefined;
  if (subtitleOverride === null) {
    subtitleNode = undefined;
  } else if (subtitleOverride !== undefined) {
    subtitleNode = subtitleOverride as string | ReactNode;
  } else if (mint && typeof mint.stats?.balance === 'number' && mint.stats.unit) {
    subtitleNode = (
      <AmountFormatter
        amount={mint.stats.balance}
        unit={mint.stats.unit}
        size={14}
        weight="heavy"
        color={foreground}
      />
    );
  } else if (ble) {
    const reachability = resolveBleReachability(ble);
    subtitleNode =
      reachability === undefined ? undefined : (
        <HStack className="items-center">
          <Text
            size={14}
            numberOfLines={1}
            ellipsizeMode="middle"
            color={withAlpha(foreground, 0.5)}
            className="shrink">
            #{ble.peerID}
          </Text>
          <Text size={14} numberOfLines={1} color={withAlpha(foreground, 0.5)}>
            {` · ${reachability}`}
          </Text>
        </HStack>
      );
  } else {
    subtitleNode = resolveSubtitle(identities);
  }

  // ---- Accent (stats + NIP-05) -----------------------------------------

  const statKeys = statsOverride ?? DEFAULT_STATS_BY_KIND[primary.kind];
  const showMetadata = !hideMetadata && (peopleSearch || !resolvedLoading);
  const statList = showMetadata
    ? buildStats(identities, statKeys, { warning, success }, cachedOperator, peopleSearch)
    : [];
  const nip05 =
    showMetadata && nostr?.profile?.nip05
      ? { handle: nostr.profile.nip05, pubkey: nostr.pubkey, state: nip05State }
      : undefined;
  const accentIsEmpty = statList.length === 0 && !nip05 && !disabledReason;
  const reserveAccent =
    resolvedLoading && !hideMetadata && (!!mint || !!statsOverride?.length || holdsAccentLine);
  const accentNode =
    peopleSearch && !disabledReason ? (
      <PersonSearchStats
        stats={statList}
        nip05={nip05}
        loading={loadingTitle && accentIsEmpty}
        seed={seed}
      />
    ) : reserveAccent ? (
      <RowStatsAccentSkeleton seed={seed} />
    ) : holdsAccentLine && accentIsEmpty ? (
      <RowStatsAccentSpacer />
    ) : (
      // Key by mintUrl so a FlashList cell recycled from mint A→B remounts the
      // stat pills (fresh first-render → no spurious roll); a same-mint
      // cached→live value change keeps the key stable and animates.
      <RowStatsAccent
        key={mint?.mintUrl ?? seed}
        stats={statList}
        note={disabledReason}
        nip05={nip05}
        animate={animate && !!mint}
      />
    );

  // ---- Trailing ---------------------------------------------------------

  const chevronNode = (
    <Icon name="mdi:chevron-right" size={24} color={withAlpha(foreground, 0.25)} />
  );

  const selectionNode = selectable ? (
    resolvedLoading ? (
      // Reserve the control's exact 24px slot while loading without flashing an
      // interactive checkbox (mirrors PostCardGutterHeader's empty-box approach).
      <View style={{ width: 24, height: 24 }} />
    ) : (
      // Visual only: the row is the one control, so VoiceOver reads it once.
      <SelectableCheck selected={selected ?? false} size={24} recycleKey={mint?.mintUrl ?? seed} />
    )
  ) : null;

  // Trailing badge mirrors the same three-state model the subtitle uses so
  // the row's right edge is honest about DM reachability:
  //  - direct  → green broadcast icon ("ready to DM")
  //  - mesh    → warning lan-disconnect icon ("DM may stall")
  //  - offline → faded clock ("last seen…")
  const bleConnectionNode =
    ble && ble.isConnected !== undefined ? (
      !ble.isConnected ? (
        <Icon name="mdi:clock-outline" size={20} color={withAlpha(foreground, 0.3)} />
      ) : ble.hasDirectLink === false ? (
        <Icon name="mdi:lan-disconnect" size={20} color={warning} />
      ) : (
        <Icon name="mdi:broadcast" size={20} color={CONNECTED_ACCENT} />
      )
    ) : null;

  let trailingNode: ReactNode = null;
  if (trailingOverride !== undefined) trailingNode = trailingOverride;
  else if (selectable) trailingNode = selectionNode;
  else if (trailingVariant === 'chevron') trailingNode = chevronNode;
  else if (trailingVariant !== 'none') trailingNode = geohash ? chevronNode : bleConnectionNode;

  // ---- Interaction ------------------------------------------------------

  const effectivePress = onPress ?? (selectable ? () => onToggle?.() : undefined);
  // ---- Skeleton width variation ----------------------------------------
  // When the row is in its loading state, pick deterministic title /
  // subtitle widths from the seed (pubkey / mintUrl / etc.) so a list of
  // pending rows reads as a list rather than a stamped grid. The chosen
  // string is invisible — only its rendered width matters.
  const titlePlaceholder = resolvedLoading
    ? pickPlaceholder(seed, TITLE_PLACEHOLDER_WIDTHS)
    : undefined;
  const subtitlePlaceholder = resolvedLoading
    ? pickPlaceholder(seed, SUBTITLE_PLACEHOLDER_WIDTHS)
    : undefined;

  return (
    <ListRow
      leading={leadingNode}
      avatar={leadingNode ? undefined : avatarProp}
      iconCircle={leadingNode ? undefined : iconCircleProp}
      title={titleNode}
      titlePlaceholder={titlePlaceholder}
      subtitle={peopleSearch && subtitleNode == null ? null : subtitleNode}
      subtitlePlaceholder={subtitlePlaceholder}
      accent={accentNode}
      accentPosition={accentPosition}
      trailing={trailingNode}
      trailingInteractive={trailingInteractive && trailingNode != null}
      onPress={effectivePress}
      haptics={onPress || !selectable ? undefined : TOGGLE_ROW_HAPTICS}
      loading={loadingTitle}
      disabled={disabled}
      selected={selectable ? Boolean(selected) : undefined}
      accessibilityLabel={
        holdsAccentLine
          ? [
              loadingTitle ? 'Loading result' : name,
              typeof subtitleNode === 'string' && subtitleNode !== name ? subtitleNode : undefined,
              nip05 && nip05State
                ? `${nip05.handle}. ${nip05Presentation(nip05State.status, foreground).label}`
                : undefined,
              ...statList.map((stat) => stat.accessibilityLabel),
            ]
              .filter(Boolean)
              .join('. ')
          : name
      }
      testID={testID}
    />
  );
}
