/**
 * Chat timestamps (owner pick 2026-12-03, "times + gap markers"): every
 * message shows a small clock time, the newest Gru reply also says how long
 * ago it was, and quiet dividers mark a new day or a long gap. These are the
 * pure formatters behind that; the DOM lives in ui/chat-timeline.ts.
 *
 * Times come from the server's `at` stamp on logged frames and render in the
 * reader's own time zone and locale (a US reader sees "2:05 PM").
 */

/** A gap this long between two messages earns a "47 min later" divider. */
export const GAP_DIVIDER_MS = 30 * 60_000;

/** The newest reply's "5 min ago" refreshes on this beat. */
export const AGO_REFRESH_MS = 30_000;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Epoch ms of a frame's `at`, or null when it has none. */
export function stampMs(at: string | undefined): number | null {
  if (at === undefined) return null;
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? null : ms;
}

/** A 24-hour clock reads "09:05"; a 12-hour one reads "9:05 AM", not
 * "09:05 AM". The reader's locale says which it uses. */
function hourStyle(): 'numeric' | '2-digit' {
  const { hourCycle } = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions();
  return hourCycle === 'h23' || hourCycle === 'h24' ? '2-digit' : 'numeric';
}

/** "14:05" (or "2:05 PM"): the time under a message. */
export function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: hourStyle(), minute: '2-digit' });
}

/** "Thu, 3 Dec 2026, 14:05:07": the full stamp a tap or hover reveals. */
export function formatFull(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: hourStyle(),
    minute: '2-digit',
    second: '2-digit',
  });
}

/** "just now", "5 min ago", "3 h ago"; null from a day on (the day divider
 * says it better). A stamp slightly ahead of this browser's clock reads as
 * "just now", never as the future. */
export function formatAgo(ms: number, now: number): string | null {
  const elapsed = now - ms;
  if (elapsed < MINUTE) return 'just now';
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} min ago`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)} h ago`;
  return null;
}

/** "40 s", "12 min", "1 h 5 min": how long something took. */
export function formatSpan(spanMs: number): string {
  const span = Math.max(0, spanMs);
  if (span < MINUTE) return `${Math.floor(span / 1_000)} s`;
  const hours = Math.floor(span / HOUR);
  const minutes = Math.floor((span % HOUR) / MINUTE);
  if (hours === 0) return `${minutes} min`;
  return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`;
}

/** "47 min later", "2 h later", "1 h 50 min later": a gap divider. */
export function formatGap(gapMs: number): string {
  return `${formatSpan(gapMs)} later`;
}

/** The reader's local calendar day of a stamp, e.g. "2026-12-03". */
export function localDayKey(ms: number): string {
  const day = new Date(ms);
  const month = String(day.getMonth() + 1).padStart(2, '0');
  const date = String(day.getDate()).padStart(2, '0');
  return `${day.getFullYear()}-${month}-${date}`;
}

/** A day divider: "Today", "Yesterday", "Mon 1 Dec" within the past week,
 * "1 Dec" earlier this year, "1 Dec 2025" before that. */
export function formatDay(ms: number, now: number): string {
  const then = new Date(ms);
  const today = new Date(now);
  const midnight = (date: Date): number =>
    new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  // Calendar days apart, by local midnights (a DST day is 23 or 25 h long).
  const daysAgo = Math.round((midnight(today) - midnight(then)) / DAY);
  if (daysAgo === 0) return 'Today';
  if (daysAgo === 1) return 'Yesterday';
  if (daysAgo > 1 && daysAgo < 7) {
    return then.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  }
  return then.getFullYear() === today.getFullYear()
    ? then.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
    : then.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}
