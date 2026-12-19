import { describe, expect, it } from 'vitest';
import { dailyLesson, utcDay } from '../src/lessons/daily.js';
import { isValidSnapshot } from '../web/src/lib/board-protocol.js';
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

  it('emits only what the board accepts: a blank or long title, a long body, an invisible body', () => {
    const at = Date.UTC(2026, 11, 19, 12);
    const board = (lesson: ReturnType<typeof dailyLesson>) => isValidSnapshot({
      repos: [], agents: [], notifications: [],
      decisions: { enabled: false, status: 'disabled', reason: 'disabled', model: 'm', endpoint: 'https://example.test', credentialPresent: false, credentialSource: 'none', checkedAt: null, incarnation: 'i', generation: 0 },
      unackedActionRequired: 0, unackedNeedsOwner: 0, wakes: { count: 0, lastAt: null },
      breakRoom: { date: utcDay(at), lesson, giphyApiKey: null },
    });
    // Hand edits the Book reads but the board would refuse.
    const blank = dailyLesson([chapter('ops', '', [{ slug: 'real', body: 'Keep retries bounded.' }])], at);
    expect(board(blank)).toBe(true);
    expect(blank?.chapterTitle).toBe('ops');
    const invisibleTitle = dailyLesson([chapter('ops', '\u200b', [{ slug: 'real', body: 'Keep retries bounded.' }])], at);
    expect(board(invisibleTitle)).toBe(true);
    expect(invisibleTitle?.chapterTitle).toBe('ops');
    const longTitle = dailyLesson([chapter('ops', 'Long title '.repeat(30), [{ slug: 'real', body: 'Keep retries bounded.' }])], at);
    expect(board(longTitle)).toBe(true);
    expect(longTitle?.chapterTitle.length).toBeLessThanOrEqual(200);
    expect(longTitle?.chapterTitle.endsWith('…')).toBe(true);
    const longBody = dailyLesson([chapter('ops', 'Ops', [{ slug: 'real', body: `${'word '.repeat(1700)}\u{1F600}${'x'.repeat(200)}` }])], at);
    expect(board(longBody)).toBe(true);
    expect(longBody?.text.length).toBeLessThanOrEqual(8192);
    expect(longBody?.text.endsWith('…')).toBe(true);
    // A body with nothing visible is not a lesson; the next one is picked.
    expect(dailyLesson([chapter('ops', 'Ops', [{ slug: 'ghost', body: '\u200b\u200b' }])], at)).toBeNull();
  });
});
