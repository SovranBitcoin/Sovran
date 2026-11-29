/**
 * @fileoverview `ContactRow` — the unified identity row.
 *
 * One row for every contact-shaped thing in the app (nostr profiles, mints,
 * bluetooth peers, geohash channels, self identities) rendered through
 * `ListRow`. Accepts the native shapes coming out of our stores and APIs so
 * callers don't adapt anything: use the `*Identity` factories below and the
 * component derives avatar, title, subtitle, stats pills, and the NIP-05 badge.
 *
 * Shape:  [avatar/iconCircle] [title (+CURRENT?) / subtitle / stats • NIP-05] [trailing]
 *
 * Multi-identity arrays handle composites — a mint that is also a nostr
 * profile (NUT-06 contact): pass `[mintIdentity(item), nostrIdentity(pubkey, profile)]`
 * and the row renders the mint's avatar/title/balance with the nostr identity
 * supplying reputation/followers pills + the NIP-05 pill at the end of the
 * accent line.
 *
 * Spec: see `docs/contact-row.md`.
 */

import { avatarStateFor } from '@/shared/lib/imageLoadState';
import { ReactNode, useEffect } from 'react';
import { withAlpha } from '@/shared/lib/color';
import type { MintListItem } from 'wallet';
import { accountUnitLabel } from 'wallet';

import Icon from 'assets/icons';
import { Avatar } from '@/shared/ui/primitives/Avatar';
import { SelectableCheck } from '@/shared/ui/primitives/SelectableCheck';
import { Spinner } from '@/shared/ui/primitives/Spinner';
import { Text } from '@/shared/ui/primitives/Text';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import { View } from '@/shared/ui/primitives/View/View';
import { ListRow, type ListRowAvatar, type ListRowIconCircle } from '@/shared/ui/composed/ListRow';
import { TOGGLE_ROW_HAPTICS, type PressHaptics } from '@/shared/ui/primitives/Haptics';
import { AmountFormatter } from '@/shared/ui/composed/AmountFormatter';
import { MintIcon } from '@/shared/ui/composed/MintIcon';
import {
  RowStatsAccent,
  RowStatsAccentSkeleton,
  RowStatsAccentSpacer,
  STAT_ICONS,
  STAT_COLOR_SOCIAL,
  STAT_COLOR_ERROR,
  type RowStat,
} from '@/shared/ui/composed/RowStatsAccent';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { formatCompact, formatRate } from '@/shared/lib/number';
import { resolveIdentityName } from '@/shared/lib/identity';
import { formatRelative } from '@/shared/lib/date';
import { BLUETOOTH_ACCENT, CONNECTED_ACCENT } from '@/shared/lib/brandColors';
import { PresenceDot } from '@/shared/ui/primitives/PresenceDot';
import { paymentLog } from '@/shared/lib/logger';
import { useCachedProfileStats } from '@/shared/lib/nostr/useEntityCache';

const E2EE_BADGE_ICON = 'mdi:lock-outline';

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
  /** Membership in a trusted list (`PUBLIC_KEYS`). Renders `Avatar status="VERIFIED"`. */
  verified?: boolean;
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
   * Is the mint answering `/v1/info` right now — the dot on its icon, as on a
   * provider's face. Feedback while scrolling, never a gate: `status` above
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
  picture?: string;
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

/**
 * A Routstr AI provider.
 *
 * Providers publish a name and no icon, so the row's face is the seeded avatar
 * every identity without a picture gets, keyed on the node URL. Deliberately
 * its own kind rather than borrowed from `mint`: a mint row falls back to a
 * bank glyph and carries mint statistics, neither of which is true here.
 */
interface ProviderIdentity {
  kind: 'provider';
  baseUrl: string;
  displayName?: string;
  /** Sats the wallet holds across the mints this provider redeems. Not the
   *  wallet total: what matters is what can actually be spent HERE. */
  spendableSats?: number;
  /** The cheapest one-message reservation here. Tints the balance: green when
   *  `spendableSats` covers at least one message, red when it covers none.
   *  Absent leaves the balance its neutral colour — no price, no verdict. */
  minMessageSats?: number;
  /**
   * How many of its models run in an enclave — a count, never a flag.
   *
   * "This provider is end-to-end encrypted" is not a property a provider has:
   * on the node that badges itself E2EE, 9 of 582 models are sealed and 8 of
   * those 9 have an identically-named plaintext twin. A lock on the row would
   * therefore promise an encryption most of its catalog cannot deliver, so
   * the pill states the count and leaves the claim to the model picker.
   */
  encryptedModelCount?: number;
  status?: 'online' | 'offline' | 'unknown';
}

interface SelfIdentity {
  kind: 'self';
  pubkey: string;
  nickname: string;
  avatarUrl?: string;
  isActive: boolean;
  subtitle?: string;
}

type Identity =
  NostrIdentity | MintIdentity | ProviderIdentity | BleIdentity | GeohashIdentity | SelfIdentity;

type StatKey =
  | 'balance'
  | 'units'
  | 'score'
  | 'audit'
  | 'reputation'
  | 'followers'
  | 'offline'
  | 'connection'
  | 'encrypted';

// ---------------------------------------------------------------------------
// Factories — keep call sites from re-typing `kind:` + field plumbing.
// ---------------------------------------------------------------------------

export function nostrIdentity(
  pubkey: string,
  profile?: NostrProfileLike,
  opts?: { isLoadingProfile?: boolean; verified?: boolean }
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
    verified: opts?.verified,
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
  picture?: string;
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

  title?: string;
  /** Rendered inline at the end of the title row, right-aligned next to the
   *  name (e.g. a relative last-message timestamp on the conversation list). */
  titleTrailing?: ReactNode;
  /** `null` suppresses the subtitle entirely (pairs with `hideMetadata` for
   *  replies-mode: show the last message, hide the stat pills). */
  subtitle?: string | ReactNode | null;
  hideMetadata?: boolean;
  /** Default `true`. Set `false` to omit the NIP-05 pill even when present. */
  showNip05?: boolean;
  /**
   * For a list of people whose rows show the NIP-05 / stats line. Every Nostr
   * row then keeps that line's height from its first frame: a fixed-size
   * skeleton while the profile is still loading, the pills when they exist,
   * an empty line of the same height when the person has neither. Without it
   * a row grows when its NIP-05 or stats arrive, and pushes every row under it
   * down. Default `false`: rows elsewhere are unchanged.
   */
  reserveAccentLine?: boolean;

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
   *  overlay doesn't swallow the button's taps. Auto-set for the built-in
   *  inspect button. */
  trailingInteractive?: boolean;
  trailingVariant?: 'chevron' | 'spinner' | 'none';

  onPress?: () => void;
  /** Press haptic, forwarded to ListRow (a light tap on release by default;
   *  a selection tick when the row only toggles). */
  haptics?: PressHaptics;
  loading?: boolean;
  /** Animate the stat-accent values (cached→fresh roll-in). Mint rows only;
   *  the accent is keyed by mintUrl so a recycled cell never rolls a neighbour's
   *  value. Default off keeps every other row byte-identical. */
  animate?: boolean;
  disabled?: boolean;
  disabledReason?: string;

  padding?: 'default' | 'compact';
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
  // Whether it is answering at all, what is spendable there, how much of its
  // catalog can answer without reading the prompt, and who the operator is to
  // the network. Status leads because it is the one that decides whether the
  // rest of the row matters; reputation before followers, same order the mint
  // rows use.
  // Reachability is NOT here: it is the dot on the provider's own face. It
  // led this list when it was a word, because it decides whether the rest of
  // the row matters — which is exactly the argument for moving it somewhere
  // the eye reaches first and nothing has to make room for it.
  provider: ['balance', 'encrypted', 'reputation', 'followers'],
  mint: ['units', 'score', 'audit', 'reputation', 'followers', 'offline'],
  ble: [],
  geohash: [],
  self: [],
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
    find(ids, 'nostr')?.profile?.image ??
    find(ids, 'self')?.avatarUrl ??
    find(ids, 'ble')?.picture
  );
}

function resolveAvatarSeed(ids: Identity[]): string | undefined {
  const mint = find(ids, 'mint');
  if (mint) return mint.mintUrl;
  const provider = find(ids, 'provider');
  if (provider) return provider.baseUrl;
  const nostr = find(ids, 'nostr');
  if (nostr) return nostr.pubkey;
  const self = find(ids, 'self');
  if (self) return self.pubkey;
  const ble = find(ids, 'ble');
  if (ble) return ble.identitySeed ?? ble.peerID;
  const geohash = find(ids, 'geohash');
  if (geohash) return geohash.geohash;
  return undefined;
}

function resolveName(ids: Identity[]): string | undefined {
  const mint = find(ids, 'mint');
  const nostr = find(ids, 'nostr');
  const self = find(ids, 'self');
  const ble = find(ids, 'ble');
  const geohash = find(ids, 'geohash');

  const provider = find(ids, 'provider');
  if (provider) return provider.displayName || provider.baseUrl.replace(/^https:\/\//, '');

  const resolved = resolveIdentityName({
    mintName: mint?.displayName,
    nostrProfile: nostr?.profile,
    bleNickname: self?.nickname ?? ble?.nickname,
    overrideName: geohash?.label ?? geohash?.displayName,
    pubkey: nostr?.pubkey ?? self?.pubkey ?? ble?.peerID,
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
  const self = find(ids, 'self');
  if (self?.pubkey) return self.pubkey;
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
  const self = find(ids, 'self');
  return self?.subtitle;
}

/** What a value that nobody has counted shows instead of a number. Never `0`:
 *  "nobody followed them" and "nobody looked" are different facts. */
const UNMEASURED = '—';

/**
 * The operator's two stats, as one thing.
 *
 * Reputation and reach describe the SAME person and are read in the same pass,
 * so they have to appear and disappear together — a row showing the shield and
 * no follower count made the reader decide whether the missing pill meant zero
 * or meant nobody had looked, and they cannot tell. Both were gated on a
 * truthy value, which dropped a measured zero exactly as if it were unknown.
 *
 * So: the pair is present whenever EITHER half has been measured, a measured
 * zero prints as `0`, and a half nobody resolved prints `—` beside its own
 * icon. nagg distinguishes `null` (it could not resolve the operator's reach)
 * from `0` (it counted, and the answer was none), and this is where that
 * distinction earns its keep.
 */
function operatorStats(
  nostr: NostrIdentity | undefined,
  mintStats: MintStatFields | undefined,
  cached: CachedOperatorStats | undefined
): { known: boolean; reputation: number | undefined; followers: number | undefined } {
  const raw = (value: number | undefined) =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  // The row's own figures first, then the mint's cached operator figures, then
  // the single owner — where a search, a discovery row, the provider directory
  // or an earlier profile open may have left the number this row never got.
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
  cachedOperator: CachedOperatorStats | undefined
): RowStat[] {
  const mintStats = find(ids, 'mint')?.stats;
  const provider = find(ids, 'provider');
  const nostr = find(ids, 'nostr');
  const ble = find(ids, 'ble');
  const operator = operatorStats(nostr, mintStats, cachedOperator);

  const out: RowStat[] = [];

  for (const key of keys) {
    switch (key) {
      case 'balance': {
        const sats = mintStats?.balance ?? provider?.spendableSats;
        if (typeof sats === 'number' && sats > 0) {
          // Only a provider row has a price to hold the balance against, and
          // only once nagg has priced its catalog.
          const floor = mintStats ? undefined : provider?.minMessageSats;
          const affords = floor === undefined ? undefined : sats >= floor;
          out.push({
            icon: 'solar:wallet-bold',
            value: formatCompact(sats),
            color:
              affords === undefined
                ? STAT_COLOR_SOCIAL
                : affords
                  ? tints.success
                  : STAT_COLOR_ERROR,
            accessibilityLabel: provider
              ? affords === false
                ? `${sats} sats spendable here, not enough for one message`
                : `${sats} sats spendable here`
              : undefined,
          });
        }
        break;
      }
      case 'encrypted': {
        // A count of sealed models, not a verdict on the provider. Only the
        // affirmative is shown: a provider that can read your prompts is the
        // norm, and a pill on every other row would make the one that offers
        // an alternative harder to spot, not easier.
        const sealed = provider?.encryptedModelCount;
        if (typeof sealed === 'number' && sealed > 0) {
          out.push({
            icon: E2EE_BADGE_ICON,
            value: formatCompact(sealed),
            color: tints.success,
            accessibilityLabel: `${sealed} end-to-end encrypted models available`,
          });
        }
        break;
      }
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
        if (!operator.known) break;
        const r = operator.reputation;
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
        if (!operator.known) break;
        const f = operator.followers;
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
      case 'connection':
        if (ble && ble.isConnected !== undefined) {
          // Three-state badge: direct link (green), mesh-only (warning), offline.
          // The mesh-only state is the one users find confusing — peer shows
          // up but DMs are flaky. Calling it out by icon + word avoids that.
          const meshOnly = ble.isConnected && ble.hasDirectLink === false;
          out.push({
            icon: ble.isConnected
              ? meshOnly
                ? 'mdi:lan-disconnect'
                : 'mdi:broadcast'
              : 'mdi:clock-outline',
            value: !ble.isConnected
              ? typeof ble.lastSeen === 'number'
                ? formatRelative(ble.lastSeen, 'verbose')
                : 'Offline'
              : meshOnly
                ? 'Mesh-only'
                : 'Connected',
            color: ble.isConnected
              ? meshOnly
                ? tints.warning
                : CONNECTED_ACCENT
              : STAT_COLOR_SOCIAL,
          });
        }
        break;
    }
  }

  return out;
}

// ---------------------------------------------------------------------------

export function ContactRow({
  identity,
  title: titleOverride,
  titleTrailing,
  subtitle: subtitleOverride,
  hideMetadata = false,
  showNip05 = true,
  reserveAccentLine = false,
  stats: statsOverride,
  selectable = false,
  selected = false,
  onToggle,
  accentPosition,
  trailing: trailingOverride,
  trailingInteractive = false,
  trailingVariant,
  onPress,
  haptics,
  loading,
  animate = false,
  disabled = false,
  disabledReason,
  padding = 'default',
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
  const self = find(identities, 'self');
  const ble = find(identities, 'ble');
  const geohash = find(identities, 'geohash');
  const identityKinds = identities.map((item) => item.kind);
  const identityKindList = identityKinds.join(',');
  const mintUrlLength = mint?.mintUrl.length ?? 0;
  const mintDisplayNameLength = mint?.displayName.length ?? 0;
  const mintStats = mint?.stats;
  const hasMintBalance = typeof mintStats?.balance === 'number';
  const mintBalance = hasMintBalance ? mintStats.balance : null;

  const resolvedLoading = loading ?? nostr?.isLoadingProfile ?? false;
  const cachedOperator = useCachedProfileStats(nostr?.pubkey);

  // ---- Leading ----------------------------------------------------------

  const picture = resolvePicture(identities);
  const seed = resolveAvatarSeed(identities);
  const name = resolveName(identities);
  const avatarState = avatarStateFor(picture, !resolvedLoading);

  let leadingNode: ReactNode | undefined;
  let avatarProp: ListRowAvatar | undefined;
  let iconCircleProp: ListRowIconCircle | undefined;

  const provider = find(identities, 'provider');

  if (mint) {
    // The same construction as the provider face below: the reachability dot
    // rides on the icon, where it is read first and costs no width.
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
  } else if (nostr?.verified) {
    // Routes through `leading` so Avatar's `status` prop survives — ListRow's
    // `avatar` slot doesn't expose it.
    leadingNode = (
      <Avatar
        state={avatarState}
        picture={picture}
        seed={seed}
        name={name}
        status="VERIFIED"
        size={AVATAR_SIZE}
      />
    );
  } else if (provider) {
    // A machine, drawn as one. Same clay and same seeded hues as every person
    // fallback, because a provider belongs in the same visual family — but a
    // node is not somebody, and a person silhouette said it was.
    //
    // Routed through `leading` rather than the `avatar` slot so the face can
    // carry its own reachability dot. Whether a provider is answering is the
    // fact that decides whether the rest of the row matters, and it used to
    // live at the far end of a stats line as a heartbeat glyph plus the word
    // "Online" — four rows deep, competing with the balance and the follower
    // count. On the face it is the first thing read and costs no width, which
    // is what the stats line was short of.
    leadingNode = (
      <View className="relative">
        <Avatar
          state={avatarState}
          seed={seed}
          name={name}
          size={AVATAR_SIZE}
          fallbackKind="robot"
        />
        <PresenceDot
          presence={provider.status === 'unknown' ? null : provider.status}
          size={AVATAR_SIZE}
        />
      </View>
    );
  } else if (nostr || self || ble || picture) {
    avatarProp = { picture, seed, name, size: AVATAR_SIZE, state: avatarState };
  } else if (geohash) {
    const isBleTier = geohash.transport === 'ble';
    iconCircleProp = {
      icon: geohash.icon ?? 'mdi:pound',
      color: isBleTier ? BLUETOOTH_ACCENT : accent,
    };
  }

  // ---- Title ------------------------------------------------------------

  const titleBase = titleOverride ?? name;
  const titleFallback = resolveTitleFallback(identities);
  const isCurrentSelf = !!self?.isActive;

  // While loading, keep the title a plain string so ListRow renders the title
  // *skeleton* (a node title bypasses the placeholder, which would otherwise
  // leak the deterministic word-pair name as a fake "loaded" name). The CURRENT
  // badge / titleTrailing decorations only make sense once real data is in.
  let titleNode: string | ReactNode | undefined = titleBase;
  if (resolvedLoading) {
    titleNode = titleBase;
  } else if (!titleBase && titleFallback) {
    // A nameless row shows its full identifier, shortened only on screen.
    titleNode = (
      <Text size={16} bold numberOfLines={1} ellipsizeMode="middle" color={foreground}>
        {titleFallback}
      </Text>
    );
  } else if (isCurrentSelf && titleBase) {
    titleNode = (
      <HStack align="center" gap={8}>
        <Text size={16} bold numberOfLines={1} color={foreground}>
          {titleBase}
        </Text>
        <View
          style={{
            paddingHorizontal: 8,
            paddingVertical: 2,
            borderRadius: 10,
            backgroundColor: withAlpha(accent, 0.15),
          }}>
          <Text size={11} bold style={{ color: accent }}>
            CURRENT
          </Text>
        </View>
      </HStack>
    );
  } else if (titleTrailing != null && titleBase) {
    // Name on the left (ellipsizes), titleTrailing (e.g. relative date) pinned
    // to the right edge of the title column.
    titleNode = (
      <HStack align="center" style={{ justifyContent: 'space-between', gap: 8 }}>
        <Text size={16} bold numberOfLines={1} color={foreground} style={{ flexShrink: 1 }}>
          {titleBase}
        </Text>
        {titleTrailing}
      </HStack>
    );
  }

  // ---- Subtitle ---------------------------------------------------------

  // A provider deliberately has no subtitle. It used to read "Run by <name>",
  // which meant every row waited on its operator's Nostr profile and changed
  // under the reader when it landed — the deterministic word pair first, the
  // real name a second or two later. The operator's standing is still on the
  // row as the reputation and follower pills; only the name, and the wait for
  // it, are gone.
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
  const statKeyList = statKeys.join(',');
  const statList: RowStat[] =
    hideMetadata || resolvedLoading
      ? []
      : buildStats(identities, statKeys, { warning, success }, cachedOperator);

  // While loading, a row that will show an inline stats accent once loaded must
  // reserve that line's height or the row grows when the pills arrive. Gate to
  // mint rows (which reliably show a score/audit pill) and callers that asked
  // for explicit stats — nostr rows often have no accent, so reserving theirs
  // would over-shoot and shift the other way. Plain contact/ble/geohash
  // skeletons are unaffected.
  // A people list that opted in (`reserveAccentLine`) holds the line for its
  // Nostr rows in every state, so there is no over-shoot to fear: the row is
  // the same height loading, with pills, and with nothing to show.
  const holdsAccentLine = reserveAccentLine && !!nostr && !mint && !hideMetadata;
  const reserveAccent =
    resolvedLoading &&
    !hideMetadata &&
    (!!mint || (statsOverride != null && statsOverride.length > 0) || holdsAccentLine);

  const nip05 =
    showNip05 && !hideMetadata && !resolvedLoading && nostr?.profile?.nip05
      ? { handle: nostr.profile.nip05, pubkey: nostr.pubkey }
      : undefined;
  const hasNip05 = !!nip05;

  const accentIsEmpty = statList.length === 0 && !hasNip05 && !disabledReason;
  const accentNode = reserveAccent ? (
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

  const logMintInteraction = (
    event: 'contact_row.mint.inspect_press' | 'contact_row.mint.press'
  ) => {
    if (!mint) return;
    paymentLog.info(event, {
      identityCount: identities.length,
      identityKinds: identityKindList,
      primaryKind: primary.kind,
      mintUrlLength,
      displayNameLength: mintDisplayNameLength,
      hasIconUrl: !!mint.iconUrl,
      hasBalance: hasMintBalance,
      balance: mintBalance,
      unit: mintStats?.unit ?? null,
      status: mintStats?.status ?? null,
      worksOffline: mintStats?.worksOffline ?? null,
      statCount: statList.length,
      statKeys: statKeyList,
      resolvedLoading,
      selectable,
      selected,
      disabled,
      hasOnPress: !!onPress,
      hasOnToggle: !!onToggle,
    });
  };

  const inspectNode = null;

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

  let trailingNode: ReactNode;
  let trailingSource: string;
  let trailingIsInteractive = trailingInteractive;
  if (trailingOverride !== undefined) {
    trailingNode = trailingOverride;
    trailingSource = 'override';
  } else if (selectable) {
    trailingNode = selectionNode;
    trailingSource = 'selection';
  } else if (trailingVariant === 'spinner') {
    trailingNode = <Spinner size={20} />;
    trailingSource = 'spinner';
  } else if (trailingVariant === 'chevron') {
    trailingNode = chevronNode;
    trailingSource = 'chevron';
  } else if (trailingVariant === 'none') {
    trailingNode = null;
    trailingSource = 'none';
  } else if (inspectNode) {
    trailingNode = inspectNode;
    trailingSource = 'inspect';
    trailingIsInteractive = true;
  } else if (geohash) {
    trailingNode = chevronNode;
    trailingSource = 'geohash-chevron';
  } else if (bleConnectionNode) {
    trailingNode = bleConnectionNode;
    trailingSource = 'ble-connection';
  } else {
    trailingNode = null;
    trailingSource = 'empty';
  }

  // ---- Interaction ------------------------------------------------------

  const effectivePress = onPress ?? (selectable ? () => onToggle?.() : undefined);
  const trackedPress =
    mint && effectivePress
      ? () => {
          logMintInteraction('contact_row.mint.press');
          effectivePress();
        }
      : effectivePress;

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

  const subtitleSource =
    subtitleOverride === null
      ? 'suppressed'
      : subtitleOverride !== undefined
        ? typeof subtitleOverride === 'string'
          ? 'override-string'
          : 'override-node'
        : mint && hasMintBalance && mintStats?.unit
          ? 'mint-balance'
          : 'derived';

  useEffect(() => {
    if (!mint) return;
    paymentLog.debug('contact_row.mint.render', {
      identityCount: identities.length,
      identityKinds: identityKindList,
      primaryKind: primary.kind,
      mintUrlLength,
      displayNameLength: mintDisplayNameLength,
      hasIconUrl: !!mint.iconUrl,
      hasBalance: hasMintBalance,
      balance: mintBalance,
      unit: mintStats?.unit ?? null,
      status: mintStats?.status ?? null,
      kymScore: mintStats?.kymScore ?? null,
      reviewCount: mintStats?.reviewCount ?? null,
      auditScore: mintStats?.auditScore ?? null,
      auditState: mintStats?.auditState ?? null,
      auditTotalOps: mintStats?.auditTotalOps ?? null,
      worksOffline: mintStats?.worksOffline ?? null,
      supportedUnits: mintStats?.supportedUnits?.join(',') ?? null,
      contactFollowers: mintStats?.contactFollowers ?? null,
      contactReputation: mintStats?.contactReputation ?? null,
      hasNostrCompanion: !!nostr,
      hasBleCompanion: !!ble,
      hasSelfCompanion: !!self,
      hasGeohashCompanion: !!geohash,
      resolvedLoading,
      hideMetadata,
      showNip05,
      statKeys: statKeyList,
      statCount: statList.length,
      hasNip05,
      subtitleSource,
      trailingSource,
      accentPosition: accentPosition ?? null,
      selectable,
      selected,
      disabled,
      disabledReasonLength: disabledReason?.length ?? 0,
      padding,
      hasOnPress: !!onPress,
      hasOnToggle: !!onToggle,
      hasTitleOverride: titleOverride !== undefined,
      titleOverrideLength: typeof titleOverride === 'string' ? titleOverride.length : null,
      testIDLength: testID?.length ?? 0,
    });
  }, [
    accentPosition,
    ble,
    disabled,
    disabledReason,
    geohash,
    hasMintBalance,
    hideMetadata,
    hasNip05,
    identities.length,
    identityKindList,
    mint,
    mintBalance,
    mintDisplayNameLength,
    mintStats?.auditScore,
    mintStats?.auditState,
    mintStats?.auditTotalOps,
    mintStats?.contactFollowers,
    mintStats?.contactReputation,
    mintStats?.kymScore,
    mintStats?.reviewCount,
    mintStats?.status,
    mintStats?.supportedUnits,
    mintStats?.unit,
    mintStats?.worksOffline,
    mintUrlLength,
    nostr,
    onPress,
    onToggle,
    padding,
    primary.kind,
    resolvedLoading,
    selectable,
    selected,
    self,
    showNip05,
    statKeyList,
    statList.length,
    subtitleSource,
    testID,
    titleOverride,
    trailingSource,
  ]);

  return (
    <ListRow
      leading={leadingNode}
      avatar={leadingNode ? undefined : avatarProp}
      iconCircle={leadingNode ? undefined : iconCircleProp}
      title={titleNode}
      titlePlaceholder={titlePlaceholder}
      subtitle={subtitleNode}
      subtitlePlaceholder={subtitlePlaceholder}
      accent={accentNode}
      accentPosition={accentPosition}
      trailing={trailingNode}
      trailingInteractive={trailingIsInteractive && trailingNode != null}
      onPress={trackedPress}
      haptics={haptics ?? (onPress ? undefined : selectable ? TOGGLE_ROW_HAPTICS : undefined)}
      loading={resolvedLoading}
      disabled={disabled}
      selected={selectable ? Boolean(selected) : undefined}
      padding={padding}
      accessibilityLabel={typeof titleBase === 'string' ? titleBase : undefined}
      testID={testID}
    />
  );
}
