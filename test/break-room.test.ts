import { describe, expect, it } from 'vitest';
import { dailyLesson, utcDay } from '../src/lessons/daily.js';
import type { BibleChapter } from '../src/lessons/types.js';

function chapter(slug: string, title: string, lessons: readonly { slug: string; body: string }[]): BibleChapter {
  return {
    slug,
    title,
    summary: `${title} summary`,
    tags: [],
    lessons: lessons.map((lesson) => ({
      slug: lesson.slug,
      body: lesson.body,
      recurred: 1,
      provenance: [],
      tags: [],
    })),
  };
}

describe('Break Room daily lesson', () => {
  it('names the UTC day the pick belongs to', () => {
    expect(utcDay(Date.UTC(2026, 11, 19, 23, 59, 59))).toBe('2026-12-19');
    expect(utcDay(Date.UTC(2026, 11, 20, 0, 0, 0))).toBe('2026-12-20');
  });

  it('picks one deterministic lesson per UTC day, independent of chapter input order', () => {
    const chapters = [
      chapter('zeta', 'Zeta chapter', [{ slug: 'one', body: 'Lesson one.' }]),
      chapter('alpha', 'Alpha chapter', [
        { slug: 'two', body: 'Lesson two.' },
        { slug: 'three', body: 'Lesson three.' },
      ]),
    ];
    const morning = Date.UTC(2026, 11, 19, 1, 0, 0);
    const evening = Date.UTC(2026, 11, 19, 22, 0, 0);
    const reversed = [...chapters].reverse();
    const first = dailyLesson(chapters, morning);
    expect(first).not.toBeNull();
    expect(dailyLesson(chapters, evening)).toEqual(first);
    expect(dailyLesson(reversed, morning)).toEqual(first);
    const slugs = new Set<string>();
    for (let day = 19; day <= 28; day += 1) {
      const pick = dailyLesson(chapters, Date.UTC(2026, 11, day, 12));
      expect(pick).not.toBeNull();
      slugs.add(`${pick?.chapter}/${pick?.slug}`);
    }
    expect(slugs.size).toBeGreaterThan(1);
  });

  it('carries the chapter title and trimmed body, and skips archived or empty lessons', () => {
    const chapters = [
      chapter('ops', 'Ops chapter', [
        { slug: 'archived-provenance', body: 'hidden' },
        { slug: 'blank', body: '   ' },
        { slug: 'real', body: '  Keep retries bounded.  ' },
      ]),
    ];
    const pick = dailyLesson(chapters, Date.UTC(2026, 11, 19, 12));
    expect(pick).toEqual({
      chapter: 'ops',
      chapterTitle: 'Ops chapter',
      slug: 'real',
      text: 'Keep retries bounded.',
    });
  });

  it('returns null when the book has no usable lessons', () => {
    expect(dailyLesson([], Date.UTC(2026, 11, 19, 12))).toBeNull();
    expect(dailyLesson([chapter('empty', 'Empty', [{ slug: 'archived-provenance', body: 'x' }])], Date.UTC(2026, 11, 19, 12))).toBeNull();
  });
});
