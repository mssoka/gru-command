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

/** Every lesson the card can show, in stable chapter/lesson order. */
function usableLessons(chapters: readonly BibleChapter[]): DailyLessonView[] {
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
  return lessons;
}

/** One lesson for the UTC day, selected from the Book of Lessons in stable
 * chapter/lesson order. A book with no usable lessons yields null — the
 * card still shows its GIF when one is configured. */
export function dailyLesson(chapters: readonly BibleChapter[], now: number): DailyLessonView | null {
  return pickForDay(usableLessons(chapters), utcDay(now));
}

function pickForDay(lessons: readonly DailyLessonView[], day: string): DailyLessonView | null {
  if (lessons.length === 0) return null;
  let hash = 2166136261;
  for (const char of day) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return lessons[(hash >>> 0) % lessons.length] ?? null;
}

/** How soon a Book that could not be read is read again. */
export const DAILY_LESSON_RETRY_MS = 60_000;

/** Where the Break Room's daily lesson comes from (main: the Book). */
export interface DailyLessonSource {
  /** Every chapter of the Book; throws when it cannot be read. */
  readonly readChapters: () => readonly BibleChapter[];
  /** A stamp that moves whenever a chapter is written (main: the chapters
   * directory's mtime, which every atomic chapter write moves); a throw
   * reads as null. */
  readonly stamp: () => number | null;
  readonly now?: () => number;
  /** Called once per UTC day when a read throws. */
  readonly onReadFailed?: (error: unknown, day: string) => void;
}

/**
 * The day's lesson for every board snapshot, without re-reading the Book
 * on each one: the Book is read again when the UTC day or the stamp moves,
 * and after a failed read at most once a minute (a failure never settles
 * the day). Within a day the lesson picked first stays while it is in the
 * Book, with its current text, so a dream that adds lessons does not swap
 * it; an archived or removed one is replaced by the day's pick.
 */
export class DailyLessonCache {
  private day: string | null = null;
  private stampSeen: number | null = null;
  private lesson: DailyLessonView | null = null;
  /** When the last read threw; null after a good read. */
  private failedAt: number | null = null;
  private warnedDay: string | null = null;

  constructor(private readonly source: DailyLessonSource) {}

  view(): { readonly date: string; readonly lesson: DailyLessonView | null } {
    const now = this.source.now?.() ?? Date.now();
    const day = utcDay(now);
    let stamp: number | null;
    try {
      stamp = this.source.stamp();
    } catch {
      stamp = null;
    }
    const unchanged = this.day === day && this.stampSeen === stamp;
    if (unchanged && (this.failedAt === null || now - this.failedAt < DAILY_LESSON_RETRY_MS)) {
      return { date: day, lesson: this.lesson };
    }
    // Yesterday's lesson never carries into a new day, not even on a failure.
    if (this.day !== day) this.lesson = null;
    try {
      const lessons = usableLessons(this.source.readChapters());
      const kept = this.lesson;
      const same = kept === null ? undefined : lessons.find((lesson) => lesson.chapter === kept.chapter && lesson.slug === kept.slug);
      this.lesson = same ?? pickForDay(lessons, day);
      this.failedAt = null;
    } catch (error) {
      this.failedAt = now;
      if (this.warnedDay !== day) {
        this.warnedDay = day;
        this.source.onReadFailed?.(error, day);
      }
    }
    this.day = day;
    this.stampSeen = stamp;
    return { date: day, lesson: this.lesson };
  }
}
