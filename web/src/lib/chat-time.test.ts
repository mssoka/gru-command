import { describe, expect, it } from 'vitest';
import {
  GAP_DIVIDER_MS,
  chatTimeLocale,
  formatAgo,
  formatClock,
  formatDay,
  formatFull,
  formatGap,
  formatSpan,
  localDayKey,
  stampMs,
} from './chat-time.js';

/** Local wall-clock times, so the day maths holds in any time zone. */
const local = (month: number, day: number, hour: number, minute: number, second = 0, year = 2026): number =>
  new Date(year, month - 1, day, hour, minute, second).getTime();

describe('chat time formatters', () => {
  it('reads a frame stamp, and nothing from a frame without one', () => {
    expect(stampMs('2026-12-03T14:05:07.123Z')).toBe(Date.UTC(2026, 11, 3, 14, 5, 7, 123));
    expect(stampMs(undefined)).toBeNull();
  });

  it('says how long ago in minutes then hours, and stops at a day', () => {
    const now = local(12, 3, 14, 0);
    expect(formatAgo(now - 20_000, now)).toBe('just now');
    // A server clock slightly ahead of the browser's is never "in the future".
    expect(formatAgo(now + 90_000, now)).toBe('just now');
    expect(formatAgo(now - 5 * 60_000, now)).toBe('5 min ago');
    expect(formatAgo(now - 59 * 60_000 - 59_000, now)).toBe('59 min ago');
    expect(formatAgo(now - 3 * 3_600_000 - 20 * 60_000, now)).toBe('3 h ago');
    expect(formatAgo(now - 24 * 3_600_000, now)).toBeNull();
  });

  it('words spans and gaps the way the dividers say them', () => {
    expect(formatSpan(40_000)).toBe('40 s');
    expect(formatSpan(12 * 60_000 + 30_000)).toBe('12 min');
    expect(formatSpan(2 * 3_600_000)).toBe('2 h');
    expect(formatSpan(3_600_000 + 50 * 60_000)).toBe('1 h 50 min');
    expect(formatGap(47 * 60_000)).toBe('47 min later');
    expect(GAP_DIVIDER_MS).toBe(30 * 60_000);
  });

  it('names days by the reader\'s calendar: Today, Yesterday, a weekday, then a date', () => {
    const now = local(12, 3, 0, 10);
    expect(formatDay(local(12, 3, 0, 1), now)).toBe('Today');
    // Twenty minutes earlier, but before midnight: yesterday.
    expect(formatDay(local(12, 2, 23, 50), now)).toBe('Yesterday');
    expect(formatDay(local(11, 29, 9, 0), now, 'en-GB')).toBe('Sun 29 Nov');
    expect(formatDay(local(11, 29, 9, 0), now, 'en-US')).toBe('Sun, Nov 29');
    expect(formatDay(local(10, 1, 9, 0), now, 'en-GB')).toBe('1 Oct');
    expect(formatDay(local(12, 1, 9, 0, 0, 2025), now, 'en-GB')).toBe('1 Dec 2025');
    expect(localDayKey(local(12, 3, 23, 59))).toBe('2026-12-03');
    expect(localDayKey(local(12, 4, 0, 0))).toBe('2026-12-04');
  });

  it('writes times the way an English reader expects, and UK English for everyone else', () => {
    // The words around a time are English, so its day and month names are.
    expect(chatTimeLocale('en-US')).toBe('en-US');
    expect(chatTimeLocale('en')).toBe('en');
    expect(chatTimeLocale('de-DE')).toBe('en-GB');
    expect(chatTimeLocale('ja')).toBe('en-GB');
    const morning = local(12, 1, 9, 5, 7);
    expect(formatClock(morning, 'en-GB')).toBe('09:05');
    expect(formatClock(morning, 'en-US')).toMatch(/^9:05\sAM$/u);
    expect(formatFull(morning, 'en-GB')).toBe('Tue, 1 Dec 2026, 09:05:07');
    expect(formatFull(morning, 'en-US')).toMatch(/^Tue, Dec 1, 2026, 9:05:07\sAM$/u);
  });

  it('shows hours and minutes under a message, never seconds', () => {
    const clock = formatClock(local(12, 3, 9, 5, 42));
    expect(clock).toMatch(/9:05/u);
    expect(clock).not.toMatch(/42/u);
  });
});
