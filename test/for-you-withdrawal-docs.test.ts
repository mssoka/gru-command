import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { OWNER_NOTHING_DEFAULT, ownerNoticeGuidance } from '../src/notifications/owner-language.js';

/**
 * The written standard for the narrow withdrawal route (amendments 1/2).
 *
 * This lives apart from `for-you-plain-language-boundary.test.ts` because
 * that file is overlaid by the declared `gc-570-red` fail-before scope onto a
 * base that predates `owner-language.ts`/`FOR-YOU.md`; a static import or a
 * doc read there would turn the named assertions into a collection failure.
 */
describe('FOR YOU withdrawal standard', () => {
  const read = (path: string): string => readFileSync(join(import.meta.dirname, '..', path), 'utf-8').replace(/\s+/gu, ' ');
  const doc = read('docs/FOR-YOU.md');

  it('names the route, its kind guard and its durable shape, and keeps the default line true', () => {
    // The sweep pause is producer-withdrawable; its guidance says so.
    expect(ownerNoticeGuidance('worktree-sweep-paused:lane:1')?.ifNothing).toContain('sender withdraws it');
    expect(OWNER_NOTHING_DEFAULT).toContain('answered or withdrawn');
    expect(doc).toContain(OWNER_NOTHING_DEFAULT);
    expect(doc).toContain('POST /api/notifications/{id}/withdraw');
    expect(doc).toContain('{ "by": "gru", "reason": "<non-blank>" }');
    expect(doc).toContain('gru.owner-escalation');
    expect(doc).toContain('producer-withdrawn');
    expect(doc).toContain('shared bearer proves a paired caller, not an actor');
    expect(doc).toContain('the same language boundary as the question');
    expect(doc).toContain('this route settles no stop');
    // A withdrawn card's idempotency key is a typed refusal, and the sibling
    // route/role documents say so too.
    const board = read('docs/BOARD.md');
    const role = read('roles/gru.md');
    for (const text of [board, role]) {
      expect(text).toContain('code: "withdrawn"');
      expect(text).toContain('new key');
      expect(text).toContain('already acknowledged');
    }
    expect(board).toContain('`by` must be `"gru"`');
    for (const code of ['not_withdrawable', 'decision_recorded', 'not_open', 'acknowledged']) {
      expect(doc, code).toContain(code);
    }
    // The named producer families must be the ones the code actually grants:
    // Vector's fix proposal is NOT producer-withdrawable.
    expect(doc).toContain("Vector's raids");
    expect(doc).not.toContain('raids and fixes');
    // The lessons resolution is deliberately documented as not a withdrawal.
    expect(doc).toContain("The Book of Lessons proposal's stale path is deliberately not a withdrawal");
  });
});
