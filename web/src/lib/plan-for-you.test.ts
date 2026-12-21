import { describe, expect, it } from 'vitest';
import type { OwnerPrView, PlanBoardView } from './board-protocol.js';
import { PLAN_BUILD_ROW_CONSEQUENCE, PLAN_CONFLICT_ROW_CONSEQUENCE, PLAN_ROW_CONSEQUENCE, ownerPlanRows, type OwnerPrRow, type OwnerRow } from './owner-band.js';
import {
  AGREE_ROW_CONSEQUENCE,
  PR_READY_WORDS,
  agreeBandLine,
  agreeWaits,
  answerStays,
  approvalAnswerWords,
  bandAge,
  bandLine,
  bandLines,
  buildMoreWords,
  countsWithAgree,
  countAnnouncement,
  deckAnswerWords,
  forYouHeadline,
  ownerRowPlanId,
  pickerCountWords,
  planOwnerRows,
  roomCounts,
  type AgreeWaitsFacts,
  type BandAnswer,
} from './plan-for-you.js';

const PANTRY = 'plan-0000000000a1';
const INVOICE = 'plan-0000000000b2';
const GARDEN = 'plan-0000000000c3';

function plan(id: string, name: string, extra: Partial<PlanBoardView> = {}): PlanBoardView {
  return { id, name, blueprintRevision: 3, shape: 'agreed', openQuestions: 0, oldestWaitingAt: null, updatedAt: '2026-12-19T09:00:00.000Z', build: null, ...extra };
}

function prRow(jobId: string, planOf: { id: string; name: string } | null, extra: Partial<OwnerPrView> = {}): OwnerPrRow {
  const pr: OwnerPrView = {
    id: `owner-pr:${jobId}`, jobId, jobTitle: `Heist ${jobId}`, repo: 'pantry-pal', prUrl: `https://github.com/acme/pantry-pal/pull/${jobId}`,
    sha: 'a'.repeat(40), checkedAt: '2026-12-19T09:58:00.000Z', plan: planOf, ...extra,
  };
  return { kind: 'pr', actionId: pr.id, ts: pr.checkedAt, pr };
}

function decisionRow(id: string, decided: boolean): OwnerRow {
  const notification = {
    id, ts: '2026-12-19T09:00:00.000Z', kind: 'gru.decision', routing: 'needs-you', severity: 'info', title: 'Pick one', detail: null, agentId: null, shownAt: null, ackedAt: null,
    decision: { question: 'Which?', options: [{ id: 'a', label: 'A' }], recommendedOption: null, reservedClass: 'scope-design' },
    decidedAt: decided ? '2026-12-19T09:01:00.000Z' : null,
  };
  return { kind: 'decision', actionId: id, ts: notification.ts, notification, decision: notification.decision } as unknown as OwnerRow;
}

/** Pantry Pal: three cards and a board; Invoice export: a conflict card;
 * Garden: a build plan ready to approve (no card open). */
function rows(): readonly OwnerRow[] {
  const pantry = plan(PANTRY, 'Pantry Pal', {
    openQuestions: 3, oldestWaitingAt: '2026-12-19T09:45:00.000Z',
    boards: [{ key: 'layout', question: 'How should the pantry look?', optionCount: 3, recommendedLabel: 'A list', askedAt: '2026-12-19T09:50:00.000Z', releaseCount: 2 }],
  });
  const invoice = plan(INVOICE, 'Invoice export', { conflicts: [{ key: 'conflict-r3', part: 'requirement-R3', label: 'R3', askedAt: '2026-12-19T09:40:00.000Z' }] });
  const garden = plan(GARDEN, 'Garden', { build: { total: 5, merged: 0, ready: 0, failed: 0, held: 0, started: false, unreadable: false, approvable: true } });
  return [...ownerPlanRows([pantry, invoice, garden]), prRow('j1', { id: PANTRY, name: 'Pantry Pal' }), prRow('j2', null), decisionRow('d1', false), decisionRow('d2', true)];
}

describe('FOR YOU on PLAN: which of BUILD\'s rows are a plan\'s', () => {
  it('gives a plan row its plan, a ready pull request its plan when a plan made its heist, and the rest none', () => {
    const all = rows();
    expect(all.map((row) => [row.kind, ownerRowPlanId(row)])).toEqual([
      ['plan', PANTRY], ['plan', PANTRY], ['plan', INVOICE], ['plan', GARDEN], ['pr', PANTRY], ['pr', null], ['decision', null], ['decision', null],
    ]);
    expect(planOwnerRows(all, PANTRY).map((row) => (row.kind === 'plan' ? row.reason : row.kind))).toEqual(['board', 'questions', 'pr']);
    expect(planOwnerRows(all, GARDEN).map((row) => (row.kind === 'plan' ? row.reason : row.kind))).toEqual(['build']);
    expect(planOwnerRows(all, INVOICE).map((row) => (row.kind === 'plan' ? row.reason : row.kind))).toEqual(['conflict']);
    expect(planOwnerRows(all, 'plan-ffffffffffff')).toEqual([]);
  });

  it('counts for the tabs and the picker: BUILD all it lists but an answered decision, PLAN the plans\' rows, each plan its own; an answer given here stops counting at once', () => {
    const all = rows();
    const counts = roomCounts(all);
    expect([counts.plan, counts.build, [...counts.byPlan]]).toEqual([5, 7, [[PANTRY, 3], [INVOICE, 1], [GARDEN, 1]]]);
    const board = planOwnerRows(all, PANTRY).find((row) => row.kind === 'plan' && row.reason === 'board')!;
    const after = roomCounts(all, new Set([board.actionId]));
    expect([after.plan, after.build, after.byPlan.get(PANTRY)]).toEqual([4, 6, 2]);
    // A plan with nothing is absent: the picker says "nothing waits".
    const none = roomCounts([]);
    expect([none.plan, none.build, none.byPlan.size]).toEqual([0, 0, 0]);
  });
});

describe('FOR YOU on PLAN: a draft to agree (#808)', () => {
  const facts = (agree: { ready: boolean; words: string | null } | null | undefined, more: Partial<AgreeWaitsFacts> = {}): AgreeWaitsFacts => ({
    planId: PANTRY,
    planning: true,
    blueprint: { revision: 3, createdAt: '2026-12-19T09:52:00.000Z', shape: 'drafting' },
    build: { planId: PANTRY, revision: 3, ...(agree === undefined ? {} : { agree }) },
    ...more,
  });

  it('waits only while the latest version is a draft and GC\'s view of that same version says it can be agreed', () => {
    expect(agreeWaits(facts({ ready: true, words: null }))).toEqual({ actionId: `plan-agree:${PANTRY}:3`, revision: 3, since: '2026-12-19T09:52:00.000Z', named: 'The Blueprint waits for you to agree it.' });
    expect([
      agreeWaits(facts({ ready: false, words: 'A card waits.' })),
      agreeWaits(facts(null)),
      // A GC from before the press sends no agree: nothing waits, as before.
      agreeWaits(facts(undefined)),
      agreeWaits(facts({ ready: true, words: null }, { planning: false })),
      agreeWaits(facts({ ready: true, words: null }, { blueprint: { revision: 3, createdAt: 't', shape: 'agreed' } })),
      agreeWaits(facts({ ready: true, words: null }, { blueprint: null })),
      agreeWaits(facts({ ready: true, words: null }, { build: null })),
      // GC's view of another version, or another plan, says nothing of this one.
      agreeWaits(facts({ ready: true, words: null }, { build: { planId: PANTRY, revision: 2, agree: { ready: true, words: null } } })),
      agreeWaits(facts({ ready: true, words: null }, { build: { planId: INVOICE, revision: 3, agree: { ready: true, words: null } } })),
    ]).toEqual([null, null, null, null, null, null, null, null, null]);
  });

  it('is a green line among BUILD\'s rows, newest first, opening the build plan, and counts where the build plan to approve counts', () => {
    const agree = agreeWaits(facts({ ready: true, words: null }))!;
    const line = agreeBandLine(agree, 'Pantry Pal');
    expect([line.kind, line.tone, line.chip, line.title, line.sub, line.action, line.hide, line.short, line.cardKey, line.href, bandAge(line, Date.parse('2026-12-19T10:02:00.000Z'))]).toEqual([
      'agree', 'ready', 'Blueprint', 'The Blueprint for Pantry Pal waits for you to agree it', AGREE_ROW_CONSEQUENCE, 'Open the build plan', 'Hide the build plan', 'Open', null, null, 'ready 10m',
    ]);
    // BUILD's rows newest first: 09:58, 09:50, 09:45.
    const own = planOwnerRows(rows(), PANTRY);
    const sorted = [own[2]!, own[0]!, own[1]!];
    expect(bandLines(sorted, agree, 'Pantry Pal').map((entry) => entry.kind)).toEqual(['pr', 'agree', 'board', 'questions']);
    expect(bandLines(sorted, { ...agree, since: '2026-12-19T10:30:00.000Z' }, 'Pantry Pal').map((entry) => entry.kind)).toEqual(['agree', 'pr', 'board', 'questions']);
    expect(bandLines(sorted, { ...agree, since: '2026-12-19T08:00:00.000Z' }, 'Pantry Pal').map((entry) => entry.kind)).toEqual(['pr', 'board', 'questions', 'agree']);
    expect(bandLines(sorted, null, 'Pantry Pal').map((entry) => entry.kind)).toEqual(['pr', 'board', 'questions']);
    // The PLAN tab and the picker count it; BUILD's band does not list it.
    const counts = roomCounts(rows());
    const withIt = countsWithAgree(counts, GARDEN, { ...agree, actionId: `plan-agree:${GARDEN}:3` });
    expect([withIt.plan, withIt.build, [...withIt.byPlan]]).toEqual([6, 7, [[PANTRY, 3], [INVOICE, 1], [GARDEN, 2]]]);
    const fresh = countsWithAgree(roomCounts([]), PANTRY, agree);
    expect([fresh.plan, fresh.build, [...fresh.byPlan]]).toEqual([1, 0, [[PANTRY, 1]]]);
    expect([countsWithAgree(counts, PANTRY, null), countsWithAgree(counts, null, agree)]).toEqual([counts, counts]);
  });
});

describe('FOR YOU on PLAN: the band\'s words', () => {
  it('says how many things wait in the plan, and "else" once an answer of the owner\'s shows yellow', () => {
    expect(forYouHeadline(1, 'Pantry Pal', false)).toBe('1 thing waits on you in Pantry Pal');
    expect(forYouHeadline(3, 'Pantry Pal', false)).toBe('3 things wait on you in Pantry Pal');
    expect(forYouHeadline(0, 'Pantry Pal', false)).toBe('Nothing waits on you in Pantry Pal');
    expect(forYouHeadline(0, 'Pantry Pal', true)).toBe('Nothing else waits on you in Pantry Pal');
    expect(countAnnouncement(2, 'Pantry Pal')).toBe('2 things wait on you in Pantry Pal.');
    expect(countAnnouncement(0, 'Pantry Pal')).toBe('Nothing waits on you in Pantry Pal.');
  });

  it('links to the rest of BUILD only when BUILD holds more than this plan\'s rows', () => {
    expect(buildMoreWords(0, true)).toBeNull();
    expect(buildMoreWords(1, true)).toBe('1 more waits on you in BUILD');
    expect(buildMoreWords(3, true)).toBe('3 more wait on you in BUILD');
    // On the dashed line nothing here waits: not "more".
    expect(buildMoreWords(2, false)).toBe('2 in BUILD');
  });

  it('folds each of BUILD\'s rows to one line with BUILD\'s words, one button, and the card the deck or the board opens at', () => {
    const lines = [...planOwnerRows(rows(), PANTRY), ...planOwnerRows(rows(), GARDEN)].map(bandLine);
    expect(lines.map((line) => [line.kind, line.tone, line.chip, line.sub, line.action, line.hide, line.short, line.cardKey])).toEqual([
      ['board', 'question', 'Decision board', '3 options · Recommended: A list', 'Review the board', 'Hide the board', 'Review', 'layout'],
      ['questions', 'question', 'Questions', PLAN_ROW_CONSEQUENCE, 'Answer the questions', null, 'Answer', null],
      ['pr', 'ready', 'Merge', PR_READY_WORDS.join(' · '), 'Open PR ↗', null, 'PR ↗', null],
      ['build', 'ready', 'Build plan', PLAN_BUILD_ROW_CONSEQUENCE, 'Open the build plan', 'Hide the build plan', 'Open', null],
    ]);
    expect(lines[2]!.title).toBe('Heist j1 is ready to merge');
    expect(lines[2]!.href).toBe('https://github.com/acme/pantry-pal/pull/j1');
    const conflict = bandLine(planOwnerRows(rows(), INVOICE)[0]!);
    expect([conflict.kind, conflict.chip, conflict.sub, conflict.action, conflict.cardKey]).toEqual(['conflict', 'Plan conflict', PLAN_CONFLICT_ROW_CONSEQUENCE, 'Open the card', 'conflict-r3']);
    // A GitLab heist opens a merge request; a link that is not https opens nothing.
    const gitlab = bandLine(prRow('j3', { id: PANTRY, name: 'Pantry Pal' }, { provider: 'gitlab', prUrl: 'javascript:alert(1)' }));
    expect([gitlab.action, gitlab.short, gitlab.href]).toEqual(['Open MR ↗', 'MR ↗', null]);
  });

  it('a heist whose pull request runs no checks says so on its line, and which of its two cases, never "Checks are green"', () => {
    const validUntil = '2026-12-19T10:10:00.000Z';
    const passed = bandLine(prRow('j4', { id: PANTRY, name: 'Pantry Pal' }, { noChecks: { testRun: 'passed', validUntil } }));
    expect(passed.sub).toBe('Reviewed and approved · No checks run on this pull request · GC\u2019s full test run passed · Can be merged');
    const nothing = bandLine(prRow('j5', { id: PANTRY, name: 'Pantry Pal' }, { noChecks: { testRun: 'not-run', validUntil } }));
    expect(nothing.sub).toBe('Reviewed and approved · No checks run on this pull request · No tests were run · Can be merged');
    expect([passed.sub, nothing.sub].some((sub) => sub.includes('Checks are green'))).toBe(false);
  });

  it('says each line\'s age the way BUILD does: waiting, ready, failed, or checked … ago', () => {
    const now = Date.parse('2026-12-19T10:00:00.000Z');
    const lines = [...planOwnerRows(rows(), PANTRY), ...planOwnerRows(rows(), GARDEN)].map(bandLine);
    expect(lines.map((line) => bandAge(line, now))).toEqual(['waiting 10m', 'waiting 15m', 'checked 2m ago', 'ready 1h']);
    const failed = ownerPlanRows([plan(PANTRY, 'Pantry Pal', { repoFailure: { name: 'pantry-pal', words: 'GitHub refused to create pantry-pal.', failedAt: '2026-12-19T09:30:00.000Z' } })]);
    const repository = failed.map(bandLine).find((line) => line.kind === 'repository')!;
    expect([repository.sub, bandAge(repository, now)]).toEqual(['GitHub refused to create pantry-pal. Nothing was handed over.', 'failed 30m']);
  });
});

describe('FOR YOU on PLAN: an answer given here, yellow until GC takes it on', () => {
  const answer = (who: BandAnswer['who'], handed: readonly string[] = []): BandAnswer => ({ actionId: 'a', chip: 'Questions', who, words: 'w', handed, at: 't' });

  it('stays while the snapshot still lists the row, then while Margo has the answers to read or a handed-over heist has not started', () => {
    expect(answerStays(answer('Margo'), { listed: true, margoBusy: false, notStarted: 0 })).toBe(true);
    expect(answerStays(answer('Margo'), { listed: false, margoBusy: true, notStarted: 0 })).toBe(true);
    expect(answerStays(answer('Margo'), { listed: false, margoBusy: false, notStarted: 0 })).toBe(false);
    expect(answerStays(answer('GC', ['shared-list']), { listed: false, margoBusy: true, notStarted: 1 })).toBe(true);
    expect(answerStays(answer('GC', ['shared-list']), { listed: false, margoBusy: true, notStarted: 0 })).toBe(false);
    // An approval that handed nothing over goes when the row does.
    expect(answerStays(answer('GC'), { listed: false, margoBusy: true, notStarted: 3 })).toBe(false);
  });

  it('words a deck sitting, an approval and the picker\'s count', () => {
    expect(deckAnswerWords(1)).toBe('You answered a card. Margo reads your answers next.');
    expect(deckAnswerWords(3)).toBe('You answered 3 cards. Margo reads your answers next.');
    expect(approvalAnswerWords('GC hands 2 heists to the minions.', 'A list')).toBe('You chose “A list”. GC hands 2 heists to the minions.');
    expect(approvalAnswerWords('GC hands 2 heists to the minions.', null)).toBe('GC hands 2 heists to the minions.');
    expect([pickerCountWords(2, true), pickerCountWords(0, true), pickerCountWords(undefined, true), pickerCountWords(2, false)]).toEqual([' · 2 for you', ' · nothing waits', ' · nothing waits', '']);
  });
});
