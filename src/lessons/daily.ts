/**
 * The Break Room's daily lesson: one deterministic Book of Lessons entry
 * per UTC day. The board snapshot carries it so the crew rail's card needs
 * no extra request, and a panel receiving repeated snapshots reads the same
 * lesson without flicker. Pure, so the day picker is unit-testable.
 */

import { ARCHIVED_LESSON_SLUG, type BibleChapter } from './types.js';

export interface DailyLessonView {
  readonly chapter: string;
  readonly chapterTitle: string;
  readonly slug: string;
  readonly text: string;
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
    for (const lesson of chapter.lessons) {
      if (lesson.slug === ARCHIVED_LESSON_SLUG) continue;
      const text = lesson.body.trim();
      if (text === '') continue;
      lessons.push({
        chapter: chapter.slug,
        chapterTitle: chapter.title,
        slug: lesson.slug,
        text,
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
