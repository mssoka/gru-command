import { describe, expect, it } from 'vitest';
import { isNotificationDecisionView, isNotificationView, isValidLessonProposal } from './board-protocol.js';
import {
  agentStateTone,
  isValidSnapshot,
  jobChipTone,
  lensChipState,
  lensChipTone,
  parseBoardServerFrame,
  type BoardSnapshot,
  type NotificationView,
} from './board-protocol.js';

/** A minimal valid snapshot; tests mutate copies to break it. */
function snapshot(): BoardSnapshot {
  return {
    repos: [
      {
        name: 'demo-repo',
        jobs: [
          {
            id: 'job-1',
            repo: 'demo-repo',
            title: 'Sample job',
            status: 'working',
            updatedAt: '2026-01-01T00:00:00.000Z',
            prUrl: null,
            prState: null,
            baseBranch: null,
            note: null,
            rounds: [
              {
                id: 'job-1-r1',
                seq: 1,
                status: 'live',
                verdict: null,
                targetRef: null,
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z',
                lensAttempts: [{ lens: 'blind', attempts: 2 }],
                blockers: 0,
                lenses: [
                  { lens: 'blind', state: 'done', agentId: 'a1', note: null, verdict: null },
                  { lens: 'edge', state: 'error', agentId: 'a2', note: 'cap', verdict: null },
                ],
              },
            ],
            lane: { branch: 'gru/job-1', sha: 'abc123', status: 'active', createdAt: '2026-01-01T00:00:00.000Z' },
            lastAgentActivity: null,
          },
        ],
      },
    ],
    agents: [
      { id: 'gru-1', role: 'gru', label: 'gru', state: 'idle', lastActivity: null, sessionFile: null, jobId: null, roundId: null, supervision: null },
    ],
    notifications: [],
    unackedActionRequired: 0,
    unackedNeedsOwner: 0,
    wakes: { count: 0, lastAt: null, deferred: { count: 0, reasons: {}, truncated: false } },
  };
}

describe('board server-frame validator', () => {
  it('accepts auth_ok, ping, snapshot, and error frames', () => {
    expect(parseBoardServerFrame({ type: 'auth_ok' })).toEqual({ type: 'auth_ok' });
    expect(parseBoardServerFrame({ type: 'ping' })).toEqual({ type: 'ping' });
    const board = parseBoardServerFrame({ type: 'board', snapshot: snapshot() });
    expect(board?.type).toBe('board');
    const error = parseBoardServerFrame({ type: 'error', message: 'bad token', fatal: true });
    expect(error).toEqual({ type: 'error', message: 'bad token', fatal: true });
  });

  it('accepts legacy absent and nullable heist metadata, rejects malformed authored names', () => {
    const board = snapshot();
    const job = board.repos[0]!.jobs[0]! as { displayName?: unknown };
    expect(isValidSnapshot(board)).toBe(true); // older server
    job.displayName = null;
    expect(isValidSnapshot(board)).toBe(true);
    job.displayName = 'Wake & alerts';
    expect(isValidSnapshot(board)).toBe(true);
    // Visible letters behind invisible formatting controls are accepted
    // raw; ignoring the controls before shortening is the renderer's
    // contract (r5 display-correctness warning).
    job.displayName = '\u200b'.repeat(24) + 'wake alerts';
    expect(isValidSnapshot(board)).toBe(true);
    job.displayName = '   ';
    expect(isValidSnapshot(board)).toBe(false);
    job.displayName = 123;
    expect(isValidSnapshot(board)).toBe(false);
    // Invisible-only names would render an empty card (G3): format and
    // combining characters alone are as bad as blank.
    job.displayName = '\u200b\u200d';
    expect(isValidSnapshot(board)).toBe(false);
    job.displayName = '\u0301\u0301';
    expect(isValidSnapshot(board)).toBe(false);
    job.displayName = '🧑\u200d🚀 launch';
    expect(isValidSnapshot(board)).toBe(true);
  });

  it('accepts an absent or null parent job (top-level heist), rejects a malformed one', () => {
    const board = snapshot();
    const job = board.repos[0]!.jobs[0]! as { id: string; parentJobId?: unknown };
    expect(isValidSnapshot(board)).toBe(true); // older server: no field
    job.parentJobId = null;
    expect(isValidSnapshot(board)).toBe(true);
    job.parentJobId = 'impl';
    expect(isValidSnapshot(board)).toBe(true);
    job.parentJobId = '  ';
    expect(isValidSnapshot(board)).toBe(false);
    job.parentJobId = 7;
    expect(isValidSnapshot(board)).toBe(false);
    job.parentJobId = job.id; // a job is never its own megaminion
    expect(isValidSnapshot(board)).toBe(false);
  });

  it('accepts absent/nullable owner-decision fields and refuses junk decisions outright', () => {
    const board = snapshot();
    const row: Record<string, unknown> = {
      id: 'n1',
      ts: '2026-01-01T00:00:00.000Z',
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Approve?',
      detail: 'evidence',
      agentId: null,
      shownAt: null,
      ackedAt: null,
      resolvedAt: null,
      resolvedBy: null,
    };
    (board as unknown as { notifications: unknown[] }).notifications = [row];
    expect(isValidSnapshot(board)).toBe(true); // pre-upgrade server: no decision fields
    row['decision'] = null;
    row['decidedAt'] = null;
    row['decidedBy'] = null;
    row['decidedOption'] = null;
    expect(isValidSnapshot(board)).toBe(true);
    row['decision'] = {
      question: 'Approve?',
      context: 'context',
      recommendation: null,
      reservedClass: 'merge',
      whyNotDelegable: 'owner-only',
      discussion: false,
      options: [{ id: 'approve', label: 'Approve', consequence: 'moves' }],
    };
    row['decidedAt'] = '2026-01-01T00:05:00.000Z';
    row['decidedBy'] = 'web';
    row['decidedOption'] = 'approve';
    expect(isValidSnapshot(board)).toBe(true);
    // A junk decision must never render as a readable question or an
    // executable option (fail closed at the boundary).
    const valid = { ...(row['decision'] as Record<string, unknown>) };
    row['decision'] = { ...valid, question: 7 };
    expect(isValidSnapshot(board)).toBe(false);
    row['decision'] = { ...valid, discussion: 'yes' };
    expect(isValidSnapshot(board)).toBe(false);
    row['decision'] = { ...valid, options: [{ id: 'approve', label: 2, consequence: 'moves' }] };
    expect(isValidSnapshot(board)).toBe(false);
    row['decision'] = { ...valid, options: 'approve' };
    expect(isValidSnapshot(board)).toBe(false);
    row['decision'] = valid;
    row['decidedOption'] = 3;
    expect(isValidSnapshot(board)).toBe(false);
    row['decidedOption'] = 'approve';
    expect(isValidSnapshot(board)).toBe(true);
  });

  it('rejects malformed frames (wrong shapes, missing fields, non-objects)', () => {
    expect(parseBoardServerFrame(null)).toBeNull();
    expect(parseBoardServerFrame('board')).toBeNull();
    expect(parseBoardServerFrame({ type: 'nope' })).toBeNull();
    expect(parseBoardServerFrame({ type: 'error', message: 'x' })).toBeNull(); // fatal missing
    expect(parseBoardServerFrame({ type: 'board' })).toBeNull(); // snapshot missing
    expect(parseBoardServerFrame({ type: 'board', snapshot: { repos: 'nope' } })).toBeNull();
  });

  it('snapshot validation catches structural drift at every level', () => {
    expect(isValidSnapshot(snapshot())).toBe(true);
    const noJobs = snapshot();
    (noJobs.repos[0] as unknown as { jobs: unknown }).jobs = 'not-an-array';
    expect(isValidSnapshot(noJobs)).toBe(false);
    const badLens = snapshot();
    (badLens.repos[0]!.jobs[0]!.rounds[0]!.lenses[0] as unknown as { state: unknown }).state = 7;
    expect(isValidSnapshot(badLens)).toBe(false);
    const missingResolution = snapshot();
    (missingResolution.notifications as unknown as Record<string, unknown>[]).push({
      id: 'n1', ts: '2026-01-01T00:00:00.000Z', severity: 'error', routing: 'action-required', title: 'incident', ackedAt: null,
    });
    expect(isValidSnapshot(missingResolution)).toBe(false);
    const badLane = snapshot();
    (badLane.repos[0]!.jobs[0] as unknown as { lane: unknown }).lane = { branch: 7, sha: 'x', status: 'active', createdAt: 'now' };
    expect(isValidSnapshot(badLane)).toBe(false);
    const badAttempts = snapshot();
    (badAttempts.repos[0]!.jobs[0]!.rounds[0] as unknown as { lensAttempts: unknown }).lensAttempts = [{ lens: 'blind', attempts: '2' }];
    expect(isValidSnapshot(badAttempts)).toBe(false);
    const badUnacked = snapshot();
    (badUnacked as unknown as { unackedActionRequired: unknown }).unackedActionRequired = 'none';
    expect(isValidSnapshot(badUnacked)).toBe(false);
    const empty: Record<string, unknown> = {};
    expect(isValidSnapshot(empty)).toBe(false);
  });

  it('needs no Jev status: a snapshot without decisions is a board, and the old field is ignored', () => {
    const current = snapshot() as unknown as Record<string, unknown>;
    expect('decisions' in current).toBe(false);
    expect(isValidSnapshot(current)).toBe(true);
    expect(parseBoardServerFrame({ type: 'board', snapshot: current })).not.toBeNull();
    // For one release the server still sends a fixed "off" field for board
    // tabs opened before the update; this page neither checks nor shows it.
    for (const decisions of [
      { enabled: false, status: 'disabled', reason: 'disabled', model: '~typesafe/jev-latest', endpoint: 'https://openrouter.ai/api/alpha/decisions', credentialPresent: false, credentialSource: 'none', checkedAt: null, incarnation: 'jev-removed', generation: 0 },
      null,
      'junk',
    ]) {
      expect(isValidSnapshot({ ...current, decisions })).toBe(true);
    }
  });

  it('rejects missing and malformed owner-bell/wake snapshot fields', () => {
    for (const field of ['unackedNeedsOwner', 'wakes'] as const) {
      const candidate = { ...snapshot() } as Record<string, unknown>;
      delete candidate[field];
      expect(parseBoardServerFrame({ type: 'board', snapshot: candidate })).toBeNull();
    }
    for (const value of [null, '1', -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      const candidate = { ...snapshot(), unackedNeedsOwner: value };
      expect(isValidSnapshot(candidate)).toBe(false);
      const wakes = { ...snapshot(), wakes: { count: value, lastAt: null } };
      expect(isValidSnapshot(wakes)).toBe(false);
    }
    for (const lastAt of [1, {}, false]) {
      expect(isValidSnapshot({ ...snapshot(), wakes: { count: 1, lastAt } })).toBe(false);
    }
  });

  it('issue #219 deferred wakes: valid present block accepted, malformed block rejected, absent tolerated', () => {
    const valid = snapshot();
    expect(isValidSnapshot(valid)).toBe(true);
    expect(isValidSnapshot({ ...valid, wakes: { count: 2, lastAt: null, deferred: { count: 5, reasons: { covered: 3, duplicate: 2 }, truncated: false } } })).toBe(true);
    // Absent deferred block: pre-upgrade server, tolerated.
    expect(isValidSnapshot({ ...valid, wakes: { count: 2, lastAt: null } })).toBe(true);
    // Malformed when present: negative count, non-numeric reason count, bad truncated type.
    expect(isValidSnapshot({ ...valid, wakes: { count: 2, lastAt: null, deferred: { count: -1, reasons: {} } } })).toBe(false);
    expect(isValidSnapshot({ ...valid, wakes: { count: 2, lastAt: null, deferred: { count: 1, reasons: { covered: 'many' } } } })).toBe(false);
    expect(isValidSnapshot({ ...valid, wakes: { count: 2, lastAt: null, deferred: { count: 1, reasons: {}, truncated: 'yes' } } })).toBe(false);
  });

  it('tolerates absent v4 blocks (pre-v4 servers) and validates present ones', () => {
    // Absent → fine (rollout tolerance). Null → fine (explicit "not wired").
    expect(isValidSnapshot(snapshot())).toBe(true);
    const nullBlocks = { ...snapshot(), build: null, silas: null, verify: null, selfHeal: null } as unknown;
    expect(isValidSnapshot(nullBlocks)).toBe(true);

    const wired = {
      ...snapshot(),
      build: {
        buildRev: 'a'.repeat(40),
        buildCommittedAt: '2026-01-01T00:00:00.000Z',
        originMainRev: 'b'.repeat(40),
        originMainCommittedAt: null,
        commitsBehind: 43,
        latestTag: 'v1.0.1',
        buildTag: 'v1.0.0',
        updateAvailable: true,
        checkedAt: '2026-01-01T00:00:00.000Z',
        checkError: null,
      },
      silas: {
        lastWakeAt: null,
        lastTickAt: null,
        lastReconcileAt: null,
        lastReconcileFailedAt: null,
        reconcileFailedNewer: false,
        lastUsefulActionAt: null,
        nextAction: null,
        openTurnSince: null,
        reconciliationsToday: 2,
        checkedAt: '2026-01-01T00:00:00.000Z',
      },
      verify: { lockInUse: true, activeRuns: 1, queuedRuns: 0, workerBudget: 8, workersPerRun: 4 },
      selfHeal: { sessionsResumed: 1, sessionsOrphaned: 0, since: null },
    } as unknown;
    expect(isValidSnapshot(wired)).toBe(true);

    // A pre-change server omits the tag triple; the roll keeps the OLD
    // process serving while the new bundle loads, so absence must pass.
    const preChange = { ...(wired as { build: Record<string, unknown> }).build };
    delete preChange['latestTag'];
    delete preChange['buildTag'];
    delete preChange['updateAvailable'];
    expect(isValidSnapshot({ ...(wired as object), build: preChange })).toBe(true);

    // A present-but-malformed block is a server bug — reject loudly.
    for (const [field, broken] of [
      ['build', { ...(wired as { build: object }).build, commitsBehind: '43' }],
      ['build', { ...(wired as { build: object }).build, updateAvailable: 'yes' }],
      ['build', { ...(wired as { build: object }).build, latestTag: 7 }],
      ['build', { ...(wired as { build: object }).build, buildTag: 7 }],
      ['build', { ...(wired as { build: object }).build, updateAvailable: true, latestTag: null }],
      ['silas', { ...(wired as { silas: object }).silas, reconciliationsToday: -1 }],
      ['silas', { ...(wired as { silas: object }).silas, reconcileFailedNewer: 'no' }],
      ['silas', { ...(wired as { silas: object }).silas, reconcileFailedNewer: undefined }],
      ['silas', { ...(wired as { silas: object }).silas, nextAction: 7 }],
      ['verify', { ...(wired as { verify: object }).verify, lockInUse: 'yes' }],
      ['selfHeal', { ...(wired as { selfHeal: object }).selfHeal, sessionsResumed: 1.5 }],
    ] as const) {
      expect(isValidSnapshot({ ...(wired as object), [field]: broken }), field).toBe(false);
    }
  });

  it('validates a present supervision block at the parse boundary (known state, boolean breaker, finite restarts; junk rejects)', () => {
    const withSupervision = (supervision: unknown): unknown => {
      const candidate = snapshot();
      (candidate.agents[0] as unknown as { supervision: unknown }).supervision = supervision;
      return candidate;
    };
    // Accept: a stopped lane with a recorded reason, a stop without one
    // (pre-reason server), the watching baseline with stopReason absent,
    // and supervision absent/null (unsupervised).
    expect(
      isValidSnapshot(withSupervision({ state: 'stopped', restarts: 2, breakerOpen: true, stopReason: 'quota_wall' })),
    ).toBe(true);
    expect(
      isValidSnapshot(withSupervision({ state: 'stopped', restarts: 0, breakerOpen: true, stopReason: null })),
    ).toBe(true);
    expect(isValidSnapshot(withSupervision({ state: 'watching', restarts: 0, breakerOpen: false }))).toBe(true);
    expect(isValidSnapshot(withSupervision(null))).toBe(true);
    expect(isValidSnapshot(withSupervision(undefined))).toBe(true);
    // Reject: a present-but-junk block is a server bug, never "no reason".
    expect(
      isValidSnapshot(withSupervision({ state: 'stopped', restarts: 0, breakerOpen: true, stopReason: 7 })),
    ).toBe(false);
    expect(
      isValidSnapshot(withSupervision({ state: 'stopped', restarts: 0, breakerOpen: true, stopReason: {} })),
    ).toBe(false);
    expect(isValidSnapshot(withSupervision('stopped'))).toBe(false);
    // Reject malformed PRESENT fields (tracked-review A9): a truthy
    // non-boolean breaker must never read as a false-live lane, an unknown
    // state is not a state, and a non-finite/negative restart count is not
    // a count.
    expect(isValidSnapshot(withSupervision({ state: 'watching', restarts: 0, breakerOpen: 1 }))).toBe(false);
    expect(isValidSnapshot(withSupervision({ state: 'stopped', restarts: 'x', breakerOpen: true }))).toBe(false);
    expect(isValidSnapshot(withSupervision({ state: 'flying', restarts: 0, breakerOpen: false }))).toBe(false);
    expect(isValidSnapshot(withSupervision({ state: 'watching', restarts: -1, breakerOpen: false }))).toBe(false);
    expect(isValidSnapshot(withSupervision({ state: 'watching', restarts: Number.NaN, breakerOpen: false }))).toBe(false);
    // The background work a replied Claude turn waits on (#471 follow-up):
    // absent on older servers, otherwise a list of strings the board joins.
    const watching = { state: 'watching', restarts: 0, breakerOpen: false };
    expect(isValidSnapshot(withSupervision({ ...watching, backgroundTasks: ['npm run dev'] }))).toBe(true);
    expect(isValidSnapshot(withSupervision({ ...watching, backgroundTasks: [] }))).toBe(true);
    expect(isValidSnapshot(withSupervision({ ...watching, backgroundTasks: 'npm run dev' }))).toBe(false);
    expect(isValidSnapshot(withSupervision({ ...watching, backgroundTasks: [7] }))).toBe(false);
  });

  it('#171 agent classification fields validate strictly at the parse boundary (unknown class/status/lastEventAt reject)', () => {
    const withAgent = (patch: Record<string, unknown>): unknown => {
      const candidate = snapshot();
      Object.assign(candidate.agents[0] as unknown as Record<string, unknown>, patch);
      return candidate;
    };
    // Accept: absent (pre-upgrade), the three known classes, a known
    // derived status, and a parseable supervision event clock.
    expect(isValidSnapshot(snapshot())).toBe(true);
    expect(isValidSnapshot(withAgent({ runtime: 'current' }))).toBe(true);
    expect(isValidSnapshot(withAgent({ runtime: 'historical' }))).toBe(true);
    expect(isValidSnapshot(withAgent({ runtime: 'unverified' }))).toBe(true);
    expect(isValidSnapshot(withAgent({ status: 'streaming' }))).toBe(true);
    expect(
      isValidSnapshot(
        withAgent({ supervision: { state: 'watching', restarts: 0, breakerOpen: false, lastEventAt: '2026-01-01T00:00:00.000Z' } }),
      ),
    ).toBe(true);
    // Reject: an unknown ownership class or display status must never be
    // silently tolerated (a junk class would render as live crew; a junk
    // status would reach the chip).
    expect(isValidSnapshot(withAgent({ runtime: 'archived' }))).toBe(false);
    expect(isValidSnapshot(withAgent({ runtime: 'CURRENT' }))).toBe(false);
    expect(isValidSnapshot(withAgent({ status: 'vibing' }))).toBe(false);
    expect(isValidSnapshot(withAgent({ status: 7 }))).toBe(false);
    // Reject: an unparseable supervision event clock would silently
    // displace the valid ledger age in the quiet counter.
    expect(
      isValidSnapshot(
        withAgent({ supervision: { state: 'watching', restarts: 0, breakerOpen: false, lastEventAt: 'not-a-date' } }),
      ),
    ).toBe(false);
  });

  it('pipeline queue: absent/null tolerated, well-formed accepted, malformed rejected', () => {
    expect(isValidSnapshot(snapshot())).toBe(true);
    expect(isValidSnapshot({ ...snapshot(), pipeline: null } as unknown)).toBe(true);
    const entry = {
      id: 'pipe-1',
      repo: 'demo-repo',
      title: 'Approved queued brief',
      priority: 5,
      enqueueSeq: 1,
      state: 'ready',
      reason: null,
      queuedAt: '2026-01-01T00:00:00.000Z',
    };
    expect(isValidSnapshot({ ...snapshot(), pipeline: { entries: [entry], pending: 1 } } as unknown)).toBe(true);
    expect(
      isValidSnapshot({
        ...snapshot(),
        pipeline: { entries: [{ ...entry, state: 'waiting', reason: 'owner hold: deciding' }], pending: 1 },
      } as unknown),
    ).toBe(true);

    // A present-but-malformed block is a server bug — reject loudly.
    for (const broken of [
      { ...entry, id: '' },
      { ...entry, state: 'parked' },
      { ...entry, priority: '5' },
      { ...entry, enqueueSeq: 0 },
      { ...entry, reason: 7 },
      { ...entry, queuedAt: null },
    ]) {
      expect(
        isValidSnapshot({ ...snapshot(), pipeline: { entries: [broken], pending: 1 } } as unknown),
        JSON.stringify(broken),
      ).toBe(false);
    }
    expect(isValidSnapshot({ ...snapshot(), pipeline: { entries: [entry], pending: -1 } } as unknown)).toBe(false);
    expect(isValidSnapshot({ ...snapshot(), pipeline: { entries: 'nope', pending: 0 } } as unknown)).toBe(false);
  });

  it('FOR YOU ownerPrs: absent/null tolerated (pre-upgrade servers), well-formed accepted, malformed rejected', () => {
    expect(isValidSnapshot(snapshot())).toBe(true);
    const nullPrs = { ...snapshot(), ownerPrs: null } as unknown;
    expect(isValidSnapshot(nullPrs)).toBe(true);

    const ready = {
      id: 'owner-pr:job-1',
      jobId: 'job-1',
      jobTitle: 'Ready heist',
      repo: 'demo-repo',
      prUrl: 'https://github.com/example/demo/pull/7',
      sha: 'a'.repeat(40),
      checkedAt: '2026-01-01T00:00:00.000Z',
    };
    expect(isValidSnapshot({ ...snapshot(), ownerPrs: [ready] } as unknown)).toBe(true);
    // #527: the provider is additive — a pre-#527 row (no provider) still
    // validates, a known provider is accepted, and an unknown one is refused
    // rather than guessed.
    expect(isValidSnapshot({ ...snapshot(), ownerPrs: [{ ...ready, provider: 'github' }] } as unknown)).toBe(true);
    expect(isValidSnapshot({ ...snapshot(), ownerPrs: [{ ...ready, provider: 'gitlab' }] } as unknown)).toBe(true);

    // Readiness is server authority: a malformed row never reaches the band.
    for (const broken of [
      { ...ready, id: '' },
      { ...ready, jobId: 7 },
      { ...ready, sha: null },
      { ...ready, checkedAt: 12 },
      { ...ready, prUrl: 'javascript:alert(1)' },
      { ...ready, provider: 'bitbucket' },
      { ...ready, provider: null },
    ]) {
      expect(isValidSnapshot({ ...snapshot(), ownerPrs: [broken] } as unknown), JSON.stringify(broken)).toBe(false);
    }
    expect(isValidSnapshot({ ...snapshot(), ownerPrs: { not: 'an array' } } as unknown)).toBe(false);
  });

  it('PLANS (#693): absent and null each pass as themselves, a well-formed list is taken, and a malformed one refuses the snapshot', () => {
    // Absent: a server from before the band. Null: one that could not read
    // the plans. Both are snapshots the board takes, and each keeps its own
    // meaning (the band reads them apart: hidden, or "could not be read").
    const absent = snapshot();
    expect('plans' in absent).toBe(false);
    expect(isValidSnapshot(absent)).toBe(true);
    expect(parseBoardServerFrame({ type: 'board', snapshot: { ...snapshot(), plans: null } })).toEqual({
      type: 'board',
      snapshot: { ...snapshot(), plans: null },
    });
    expect(isValidSnapshot({ ...snapshot(), plans: [] } as unknown)).toBe(true);

    const waiting = {
      id: 'plan-0123456789ab',
      name: 'Pantry Pal',
      blueprintRevision: 2,
      shape: 'drafting',
      openQuestions: 4,
      oldestWaitingAt: '2026-12-16T09:00:00.000Z',
      updatedAt: '2026-12-16T10:00:00.000Z',
    };
    const agreed = { ...waiting, id: 'plan-ba9876543210', name: 'Invoice export', shape: 'agreed', openQuestions: 0, oldestWaitingAt: null };
    const phaseOne = { ...waiting, id: 'plan-aaaaaaaaaaaa', shape: null, openQuestions: 0, oldestWaitingAt: null };
    const fresh = { ...waiting, id: 'plan-bbbbbbbbbbbb', blueprintRevision: 0, shape: null, openQuestions: 0, oldestWaitingAt: null };
    expect(isValidSnapshot({ ...snapshot(), plans: [waiting, agreed, phaseOne, fresh] } as unknown)).toBe(true);

    // The name takes any text the ledger reads back from plans.name, so a
    // row stored before names needed a visible character never refuses the
    // board: zero-width, combining-only, blank and untrimmed names pass.
    for (const name of ['\u200b', '\u2060', '\u0301', '\u200d\u200b', '', '  ', ' Pantry Pal ', 'x'.repeat(500)]) {
      expect(isValidSnapshot({ ...snapshot(), plans: [{ ...waiting, name }] } as unknown), JSON.stringify(name)).toBe(true);
    }

    // Malformed: a field of the wrong type, or a stage the ledger can never
    // be in. Each refuses the whole frame, as any malformed block does.
    // A decision board may wait on an agreed Blueprint (#745): valid only
    // with its metadata summary, one per plan, bounded and whole.
    const boardSummary = {
      key: 'board-layout', question: 'How should the pantry look?', optionCount: 3,
      recommendedLabel: 'A list', askedAt: '2026-12-16T09:00:00.000Z', releaseCount: 2,
    };
    const agreedBoard = { ...agreed, openQuestions: 1, oldestWaitingAt: '2026-12-16T09:00:00.000Z', boards: [boardSummary] };
    expect(isValidSnapshot({ ...snapshot(), plans: [agreedBoard] } as unknown)).toBe(true);
    for (const releaseCount of [0, 1, 12]) {
      expect(isValidSnapshot({ ...snapshot(), plans: [{ ...agreedBoard, boards: [{ ...boardSummary, releaseCount }] }] } as unknown), String(releaseCount)).toBe(true);
    }
    for (const broken of [
      { ...agreedBoard, boards: [] },
      { ...agreedBoard, boards: [boardSummary, boardSummary] },
      { ...agreedBoard, boards: [{ ...boardSummary, optionCount: 1 }] },
      { ...agreedBoard, boards: [{ ...boardSummary, optionCount: 5 }] },
      { ...agreedBoard, boards: [{ ...boardSummary, key: '' }] },
      { ...agreedBoard, boards: [{ ...boardSummary, key: 'Board Layout' }] },
      { ...agreedBoard, boards: [{ ...boardSummary, key: 'b'.repeat(65) }] },
      { ...agreedBoard, boards: [{ ...boardSummary, question: '' }] },
      { ...agreedBoard, boards: [{ ...boardSummary, question: 'q'.repeat(301) }] },
      { ...agreedBoard, boards: [{ ...boardSummary, recommendedLabel: '' }] },
      { ...agreedBoard, boards: [{ ...boardSummary, recommendedLabel: 'r'.repeat(121) }] },
      { ...agreedBoard, boards: [{ ...boardSummary, askedAt: 'yesterday' }] },
      // The heists approving the board releases, counted: what FOR YOU's row
      // says it does, from none to the most one choice releases.
      { ...agreedBoard, boards: [{ ...boardSummary, releaseCount: undefined }] },
      { ...agreedBoard, boards: [{ ...boardSummary, releaseCount: -1 }] },
      { ...agreedBoard, boards: [{ ...boardSummary, releaseCount: 1.5 }] },
      { ...agreedBoard, boards: [{ ...boardSummary, releaseCount: 13 }] },
      { ...agreedBoard, boards: [{ ...boardSummary, releaseCount: '2' }] },
      { ...agreedBoard, boards: 'one' },
      // A board summary describes a waiting card: never with zero waiting.
      { ...agreed, boards: [boardSummary] },
      { ...waiting, boards: [boardSummary], openQuestions: 0, oldestWaitingAt: null },
    ]) {
      expect(isValidSnapshot({ ...snapshot(), plans: [broken] } as unknown), JSON.stringify(broken)).toBe(false);
    }
    for (const broken of [
      { ...waiting, id: '' },
      { ...waiting, id: '   ' },
      { ...waiting, id: 7 },
      { ...waiting, name: undefined },
      { ...waiting, name: 7 },
      { ...waiting, blueprintRevision: undefined },
      { ...waiting, blueprintRevision: -1 },
      { ...waiting, blueprintRevision: 1.5 },
      // A shape comes from a drawn revision.
      { ...waiting, blueprintRevision: 0 },
      { ...waiting, shape: 'settled' },
      { ...waiting, shape: undefined },
      { ...waiting, openQuestions: -1 },
      { ...phaseOne, openQuestions: -1, oldestWaitingAt: null },
      { ...waiting, openQuestions: 1.5 },
      { ...waiting, openQuestions: '4' },
      { ...waiting, oldestWaitingAt: 'yesterday' },
      { ...waiting, oldestWaitingAt: undefined },
      { ...waiting, updatedAt: null },
      { ...waiting, updatedAt: 'yesterday' },
      // Cards wait, yet no card was asked; or one was asked and none waits.
      { ...waiting, oldestWaitingAt: null },
      { ...agreed, oldestWaitingAt: '2026-12-16T09:00:00.000Z' },
      // GC refuses an agreed Blueprint while a card waits.
      { ...waiting, shape: 'agreed' },
      'Pantry Pal',
      null,
    ]) {
      expect(isValidSnapshot({ ...snapshot(), plans: [broken] } as unknown), JSON.stringify(broken)).toBe(false);
      expect(parseBoardServerFrame({ type: 'board', snapshot: { ...snapshot(), plans: [waiting, broken] } }), JSON.stringify(broken)).toBeNull();
    }
    // The same plan twice, and a list that is not a list.
    expect(isValidSnapshot({ ...snapshot(), plans: [waiting, { ...waiting, name: 'Again' }] } as unknown)).toBe(false);
    expect(isValidSnapshot({ ...snapshot(), plans: { 'plan-0123456789ab': waiting } } as unknown)).toBe(false);
    expect(isValidSnapshot({ ...snapshot(), plans: 'none' } as unknown)).toBe(false);
  });

  it('conflict cards and the version a conflict answer wrote (#693 phase 6): optional, whole, and refused malformed', () => {
    const plan = {
      id: 'plan-0123456789ab', name: 'Pantry Pal', blueprintRevision: 4, shape: 'agreed', openQuestions: 0, oldestWaitingAt: null,
      updatedAt: '2026-12-16T10:00:00.000Z',
      conflicts: [{ key: 'conflict-requirement-r3-abc', part: 'requirement-R3', label: 'R3', askedAt: '2026-12-16T09:00:00.000Z' }],
      conflictChange: { revision: 4, key: 'conflict-requirement-r3-abc', heistKey: 'shared-list', heistTitle: 'Shared list' },
    };
    expect(isValidSnapshot({ ...snapshot(), plans: [plan] } as unknown)).toBe(true);
    for (const broken of [
      { ...plan, conflicts: [{ key: '', part: 'requirement-R3', label: 'R3', askedAt: '2026-12-16T09:00:00.000Z' }] },
      { ...plan, conflicts: [{ key: 'k', part: 'requirement-R3', label: '', askedAt: '2026-12-16T09:00:00.000Z' }] },
      { ...plan, conflicts: [{ key: 'k', part: 'requirement-R3', label: 'R3', askedAt: 'yesterday' }] },
      { ...plan, conflicts: 'none' },
      { ...plan, conflictChange: { revision: 0, key: 'k', heistKey: 'shared-list', heistTitle: 'Shared list' } },
      { ...plan, conflictChange: { revision: 4, key: 'k', heistKey: '', heistTitle: 'Shared list' } },
      { ...plan, conflictChange: { revision: 4, key: 'k', heistKey: 'shared-list' } },
    ]) {
      expect(isValidSnapshot({ ...snapshot(), plans: [broken] } as unknown), JSON.stringify(broken)).toBe(false);
    }
  });

  it('why GC could not create a plan\'s repository (#693 phase 3): absent from an older server, null, or a name and one line with its time', () => {
    const plan = {
      id: 'plan-0123456789ab', name: 'Pantry Pal', blueprintRevision: 3, shape: 'agreed', openQuestions: 0, oldestWaitingAt: null, updatedAt: '2026-12-16T09:00:00.000Z',
    };
    const failure = { name: 'pantry-pal', words: 'GitHub couldn\'t be reached: check the connection, then try again.', failedAt: '2026-12-16T09:05:00.000Z' };
    for (const fine of [plan, { ...plan, repoFailure: null }, { ...plan, repoFailure: failure }]) {
      expect(isValidSnapshot({ ...snapshot(), plans: [fine] } as unknown), JSON.stringify(fine)).toBe(true);
    }
    for (const repoFailure of [{ ...failure, name: '' }, { ...failure, words: ' ' }, { ...failure, failedAt: 'yesterday' }, { ...failure, words: undefined }, 'pantry-pal']) {
      expect(isValidSnapshot({ ...snapshot(), plans: [{ ...plan, repoFailure }] } as unknown), JSON.stringify(repoFailure)).toBe(false);
    }
  });

  it('the build numbers of a plan (#693 phase 3): absent from an older server, null without a build plan, otherwise whole counts that fit the total', () => {
    const plan = {
      id: 'plan-0123456789ab', name: 'Pantry Pal', blueprintRevision: 3, shape: 'agreed', openQuestions: 0, oldestWaitingAt: null,
      updatedAt: '2026-12-16T10:00:00.000Z',
    };
    const build = { total: 8, merged: 2, ready: 1, failed: 0, held: 1, started: true, unreadable: false };
    const unreadable = { total: 0, merged: 0, ready: 0, failed: 0, held: 0, started: false, unreadable: true };
    for (const accepted of [plan, { ...plan, build: null }, { ...plan, build }, { ...plan, build: { total: 8, merged: 0, ready: 0, failed: 0, held: 0, started: false, unreadable: false } }, { ...plan, build: { ...build, merged: 8, ready: 0, held: 0 } }, { ...plan, build: unreadable },
      // Every pull request ready for the owner counts, a dropped heist's too:
      // all 8 heists merged and one more ready.
      { ...plan, build: { ...build, merged: 8, ready: 1, held: 0 } }]) {
      expect(isValidSnapshot({ ...snapshot(), plans: [accepted] } as unknown), JSON.stringify(accepted)).toBe(true);
    }
    for (const broken of [
      { ...build, total: -1 },
      { ...build, merged: 1.5 },
      { ...build, ready: '1' },
      { ...build, failed: undefined },
      { ...build, held: null },
      { ...build, started: 'yes' },
      // Every build says whether GC can read it; one it can't has no counts.
      { ...build, unreadable: undefined },
      { ...unreadable, total: 8 },
      { ...unreadable, started: true },
      // More heists merged, failed or held than the plan has.
      { ...build, merged: 6, failed: 1, held: 2 },
      { ...unreadable, ready: 1 },
      // Nothing handed over, yet a heist is merged.
      { ...build, started: false },
      [],
      'two of eight',
    ]) {
      expect(isValidSnapshot({ ...snapshot(), plans: [{ ...plan, build: broken }] } as unknown), JSON.stringify(broken)).toBe(false);
    }
  });

  it('a draft the owner can agree (#808 A3): agreeable is a yes or a no beside approvable, absent from an older server', () => {
    const plan = {
      id: 'plan-0123456789ab', name: 'Pantry Pal', blueprintRevision: 3, shape: 'drafting', openQuestions: 0, oldestWaitingAt: null,
      updatedAt: '2026-12-16T10:00:00.000Z',
    };
    const build = { total: 8, merged: 0, ready: 0, failed: 0, held: 0, started: false, unreadable: false, approvable: false };
    for (const agreeable of [undefined, true, false]) {
      const accepted = { ...plan, build: { ...build, ...(agreeable === undefined ? {} : { agreeable }) } };
      expect(isValidSnapshot({ ...snapshot(), plans: [accepted] } as unknown), JSON.stringify(accepted)).toBe(true);
    }
    for (const agreeable of ['yes', 1, null]) {
      expect(isValidSnapshot({ ...snapshot(), plans: [{ ...plan, build: { ...build, agreeable } }] } as unknown), String(agreeable)).toBe(false);
    }
  });

  it('the plan a job builds a heist of (#693 phase 3): absent from an older server, null for none, otherwise its id and name', () => {
    const withPlan = (plan: unknown): unknown => {
      const base = snapshot();
      const [repo] = base.repos;
      return { ...base, repos: [{ ...repo!, jobs: [{ ...repo!.jobs[0]!, plan }] }] };
    };
    expect(isValidSnapshot(snapshot())).toBe(true);
    for (const accepted of [null, { id: 'plan-0123456789ab', name: 'Pantry Pal' }, { id: 'plan-0123456789ab', name: '' }]) {
      expect(isValidSnapshot(withPlan(accepted)), JSON.stringify(accepted)).toBe(true);
    }
    for (const broken of [{ id: '', name: 'Pantry Pal' }, { id: ' ', name: 'Pantry Pal' }, { id: 'plan-1' }, { name: 'Pantry Pal' }, { id: 7, name: 'x' }, 'Pantry Pal', []]) {
      expect(isValidSnapshot(withPlan(broken)), JSON.stringify(broken)).toBe(false);
    }
  });

  it('FOR YOU ownerPrs media: absent/null tolerated, head-bound captures accepted, anything stale or guessed rejected', () => {
    const sha = 'a'.repeat(40);
    const ready = {
      id: 'owner-pr:job-1', jobId: 'job-1', jobTitle: 'Ready heist', repo: 'demo-repo',
      prUrl: 'https://github.com/example/demo/pull/7', sha, checkedAt: '2026-01-01T00:00:00.000Z',
    };
    const item = { id: 'm-12345678-1234-1234-1234-123456789abc', kind: 'image', mediaType: 'image/png', role: 'after', caption: 'New card', bytes: 120 };
    const media = { headSha: sha, items: [item], superseded: 1, publication: { state: 'published', at: '2026-01-01T00:01:00.000Z', detail: null } };
    const valid = (row: unknown): boolean => isValidSnapshot({ ...snapshot(), ownerPrs: [row] } as unknown);
    expect(valid({ ...ready, media: null })).toBe(true);
    expect(valid({ ...ready, media })).toBe(true);
    expect(valid({ ...ready, media: { ...media, items: [{ ...item, kind: 'video', mediaType: 'video/webm' }] } })).toBe(true);
    // Only older-head captures: the block says so, with no publication state.
    expect(valid({ ...ready, media: { headSha: sha, items: [], superseded: 2, publication: null } })).toBe(true);
    for (const broken of [
      { ...media, headSha: 'b'.repeat(40) }, // bound to another head than the row
      { ...media, items: [{ ...item, id: 'not-a-media-id' }] },
      { ...media, items: [{ ...item, mediaType: 'image/svg+xml' }] },
      { ...media, items: [{ ...item, kind: 'video' }] }, // kind disagrees with the type
      { ...media, items: [{ ...item, role: 'during' }] },
      { ...media, items: [{ ...item, caption: '' }] },
      { ...media, superseded: -1 },
      { ...media, publication: null }, // current captures always say where they stand
      { ...media, publication: { state: 'uploaded', at: null, detail: null } },
      { headSha: sha, items: [], superseded: 0, publication: { state: 'pending', at: null, detail: null } },
    ]) {
      expect(valid({ ...ready, media: broken }), JSON.stringify(broken)).toBe(false);
    }
  });

  it('FOR YOU media coverage and GC captures: well-formed accepted, malformed rejected', () => {
    const sha = 'a'.repeat(40);
    const ready = {
      id: 'owner-pr:job-1', jobId: 'job-1', jobTitle: 'Ready heist', repo: 'demo-repo',
      prUrl: 'https://github.com/example/demo/pull/7', sha, checkedAt: '2026-01-01T00:00:00.000Z',
    };
    const item = { id: 'm-12345678-1234-1234-1234-123456789abc', kind: 'image', mediaType: 'image/png', role: 'after', caption: 'New card', bytes: 120, capturedBy: 'gc' };
    const coverage = { state: 'owed', touched: 3, paths: ['web/src/a.ts', 'web/src/b.ts'], skip: null, camera: 'failed', detail: 'shot "card" step 2 failed' };
    const valid = (media: unknown): boolean => isValidSnapshot({ ...snapshot(), ownerPrs: [{ ...ready, media }] } as unknown);
    // Owed with nothing captured: the block carries coverage only.
    expect(valid({ headSha: sha, items: [], superseded: 0, publication: null, coverage })).toBe(true);
    expect(valid({ headSha: sha, items: [], superseded: 0, publication: null, coverage: null })).toBe(true);
    expect(valid({ headSha: sha, items: [item], superseded: 0, publication: { state: 'pending', at: null, detail: null }, coverage: { ...coverage, state: 'covered', camera: 'filmed', detail: null } })).toBe(true);
    expect(valid({ headSha: sha, items: [{ ...item, capturedBy: 'minion' }], superseded: 0, publication: { state: 'pending', at: null, detail: null } })).toBe(true);
    expect(valid({ headSha: sha, items: [], superseded: 0, publication: null, coverage: { ...coverage, state: 'skipped', skip: 'no visible change', camera: null } })).toBe(true);
    expect(valid({ headSha: sha, items: [], superseded: 0, publication: null, coverage: { state: 'unknown', touched: 0, paths: [], skip: null, camera: null, detail: 'the merge base could not be found' } })).toBe(true);
    for (const broken of [
      { ...coverage, state: 'maybe' },
      { ...coverage, touched: -1 },
      { ...coverage, touched: 1 }, // lists more paths than it counts
      { ...coverage, paths: [3] },
      { ...coverage, skip: 4 },
      { ...coverage, camera: 'rolling' },
      { ...coverage, detail: {} },
    ]) {
      expect(valid({ headSha: sha, items: [], superseded: 0, publication: null, coverage: broken }), JSON.stringify(broken)).toBe(false);
    }
    expect(valid({ headSha: sha, items: [{ ...item, capturedBy: 'robot' }], superseded: 0, publication: { state: 'pending', at: null, detail: null } })).toBe(false);
  });

  it('managed repo overview: absent/null tolerated, well-formed accepted, malformed rejected', () => {
    expect(isValidSnapshot(snapshot())).toBe(true);
    expect(isValidSnapshot({ ...snapshot(), repoOverview: null } as unknown)).toBe(true);

    const run = {
      state: 'passed',
      status: 'completed',
      conclusion: 'success',
      workflow: 'CI',
      branch: 'main',
      runNumber: 12,
      url: 'https://github.com/example/demo/actions/runs/42',
      runCreatedAt: '2026-01-01T00:00:00.000Z',
      runStartedAt: '2026-01-01T00:01:00.000Z',
      runUpdatedAt: '2026-01-01T00:05:00.000Z',
    };
    const row = {
      key: 'demo',
      displayName: 'demo',
      linked: true,
      provider: 'github',
      host: 'github.com',
      link: 'https://github.com/example/demo',
      linkReason: null,
      fullName: 'example/demo',
      openPrs: 0,
      openIssues: 3,
      run,
      freshness: 'fresh',
      checkedAt: '2026-01-01T00:06:00.000Z',
      lastAttemptAt: '2026-01-01T00:06:00.000Z',
      error: null,
    };
    expect(isValidSnapshot({ ...snapshot(), repoOverview: { rows: [row] } } as unknown)).toBe(true);
    // The exact server-emitted absence shapes (no provider strings) pass.
    const absence = { ...run, status: null, conclusion: null, workflow: null, runNumber: null, runCreatedAt: null, runStartedAt: null, runUpdatedAt: null };
    for (const absent of [
      { ...row, run: { ...absence, state: 'never-run' } },
      { ...row, run: { ...absence, state: 'no-workflow' } },
      { ...row, run: { ...absence, state: 'no-branch', branch: null } },
      { ...row, run: { ...absence, state: 'unavailable' } },
    ]) {
      expect(isValidSnapshot({ ...snapshot(), repoOverview: { rows: [absent] } } as unknown), JSON.stringify(absent)).toBe(true);
    }
    expect(isValidSnapshot({ ...snapshot(), repoOverview: { rows: [] } } as unknown)).toBe(true);

    const unlinked = {
      ...row,
      linked: false,
      provider: null,
      host: null,
      link: null,
      linkReason: 'unsupported code host',
      fullName: null,
      openPrs: null,
      openIssues: null,
      run: null,
      freshness: 'unchecked',
      checkedAt: null,
      lastAttemptAt: null,
    };
    expect(isValidSnapshot({ ...snapshot(), repoOverview: { rows: [unlinked] } } as unknown)).toBe(true);
    // A GitLab row: nested groups in the full name, a pipeline run with no
    // conclusion, links on the GitLab host.
    const gitlab = {
      ...row,
      provider: 'gitlab',
      host: 'gitlab.example.com',
      link: 'https://gitlab.example.com/group/sub/project',
      fullName: 'group/sub/project',
      run: {
        ...run,
        status: 'success',
        conclusion: null,
        workflow: null,
        runNumber: 41,
        url: 'https://gitlab.example.com/group/sub/project/-/pipelines/9001',
        runStartedAt: null,
      },
    };
    expect(isValidSnapshot({ ...snapshot(), repoOverview: { rows: [gitlab] } } as unknown)).toBe(true);
    // Positive shapes the server emits that a fixture-light suite can
    // miss: a linked but never-observed row (first pass / rotation
    // window) and an aged stale row with no failure marker.
    expect(
      isValidSnapshot({
        ...snapshot(),
        repoOverview: {
          rows: [
            {
              ...row,
              freshness: 'unchecked',
              checkedAt: null,
              lastAttemptAt: null,
              openPrs: null,
              openIssues: null,
              run: null,
              error: null,
            },
          ],
        },
      } as unknown),
    ).toBe(true);
    expect(
      isValidSnapshot({
        ...snapshot(),
        repoOverview: {
          rows: [
            {
              ...row,
              freshness: 'stale',
              checkedAt: '2026-01-01T00:05:00.000Z',
              lastAttemptAt: '2026-01-01T00:05:00.000Z',
              error: null,
            },
          ],
        },
      } as unknown),
    ).toBe(true);

    // Strictness: an unknown state/freshness, a negative or fractional count,
    // a non-https or malformed URL, inconsistent link coherence or an
    // unparseable timestamp must never render.
    for (const broken of [
      { ...row, run: { ...run, state: 'vibes' } },
      { ...row, run: { ...run, url: 'javascript:alert(1)' } },
      { ...row, freshness: 'maybe' },
      { ...row, openPrs: -1 },
      { ...row, openIssues: 1.5 },
      { ...row, link: 'https://evil.example/demo' , linkReason: 'why' },
      { ...row, linked: false },
      { ...unlinked, link: 'https://github.com/example/demo' },
      { ...row, checkedAt: 'not-a-date' },
      { ...row, key: '' },
      { ...row, run: { ...run, runNumber: -2 } },
      { ...row, fullName: '' },
      { ...row, fullName: '../evil' },
      { ...row, link: 'https://github.com/other/repo' },
      { ...row, link: 'https://github.com/example/demo/extra' },
      // r2 hardening: off-host links/run URLs, empty provider strings,
      // invisible names and incoherent freshness claims never validate.
      { ...row, host: 'evil.example' },
      { ...row, run: { ...run, url: 'https://evil.example/actions/runs/42' } },
      // Credentials and alternate ports never validate (fail closed).
      { ...row, run: { ...run, url: 'https://user:secret@github.com/actions/runs/42' } },
      { ...row, run: { ...run, url: 'https://github.com:8443/actions/runs/42' } },
      { ...row, link: 'https://user:secret@github.com/example/demo' },
      // The round-1 creation stamp is required and discriminated: a
      // missing or malformed runCreatedAt rejects the run (and the row).
      { ...row, run: { ...run, runCreatedAt: undefined } },
      { ...row, run: { ...run, runCreatedAt: 'not-a-date' } },
      { ...row, run: { ...run, status: '' } },
      { ...row, run: { ...run, workflow: '' } },
      { ...row, run: { ...run, branch: '' } },
      { ...row, displayName: '\u200b' },
      { ...row, freshness: 'fresh', checkedAt: null },
      { ...row, freshness: 'unchecked' },
      { ...row, freshness: 'fresh', run: null },
      { ...row, freshness: 'fresh', openPrs: null },
      { ...row, freshness: 'fresh', error: 'HTTP 500' },
      { ...row, freshness: 'stale', checkedAt: null },
      { ...row, freshness: 'unavailable', checkedAt: '2026-01-01T00:06:00.000Z', run: null },
      { ...row, freshness: 'unavailable', checkedAt: null, run: null },
      { ...row, freshness: 'unavailable', checkedAt: null, error: null },
      // Each round-4 guard is discriminated alone: only the counts, run,
      // attempt-stamp or unchecked-data condition rejects these.
      { ...row, freshness: 'unavailable', checkedAt: null, run: null, error: 'HTTP 500' },
      { ...row, freshness: 'unavailable', checkedAt: null, openPrs: null, openIssues: null, run, error: 'HTTP 500' },
      { ...row, freshness: 'fresh', lastAttemptAt: null },
      { ...row, freshness: 'stale', lastAttemptAt: null },
      { ...row, freshness: 'unavailable', checkedAt: null, run: null, error: 'HTTP 500', lastAttemptAt: null },
      // Only the attempt-stamp guard rejects this one (counts/run/error
      // are all coherent).
      { ...row, freshness: 'unavailable', checkedAt: null, openPrs: null, openIssues: null, run: null, error: 'HTTP 500', lastAttemptAt: null },
      { ...row, linkReason: '' },
      { ...row, error: '' },
      { ...unlinked, openPrs: 2 },
      { ...unlinked, run },
      // unchecked must not carry observed data (only the data guard rejects).
      { ...row, freshness: 'unchecked', checkedAt: null, lastAttemptAt: null, run: null, error: null, openPrs: 2 },
      // An unlinked row is always never-observed.
      { ...unlinked, freshness: 'unavailable', error: 'HTTP 500', lastAttemptAt: '2026-01-01T00:06:00.000Z' },
      // Provider coherence: a linked row names a known provider, an
      // unlinked row none.
      { ...row, provider: null },
      { ...row, provider: undefined },
      { ...row, provider: 'bitbucket' },
      { ...unlinked, provider: 'gitlab' },
    ]) {
      expect(
        isValidSnapshot({ ...snapshot(), repoOverview: { rows: [broken] } } as unknown),
        JSON.stringify(broken),
      ).toBe(false);
    }
    expect(isValidSnapshot({ ...snapshot(), repoOverview: { rows: 'nope' } } as unknown)).toBe(false);
    expect(isValidSnapshot({ ...snapshot(), repoOverview: { rows: [null] } } as unknown)).toBe(false);
  });

  it('activeDecisions (issue #218): absent/null tolerated, well-formed accepted, malformed rejected', () => {
    expect(isValidSnapshot(snapshot())).toBe(true);
    const nullDecisions = { ...snapshot(), activeDecisions: null, activeDecisionCount: null } as unknown;
    expect(isValidSnapshot(nullDecisions)).toBe(true);

    const decision = {
      id: 'd-1',
      subject: 'pr:example/repo#148',
      decision: 'hold',
      by: 'gru',
      recheckAt: null,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    expect(
      isValidSnapshot({ ...snapshot(), activeDecisions: [decision], activeDecisionCount: 1 } as unknown),
    ).toBe(true);

    // A malformed decision row must fail the whole snapshot: the board
    // client discards unparseable frames, so bad rows must never slip in.
    for (const broken of [
      { ...decision, id: '' },
      { ...decision, subject: 7 },
      { ...decision, decision: '' },
      { ...decision, by: null },
      { ...decision, recheckAt: 12 },
      { ...decision, createdAt: '' },
    ]) {
      expect(
        isValidSnapshot({ ...snapshot(), activeDecisions: [broken], activeDecisionCount: 1 } as unknown),
        JSON.stringify(broken),
      ).toBe(false);
    }
    expect(isValidSnapshot({ ...snapshot(), activeDecisions: { not: 'an array' } } as unknown)).toBe(false);
    expect(isValidSnapshot({ ...snapshot(), activeDecisionCount: 1.5 } as unknown)).toBe(false);
    expect(isValidSnapshot({ ...snapshot(), activeDecisionCount: -1 } as unknown)).toBe(false);
    expect(isValidSnapshot({ ...snapshot(), activeDecisionCount: 'many' } as unknown)).toBe(false);
  });

  it('accepts prState present, null, or absent; rejects junk states', () => {
    for (const prState of ['open', 'conflicting', 'merged', null, undefined]) {
      const candidate = snapshot();
      (candidate.repos[0]!.jobs[0] as unknown as { prState: unknown }).prState = prState;
      expect(isValidSnapshot(candidate), String(prState)).toBe(true);
    }
    const junk = snapshot();
    (junk.repos[0]!.jobs[0] as unknown as { prState: unknown }).prState = 'draft';
    expect(isValidSnapshot(junk)).toBe(false);
  });

  it('accepts the needs-owner routing (the human-attention class) and still rejects unknowns', () => {
    const row: NotificationView = {
      id: 'n-owner',
      ts: '2026-09-23T00:00:00.000Z',
      kind: 'owner.request',
      routing: 'needs-owner',
      severity: 'info',
      title: 'Needs the owner',
      detail: null,
      agentId: null,
      shownAt: null,
      ackedAt: null,
      resolvedAt: null,
      resolvedBy: null,
    };
    const valid = snapshot();
    (valid.notifications as NotificationView[]).push(row);
    expect(isValidSnapshot(valid)).toBe(true);

    const unknown = snapshot();
    (unknown.notifications as unknown[]).push({ ...row, id: 'n-unknown', routing: 'mystery' });
    expect(isValidSnapshot(unknown)).toBe(false);
  });

  it('accepts a resolution detail that is text or absent and rejects anything else (#523)', () => {
    const row: NotificationView = {
      id: 'n-result',
      ts: '2026-09-23T00:00:00.000Z',
      kind: 'owner-approval.directive-abandon',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Abandon directive request req-1?',
      detail: null,
      agentId: null,
      shownAt: null,
      ackedAt: null,
      resolvedAt: '2026-09-23T00:01:00.000Z',
      resolvedBy: 'gru',
    };
    for (const resolutionDetail of [undefined, null, 'Not run: live_work\nlive lane process(es): lane-1 pid 4242']) {
      const valid = snapshot();
      (valid.notifications as unknown[]).push({ ...row, ...(resolutionDetail === undefined ? {} : { resolutionDetail }) });
      expect(isValidSnapshot(valid), String(resolutionDetail)).toBe(true);
    }
    for (const junk of [7, true, ['Not run'], { text: 'Not run' }]) {
      const invalid = snapshot();
      (invalid.notifications as unknown[]).push({ ...row, resolutionDetail: junk });
      expect(isValidSnapshot(invalid), JSON.stringify(junk)).toBe(false);
    }
  });

  it('classifies only done+canonical-notused records as unused — no prose downgrade', () => {
    // The canonical record: done + the lead's not-used note.
    expect(lensChipState({ state: 'done', note: 'not used — lead-owned whole-PR review' })).toBe('unused');
    expect(lensChipState({ state: 'done', note: 'not used' })).toBe('unused');
    // Backward compatibility: a done record without the canonical note is a pass.
    expect(lensChipState({ state: 'done', note: null })).toBe('done');
    expect(lensChipState({ state: 'done', note: 'clean — nothing found' })).toBe('done');
    // Words that merely appear in prose are not authority.
    expect(lensChipState({ state: 'done', note: 'clean — lead said not used' })).toBe('done');
    expect(lensChipState({ state: 'pending', note: 'not used — lead-owned whole-PR review' })).toBe('pending');
    expect(lensChipState({ state: 'live', note: 'not used' })).toBe('live');
    expect(lensChipState({ state: 'error', note: 'not used — provider cap' })).toBe('error');
    // Unknown state drift passes through so the defensive rendering still applies.
    expect(lensChipState({ state: 'mystery', note: null })).toBe('mystery');
  });

  it('raw unused state strings never collide with the derived unused classification', () => {
    // Schema drift: a raw record carrying the state string 'unused' is not
    // canonical — only done + the canonical note classifies as unused.
    expect(lensChipState({ state: 'unused', note: null })).toBe('unrecognized');
    expect(lensChipState({ state: 'unused', note: 'not used — prose' })).toBe('unrecognized');
    // Both drift variants keep the old defensive unknown face: '?' label
    // slot (unrecognized is not in LENS_STATE_LABEL) and the park tone —
    // never the derived unused class or the '—' marker.
    expect(lensChipTone(lensChipState({ state: 'unused', note: null }))).toBe('pp-chip--park');
    expect(lensChipTone(lensChipState({ state: 'unused', note: 'not used — prose' }))).toBe('pp-chip--park');
    expect(lensChipTone(lensChipState({ state: 'unused', note: null }))).not.toBe('pp-chip--unused');
    // Other unknown states still pass through untouched (existing behavior).
    expect(lensChipState({ state: 'mystery', note: 'not used' })).toBe('mystery');
  });

  it('tone mapping covers every chip state with a design-token class', () => {
    expect(lensChipTone('live')).toContain('work');
    expect(lensChipTone('done')).toContain('done');
    expect(lensChipTone('unused')).toBe('pp-chip--unused');
    expect(lensChipTone('unused')).not.toContain('done');
    expect(lensChipTone('error')).toContain('alert');
    expect(lensChipTone('pending')).toContain('park');
    expect(lensChipTone('anything-else')).toContain('park');
    expect(jobChipTone('in-review')).toContain('rev');
    expect(jobChipTone('merged')).toContain('done');
    expect(jobChipTone('blocked')).toContain('alert');
    // Delivered work is no longer running: it never wears the in-motion yellow.
    expect(jobChipTone('delivered')).toContain('rev');
    expect(jobChipTone('delivered')).not.toContain('work');
    expect(jobChipTone('dispatched')).toContain('work');
    expect(jobChipTone('working')).toContain('work');
    expect(jobChipTone('parked')).toContain('park');
    expect(agentStateTone('streaming')).toContain('work');
    expect(agentStateTone('error')).toContain('alert');
  });
});

describe('vector raids block (#351)', () => {
  const run = (): Record<string, unknown> => ({ repo: 'gru-command', packageDir: 'packages/web', roundsDone: 1, maxRounds: 4, startedAt: '2026-10-17T19:00:00.000Z' });
  const vector = (): Record<string, unknown> => ({
    enabled: true,
    raidMode: 'proposed',
    proposed: 1,
    queued: 0,
    running: [run()],
    capUse: [{ repo: 'gru-command', used: 1 }],
    maxRaidsPerDay: 2,
    breakIns: 1,
    fixesAwaitingOwner: 1,
  });

  it('is optional (an older server sends none), and a present block passes only with its full shape', () => {
    expect(isValidSnapshot({ ...snapshot(), vector: undefined })).toBe(true);
    expect(isValidSnapshot({ ...snapshot(), vector: null })).toBe(true);
    expect(isValidSnapshot({ ...snapshot(), vector: vector() })).toBe(true);
    expect(isValidSnapshot({ ...snapshot(), vector: { ...vector(), raidMode: 'autonomous', running: [], capUse: [] } })).toBe(true);
    // Raids off: the block says only that.
    expect(isValidSnapshot({ ...snapshot(), vector: { enabled: false, raidMode: 'proposed', maxRaidsPerDay: 2 } })).toBe(true);
  });

  it('rejects a malformed block, one field at a time: a guessed count or mode never renders', () => {
    const broken: readonly Record<string, unknown>[] = [
      { ...vector(), enabled: 'yes' },
      { ...vector(), raidMode: 'manual' },
      { ...vector(), proposed: -1 },
      { ...vector(), queued: 1.5 },
      { ...vector(), maxRaidsPerDay: null },
      { ...vector(), breakIns: undefined },
      { ...vector(), fixesAwaitingOwner: Number.NaN },
      { ...vector(), running: null },
      { ...vector(), capUse: undefined },
      { ...vector(), capUse: [{ repo: 'gru-command', used: -1 }] },
      { ...vector(), capUse: [{ repo: 7, used: 1 }] },
      { ...vector(), running: [{ ...run(), repo: 7 }] },
      { ...vector(), running: [{ ...run(), packageDir: 7 }] },
      { ...vector(), running: [{ ...run(), roundsDone: -1 }] },
      { ...vector(), running: [{ ...run(), roundsDone: '1' }] },
      { ...vector(), running: [{ ...run(), maxRounds: null }] },
      { ...vector(), running: [{ ...run(), startedAt: undefined }] },
      { ...vector(), running: [{ ...run(), startedAt: 1 }] },
      { enabled: false, raidMode: 'proposed' },
      { enabled: false, raidMode: 'manual', maxRaidsPerDay: 2 },
    ];
    for (const block of broken) expect(isValidSnapshot({ ...snapshot(), vector: block }), JSON.stringify(block)).toBe(false);
  });
});

describe('Nefario briefing-review block (GH-505)', () => {
  const review = (): Record<string, unknown> => ({
    armed: 2,
    round: 3,
    tier: 'high',
    verdictsToday: 1,
    caught: 4,
    refusalsToday: 0,
    stage: 'advisory',
  });

  it('is optional (an older server sends none) and tolerates a null block; a present one passes only with its full shape', () => {
    expect(isValidSnapshot({ ...snapshot(), briefingReview: undefined })).toBe(true);
    expect(isValidSnapshot({ ...snapshot(), briefingReview: null })).toBe(true);
    expect(isValidSnapshot({ ...snapshot(), briefingReview: review() })).toBe(true);
    expect(isValidSnapshot({ ...snapshot(), briefingReview: { ...review(), armed: 0, round: null, tier: null, stage: 'high' } })).toBe(true);
    expect(isValidSnapshot({ ...snapshot(), briefingReview: { ...review(), stage: 'high' } })).toBe(true);
    expect(isValidSnapshot({ ...snapshot(), briefingReview: { ...review(), stage: 'high+medium' } })).toBe(true);
  });

  it('rejects a malformed block, one field at a time: a guessed count or stage never renders', () => {
    const broken: readonly Record<string, unknown>[] = [
      { ...review(), armed: -1 },
      { ...review(), armed: 1.5 },
      { ...review(), armed: undefined },
      { ...review(), round: -1 },
      { ...review(), round: '3' },
      { ...review(), tier: 'critical' },
      { ...review(), tier: 3 },
      { ...review(), verdictsToday: null },
      { ...review(), caught: Number.NaN },
      { ...review(), refusalsToday: '0' },
      { ...review(), stage: 'enforce' },
      { ...review(), stage: 'medium' },
      { ...review(), stage: null },
    ];
    for (const block of broken) expect(isValidSnapshot({ ...snapshot(), briefingReview: block }), JSON.stringify(block)).toBe(false);
  });
});

describe('provider pacing mirror (server parity)', () => {
  /** A valid snapshot carrying the mirrored pacing gate block. */
  function pacingSnapshot(): Record<string, unknown> {
    return {
      ...snapshot(),
      pacing: {
        enabled: true,
        worker: {
          limit: 3,
          running: 1,
          queued: [
            {
              id: 'job-2',
              kind: 'worker',
              label: 'Job 2',
              queuedAt: '2026-01-01T00:00:01.000Z',
              reason: 'queued: 1/3 minion turns running (pacing.max_concurrent_minions)',
            },
          ],
        },
        review: { limit: 0, running: 0, queued: [] },
      },
    };
  }

  it('accepts a valid pacing gate block (queued lanes and honest reasons survive the mirror)', () => {
    const valid = pacingSnapshot();
    expect(isValidSnapshot(valid)).toBe(true);
    expect(parseBoardServerFrame({ type: 'board', snapshot: valid })).not.toBeNull();
  });

  it('rejects a malformed pacing block like every other v4 health read', () => {
    const badKind = pacingSnapshot();
    const kindEntry = (badKind.pacing as { worker: { queued: Record<string, unknown>[] } }).worker.queued[0]!;
    kindEntry.kind = 'nope';
    expect(isValidSnapshot(badKind)).toBe(false);

    const badReason = pacingSnapshot();
    const reasonEntry = (badReason.pacing as { worker: { queued: Record<string, unknown>[] } }).worker.queued[0]!;
    reasonEntry.reason = 42;
    expect(isValidSnapshot(badReason)).toBe(false);

    const badLimit = pacingSnapshot();
    (badLimit.pacing as { review: { limit: number } }).review.limit = -1;
    expect(isValidSnapshot(badLimit)).toBe(false);

    const badQueued = pacingSnapshot();
    (badQueued.pacing as { worker: { queued: unknown } }).worker.queued = 'nope';
    expect(isValidSnapshot(badQueued)).toBe(false);
  });
});

describe('lesson proposal review validator', () => {
  it('an INDEX change must have a side — a both-null entry is refused, one side passes', () => {
    const review = (entry: unknown) => ({
      id: 'prop-1',
      createdAt: '2026-10-07T00:00:00.000Z',
      notificationId: 'lp-1',
      entries: 1,
      throughSeq: 1,
      decision: null,
      recovery: null,
      chapters: [],
      index: [entry],
    });
    expect(isValidLessonProposal(review({ slug: 'ops', before: null, after: null }))).toBe(false);
    expect(isValidLessonProposal(review({ slug: 'ops', before: null, after: { summary: 'S.', tags: [] } }))).toBe(true);
  });
});

describe('owner decision view: the recommended option', () => {
  const decision = {
    question: 'Approve the slim contract?',
    context: 'The agreed scope would change.',
    recommendation: 'Approve it.',
    reservedClass: 'scope-design',
    whyNotDelegable: 'It changes the agreed scope.',
    options: [{ id: 'approve', label: 'Approve', consequence: 'Gru starts the slim plan.' }],
    discussion: false,
  };

  it('accepts a marked option, an explicit null and a row with no such field; refuses anything else', () => {
    expect(isNotificationDecisionView(decision)).toBe(true);
    expect(isNotificationDecisionView({ ...decision, recommendedOption: 'approve' })).toBe(true);
    expect(isNotificationDecisionView({ ...decision, recommendedOption: null })).toBe(true);
    for (const bad of [7, true, ['approve'], { id: 'approve' }]) {
      expect(isNotificationDecisionView({ ...decision, recommendedOption: bad }), JSON.stringify(bad)).toBe(false);
    }
  });

  it('accepts an optional https-only decision link with a short plain label and refuses anything else', () => {
    const link = { url: 'https://github.com/example/demo/pull/7', label: 'Open the payment pull request' };
    expect(isNotificationDecisionView(decision)).toBe(true);
    expect(isNotificationDecisionView({ ...decision, link })).toBe(true);
    expect(isNotificationDecisionView({ ...decision, link: { ...link, label: 'x'.repeat(120) } })).toBe(true);
    expect(isNotificationDecisionView({ ...decision, link: null })).toBe(true);
    for (const bad of [
      { ...link, url: 'http://github.com/example/demo/pull/7' },
      { ...link, url: 'javascript:alert(1)' },
      { ...link, url: 'https://user:pass@github.com/example/demo/pull/7' },
      { ...link, url: 'https://github.com:8443/example/demo/pull/7' },
      { ...link, url: 'https://github.com/example/demo/pull/7\n' },
      { ...link, url: 'https://github.com/example/demo/pull/7\t' },
      { ...link, url: 'https://github.com/example/demo/pull/ 7' },
      { ...link, url: 'https://github.com/example/demo/pull/7\u0000' },
      { ...link, url: ' https://github.com/example/demo/pull/7 ' },
      { ...link, url: null },
      { ...link, label: '' },
      { ...link, label: '   ' },
      { ...link, label: '\u200b' },
      { ...link, label: '\u0301' },
      { ...link, label: 'Open\u200bPR' },
      { ...link, label: 'Open\u202ePR' },
      { ...link, label: 'Open\tPR' },
      { ...link, label: 'Open\nPR' },
      { ...link, label: 'Open\u0007PR' },
      { ...link, label: 'x'.repeat(121) },
      { ...link, label: 7 },
      { url: link.url },
      { label: link.label },
      7,
      'https://github.com/example/demo/pull/7',
    ]) {
      expect(isNotificationDecisionView({ ...decision, link: bad }), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("FOR YOU: a card GC's own code carries out (owner 2026-12-20)", () => {
  const row = {
    id: 'n-1', ts: '2026-12-20T09:00:00.000Z', kind: 'disk.reclaim-proposal', routing: 'needs-owner', severity: 'error',
    title: 'Free disk space?', detail: null, agentId: null, shownAt: null, ackedAt: null, resolvedAt: null, resolvedBy: null,
  };

  it('takes the fact as a boolean when present, and refuses anything else', () => {
    expect(isNotificationView(row)).toBe(true);
    expect(isNotificationView({ ...row, carriedOutByGc: true })).toBe(true);
    expect(isNotificationView({ ...row, carriedOutByGc: false })).toBe(true);
    for (const bad of ['yes', 1, null, {}]) {
      expect(isNotificationView({ ...row, carriedOutByGc: bad }), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('#712: merging code Perkins passed', () => {
  const row = {
    key: 'demo', displayName: 'demo', linked: false, provider: null, host: null, link: null, linkReason: 'no remote', fullName: null,
    openPrs: null, openIssues: null, run: null, freshness: 'unchecked', checkedAt: null, lastAttemptAt: null, error: null,
  };
  const ready = {
    id: 'owner-pr:job-1', jobId: 'job-1', jobTitle: 'Ready heist', repo: 'demo-repo', prUrl: 'https://github.com/example/demo/pull/7',
    sha: 'a'.repeat(40), checkedAt: '2026-01-01T00:00:00.000Z',
  };

  it('a repository row may say whether GC merges code there by itself, and nothing else', () => {
    expect(isValidSnapshot({ ...snapshot(), repoOverview: { rows: [row] } } as unknown)).toBe(true);
    for (const merge of [null, { state: 'reviewed', label: 'Merges code Perkins passed by itself', detail: 'Code that Perkins passed …' }, { state: 'stopped', label: 'Automatic merges stopped', detail: 'GC stopped.' }]) {
      expect(isValidSnapshot({ ...snapshot(), repoOverview: { rows: [{ ...row, merge }] } } as unknown), JSON.stringify(merge)).toBe(true);
    }
    for (const merge of [{ state: 'on', label: 'x', detail: 'y' }, { state: 'reviewed', label: '', detail: 'y' }, { state: 'reviewed', label: 'x' }, 'reviewed']) {
      expect(isValidSnapshot({ ...snapshot(), repoOverview: { rows: [{ ...row, merge }] } } as unknown), JSON.stringify(merge)).toBe(false);
    }
  });

  it('a ready row may say why GC did not merge it', () => {
    expect(isValidSnapshot({ ...snapshot(), ownerPrs: [{ ...ready, autoMergeNote: 'Waits for its branch to be updated.' }] } as unknown)).toBe(true);
    expect(isValidSnapshot({ ...snapshot(), ownerPrs: [{ ...ready, autoMergeNote: null }] } as unknown)).toBe(true);
    for (const autoMergeNote of ['', '   ', 7]) {
      expect(isValidSnapshot({ ...snapshot(), ownerPrs: [{ ...ready, autoMergeNote }] } as unknown), JSON.stringify(autoMergeNote)).toBe(false);
    }
  });

  it('a ready row may rest on "no checks run" with one of its two cases; an older server\'s row without it still reads', () => {
    expect(isValidSnapshot({ ...snapshot(), ownerPrs: [ready] } as unknown)).toBe(true);
    expect(isValidSnapshot({ ...snapshot(), ownerPrs: [{ ...ready, noChecks: null }] } as unknown)).toBe(true);
    for (const testRun of ['passed', 'not-run']) {
      expect(isValidSnapshot({ ...snapshot(), ownerPrs: [{ ...ready, noChecks: { testRun, validUntil: '2026-01-01T00:10:00.000Z' } }] } as unknown), testRun).toBe(true);
    }
    for (const noChecks of [{ testRun: 'skipped', validUntil: '2026-01-01T00:10:00.000Z' }, { testRun: 'passed' }, { testRun: 'passed', validUntil: 'soon' }, 'passed', 1]) {
      expect(isValidSnapshot({ ...snapshot(), ownerPrs: [{ ...ready, noChecks }] } as unknown), JSON.stringify(noChecks)).toBe(false);
    }
  });
});

describe('game-dev fields on snapshots', () => {
  it('accepts the optional GAME DEV marker and resolved task profile, and refuses malformed values', () => {
    const board = snapshot();
    const job = board.repos[0]!.jobs[0]! as unknown as Record<string, unknown>;
    job.gameDev = true;
    job.profile = 'designer';
    job.taskProfile = { profile: 'designer', runtime: 'pi', model: 'astern/astra', thinkingLevel: 'high' };
    expect(isValidSnapshot(board)).toBe(true);
    expect(isValidSnapshot({ ...board, plans: [
      { id: 'plan-1', name: 'A game', blueprintRevision: 0, shape: null, openQuestions: 0, oldestWaitingAt: null, updatedAt: '2026-01-01T00:00:00.000Z', gameDev: true },
    ] } as unknown)).toBe(true);
    for (const bad of [
      { ...job, gameDev: false },
      { ...job, profile: '' },
      { ...job, taskProfile: { profile: 'designer', runtime: '', model: 'm', thinkingLevel: 'high' } },
      { ...job, taskProfile: 'designer' },
    ]) {
      expect(isValidSnapshot({ ...board, repos: [{ name: 'demo-repo', jobs: [bad] }] } as unknown), JSON.stringify(bad)).toBe(false);
    }
    expect(isValidSnapshot({ ...board, plans: [
      { id: 'plan-1', name: 'A game', blueprintRevision: 0, shape: null, openQuestions: 0, oldestWaitingAt: null, updatedAt: '2026-01-01T00:00:00.000Z', gameDev: false },
    ] } as unknown)).toBe(false);
  });

  it('accepts the bounded game test checklist on job rows and FOR YOU owner rows, and refuses malformed views', () => {
    const checklist = {
      version: 1, source: 'review', headSha: 'a'.repeat(40), blocked: true,
      changed: { title: 'Combat', goal: 'Fair', planName: 'Sample', verify: ['npm test'], requirementIds: ['R1'], areas: [{ area: 'sim-logic', label: 'Simulation and logic', count: 1, paths: ['src/sim/tick.ts'] }] },
      agentItems: [{ id: 'combat', label: 'Combat rules', required: true, ownerOnly: false, evidence: 'verify:full', state: 'missing' }],
      ownerItems: [{ id: 'look', label: 'Look at frames', required: true, ownerOnly: true, evidence: 'note', state: 'pending' }],
      counts: { agentRequired: 1, agentPassed: 0, agentFailed: 0, agentMissing: 1, ownerTotal: 1, ownerWaived: 0, ownerPending: 1 },
    };
    const board = snapshot();
    const job = board.repos[0]!.jobs[0]! as unknown as Record<string, unknown>;
    job.testChecklist = checklist;
    expect(isValidSnapshot(board)).toBe(true);
    const ready = { id: 'owner-pr:job-1', jobId: 'job-1', jobTitle: 'Ready', repo: 'demo-repo', prUrl: 'https://github.com/example/demo/pull/7', sha: 'a'.repeat(40), checkedAt: '2026-01-01T00:00:00.000Z', testChecklist: checklist };
    expect(isValidSnapshot({ ...board, ownerPrs: [ready] } as unknown)).toBe(true);
    for (const bad of [
      { ...checklist, version: 2 },
      { ...checklist, agentItems: [{ ...checklist.agentItems[0], state: 'unknown' }] },
      { ...checklist, counts: { ...checklist.counts, ownerTotal: -1 } },
    ]) {
      expect(isValidSnapshot({ ...board, repos: [{ name: 'demo-repo', jobs: [{ ...job, testChecklist: bad }] }] } as unknown), JSON.stringify(bad)).toBe(false);
    }
  });
});
