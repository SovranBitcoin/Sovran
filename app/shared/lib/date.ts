/**
 * Date and time formatting utilities for user-facing display.
 *
 * Single source of truth for every datetime string rendered to the user.
 * Two functions, each with a constrained `style` union — the constrained
 * names are deliberate: opaque options bags drift, named styles stay
 * consistent across screens.
 *
 *   formatDate(input, style)      // absolute timestamps
 *   formatRelative(input, style)  // "ago" / day-anchored timestamps
 *
 * **Locale resolution.** Device locale (iOS / Android system preference)
 * is the default — so an American user sees `Mar 16, 2026, 3:42 PM`, a
 * British user sees `16 Mar 2026, 15:42`, a German user sees
 * `16. März 2026, 15:42`, etc. The in-app `settingsStore.language`
 * preference overrides the device locale only when the user has
 * explicitly chosen a non-default language; otherwise it falls through
 * so we don't override the device's region (en-GB vs en-US, etc.).
 *
 * `Intl` formatter instances are cached per `(locale, optionsKey)` so
 * high-frequency surfaces (feed, chat, transactions list) don't
 * re-allocate on every render.
 */

import { useSettingsStore } from '@/shared/stores/global/settingsStore';

type DateInput = Date | number | string;

type AbsoluteDateStyle =
  /** Time of day. en-US: `3:42 PM`. en-GB / de-DE: `15:42`. */
  | 'time'
  /** Compact short date. en-US: `Mar 16, 2026`. en-GB: `16 Mar 2026`. */
  | 'short-date'
  /** Long date with month spelled out. en-US: `March 16, 2026`. */
  | 'long-date'
  /** Short date + time. en-US: `Mar 16, 2026, 3:42 PM`. */
  | 'short-date-time'
  /** To the second, and the same on every phone: `MM/DD/YYYY, HH:MM:SS` in
   *  local time (en-US, 24h). For debug screens and transaction-state
   *  timelines that need second precision. It is for reading, and it is not
   *  ISO 8601: to store or send a time, use `Date#toISOString`. */
  | 'to-the-second';

type RelativeDateStyle =
  /** `Intl.RelativeTimeFormat` verbose form: `5 minutes ago`, `yesterday`,
   *  `in 3 days`. Use for presence indicators and one-shot timestamps
   *  where the label has room to breathe. */
  | 'verbose'
  /** Compact dense form: `now`, `5m ago`, `3h ago`, `2d ago`, `1w ago`,
   *  then a short locale-aware date for older. The English abbreviations
   *  are intentional — feed/post cards rely on each label fitting in one
   *  short line. */
  | 'compact'
  /** Terse row form for feed/notification/contact rows: `now`, `5m`, `3h`,
   *  `2d`, `1w`, then a short locale-aware date. No `ago` — the row's
   *  position already says it is in the past (Bluesky/Primal/Damus form). */
  | 'terse'
  /** Chat bubble: locale time today, `Yesterday` for the calendar day
   *  before, short date older. Shared by every chat surface so bubbles read consistently. */
  | 'chat-bubble'
  /** Conversation-list row: `Today at HH:MM`, `Yesterday at HH:MM`, full
   *  short date+time older. */
  | 'conversation-list';

function toDate(input: DateInput): Date {
  return input instanceof Date ? input : new Date(input);
}

/**
 * Resolve the active BCP-47 locale tag.
 *
 * The settingsStore default is the literal string `'en'`. We treat that as
 * "user hasn't customised" and fall through to the device locale — which
 * is region-aware (`en-US` vs `en-GB` vs `en-AU`), and is what makes the
 * date format match the user's iOS/Android preferences.
 *
 * If the user has explicitly set a non-default app language (e.g. `'de'`,
 * `'ja'`), honor it — that's an intentional override. Empty string
 * collapses to device locale too.
 *
 * The device tag comes from `Intl` rather than a native locale module:
 * every formatter below is an `Intl` formatter, so the locale `Intl`
 * itself resolves to is the one that actually governs output. Reading it
 * from a separate source could hand us a tag `Intl` then silently falls
 * back from.
 */
function resolveLocale(): string {
  const userPref = useSettingsStore.getState().language;
  if (userPref && userPref !== 'en') return userPref;
  const deviceTag = Intl.DateTimeFormat().resolvedOptions().locale;
  return deviceTag || userPref || 'en';
}

// Formatters by options object, then locale. Every caller passes a module
// constant, so identity is the key and no options are serialised per call.
const dtCache = new WeakMap<Intl.DateTimeFormatOptions, Map<string, Intl.DateTimeFormat>>();
const rtfCache = new Map<string, Intl.RelativeTimeFormat | null>();
const MONTH_DAY: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };

function getDateTimeFormat(
  locale: string,
  options: Intl.DateTimeFormatOptions
): Intl.DateTimeFormat {
  let byLocale = dtCache.get(options);
  if (!byLocale) dtCache.set(options, (byLocale = new Map()));
  let f = byLocale.get(locale);
  if (!f) byLocale.set(locale, (f = new Intl.DateTimeFormat(locale, options)));
  return f;
}

function getRelativeTimeFormat(locale: string): Intl.RelativeTimeFormat | null {
  if (rtfCache.has(locale)) return rtfCache.get(locale) ?? null;
  try {
    const f = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
    rtfCache.set(locale, f);
    return f;
  } catch {
    rtfCache.set(locale, null);
    return null;
  }
}

const ABSOLUTE_OPTIONS: Record<
  Exclude<AbsoluteDateStyle, 'to-the-second'>,
  Intl.DateTimeFormatOptions
> = {
  time: { hour: '2-digit', minute: '2-digit' },
  'short-date': { year: 'numeric', month: 'short', day: 'numeric' },
  'long-date': { year: 'numeric', month: 'long', day: 'numeric' },
  'short-date-time': {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  },
};

const TO_THE_SECOND_OPTIONS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
};

/**
 * Format an absolute timestamp. The output respects the user's iOS/Android
 * regional preferences (or the in-app language override when set) — see
 * `resolveLocale`. An unparseable input is '' (Intl throws on an Invalid Date).
 */
export function formatDate(input: DateInput, style: AbsoluteDateStyle): string {
  const date = toDate(input);
  if (Number.isNaN(date.getTime())) return '';
  if (style === 'to-the-second') {
    return getDateTimeFormat('en-US', TO_THE_SECOND_OPTIONS).format(date);
  }
  return getDateTimeFormat(resolveLocale(), ABSOLUTE_OPTIONS[style]).format(date);
}

function formatVerboseRelative(timestampMs: number, locale: string, nowMs: number): string {
  const delta = nowMs - timestampMs;
  const abs = Math.abs(delta);
  const isPast = delta >= 0;

  const seconds = Math.floor(abs / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (seconds < 60) return 'just now';

  const rtf = getRelativeTimeFormat(locale);
  if (rtf) {
    if (days > 0) return rtf.format(isPast ? -days : days, 'day');
    if (hours > 0) return rtf.format(isPast ? -hours : hours, 'hour');
    return rtf.format(isPast ? -minutes : minutes, 'minute');
  }
  if (days > 0) return `${days}d ago`;
  if (hours > 0) return `${hours}h ago`;
  return `${minutes}m ago`;
}

function formatCompactRelative(timestampMs: number, locale: string, nowMs: number): string {
  const diff = (nowMs - timestampMs) / 1000;
  if (diff < 60) return 'now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 604800) return `${Math.floor(diff / 86400)}d ago`;
  if (diff < 2592000) return `${Math.floor(diff / 604800)}w ago`;
  return getDateTimeFormat(locale, MONTH_DAY).format(new Date(timestampMs));
}

function formatTerseRelative(timestampMs: number, locale: string, nowMs: number): string {
  const diff = (nowMs - timestampMs) / 1000;
  if (diff < 60) return 'now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  if (diff < 604800) return `${Math.floor(diff / 86400)}d`;
  if (diff < 2592000) return `${Math.floor(diff / 604800)}w`;
  return getDateTimeFormat(locale, MONTH_DAY).format(new Date(timestampMs));
}

const sameCalendarDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

/**
 * Which day a time fell on, as the person's own calendar counts it. Hours
 * elapsed do not answer this: two minutes ago can be yesterday, 26 hours ago
 * can be the day before, and a day is 23 or 25 hours long when the clocks
 * change.
 */
function calendarDay(date: Date, nowMs: number): 'today' | 'yesterday' | 'other' {
  const now = new Date(nowMs);
  if (sameCalendarDay(date, now)) return 'today';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  return sameCalendarDay(date, yesterday) ? 'yesterday' : 'other';
}

function formatChatBubble(timestampMs: number, nowMs: number): string {
  const date = new Date(timestampMs);
  const day = calendarDay(date, nowMs);
  if (day === 'today') return formatDate(date, 'time');
  if (day === 'yesterday') return 'Yesterday';
  return formatDate(date, 'short-date');
}

function formatConversationList(timestampMs: number, nowMs: number): string {
  const date = new Date(timestampMs);
  const day = calendarDay(date, nowMs);
  if (day === 'today') return `Today at ${formatDate(date, 'time')}`;
  if (day === 'yesterday') return `Yesterday at ${formatDate(date, 'time')}`;
  return formatDate(date, 'short-date-time');
}

/**
 * Terse relative timestamp from a unix-seconds value (Nostr `created_at`,
 * mint-update `at`, contact `timestamp`); '' when the time is unknown (≤ 0).
 */
export function formatRelativeUnixSeconds(seconds: number): string {
  return seconds > 0 ? formatRelative(seconds * 1000, 'terse') : '';
}

/**
 * Format a relative-or-anchored timestamp. Accepts unix milliseconds,
 * a `Date`, or anything `new Date(input)` parses; non-millisecond inputs
 * are coerced first. An unparseable input is ''.
 */
export function formatRelative(
  input: DateInput,
  style: RelativeDateStyle,
  nowMs: number = Date.now()
): string {
  const ms = toDate(input).getTime();
  if (Number.isNaN(ms)) return '';
  switch (style) {
    case 'verbose':
      return formatVerboseRelative(ms, resolveLocale(), nowMs);
    case 'compact':
      return formatCompactRelative(ms, resolveLocale(), nowMs);
    case 'terse':
      return formatTerseRelative(ms, resolveLocale(), nowMs);
    case 'chat-bubble':
      return formatChatBubble(ms, nowMs);
    case 'conversation-list':
      return formatConversationList(ms, nowMs);
  }
}
