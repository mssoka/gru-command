import { describe, expect, it } from 'vitest';
import type { BoardSnapshot, NotificationView, OwnerPrView, PlanBoardView } from './board-protocol.js';
import {
  liveOwnerRows,
  ownerRowsLapseAt,
  prRowLapsed,
  PR_READY_WORDS,
  prReadyChecksEvidence,
  prReadyNote,
  prReadyWords,
  LESSONS_PROPOSAL_CONSEQUENCE,
  OWNER_WINDOW_SIZE,
  planBoardRowConsequence,
  PLAN_BUILD_ROW_CONSEQUENCE,
  PLAN_CONFLICT_ROW_CONSEQUENCE,
  PLAN_ROW_CONSEQUENCE,
  decidedOptionLabel,
  isDestructiveAsk,
  kindOfAsk,
  isAnsweredNotification,
  isAnsweredRow,
  buildPlanReady,
  ownerAttention,
  ownerCounts,
  ownerHiddenLabel,
  ownerNoticeGuidance,
  ownerPendingCount,
  ownerPlanRows,
  ownerRows,
  ownerWindow,
  recommendedOptionId,
  safeOwnerLinkUrl,
  safePrUrl,
} from './owner-band.js';

function notification(id: string, overrides: Partial<NotificationView> = {}): NotificationView {
  return {
    id,
    ts: `2026-09-28T00:00:${String(10 + Number(id.slice(-2))).padStart(2, '0')}.000Z`,
    kind: 'test.notice',
    routing: 'fyi',
    severity: 'info',
    title: `Notice ${id}`,
    detail: null,
    agentId: null,
    shownAt: null,
    ackedAt: null,
    resolvedAt: null,
    resolvedBy: null,
    ...overrides,
  };
}

function pr(jobId: string, overrides: Partial<OwnerPrView> = {}): OwnerPrView {
  return {
    id: `owner-pr:${jobId}`,
    jobId,
    jobTitle: `Heist ${jobId}`,
    repo: 'demo',
    prUrl: 'https://github.com/example/demo/pull/7',
    sha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555',
    checkedAt: '2026-09-28T00:05:00.000Z',
    ...overrides,
  };
}

function snapshot(
  options: { notifications?: readonly NotificationView[]; ownerPrs?: readonly OwnerPrView[]; plans?: readonly PlanBoardView[] | null } = {},
): BoardSnapshot {
  return {
    repos: [],
    agents: [],
    notifications: options.notifications ?? [],
    unackedActionRequired: 0,
    unackedNeedsOwner: 0,
    wakes: { count: 0, lastAt: null },
    ownerPrs: options.ownerPrs,
    ...(options.plans === undefined ? {} : { plans: options.plans }),
  };
}

function plan(id: string, overrides: Partial<PlanBoardView> = {}): PlanBoardView {
  return {
    id,
    name: `Plan ${id}`,
    blueprintRevision: 1,
    shape: 'drafting',
    openQuestions: 0,
    oldestWaitingAt: null,
    updatedAt: '2026-09-28T00:20:00.000Z',
    ...overrides,
  };
}

describe('owner-band row model', () => {
  it('a no-checks ready row shows until its proof\'s validUntil and not one millisecond after; a row whose checks passed never lapses', () => {
    const until = Date.parse('2026-09-28T00:30:00.000Z');
    const base = { jobTitle: 'Heist', repo: 'demo', prUrl: 'https://github.com/example/demo/pull/7', sha: 'a'.repeat(40), checkedAt: '2026-09-28T00:20:00.000Z' };
    const noChecks: OwnerPrView = { ...base, id: 'owner-pr:nc', jobId: 'nc', noChecks: { testRun: 'passed', validUntil: new Date(until).toISOString() } };
    const green: OwnerPrView = { ...base, id: 'owner-pr:green', jobId: 'green' };
    const ids = (now: number): string[] => ownerRows(snapshot({ ownerPrs: [noChecks, green] }), now).map((row) => row.actionId).sort();
    expect(ids(until)).toEqual(['owner-pr:green', 'owner-pr:nc']);
    expect(ids(until + 1)).toEqual(['owner-pr:green']);
    expect([prRowLapsed(noChecks, until), prRowLapsed(noChecks, until + 1), prRowLapsed(green, until + 86_400_000)]).toEqual([false, true, false]);
    // The rows PLAN keeps from the last snapshot drop it the same way, and
    // the board knows the moment the rows change by the clock alone.
    const kept = ownerRows(snapshot({ ownerPrs: [noChecks, green] }), until);
    expect(liveOwnerRows(kept, until)).toBe(kept);
    expect(liveOwnerRows(kept, until + 1).map((row) => row.actionId)).toEqual(['owner-pr:green']);
    expect([ownerRowsLapseAt(kept), ownerRowsLapseAt(liveOwnerRows(kept, until + 1))]).toEqual([until + 1, null]);
  });

  it('a ready row\'s words tell green checks, "no checks + GC\'s full test run passed" and "no checks + nothing run" apart', () => {
    const validUntil = '2026-01-01T00:10:00.000Z';
    expect([prReadyWords({}), prReadyNote({}), prReadyChecksEvidence({})]).toEqual([PR_READY_WORDS, null, 'CI green at that head']);
    expect([prReadyWords({ noChecks: null }), prReadyNote({ noChecks: null })]).toEqual([PR_READY_WORDS, null]);
    const passed = { noChecks: { testRun: 'passed' as const, validUntil } };
    expect(prReadyWords(passed)).toEqual(['Reviewed and approved', 'No checks run on this pull request', 'GC\u2019s full test run passed', 'Can be merged']);
    expect(prReadyNote(passed)).toBe('No checks run on this pull request. GC\u2019s full test run passed and Perkins found no blockers.');
    expect(prReadyChecksEvidence(passed)).toBe('no checks at that head · GC test run passed');
    const nothing = { noChecks: { testRun: 'not-run' as const, validUntil } };
    expect(prReadyWords(nothing)).toEqual(['Reviewed and approved', 'No checks run on this pull request', 'No tests were run', 'Can be merged']);
    expect(prReadyNote(nothing)).toBe('No checks run on this pull request, and this repository sets no test command for GC, so nothing was run. Perkins found no blockers.');
    expect(prReadyChecksEvidence(nothing)).toBe('no checks at that head · no tests run');
  });

  it('collects ONLY unacked, unresolved needs-owner rows — machine rows, acked rows and resolved rows never enter', () => {
    const rows = ownerRows(
      snapshot({
        notifications: [
          notification('owner', { routing: 'needs-owner' }),
          notification('machine', { routing: 'action-required' }),
          notification('seen-ack', { routing: 'needs-owner', shownAt: '2026-09-28T00:00:00.000Z' }),
          notification('acked', { routing: 'needs-owner', ackedAt: '2026-09-28T00:00:30.000Z' }),
          notification('resolved', { routing: 'needs-owner', resolvedAt: '2026-09-28T00:00:30.000Z' }),
          notification('fyi', { routing: 'fyi' }),
        ],
      }),
    );
    expect(rows.map((row) => row.actionId)).toEqual(['owner-notice:owner', 'owner-notice:seen-ack']);
  });

  it('a typed owner decision is a decision row and a decided row stays visible until settled', () => {
    const decision = {
      question: 'Approve the slim contract?',
      context: 'PR256 needs an owner-controlled integration route.',
      recommendation: 'Approve.',
      reservedClass: 'scope-design',
      whyNotDelegable: 'It changes the agreed scope.',
      options: [
        { id: 'approve', label: 'Approve the slim contract', consequence: 'Gru commissions the lane.' },
        { id: 'keep', label: 'Keep the current approach', consequence: 'Nothing moves.' },
      ],
      discussion: false,
    };
    const rows = ownerRows(
      snapshot({
        notifications: [
          notification('dec', { routing: 'needs-owner', kind: 'gru.owner-escalation', decision }),
          notification('decided', {
            routing: 'needs-owner',
            kind: 'gru.owner-escalation',
            decision,
            decidedAt: '2026-09-28T00:00:40.000Z',
            decidedBy: 'web',
            decidedOption: 'approve',
          }),
          notification('legacy', { routing: 'needs-owner', kind: 'port-squat' }),
        ],
      }),
    );
    // What still needs the owner comes first; the answered row follows.
    expect(rows.map((row) => `${row.kind}:${row.actionId}`)).toEqual([
      'decision:owner-decision:dec',
      'notice:owner-notice:legacy',
      'decision:owner-decision:decided',
    ]);
    const decided = rows[2]!;
    expect(decided.kind === 'decision' ? decided.notification.decidedOption : null).toBe('approve');
    expect(decidedOptionLabel(decision, 'approve')).toBe('Approve the slim contract');
    expect(decidedOptionLabel(decision, null)).toBe('decision recorded');
    expect(decidedOptionLabel(decision, 'gone')).toBe('gone');
  });

  it('a Book of Lessons proposal is a decision row with Accept/Reject copy — never an Ack row (owner decision 2026-10-07)', () => {
    const rows = ownerRows(
      snapshot({
        notifications: [
          notification('p1', {
            routing: 'needs-owner',
            kind: 'lessons.proposal',
            ts: '2026-09-28T00:00:50.000Z',
            title: 'Book of Lessons: 2 lesson changes proposed',
          }),
          notification('p0', { routing: 'needs-owner', kind: 'lessons.proposal', resolvedAt: '2026-09-28T00:01:00.000Z' }),
          notification('stop', { routing: 'needs-owner', ts: '2026-09-28T00:00:20.000Z' }),
        ],
      }),
    );
    expect(rows.map((row) => `${row.kind}:${row.actionId}`)).toEqual(['proposal:owner-proposal:p1', 'notice:owner-notice:stop']);
    const proposal = rows[0]!;
    expect(proposal.kind === 'proposal' ? proposal.consequence : null).toBe(LESSONS_PROPOSAL_CONSEQUENCE);
    expect(LESSONS_PROPOSAL_CONSEQUENCE).toContain('Accept writes these changes into the Book of Lessons');
    expect(LESSONS_PROPOSAL_CONSEQUENCE).toContain('won’t be proposed again');
  });

  it('merges ack rows and PR rows newest-first with stable id tiebreak (deterministic across renders)', () => {
    const rows = ownerRows(
      snapshot({
        notifications: [notification('older', { routing: 'needs-owner', ts: '2026-09-28T00:00:00.000Z' })],
        ownerPrs: [pr('job-a'), pr('job-b', { checkedAt: '2026-09-27T00:00:00.000Z' })],
      }),
    );
    expect(rows.map((row) => row.actionId)).toEqual([
      'owner-pr:job-a', // 00:05 checkedAt — newest
      'owner-notice:older', // 00:00 notice
      'owner-pr:job-b', // yesterday
    ]);
  });

  it('projects a GitLab merge-request row on the same terms (the provider travels, labels are the view\'s)', () => {
    const rows = ownerRows(
      snapshot({
        ownerPrs: [pr('job-mr', { provider: 'gitlab', prUrl: 'https://gitlab.example.test/acme/platform/app/-/merge_requests/7' })],
      }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'pr',
      actionId: 'owner-pr:job-mr',
      pr: { provider: 'gitlab', prUrl: 'https://gitlab.example.test/acme/platform/app/-/merge_requests/7' },
    });
  });

  it('treats an identical ts as a deterministic tiebreak by action id (never feed order)', () => {
    const rows = ownerRows(
      snapshot({
        notifications: [notification('z-row', { routing: 'needs-owner', ts: '2026-09-28T00:00:00.000Z' })],
        ownerPrs: [pr('a-job', { checkedAt: '2026-09-28T00:00:00.000Z' })],
      }),
    );
    expect(rows.map((row) => row.actionId)).toEqual(['owner-notice:z-row', 'owner-pr:a-job']);
  });

  it('ownerPendingCount counts owed actions, never unseen rows (shownAt does not reduce it)', () => {
    const snap = snapshot({
      notifications: [
        notification('a', { routing: 'needs-owner', shownAt: '2026-09-28T00:00:00.000Z' }),
        notification('b', { routing: 'needs-owner' }),
      ],
      ownerPrs: [pr('job-a')],
    });
    expect(ownerPendingCount(snap)).toBe(3);
  });

  it('absent ownerPrs (pre-upgrade server) degrades to notice rows only — no invented ready rows', () => {
    const rows = ownerRows(snapshot({ notifications: [notification('owner', { routing: 'needs-owner' })] }));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe('notice');
  });

  it('the expander window keeps every obligation reachable and never hides more than the tail', () => {
    const many = ownerRows(
      snapshot({
        notifications: Array.from({ length: OWNER_WINDOW_SIZE + 3 }, (_, i) =>
          notification(`n${String(i).padStart(2, '0')}`, { routing: 'needs-owner' }),
        ),
      }),
    );
    const collapsed = ownerWindow(many, false);
    expect(collapsed.rows).toHaveLength(OWNER_WINDOW_SIZE);
    expect(collapsed.hidden).toBe(3);
    const expanded = ownerWindow(many, true);
    expect(expanded.rows).toHaveLength(many.length);
    expect(expanded.hidden).toBe(0);
  });
});

describe('owner-notice guidance — honest scope per kind, never parsed prose', () => {
  /** Every notice kind states why, the do-nothing outcome and the manual step
   * (issue #570) — a notice never carries one opaque sentence. */
  const expectComplete = (kind: string): { readonly whyAsked: string; readonly ifNothing: string; readonly howTo: string } => {
    const guidance = ownerNoticeGuidance(kind);
    expect(guidance, kind).not.toBeNull();
    const complete = guidance as { whyAsked: string; ifNothing: string; howTo: string };
    expect(complete.whyAsked.length, kind).toBeGreaterThan(0);
    expect(complete.ifNothing, kind).toContain('If you do nothing');
    expect(complete.howTo.length, kind).toBeGreaterThan(0);
    return complete;
  };

  it('port squats name the manual external step and the evidence that clears it', () => {
    const squat = expectComplete('port-squat');
    expect(squat.howTo).toContain('Stop the program named in Details');
    expect(squat.ifNothing).toContain('stays unable to use its port');
    expect(expectComplete('roll-port-squat').howTo).toContain('run the update again');
  });

  it('degraded decisions and enforce-gate notices name their distinct remediation', () => {
    const degraded = expectComplete('decisions.degraded.timeout');
    expect(degraded.howTo).toContain('Fix the credential or setting named in Details');
    expect(degraded.howTo).toContain('clears when the helper answers again');
    const enforceGate = expectComplete('decisions.enforce-gate.triage');
    expect(enforceGate.howTo).toContain('passing backtest evidence');
    expect(enforceGate.howTo).not.toContain('credential');
  });

  it('the frozen-service notice says nothing moves, names the restart and when it clears', () => {
    const guidance = expectComplete('service-freeze-unrecovered');
    expect(guidance.whyAsked).toContain('did not restart itself');
    expect(guidance.ifNothing).toContain('no work starts or finishes');
    expect(guidance.howTo).toContain('Restart the service with the command in Details');
    expect(guidance.howTo).toContain('clears when the app next starts');
  });

  it('the Perkins App bundle notice names the install step and the clearing evidence (#444)', () => {
    const guidance = expectComplete('perkins-app-bundle-missing');
    expect(guidance.howTo).toContain('Install the Perkins GitHub App bundle');
    expect(guidance.howTo).toContain('restart the service');
    expect(guidance.howTo).toContain('clears at the first start that resolves it');
    expect(guidance.ifNothing).toContain('GitLab merge requests are unaffected');
    expect(guidance.howTo).not.toContain('Ack');
  });

  it('sweep confirmations and blocked wakes name the manual step', () => {
    expect(expectComplete('worktree-sweep-paused:lane-a:pause-1').howTo).toContain('complete the cleanup');
    expect(expectComplete('gru.wake-blocked.n1').howTo).toContain('Restart the service');
    expect(expectComplete('gru.wake-blocked-mailbox.incident').howTo).toContain('Restart the service');
    expect(expectComplete('gru.wake-failed-escalation.job').howTo).toContain('Restart the service');
  });

  it('an informational notice says nothing is asked of you', () => {
    const legacy = expectComplete('worktree-sweep-paused');
    expect(legacy.whyAsked).toContain('Nothing is asked of you');
    expect(legacy.howTo).toContain('Gru verifies the folder state');
  });

  it('an unregistered kind has no guidance at all — never a fabricated generic line', () => {
    expect(ownerNoticeGuidance('something.brand.new')).toBeNull();
  });
});

describe('safeOwnerLinkUrl', () => {
  it('keeps only https URLs with no credentials and no alternate port; everything else renders no link', () => {
    expect(safeOwnerLinkUrl('https://github.com/x/y/pull/7')).toBe('https://github.com/x/y/pull/7');
    expect(safeOwnerLinkUrl('http://github.com/x/y/pull/7')).toBeNull();
    expect(safeOwnerLinkUrl('javascript:alert(1)')).toBeNull();
    expect(safeOwnerLinkUrl('https://user:pass@github.com/x/y/pull/7')).toBeNull();
    expect(safeOwnerLinkUrl('https://user@github.com/x/y/pull/7')).toBeNull();
    expect(safeOwnerLinkUrl('https://github.com:8443/x/y/pull/7')).toBeNull();
    expect(safeOwnerLinkUrl('https://github.com/x/y/pull/7\n')).toBeNull();
    expect(safeOwnerLinkUrl('https://github.com/x/y/pull/ 7')).toBeNull();
    expect(safeOwnerLinkUrl('https://')).toBeNull();
    expect(safeOwnerLinkUrl('')).toBeNull();
  });
});

describe('safePrUrl', () => {
  it('accepts https and rejects everything else', () => {
    expect(safePrUrl('https://github.com/x/y/pull/1')).toBe('https://github.com/x/y/pull/1');
    expect(safePrUrl('http://github.com/x/y/pull/1')).toBeNull();
    expect(safePrUrl('javascript:alert(1)')).toBeNull();
    expect(safePrUrl('https://')).toBeNull(); // no host — never a real target
    // A GitLab merge-request link follows the same https-only rule (#527).
    expect(safePrUrl('https://gitlab.example.test/acme/app/-/merge_requests/3')).toBe('https://gitlab.example.test/acme/app/-/merge_requests/3');
    expect(safePrUrl('http://gitlab.example.test/acme/app/-/merge_requests/3')).toBeNull();
    expect(safePrUrl('')).toBeNull();
    expect(safePrUrl('github.com/x/y/pull/1')).toBeNull();
  });
});

describe('owner look — kind of ask and what the pill says', () => {
  const decision = {
    question: 'Delete the 14 old worktrees?',
    context: 'They are merged and unused.',
    recommendation: null,
    reservedClass: 'destructive',
    whyNotDelegable: 'Deleting them cannot be undone.',
    options: [{ id: 'delete', label: 'Delete them', consequence: 'The folders are removed.' }],
    discussion: false,
  };

  it('names every reserved class in plain words and gives an unknown class no badge', () => {
    expect(kindOfAsk('merge')).toEqual({ icon: '🔀', label: 'Merge' });
    expect(kindOfAsk('authority-cost')).toEqual({ icon: '🔑', label: 'Access or cost' });
    expect(kindOfAsk('destructive')).toEqual({ icon: '⚠️', label: 'Can’t be undone' });
    expect(kindOfAsk('scope-design')).toEqual({ icon: '🧭', label: 'Scope or design' });
    expect(kindOfAsk('lessons')).toEqual({ icon: '📖', label: 'Lesson' });
    // Never a guessed label — and never an inherited object key.
    expect(kindOfAsk('something-new')).toBeNull();
    expect(kindOfAsk('toString')).toBeNull();
    expect(kindOfAsk('')).toBeNull();
  });

  it('only a destructive ask carries the red edge', () => {
    expect(isDestructiveAsk('destructive')).toBe(true);
    for (const other of ['merge', 'authority-cost', 'scope-design', 'lessons', 'something-new']) {
      expect(isDestructiveAsk(other), other).toBe(false);
    }
  });

  it('the pill is clear with no rows, a question while anything needs the owner, and ready for good news only', () => {
    expect(ownerAttention(ownerRows(snapshot()))).toBe('clear');
    const open = notification('n01', { routing: 'needs-owner', decision });
    const answered = notification('n02', { routing: 'needs-owner', decision, decidedAt: '2026-09-28T00:06:00.000Z', decidedOption: 'delete' });
    const notice = notification('n03', { routing: 'needs-owner', kind: 'port-squat' });
    expect(ownerAttention(ownerRows(snapshot({ notifications: [open] })))).toBe('question');
    expect(ownerAttention(ownerRows(snapshot({ notifications: [notice] })))).toBe('question');
    // A question outranks good news and answered rows beside it.
    expect(ownerAttention(ownerRows(snapshot({ notifications: [open, answered], ownerPrs: [pr('job-1')] })))).toBe('question');
    // Only ready PRs (with or without answers Gru is carrying out): good news.
    expect(ownerAttention(ownerRows(snapshot({ ownerPrs: [pr('job-1')] })))).toBe('ready');
    expect(ownerAttention(ownerRows(snapshot({ notifications: [answered], ownerPrs: [pr('job-1')] })))).toBe('ready');
    // Only answers awaiting follow-through: the ball is with Gru.
    expect(ownerAttention(ownerRows(snapshot({ notifications: [answered] })))).toBe('answered');
  });

  it('an answered decision counts as Gru\'s work: it leaves the pending count but keeps its row', () => {
    const open = notification('n01', { routing: 'needs-owner', decision });
    const answered = notification('n02', { routing: 'needs-owner', decision, decidedAt: '2026-09-28T00:06:00.000Z', decidedOption: 'delete' });
    const notice = notification('n03', { routing: 'needs-owner', kind: 'port-squat' });
    const board = snapshot({ notifications: [open, answered, notice], ownerPrs: [pr('job-1')] });
    const rows = ownerRows(board);
    // Every row is still rendered: follow-through stays visible.
    expect(rows).toHaveLength(4);
    expect(rows.filter(isAnsweredRow).map((row) => row.actionId)).toEqual(['owner-decision:n02']);
    expect(ownerCounts(rows)).toEqual({ needsYou: 3, answered: 1 });
    expect(ownerPendingCount(board)).toBe(3);
    // Only answers in hand: nothing is owed.
    const onlyAnswered = snapshot({ notifications: [answered] });
    expect(ownerCounts(ownerRows(onlyAnswered))).toEqual({ needsYou: 0, answered: 1 });
    expect(ownerPendingCount(onlyAnswered)).toBe(0);
    expect(ownerCounts([])).toEqual({ needsYou: 0, answered: 0 });
    // A notice has no decision to answer; a stray decidedAt never hides it.
    const oddNotice = notification('n04', { routing: 'needs-owner', kind: 'port-squat', decidedAt: '2026-09-28T00:07:00.000Z' });
    expect(ownerCounts(ownerRows(snapshot({ notifications: [oddNotice] })))).toEqual({ needsYou: 1, answered: 0 });
  });

  it('what still needs the owner sorts ahead of answered rows, so the window never hides an open question behind them', () => {
    const answered = (n: number) =>
      notification(`a${String(n).padStart(2, '0')}`, {
        routing: 'needs-owner',
        decision,
        decidedAt: '2026-09-28T00:09:00.000Z',
        decidedOption: 'delete',
        // Newer than the open question below.
        ts: `2026-09-28T01:00:${String(10 + n)}.000Z`,
      });
    const open = notification('n01', { routing: 'needs-owner', decision, ts: '2026-09-28T00:00:01.000Z' });
    const rows = ownerRows(snapshot({ notifications: [...[1, 2, 3, 4, 5, 6].map(answered), open] }));
    // Seven rows, one of them owed: it leads although it is the oldest.
    expect(rows[0]?.actionId).toBe('owner-decision:n01');
    expect(rows.slice(1).every(isAnsweredRow)).toBe(true);
    // Within the answered rows the order is still newest first.
    expect(rows.slice(1).map((row) => row.actionId)).toEqual([6, 5, 4, 3, 2, 1].map((n) => `owner-decision:a0${n}`));
    const window = ownerWindow(rows, false);
    expect(window.rows.map((row) => row.actionId)).toContain('owner-decision:n01');
    // The expander says what it hides: here, only an answered row.
    expect(ownerHiddenLabel(rows.slice(window.rows.length))).toBe('+1 answered');
  });

  it('the expander never lumps owed and answered rows together as "pending"', () => {
    const open = notification('n01', { routing: 'needs-owner', decision });
    const done = notification('n02', { routing: 'needs-owner', decision, decidedAt: '2026-09-28T00:06:00.000Z', decidedOption: 'delete' });
    const [openRow] = ownerRows(snapshot({ notifications: [open] }));
    const [doneRow] = ownerRows(snapshot({ notifications: [done] }));
    expect(ownerHiddenLabel([openRow!, openRow!])).toBe('+2 older pending');
    expect(ownerHiddenLabel([doneRow!])).toBe('+1 answered');
    expect(ownerHiddenLabel([openRow!, doneRow!, doneRow!])).toBe('+1 older pending · +2 answered');
  });

  it('only a typed decision with a recorded choice is answered, on a row or on a bare notification', () => {
    expect(isAnsweredNotification({ decision, decidedAt: '2026-09-28T00:06:00.000Z' })).toBe(true);
    expect(isAnsweredNotification({ decision, decidedAt: null })).toBe(false);
    expect(isAnsweredNotification({ decision })).toBe(false);
    // No decision to answer: a stray decidedAt changes nothing, for the
    // count and for the badge alike.
    expect(isAnsweredNotification({ decision: null, decidedAt: '2026-09-28T00:06:00.000Z' })).toBe(false);
    expect(isAnsweredNotification({ decidedAt: '2026-09-28T00:06:00.000Z' })).toBe(false);
  });

  it('Gru\'s pick is the producer\'s marked option, and only when it is one of the decision\'s own options', () => {
    const two = {
      ...decision,
      options: [
        { id: 'delete', label: 'Delete them', consequence: 'The folders are removed.' },
        { id: 'keep', label: 'Keep them', consequence: 'Nothing is deleted.' },
      ],
    };
    expect(recommendedOptionId({ ...two, recommendedOption: 'keep' })).toBe('keep');
    // Unmarked rows (absent or null) have no pick — never the first option.
    expect(recommendedOptionId(two)).toBeNull();
    expect(recommendedOptionId({ ...two, recommendedOption: null })).toBeNull();
    // A mark that names none of the options marks nothing.
    expect(recommendedOptionId({ ...two, recommendedOption: 'first' })).toBeNull();
    expect(recommendedOptionId({ ...two, options: [], discussion: true, recommendedOption: 'keep' })).toBeNull();
  });
});

describe('FOR YOU plan rows (#693 phase 2)', () => {
  const decision = {
    question: 'Delete the stale branch?',
    context: 'It has no open PR.',
    recommendation: 'Delete it.',
    reservedClass: 'destructive',
    whyNotDelegable: 'It cannot be undone.',
    options: [{ id: 'delete', label: 'Delete it', consequence: 'Gone for good.' }],
    discussion: false,
  };

  it('raises one row per plan whose cards wait, never one per card, and none for a plan with nothing waiting', () => {
    const pantry = plan('plan-pantry', { name: 'Pantry Pal', openQuestions: 4, oldestWaitingAt: '2026-09-28T00:03:00.000Z' });
    const single = plan('plan-single', { name: 'Invoice export', openQuestions: 1, oldestWaitingAt: '2026-09-28T00:04:00.000Z' });
    const shaping = plan('plan-shaping', { name: 'Fresh idea' });
    const agreed = plan('plan-agreed', { shape: 'agreed' });
    const rows = ownerRows(snapshot({ plans: [pantry, single, shaping, agreed] }));
    expect(rows.map((row) => row.actionId)).toEqual(['owner-plan:plan-single', 'owner-plan:plan-pantry']);
    const [first, second] = rows;
    expect(first).toMatchObject({
      kind: 'plan',
      ts: '2026-09-28T00:04:00.000Z',
      headline: 'Margo has 1 question on Invoice export',
      reason: 'questions',
      href: '/plan/plan-single?deck=1',
    });
    expect(second).toMatchObject({ kind: 'plan', headline: 'Margo has 4 questions on Pantry Pal', href: '/plan/plan-pantry?deck=1' });
    // A plan id is put in the address as one segment.
    expect(ownerPlanRows([plan('a b/c', { openQuestions: 2, oldestWaitingAt: '2026-09-28T00:03:00.000Z' })])[0]?.href).toBe('/plan/a%20b%2Fc?deck=1');
    expect(PLAN_ROW_CONSEQUENCE).toBe('Planning carries on with Margo\'s picks. The build plan waits for your answers.');
  });

  it('raises one row per open conflict card, linking to the card, and a conflict version ready names the heist', () => {
    const conflict = {
      key: 'conflict-requirement-r3-abc', part: 'requirement-R3', label: 'R3', askedAt: '2026-09-28T00:06:00.000Z',
    };
    const waited = plan('plan-pantry', {
      name: 'Pantry Pal', shape: 'agreed', blueprintRevision: 3, updatedAt: '2026-09-28T00:06:00.000Z',
      conflicts: [conflict, { ...conflict, key: 'conflict-requirement-r4-def', part: 'requirement-R4', label: 'R4', askedAt: '2026-09-28T00:07:00.000Z' }],
    });
    const rows = ownerPlanRows([waited]);
    expect(rows.map((row) => [row.reason, row.headline, row.href, row.actionId])).toEqual([
      ['conflict', 'Pantry Pal: the plan and the code disagree about R3', '/plan/plan-pantry?card=conflict-requirement-r3-abc', 'owner-plan-conflict:plan-pantry:conflict-requirement-r3-abc'],
      ['conflict', 'Pantry Pal: the plan and the code disagree about R4', '/plan/plan-pantry?card=conflict-requirement-r4-def', 'owner-plan-conflict:plan-pantry:conflict-requirement-r4-def'],
    ]);
    expect(rows.map((row) => (row.kind === 'plan' ? row.conflictLabel : null))).toEqual(['R3', 'R4']);
    expect(ownerAttention(rows)).toBe('question');
    expect(PLAN_CONFLICT_ROW_CONSEQUENCE).toBe('The heist is held until you decide it on the Plan page. The rest of the build goes on.');
    // A version written from the conflict answer names the version and the heist's change.
    const summary = { total: 5, merged: 1, ready: 0, failed: 0, held: 1, started: true, unreadable: false, approvable: true };
    const changed = plan('plan-pantry', {
      name: 'Pantry Pal', shape: 'agreed', blueprintRevision: 4, updatedAt: '2026-09-28T00:10:00.000Z', build: summary,
      conflictChange: { revision: 4, key: 'conflict-requirement-r3-abc', heistKey: 'shared-list', heistTitle: 'Shared list' },
    });
    expect(ownerPlanRows([changed])[0]).toMatchObject({
      reason: 'build', headline: 'Version 4 is ready: approve Shared list\'s change', href: '/plan/plan-pantry?build=1',
    });
  });

  it('raises a row only when the one shared answer says there is something to approve (approvable), agreed, no card waiting and a readable build', () => {
    const summary = { total: 5, merged: 3, ready: 0, failed: 1, held: 0, started: true, unreadable: false, approvable: true };
    const ready = plan('plan-pantry', { name: 'Pantry Pal', shape: 'agreed', build: summary });
    expect(buildPlanReady(ready)).toBe(true);
    expect([
      plan('a', { shape: 'drafting', build: summary }),
      plan('b', { shape: 'agreed', build: summary, openQuestions: 1, oldestWaitingAt: '2026-09-28T00:03:00.000Z' }),
      plan('c', { shape: 'agreed', build: { ...summary, approvable: false } }),
      plan('c2', { shape: 'agreed', build: { ...summary, approvable: undefined } }),
      plan('c3', { shape: 'agreed', build: { total: 5, merged: 0, ready: 0, failed: 0, held: 0, started: false, unreadable: false } }),
      plan('d', { shape: 'agreed', build: { ...summary, total: 0 } }),
      plan('e', { shape: 'agreed', build: { ...summary, unreadable: true } }),
      plan('f', { shape: 'agreed', build: null }),
      plan('g', { shape: 'agreed' }),
    ].map(buildPlanReady)).toEqual([false, false, false, false, false, false, false, false, false]);
    // One heist stopped asks for no approval, and no repository or a held
    // plan cannot be approved either: the server says approvable false.
    for (const scene of ['no repository', 'the whole plan held', 'nothing left to approve', 'one heist stopped']) {
      expect(buildPlanReady(plan(scene, { shape: 'agreed', build: { ...summary, started: scene !== 'nothing left to approve', approvable: false } })), scene).toBe(false);
    }
    expect(ownerPlanRows([ready])).toEqual([{
      kind: 'plan', actionId: 'owner-plan-build:plan-pantry', reason: 'build', ts: ready.updatedAt, plan: ready,
      headline: 'The build plan for Pantry Pal is ready', href: '/plan/plan-pantry?build=1',
    }]);
    expect(PLAN_BUILD_ROW_CONSEQUENCE).toBe('Nothing is built until you approve it. Read it, untick what should wait, then approve.');
    // Good news, as a ready pull request is: the pill says ready, not question.
    expect(ownerAttention(ownerRows(snapshot({ plans: [ready] })))).toBe('ready');
    expect(ownerAttention(ownerRows(snapshot({ plans: [ready, plan('q', { openQuestions: 1, oldestWaitingAt: '2026-09-28T00:03:00.000Z' })] })))).toBe('question');
  });

  it('counts each plan once, however many cards wait, and asks the pill for a question', () => {
    const many = plan('plan-many', { openQuestions: 7, oldestWaitingAt: '2026-09-28T00:03:00.000Z' });
    const one = plan('plan-one', { openQuestions: 1, oldestWaitingAt: '2026-09-28T00:01:00.000Z' });
    const board = snapshot({ plans: [many, one], ownerPrs: [pr('job-1')] });
    const rows = ownerRows(board);
    expect(ownerCounts(rows)).toEqual({ needsYou: 3, answered: 0 });
    expect(ownerPendingCount(board)).toBe(3);
    // A plan's cards are a question only the owner can answer, beside good news too.
    expect(ownerAttention(rows)).toBe('question');
    expect(ownerAttention(ownerRows(snapshot({ plans: [one] })))).toBe('question');
    // Never answered: the row goes when the last card is answered.
    expect(rows.some(isAnsweredRow)).toBe(false);
    expect(ownerRows(snapshot({ plans: [{ ...one, openQuestions: 0, oldestWaitingAt: null }] }))).toEqual([]);
  });

  it('places each plan row by when its oldest card was asked, in the band\'s newest-first order with the other owed rows', () => {
    const open = notification('n05', { routing: 'needs-owner', decision, ts: '2026-09-28T00:02:00.000Z' });
    const answered = notification('n06', {
      routing: 'needs-owner', decision, ts: '2026-09-28T00:09:00.000Z', decidedAt: '2026-09-28T00:09:30.000Z', decidedOption: 'delete',
    });
    const older = plan('plan-older', { openQuestions: 2, oldestWaitingAt: '2026-09-28T00:01:00.000Z', updatedAt: '2026-09-28T00:30:00.000Z' });
    const newer = plan('plan-newer', { openQuestions: 3, oldestWaitingAt: '2026-09-28T00:04:00.000Z', updatedAt: '2026-09-28T00:05:00.000Z' });
    const tied = plan('plan-alpha', { openQuestions: 1, oldestWaitingAt: '2026-09-28T00:04:00.000Z' });
    const rows = ownerRows(snapshot({
      notifications: [open, answered],
      ownerPrs: [pr('job-1', { checkedAt: '2026-09-28T00:03:00.000Z' })],
      plans: [older, newer, tied],
    }));
    // The plan's last change never moves it: only how long its cards wait.
    // An identical wait falls back to the action id; answered rows stay last.
    expect(rows.map((row) => row.actionId)).toEqual([
      'owner-plan:plan-alpha',
      'owner-plan:plan-newer',
      'owner-pr:job-1',
      'owner-decision:n05',
      'owner-plan:plan-older',
      'owner-decision:n06',
    ]);
  });

  it('raises one coral row when GC could not create an approved plan\'s repository, opening the plan, until a try succeeds', () => {
    const summary = { total: 6, merged: 0, ready: 0, failed: 0, held: 0, started: false, unreadable: false, approvable: true };
    const failure = { name: 'pantry-pal', words: 'GitHub refused to create pantry-pal: your account may not create repositories there.', failedAt: '2026-09-28T00:07:00.000Z' };
    const failed = plan('plan-pantry', { name: 'Pantry Pal', shape: 'agreed', build: summary, repoFailure: failure });
    // One row for the plan: the failure, not "ready".
    expect(ownerPlanRows([failed])).toEqual([{
      kind: 'plan', actionId: 'owner-plan-repository:plan-pantry', reason: 'repository', ts: failure.failedAt, plan: failed,
      headline: 'GC couldn\'t create pantry-pal for Pantry Pal', href: '/plan/plan-pantry?build=1',
      words: 'GitHub refused to create pantry-pal: your account may not create repositories there. Nothing was handed over.',
    }]);
    expect(ownerAttention(ownerRows(snapshot({ plans: [failed] })))).toBe('question');
    // Cards waiting come first: their row stands for the plan.
    expect(ownerPlanRows([{ ...failed, shape: 'drafting', openQuestions: 1, oldestWaitingAt: '2026-09-28T00:03:00.000Z' }])[0]?.reason).toBe('questions');
    expect(ownerPlanRows([{ ...failed, repoFailure: null }])[0]?.reason).toBe('build');
  });

  it('raises one decision board row from the metadata summary, linking to the board, beside a questions row only when other cards wait (#745)', () => {
    const board = { key: 'board-layout', question: 'How should the pantry look?', optionCount: 3, recommendedLabel: 'A list', askedAt: '2026-09-28T00:05:00.000Z', releaseCount: 2 };
    const only = plan('plan-pantry', {
      name: 'Pantry Pal', shape: 'agreed', blueprintRevision: 3, openQuestions: 1, oldestWaitingAt: board.askedAt, boards: [board],
    });
    expect(ownerPlanRows([only])).toEqual([{
      kind: 'plan', actionId: 'owner-plan-board:plan-pantry:board-layout', reason: 'board', ts: board.askedAt, plan: only,
      board, headline: 'Choose an option on Pantry Pal: How should the pantry look?',
      href: '/plan/plan-pantry?card=board-layout&board=1',
    }]);
    // The row says what this board does: the heists it releases, or that it
    // records the choice and nothing starts.
    expect(planBoardRowConsequence(2)).toBe('Pick one option, add a note if you like, then approve once to release the 2 heists it names.');
    expect(planBoardRowConsequence(1)).toBe('Pick one option, add a note if you like, then approve once to release the heist it names.');
    expect(planBoardRowConsequence(0)).toBe('Pick one option, add a note if you like, then approve it. Your choice is recorded; nothing starts.');
    expect(ownerAttention(ownerRows(snapshot({ plans: [only] })))).toBe('question');
    // Another card waiting too keeps its questions row beside the board row.
    const both = plan('plan-pantry', {
      name: 'Pantry Pal', shape: 'agreed', blueprintRevision: 3, openQuestions: 2, oldestWaitingAt: '2026-09-28T00:03:00.000Z', boards: [board],
    });
    const rows = ownerPlanRows([both]);
    expect(rows.map((row) => row.reason).sort()).toEqual(['board', 'questions']);
    expect(rows.find((row) => row.reason === 'questions')?.headline).toBe('Margo has 1 more question on Pantry Pal');
    // One FOR YOU button per plan; a conflict card still has its own row.
    const withConflict = plan('plan-pantry', {
      name: 'Pantry Pal', shape: 'agreed', blueprintRevision: 3, openQuestions: 1, oldestWaitingAt: board.askedAt, boards: [board],
      conflicts: [{ key: 'conflict-r3', part: 'requirement-R3', label: 'R3', askedAt: '2026-09-28T00:06:00.000Z' }],
    });
    expect(ownerPlanRows([withConflict]).map((row) => row.reason).sort()).toEqual(['board', 'conflict']);
  });

  it('raises no plan row when the server sends no plans or could not read them', () => {
    expect(ownerRows(snapshot())).toEqual([]);
    expect(ownerRows(snapshot({ plans: null }))).toEqual([]);
    expect(ownerRows(snapshot({ plans: [] }))).toEqual([]);
    expect(ownerPlanRows(undefined)).toEqual([]);
  });
});
