import { formatDate, formatRelative } from '@/shared/lib/date';

let mockLanguage = 'en-US';

jest.mock('@/shared/stores/global/settingsStore', () => ({
  useSettingsStore: { getState: () => ({ language: mockLanguage }) },
}));

const when = new Date(2026, 2, 16, 15, 42, 9);
const nowMs = when.getTime() + 45 * 86_400_000;

const expected = (locale: string, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(locale, options).format(when);

describe('date formatters', () => {
  it.each(['en-US', 'de-DE'])('formats every style in %s as Intl does', (locale) => {
    mockLanguage = locale;
    const monthDay = expected(locale, { month: 'short', day: 'numeric' });
    expect(formatDate(when, 'time')).toBe(expected(locale, { hour: '2-digit', minute: '2-digit' }));
    expect(formatDate(when, 'short-date')).toBe(
      expected(locale, { year: 'numeric', month: 'short', day: 'numeric' })
    );
    expect(formatDate(when, 'long-date')).toBe(
      expected(locale, { year: 'numeric', month: 'long', day: 'numeric' })
    );
    expect(formatDate(when, 'short-date-time')).toBe(
      expected(locale, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      })
    );
    expect(formatRelative(when, 'compact', nowMs)).toBe(monthDay);
    expect(formatRelative(when, 'terse', nowMs)).toBe(monthDay);
  });

  it('keys no formatter by serialising its options on each call', () => {
    mockLanguage = 'en-US';
    const stringify = jest.spyOn(JSON, 'stringify');
    try {
      for (let i = 0; i < 20; i += 1) {
        formatDate(when, 'short-date');
        formatRelative(when, 'terse', nowMs);
      }
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
  });
});
