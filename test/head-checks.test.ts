import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { BoardEngine } from '../src/board/engine.js';
import { ownerReadyFact, ownerReadyRow, type OwnerReadyJob } from '../src/board/owner-actions.js';
import {
  GhApiError,
  GitHubSignalPoll,
  type GhApiPort,
  type GhCheckRun,
  type GhHeadChecks,
  type GhPull,
  type GitHubPollNotifications,
  type RepoRef,
} from '../src/dispatch/github-poll.js';
import { HEAD_CHECKS_EVENT, HeadChecksWatch, readNoChecksProof, type FullVerifyDeclared } from '../src/dispatch/head-checks.js';
import type { AutoMergeStep } from '../src/dispatch/auto-merge.js';

/**
 * A reviewed, mergeable pull request with NO GitHub checks reaches FOR YOU
 * (live case 2026-12-20, PR #810 of a repository whose pull requests run no
 * checks): "no checks" is an observed fact read after the approval, GC's
 * own full run at the head is the proof of green where the head declares
 * one, and a late check, a stale read, statuses or a failed read never
 * leave a row standing.
 */

const HEAD = '9faab6fcfa455ce7ec84e8466761123ee454467e';
const NEXT = '1111222233334444555566667777888899990000';
const REREAD = 5 * 60_000;

function prUrl(number: number): string {
  return `https://github.com/acme/game/pull/${String(number)}`;
}

class Notifications implements GitHubPollNotifications {
  postIncident(input: unknown): unknown {
    return input;
  }
}

/** GitHub as the poll and the head-check read see it. */
class FakeGitHub implements GhApiPort {
  readonly pulls: GhPull[] = [];
  readonly runs = new Map<string, GhCheckRun[]>();
  readonly heads = new Map<string, GhHeadChecks | Error>();
  readonly headReads: string[] = [];
  async listPulls(): Promise<readonly GhPull[]> {
    return this.pulls;
  }
  async listPullsForHead(): Promise<readonly GhPull[]> {
    return [];
  }
  async getPull(input: { readonly number: number }): Promise<GhPull> {
    const found = this.pulls.find((candidate) => candidate.number === input.number);
    if (found === undefined) throw new GhApiError(`no pull ${String(input.number)}`);
    return found;
  }
  async listCheckRuns(input: { readonly sha: string }): Promise<readonly GhCheckRun[]> {
    return this.runs.get(input.sha) ?? [];
  }
  async commentOnPull(): Promise<never> {
    throw new Error('not used');
  }
  async listIssueComments(): Promise<never> {
    throw new Error('not used');
  }
  async readHeadChecks(input: { readonly repo: RepoRef; readonly sha: string }): Promise<GhHeadChecks> {
    this.headReads.push(input.sha);
    const answer = this.heads.get(input.sha) ?? none();
    if (answer instanceof Error) throw answer;
    return answer;
  }
}

function none(): GhHeadChecks {
  return { checkRuns: [], checkRunTotal: 0, statuses: [], statusTotal: 0 };
}

interface Harness {
  readonly ledger: LedgerApi;
  readonly github: FakeGitHub;
  readonly clock: { now: number };
  readonly bus: EventBus;
  poll(input?: {
    readonly readsPerTick?: number;
    readonly declared?: boolean | null;
    readonly fullVerifyDeclared?: FullVerifyDeclared;
    readonly autoMerge?: AutoMergeStep;
    readonly log?: (level: string, msg: string, fields?: Record<string, unknown>) => void;
  }): GitHubSignalPoll;
  cleanup(): void;
}

function harness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-head-checks-'));
  const db = new LedgerDb(dir);
  const bus = new EventBus({});
  const ledger = new LedgerApi(db.handle, { bus });
  const github = new FakeGitHub();
  const clock = { now: Date.now() };
  return {
    ledger, github, clock, bus,
    poll(input = {}) {
      return new GitHubSignalPoll({
        ledger,
        notifications: new Notifications(),
        api: github,
        resolveRemote: () => null,
        headChecks: new HeadChecksWatch({
          ledger,
          host: github,
          fullVerifyDeclared: input.fullVerifyDeclared
            ?? (() => input.declared === undefined ? true : input.declared === null ? { unknown: 'git: bad object' } : input.declared),
          rereadMs: REREAD,
          ...(input.readsPerTick === undefined ? {} : { readsPerTick: input.readsPerTick }),
          ...(input.log === undefined ? {} : { log: input.log }),
          now: () => clock.now,
        }),
        ...(input.autoMerge === undefined ? {} : { autoMerge: input.autoMerge }),
      });
    },
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A job in review on its lane with its pull request open and clean. */
function seedJob(h: Harness, jobId: string, number: number, head = HEAD): void {
  h.ledger.addJob({ id: jobId, repo: 'game', title: `heist ${jobId}`, baseBranch: 'main', briefing: 'b' });
  h.ledger.setJobStatus(jobId, 'working');
  h.ledger.setJobPr(jobId, prUrl(number));
  h.ledger.setJobStatus(jobId, 'in-review');
  h.ledger.registerWorktree({
    id: `lane-${jobId}`, kind: 'job', repoPath: '/repos/game', repoName: 'game',
    path: `/lanes/${jobId}`, branch: `gru/${jobId}`, sha: head, jobId,
  });
  const at = h.github.pulls.findIndex((candidate) => candidate.number === number);
  const pull: GhPull = {
    number, headRef: `gru/${jobId}`, headSha: head, state: 'open', merged: false, mergeableState: 'clean',
    mergeCommitSha: null, url: prUrl(number),
  };
  if (at === -1) h.github.pulls.push(pull); else h.github.pulls[at] = pull;
}

/** Perkins approves `head` (a whole-change READY, or a delta READY that
 * still owes its final whole-change pass). */
function approve(h: Harness, jobId: string, head = HEAD, finalPassRequired = false): string {
  const round = h.ledger.addRound({ jobId, targetRef: head });
  h.ledger.setRoundStatus(round.id, 'live');
  h.ledger.appendCustomEvent({
    kind: 'round.perkins-review', roundId: round.id, jobId,
    payload: {
      canonicalVerdict: 'READY TO MERGE', blockers: 0, complete: true, headMoved: false,
      reviewScope: finalPassRequired ? 'delta' : 'whole', targetSha: head, ...(finalPassRequired ? { finalPassRequired: true } : {}),
    },
  });
  h.ledger.setRoundVerdict(round.id, 'approved');
  return round.id;
}

/** GC's own full run of `head` (scheduler record shape). */
function verified(h: Harness, jobId: string, ok: boolean, head = HEAD): void {
  h.ledger.appendCustomEvent({
    kind: 'verification.completed', jobId,
    payload: {
      run_id: `run-${String(ok)}-${head.slice(0, 6)}`, scope: 'full', command: 'npm test', cwd: `/lanes/${jobId}`, sha: head,
      tracked_dirty: false, ok, exit_code: ok ? 0 : 1, signal: null, timed_out: false, duration_ms: 1000,
      output_bytes: 10, output_sha256: 'a'.repeat(64),
    },
  });
}

function job(h: Harness, jobId: string): OwnerReadyJob {
  const found = h.ledger.getJob(jobId)!;
  return {
    id: found.id, repo: found.repo, title: found.title, status: found.status, prUrl: found.prUrl,
    rounds: h.ledger.listRounds(jobId).map((round) => ({ id: round.id, status: round.status, verdict: round.verdict, targetRef: round.targetRef })),
  };
}

function headReads(h: Harness, jobId: string): number {
  return h.ledger.listJobEvents(jobId, { limit: 500 }).filter((event) => event.kind === HEAD_CHECKS_EVENT).length;
}

describe('a pull request with no checks reaches FOR YOU on an observed fact', () => {
  it('the live case: a held, approved head with zero check runs is read after the verdict and its row shows on the board', async () => {
    const h = harness();
    try {
      seedJob(h, 'pp3d-48', 810);
      // The poll observed the head before review: ci null, as on PR #810.
      await h.poll().pollOnce();
      expect(h.ledger.latestJobEvent('pp3d-48', 'github.branch-state')?.payload).toMatchObject({ sha: HEAD, mergeable_state: 'clean', ci: null });
      expect(headReads(h, 'pp3d-48')).toBe(0); // nothing read before an approval
      verified(h, 'pp3d-48', false); // the first full run was killed
      verified(h, 'pp3d-48', true); // the second passed
      approve(h, 'pp3d-48');
      // Gru holds the job: the merge is the owner's, and parks the thread on the owner.
      h.ledger.registerAgent({ id: 'minion-48', role: 'minion', jobId: 'pp3d-48' });
      h.ledger.setAgentState('minion-48', 'error', 'exited');
      const hold = h.ledger.recordDecision({
        subject: 'job:pp3d-48', decision: 'hold', covers: ['worker-error'], reason: 'The merge is the owner\'s',
        by: 'gru', recheckAt: new Date(h.clock.now + 8 * 3_600_000).toISOString(),
      });
      const item = h.ledger.reconcileMailbox().find((candidate) => candidate.jobId === 'pp3d-48')!;
      const parked = h.ledger.recordMailboxDisposition(item.id, {
        basis: item.basis, state: 'waiting', owner: 'owner', detail: 'PR #810 READY TO MERGE. Waiting on the owner\'s merge.',
        dependency: 'owner merge of PR #810', recheckAt: new Date(h.clock.now + 8 * 3_600_000).toISOString(),
        references: [{ kind: 'decision', id: hold.id }],
      });
      expect(parked.disposition).toMatchObject({ state: 'waiting', owner: 'owner' });
      // Automatic merging leaves the head at its owner_hold exit: it is not
      // what decides whether the read is taken.
      const considered: string[] = [];
      const autoMerge: AutoMergeStep = {
        beginPass: () => ({}) as never,
        consider: async (_pass, input) => { considered.push(input.lane.jobId); },
        watchRepositories: async () => {},
      };
      const engine = new BoardEngine({ ledger: h.ledger, bus: h.bus });
      expect(engine.snapshot().ownerPrs).toEqual([]);
      await h.poll({ autoMerge }).pollOnce();
      expect(considered).toEqual(['pp3d-48']);
      expect(h.github.headReads).toEqual([HEAD]);
      expect(h.ledger.latestJobEvent('pp3d-48', HEAD_CHECKS_EVENT)?.payload).toMatchObject({
        sha: HEAD, outcome: 'none', check_runs: 0, statuses: 0, full_verify: 'declared', reread_ms: REREAD, pr_number: 810,
      });
      const rows = engine.snapshot().ownerPrs;
      expect(rows.map((row) => [row.jobId, row.sha, row.noChecks?.testRun])).toEqual([['pp3d-48', HEAD, 'passed']]);
      expect(ownerReadyFact(h.ledger, 'pp3d-48', Date.now())).toBe(
        'FOR YOU shows its ready-to-merge row now (no checks run on this pull request and GC\'s full test run passed)');
    } finally {
      h.cleanup();
    }
  });

  it('reads nothing for a head that is not approved, has check runs, or whose job is not in review', async () => {
    const h = harness();
    try {
      seedJob(h, 'job-unapproved', 1);
      seedJob(h, 'job-with-runs', 2, NEXT);
      approve(h, 'job-with-runs', NEXT);
      h.github.runs.set(NEXT, [{ name: 'test', status: 'in_progress', conclusion: null, url: null }]);
      seedJob(h, 'job-blocked', 3);
      approve(h, 'job-blocked');
      h.ledger.setJobStatus('job-blocked', 'blocked');
      await h.poll().pollOnce();
      expect(h.github.headReads).toEqual([]);
      for (const id of ['job-unapproved', 'job-with-runs', 'job-blocked']) expect(headReads(h, id)).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  it('a failed read records nothing and is taken again next tick; the row lapses after two re-read periods, not before', async () => {
    const h = harness();
    try {
      seedJob(h, 'job-a', 4);
      approve(h, 'job-a');
      verified(h, 'job-a', true);
      h.github.heads.set(HEAD, new GhApiError('gh api: HTTP 502'));
      await h.poll().pollOnce();
      expect(h.github.headReads).toEqual([HEAD]);
      expect(headReads(h, 'job-a')).toBe(0);
      expect(ownerReadyRow(h.ledger, job(h, 'job-a'), Date.now())).toBeNull();
      h.github.heads.delete(HEAD);
      await h.poll().pollOnce(); // the next tick reads it again
      expect(h.github.headReads).toEqual([HEAD, HEAD]);
      expect(headReads(h, 'job-a')).toBe(1);
      const recorded = Date.parse(h.ledger.latestJobEvent('job-a', HEAD_CHECKS_EVENT)!.ts);
      // Not due again inside the period: no read, no record.
      h.clock.now = recorded + REREAD - 1;
      await h.poll().pollOnce();
      expect(h.github.headReads).toHaveLength(2);
      // A failed re-read leaves the standing proof alone...
      h.clock.now = recorded + REREAD;
      h.github.heads.set(HEAD, new GhApiError('gh api: HTTP 502'));
      await h.poll().pollOnce();
      expect(h.github.headReads).toHaveLength(3);
      expect(headReads(h, 'job-a')).toBe(1);
      expect(ownerReadyRow(h.ledger, job(h, 'job-a'), recorded + REREAD)?.noChecks?.testRun).toBe('passed');
      // ...up to two re-read periods, and not one millisecond more.
      expect(ownerReadyRow(h.ledger, job(h, 'job-a'), recorded + 2 * REREAD)).not.toBeNull();
      expect(ownerReadyRow(h.ledger, job(h, 'job-a'), recorded + 2 * REREAD + 1)).toBeNull();
      expect(readNoChecksProof(h.ledger, 'job-a', HEAD, recorded + 2 * REREAD + 1)).toEqual({
        kind: 'none', why: 'GC\'s last read of GitHub\'s checks at this head is more than 10 minutes old',
      });
    } finally {
      h.cleanup();
    }
  });

  it('caps head-check reads per tick across lanes; the rest are read on the next tick', async () => {
    const h = harness();
    try {
      for (let index = 0; index < 6; index += 1) {
        seedJob(h, `job-${String(index)}`, 20 + index);
        approve(h, `job-${String(index)}`);
      }
      await h.poll({ readsPerTick: 4 }).pollOnce();
      expect(h.github.headReads).toHaveLength(4);
      await h.poll({ readsPerTick: 4 }).pollOnce();
      expect(h.github.headReads).toHaveLength(6);
      for (let index = 0; index < 6; index += 1) expect(headReads(h, `job-${String(index)}`)).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  it('a head with commit statuses or more than one page of checks gets no row, and is not read again', async () => {
    const h = harness();
    try {
      seedJob(h, 'job-statuses', 5);
      approve(h, 'job-statuses');
      verified(h, 'job-statuses', true);
      // A green status but no check run: no row, as before this change.
      h.github.heads.set(HEAD, { checkRuns: [], checkRunTotal: 0, statuses: [{ context: 'ci/external', state: 'success' }], statusTotal: 1 });
      seedJob(h, 'job-pages', 6, NEXT);
      approve(h, 'job-pages', NEXT);
      verified(h, 'job-pages', true, NEXT);
      h.github.heads.set(NEXT, { checkRuns: [], checkRunTotal: 0, statuses: [], statusTotal: 101 });
      await h.poll().pollOnce();
      expect(h.ledger.latestJobEvent('job-statuses', HEAD_CHECKS_EVENT)?.payload).toMatchObject({ outcome: 'some', statuses: 1 });
      expect(h.ledger.latestJobEvent('job-pages', HEAD_CHECKS_EVENT)?.payload).toMatchObject({ outcome: 'unreadable', statuses: 101 });
      expect(ownerReadyRow(h.ledger, job(h, 'job-statuses'), Date.now())).toBeNull();
      expect(ownerReadyRow(h.ledger, job(h, 'job-pages'), Date.now())).toBeNull();
      expect(readNoChecksProof(h.ledger, 'job-statuses', HEAD, Date.now())).toMatchObject({ kind: 'none', why: expect.stringContaining('commit statuses but no check runs') });
      h.clock.now += 3 * REREAD;
      await h.poll().pollOnce();
      expect(h.github.headReads).toHaveLength(2);
    } finally {
      h.cleanup();
    }
  });

  it('a check that registers late withdraws the row; then its own state decides, as before', async () => {
    const h = harness();
    try {
      seedJob(h, 'job-late', 7);
      approve(h, 'job-late');
      verified(h, 'job-late', true);
      await h.poll().pollOnce();
      expect(ownerReadyRow(h.ledger, job(h, 'job-late'), Date.now())?.noChecks?.testRun).toBe('passed');
      // A workflow registers after the read: pending, so no row.
      h.github.runs.set(HEAD, [{ name: 'test', status: 'in_progress', conclusion: null, url: null }]);
      await h.poll().pollOnce();
      expect(ownerReadyRow(h.ledger, job(h, 'job-late'), Date.now())).toBeNull();
      // It passes: today's rule offers the row, with no no-checks basis.
      h.github.runs.set(HEAD, [{ name: 'test', status: 'completed', conclusion: 'success', url: 'https://runs.example.invalid/1' }]);
      await h.poll().pollOnce();
      const row = ownerReadyRow(h.ledger, job(h, 'job-late'), Date.now());
      expect(row?.sha).toBe(HEAD);
      expect(row?.noChecks).toBeUndefined();
      // Or it fails: no row.
      h.github.runs.set(HEAD, [{ name: 'test', status: 'completed', conclusion: 'failure', url: 'https://runs.example.invalid/2' }]);
      await h.poll().pollOnce();
      expect(ownerReadyRow(h.ledger, job(h, 'job-late'), Date.now())).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  it('GC\'s full run decides where the head declares one: missing or failed means no row; none declared means a row that says nothing was run', async () => {
    const h = harness();
    try {
      seedJob(h, 'job-v', 8);
      approve(h, 'job-v');
      await h.poll().pollOnce();
      expect(ownerReadyRow(h.ledger, job(h, 'job-v'), Date.now())).toBeNull();
      expect(readNoChecksProof(h.ledger, 'job-v', HEAD, Date.now())).toMatchObject({ kind: 'none', why: expect.stringContaining('has not run at this head') });
      verified(h, 'job-v', false);
      expect(ownerReadyRow(h.ledger, job(h, 'job-v'), Date.now())).toBeNull();
      expect(readNoChecksProof(h.ledger, 'job-v', HEAD, Date.now())).toMatchObject({ kind: 'none', why: expect.stringContaining('failed at this head') });
      verified(h, 'job-v', true);
      expect(ownerReadyRow(h.ledger, job(h, 'job-v'), Date.now())?.noChecks?.testRun).toBe('passed');
      seedJob(h, 'job-plain', 9, NEXT);
      approve(h, 'job-plain', NEXT);
      await h.poll({ declared: false }).pollOnce();
      expect(h.ledger.latestJobEvent('job-plain', HEAD_CHECKS_EVENT)?.payload).toMatchObject({ full_verify: 'none' });
      expect(ownerReadyRow(h.ledger, job(h, 'job-plain'), Date.now())?.noChecks?.testRun).toBe('not-run');
      // A head whose manifest cannot be read records nothing.
      seedJob(h, 'job-unknown', 10);
      approve(h, 'job-unknown');
      await h.poll({ declared: null }).pollOnce();
      expect(headReads(h, 'job-unknown')).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  it('only a read taken after the newest round\'s verdict counts: a new round at the same head needs a new read', async () => {
    const h = harness();
    try {
      seedJob(h, 'job-r', 11);
      approve(h, 'job-r');
      verified(h, 'job-r', true);
      await h.poll().pollOnce();
      expect(ownerReadyRow(h.ledger, job(h, 'job-r'), Date.now())).not.toBeNull();
      approve(h, 'job-r'); // a second review of the same head
      expect(ownerReadyRow(h.ledger, job(h, 'job-r'), Date.now())).toBeNull();
      expect(ownerReadyFact(h.ledger, 'job-r', Date.now())).toBe(
        'FOR YOU shows no ready-to-merge row for it now: GC has not yet read GitHub\'s checks at this head since the approval; it reads them within a few minutes');
      await h.poll().pollOnce(); // due at once: the record names the older round
      expect(headReads(h, 'job-r')).toBe(2);
      expect(ownerReadyRow(h.ledger, job(h, 'job-r'), Date.now())).not.toBeNull();
    } finally {
      h.cleanup();
    }
  });

  it('re-reads back off while the answer stays "none": 5, 10, 20, 40, then 60 minutes; the row holds across each gap and lapses at two of the last period', async () => {
    const h = harness();
    try {
      seedJob(h, 'job-b', 12);
      approve(h, 'job-b');
      verified(h, 'job-b', true);
      const minutes = 60_000;
      const periods: number[] = [];
      let last: { readonly at: number; readonly period: number } | null = null;
      for (let read = 0; read < 6; read += 1) {
        if (last !== null) {
          // Not due one millisecond early, and the row the last read gave still stands then.
          h.clock.now = last.at + last.period - 1;
          await h.poll().pollOnce();
          expect(headReads(h, 'job-b'), `read ${String(read)} early`).toBe(read);
          h.clock.now = last.at + last.period;
          expect(ownerReadyRow(h.ledger, job(h, 'job-b'), h.clock.now)?.noChecks?.testRun).toBe('passed');
        }
        await h.poll().pollOnce();
        expect(headReads(h, 'job-b')).toBe(read + 1);
        const event = h.ledger.latestJobEvent('job-b', HEAD_CHECKS_EVENT)!;
        const period = (event.payload as { reread_ms: number }).reread_ms;
        periods.push(period / minutes);
        last = { at: Date.parse(event.ts), period };
      }
      expect(periods).toEqual([5, 10, 20, 40, 60, 60]);
      expect(h.github.headReads).toHaveLength(6);
      // No read lands after the sixth (GitHub down, budget spent): the row
      // stands two of its 60-minute periods, and not one millisecond more.
      expect(ownerReadyRow(h.ledger, job(h, 'job-b'), last!.at + 2 * last!.period)).not.toBeNull();
      expect(ownerReadyRow(h.ledger, job(h, 'job-b'), last!.at + 2 * last!.period + 1)).toBeNull();
      expect(readNoChecksProof(h.ledger, 'job-b', HEAD, last!.at + 2 * last!.period + 1)).toEqual({
        kind: 'none', why: 'GC\'s last read of GitHub\'s checks at this head is more than 120 minutes old',
      });
      // A changed answer is recorded at once, and is not read again.
      h.clock.now = last!.at + last!.period;
      h.github.heads.set(HEAD, { checkRuns: [], checkRunTotal: 0, statuses: [{ context: 'ci/external', state: 'pending' }], statusTotal: 1 });
      await h.poll().pollOnce();
      expect(h.ledger.latestJobEvent('job-b', HEAD_CHECKS_EVENT)?.payload).toMatchObject({ outcome: 'some', reread_ms: 60 * minutes });
      expect(ownerReadyRow(h.ledger, job(h, 'job-b'), h.clock.now)).toBeNull();
      // A new round at the head starts the schedule again.
      h.github.heads.delete(HEAD);
      approve(h, 'job-b');
      await h.poll().pollOnce();
      expect(h.ledger.latestJobEvent('job-b', HEAD_CHECKS_EVENT)?.payload).toMatchObject({ outcome: 'none', reread_ms: 5 * minutes });
    } finally {
      h.cleanup();
    }
  });

  it('a READY round that still owes its final whole-change pass is not read: the read and the gate share one reading of it', async () => {
    const h = harness();
    try {
      seedJob(h, 'job-delta', 13);
      // The review event says the final pass is owed; no marker event was written.
      const roundId = approve(h, 'job-delta', HEAD, true);
      verified(h, 'job-delta', true);
      expect(h.ledger.latestRoundEvent(roundId, 'round.final-pass-required')).toBeNull();
      await h.poll().pollOnce();
      expect(h.github.headReads).toEqual([]);
      expect(headReads(h, 'job-delta')).toBe(0);
      expect(ownerReadyFact(h.ledger, 'job-delta', Date.now())).toBe(
        'FOR YOU shows no ready-to-merge row for it now: the approved round still owes its final whole-change pass');
    } finally {
      h.cleanup();
    }
  });

  it('a manifest that cannot be read is asked again on the re-read schedule, not every tick, and warned about once per head', async () => {
    const h = harness();
    try {
      seedJob(h, 'job-m', 14);
      approve(h, 'job-m');
      verified(h, 'job-m', true);
      const asked: string[] = [];
      let readable = false;
      const warnings: string[] = [];
      const poll = h.poll({
        fullVerifyDeclared: ({ sha }) => {
          asked.push(sha);
          return readable ? true : { unknown: 'cannot list the manifest at the head: fatal: not a tree object' };
        },
        log: (level, msg) => { if (level === 'warn') warnings.push(msg); },
      });
      const start = h.clock.now;
      await poll.pollOnce();
      expect([asked.length, warnings.length, h.github.headReads.length]).toEqual([1, 1, 0]);
      for (const at of [60_000, 2 * 60_000, REREAD - 1]) {
        h.clock.now = start + at;
        await poll.pollOnce();
      }
      expect([asked.length, warnings.length]).toEqual([1, 1]); // not asked every tick
      h.clock.now = start + REREAD;
      await poll.pollOnce();
      expect([asked.length, warnings.length]).toEqual([2, 1]); // asked again; no second warning for this head
      h.clock.now = start + REREAD + 2 * REREAD - 1;
      await poll.pollOnce();
      expect(asked).toHaveLength(2); // the period doubles, as the read's does
      readable = true;
      h.clock.now = start + REREAD + 2 * REREAD;
      await poll.pollOnce();
      expect(asked).toHaveLength(3);
      expect(h.ledger.latestJobEvent('job-m', HEAD_CHECKS_EVENT)?.payload).toMatchObject({ outcome: 'none', full_verify: 'declared' });
      // A new head that cannot be read is warned about once more.
      readable = false;
      const at = h.github.pulls.findIndex((candidate) => candidate.number === 14);
      h.github.pulls[at] = { ...h.github.pulls[at]!, headSha: NEXT };
      approve(h, 'job-m', NEXT);
      await poll.pollOnce();
      expect([asked.at(-1), warnings.length]).toEqual([NEXT, 2]);
      expect(warnings[0]).toContain('cannot tell whether the pull request head declares a full test run');
    } finally {
      h.cleanup();
    }
  });
});
