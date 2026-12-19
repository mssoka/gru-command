/**
 * The Break Room's daily lesson: one deterministic Book of Lessons entry
 * per UTC day. The board snapshot carries it so the crew rail's card needs
 * no extra request, and a panel receiving repeated snapshots reads the same
 * lesson without flicker. Pure, so the day picker is unit-testable.
 */

import { hasVisibleCharacters } from '../notifications/owner-language.js';
import { ARCHIVED_LESSON_SLUG, type BibleChapter } from './types.js';

export interface DailyLessonView {
  readonly chapter: string;
  readonly chapterTitle: string;
  readonly slug: string;
  readonly text: string;
}

/** The most the board's snapshot validator accepts
 * (web/src/lib/board-protocol.ts `isBreakRoomLessonView`); the Book can hold
 * more after a hand edit, so the view is cut to fit rather than refused. */
export const BREAK_ROOM_TITLE_MAX_CHARS = 200;
export const BREAK_ROOM_TEXT_MAX_CHARS = 8_192;

/** `text` cut to at most `max` UTF-16 units with a closing "…", never
 * splitting a surrogate pair. */
function fitted(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max - 1);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

/** The UTC calendar day (`YYYY-MM-DD`) a local timestamp belongs to. */
export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** One lesson for the UTC day, selected from the Book of Lessons in stable
 * chapter/lesson order. A book with no usable lessons yields null — the
 * card still shows its GIF when one is configured. */
export function dailyLesson(chapters: readonly BibleChapter[], now: number): DailyLessonView | null {
  const lessons: DailyLessonView[] = [];
  const ordered = [...chapters].sort((left, right) => left.slug.localeCompare(right.slug));
  for (const chapter of ordered) {
    // A title with nothing to show (a hand-edited `# `) reads as the slug.
    const title = chapter.title.trim();
    const chapterTitle = hasVisibleCharacters(title) ? fitted(title, BREAK_ROOM_TITLE_MAX_CHARS) : chapter.slug;
    for (const lesson of chapter.lessons) {
      if (lesson.slug === ARCHIVED_LESSON_SLUG) continue;
      const text = lesson.body.trim();
      if (!hasVisibleCharacters(text)) continue;
      lessons.push({
        chapter: chapter.slug,
        chapterTitle,
        slug: lesson.slug,
        text: fitted(text, BREAK_ROOM_TEXT_MAX_CHARS),
      });
    }
  }
  if (lessons.length === 0) return null;
  let hash = 2166136261;
  for (const char of utcDay(now)) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return lessons[(hash >>> 0) % lessons.length] ?? null;
}
