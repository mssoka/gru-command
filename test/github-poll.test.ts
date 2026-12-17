import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { captureSources, INTAKE_MAX_SOURCE_BYTES } from '../src/intake/sources.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(() => { throw new Error('test refuses unmocked child spawn; no live gh calls'); }) };
});
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { IntakeService } from '../src/intake/service.js';
import { digest } from '../src/intake/types.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BRANCH_STATE_EVENT,
  defaultGhRunner,
  GhApiError,
  GhCliApi,
  GhRateLimitedError,
  ghHttpStatus,
  ghRateLimited,
  GitHubSignalPoll,
  branchStatePayload,
  ciFailureTier,
  classifyCheck,
  diffBranchState,
  nextBranchState,
  openPullRequestsForBranch,
  parseGitHubPrUrl,
  readBranchState,
  repoFullName,
  sameBranchState,
  summarizeCheckRuns,
  trackedLanes,
  type CiState,
  type GhApiPort,
  type GhCheckRun,
  type GhCommandResult,
  type GhCommandRunner,
  type GhIssueComment,
  type GhPull,
  type GitHubPollNotifications,
  type GitHubSignalContext,
  type NormalizedBranchState,
  type RepoRef,
  type TrackedLane,
} from '../src/dispatch/github-poll.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { EventBus } from '../src/events/bus.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { renderRecordedCiEvidence } from '../src/review-inputs/ci-evidence.js';

/**
 * GitHub signal ingestion, POLL-ONLY (owner ruling 2026-09-23):
 * state-change mapping + dedupe (merged/conflict/ci-fail/ci-green), the
 * `gh api` adapter, tracked-lane resolution, and the per-tick budget.
 * The ledger is real wherever the dedupe cursor matters.
 */

const REPO: RepoRef = { host: 'github.com', owner: 'acme', repo: 'app' };
const CTX: GitHubSignalContext = { jobId: 'job-1', repo: REPO, branch: 'gru/job-1' };

function state(overrides: Partial<NormalizedBranchState> = {}): NormalizedBranchState {
  return {
    sha: null,
    merged: false,
    prOpen: null,
    mergeableState: null,
    ci: null,
    prNumber: null,
    prUrl: null,
    mergeCommitSha: null,
    ...overrides,
  };
}

function ci(overrides: Partial<CiState> = {}): CiState {
  return {
    sha: 'sha-1',
    status: 'failed',
    signature: 'suite',
    failures: [{ name: 'suite', conclusion: 'failure', url: 'https://runs.example/1' }],
    checks: [],
    ...overrides,
  };
}

function pull(overrides: Partial<GhPull> = {}): GhPull {
  return {
    number: 1,
    headRef: 'gru/job-1',
    headSha: 'sha-1',
    state: 'open',
    merged: false,
    mergeableState: null,
    mergeCommitSha: null,
    url: 'https://github.com/acme/app/pull/1',
    ...overrides,
  };
}

// ------------------------------------------------------------------
// Pure state-change mapping
// ------------------------------------------------------------------

describe('branch state-change mapping', () => {
  it('merged fires once on the observed transition and never again', () => {
    const merged = state({ merged: true, sha: 'sha-1', prNumber: 10, mergeCommitSha: 'mc-10' });
    const first = diffBranchState(CTX, null, merged);
    expect(first.map((signal) => signal.kind)).toEqual(['pr-merged']);
    expect(first[0]).toMatchObject({ jobId: 'job-1', mergeCommitSha: 'mc-10', prNumber: 10 });
    // the recorded state equals the observation: a second diff writes nothing
    expect(diffBranchState(CTX, merged, merged)).toEqual([]);
  });

  it('conflict fires when the state becomes dirty, stays silent on resolution, and re-arms on the next dirty observation', () => {
    const dirty = state({ mergeableState: 'dirty', prNumber: 11 });
    const clean = state({ mergeableState: 'clean', prNumber: 11 });
    expect(diffBranchState(CTX, clean, dirty).map((signal) => signal.kind)).toEqual(['pr-conflict']);
    // resolution is a recorded state change WITHOUT a signal — never a duplicate cascade
    expect(diffBranchState(CTX, dirty, clean)).toEqual([]);
    // a later re-conflict is a NEW observed change: the cascade fires again
    expect(diffBranchState(CTX, clean, dirty).map((signal) => signal.kind)).toEqual(['pr-conflict']);
    // no double-apply for the unchanged dirty state
    expect(diffBranchState(CTX, dirty, dirty)).toEqual([]);
  });

  it('#704: a re-run that ended the same way is recorded by its new links (a failure\'s own, any of a pass\'s), a check finishing after an early failure is not, and nothing new is signalled', () => {
    const run = (url: string, conclusion: string | null = 'failure', status = 'completed') => ({ name: 'test', status, conclusion, url });
    const failed = (url: string) => state({ ci: summarizeCheckRuns('sha-1', [run(url)]) });
    expect(sameBranchState(failed('https://ci.example.invalid/run/1'), failed('https://ci.example.invalid/run/2'))).toBe(false);
    expect(diffBranchState(CTX, failed('https://ci.example.invalid/run/1'), failed('https://ci.example.invalid/run/2'))).toEqual([]);
    expect(sameBranchState(failed('https://ci.example.invalid/run/1'), failed('https://ci.example.invalid/run/1'))).toBe(true);
    // Another check finishing after an early failure leaves the failure as it was.
    const lint = { name: 'lint', status: 'completed', conclusion: 'failure', url: 'https://ci.example.invalid/lint-1' };
    const early = state({ ci: summarizeCheckRuns('sha-1', [lint, { name: 'unit', status: 'in_progress', conclusion: null, url: null }]) });
    const later = state({ ci: summarizeCheckRuns('sha-1', [lint, { name: 'unit', status: 'completed', conclusion: 'success', url: 'https://ci.example.invalid/unit-1' }]) });
    expect([early.ci?.status, later.ci?.status, later.ci?.runs?.length]).toEqual(['failed', 'failed', 2]);
    expect(sameBranchState(early, later)).toBe(true);
    // A pass whose links changed is a green re-run.
    const green = (url: string) => state({ ci: summarizeCheckRuns('sha-1', [run(url, 'success')]) });
    expect(sameBranchState(green('https://ci.example.invalid/run/1'), green('https://ci.example.invalid/run/2'))).toBe(false);
    expect(diffBranchState(CTX, green('https://ci.example.invalid/run/1'), green('https://ci.example.invalid/run/2'))).toEqual([]);
    // A run in progress whose finished checks grow is one pending state.
    const pending = (urls: readonly string[]) => state({
      ci: summarizeCheckRuns('sha-1', [...urls.map((url, i) => ({ name: `lint-${String(i)}`, status: 'completed', conclusion: 'success', url })), run('', null, 'in_progress')]),
    });
    expect(sameBranchState(pending(['https://ci.example.invalid/a']), pending(['https://ci.example.invalid/a', 'https://ci.example.invalid/b']))).toBe(true);
    // A record written before links were kept reads as unchanged.
    const legacy = state({ ci: { sha: 'sha-1', status: 'failed', signature: 'test', failures: [{ name: 'test', conclusion: 'failure', url: null }], checks: ['test'] } });
    expect(sameBranchState(legacy, failed('https://ci.example.invalid/run/2'))).toBe(true);
  });

  it('an unknown mergeable_state never counts as a change (GitHub computes it asynchronously)', () => {
    const prev = state({ mergeableState: 'dirty' });
    const next = nextBranchState(prev, { pull: pull({ mergeableState: 'unknown' }), ci: null });
    expect(next.mergeableState).toBe('dirty');
    expect(diffBranchState(CTX, prev, next)).toEqual([]);
    // unknown first, then dirty: the transition still fires exactly once
    const fromUnknown = nextBranchState(null, { pull: pull({ mergeableState: 'unknown' }), ci: null });
    expect(fromUnknown.mergeableState).toBeNull();
    expect(diffBranchState(CTX, fromUnknown, state({ mergeableState: 'dirty' })).map((s) => s.kind)).toEqual([
      'pr-conflict',
    ]);
  });

  it('FOR YOU r1: a moved head does NOT inherit the old head\'s mergeability — unknown at the new head fails closed to null', () => {
    const prev = state({ sha: 'sha-old', mergeableState: 'clean', prOpen: true });
    const moved = nextBranchState(prev, {
      pull: pull({ headSha: 'sha-new', mergeableState: 'unknown' }),
      ci: null,
    });
    // 'clean' observed for sha-old must never certify sha-new.
    expect(moved.sha).toBe('sha-new');
    expect(moved.mergeableState).toBeNull();
    // The same unknown at the SAME head still carries (the async retry
    // keeps its pinned same-PR behavior).
    const settled = nextBranchState(
      state({ sha: 'sha-old', mergeableState: 'clean', prOpen: true }),
      { pull: pull({ headSha: 'sha-old', mergeableState: 'unknown' }), ci: null },
    );
    expect(settled.mergeableState).toBe('clean');
    // A clean OBSERVED at the new head is the new head's own conclusion.
    const observedClean = nextBranchState(prev, {
      pull: pull({ headSha: 'sha-new', mergeableState: 'clean' }),
      ci: null,
    });
    expect(observedClean.mergeableState).toBe('clean');
    // The invalidated state is a dedupe CHANGE: the poll writes a fresh
    // branch-state event so the board re-projects and fails closed.
    expect(sameBranchState(prev, moved)).toBe(false);
  });

  it('FOR YOU r1: the observed open/closed status is carried, compared, and never guessed', () => {
    const prev = state({ prOpen: true, sha: 'sha-1', mergeableState: 'clean' });
    // A window miss (no pull this tick) carries the previous status.
    expect(nextBranchState(prev, { pull: null, ci: null }).prOpen).toBe(true);
    // A close without merge is a REAL state change: the event is written.
    const closed = nextBranchState(prev, { pull: pull({ state: 'closed' }), ci: null });
    expect(closed.prOpen).toBe(false);
    expect(closed.merged).toBe(false);
    expect(sameBranchState(prev, closed)).toBe(false);
    // Re-observing the same closed state writes nothing new.
    expect(sameBranchState(closed, nextBranchState(closed, { pull: pull({ state: 'closed' }), ci: null }))).toBe(true);
    // An unparseable pull state never invents a status.
    expect(nextBranchState(prev, { pull: pull({ state: 'weird' }), ci: null }).prOpen).toBe(true);
    // First observation with no prior: explicitly null until seen.
    expect(nextBranchState(null, { pull: pull({ state: 'open' }), ci: null }).prOpen).toBe(true);
    expect(state().prOpen).toBeNull();
    // branchStatePayload/readBranchState round-trip the status (old events
    // without pr_open parse to null — fail closed until re-observed).
    const lane = { jobId: 'job-1', repo: REPO, branch: 'gru/job-1', prNumber: 1, prUrl: null };
    const payload = branchStatePayload(lane, state({ prOpen: true }));
    expect(payload['pr_open']).toBe(true);
  });

  it('CI failure fires per moved sha and per extended failing set, never for the same recorded state', () => {
    const failed = state({ ci: ci({ sha: 's1', signature: 'build' }) });
    expect(diffBranchState(CTX, null, failed).map((signal) => signal.kind)).toEqual(['ci-failed']);
    expect(diffBranchState(CTX, failed, failed)).toEqual([]);
    // the failing set grew on the same sha: a new observation, a new signal
    const extended = state({
      ci: ci({
        sha: 's1',
        signature: 'build|test',
        failures: [
          { name: 'build', conclusion: 'failure', url: 'u1' },
          { name: 'test', conclusion: 'failure', url: 'u2' },
        ],
      }),
    });
    expect(diffBranchState(CTX, failed, extended).map((signal) => signal.kind)).toEqual(['ci-failed']);
    // the head moved and failed again: a new signal for the new sha
    const moved = state({ ci: ci({ sha: 's2', signature: 'build' }) });
    expect(diffBranchState(CTX, extended, moved).map((signal) => signal.kind)).toEqual(['ci-failed']);
    // a flaky re-run of the same failing checks is NOT a state change
    expect(diffBranchState(CTX, moved, state({ ci: ci({ sha: 's2', signature: 'build' }) }))).toEqual([]);
  });

  it('CI green fires once per sha and re-arms on a moved head or a failed-to-green recovery', () => {
    const green = state({ ci: ci({ sha: 's1', status: 'green', signature: '', failures: [] }) });
    expect(diffBranchState(CTX, null, green).map((signal) => signal.kind)).toEqual(['ci-green']);
    expect(diffBranchState(CTX, green, green)).toEqual([]);
    const greenMoved = state({ ci: ci({ sha: 's2', status: 'green', signature: '', failures: [] }) });
    expect(diffBranchState(CTX, green, greenMoved).map((signal) => signal.kind)).toEqual(['ci-green']);
    // the same sha failing then going green again is a real recovery change
    const failedSameSha = state({ ci: ci({ sha: 's1', signature: 'build' }) });
    expect(diffBranchState(CTX, failedSameSha, green).map((signal) => signal.kind)).toEqual(['ci-green']);
  });

  it('merged is monotonic and carries forward when a later tick cannot see the PR', () => {
    const merged = state({ merged: true, sha: 'sha-1', prNumber: 10 });
    const later = nextBranchState(merged, { pull: null, ci: null });
    expect(later.merged).toBe(true);
    expect(later.sha).toBe('sha-1');
    expect(diffBranchState(CTX, merged, later)).toEqual([]);
  });

  it('summarizeCheckRuns reports failure over pending over green, and no runs as unobserved', () => {
    expect(summarizeCheckRuns('s1', [])).toBeNull();
    const runs: GhCheckRun[] = [
      { name: 'build', status: 'in_progress', conclusion: null, url: 'u1' },
      { name: 'test', status: 'completed', conclusion: 'failure', url: 'u2' },
    ];
    expect(summarizeCheckRuns('s1', runs)).toMatchObject({ status: 'failed', signature: 'test' });
    const pending: GhCheckRun[] = [
      { name: 'build', status: 'in_progress', conclusion: null, url: 'u1' },
      { name: 'test', status: 'completed', conclusion: 'success', url: 'u2' },
    ];
    expect(summarizeCheckRuns('s1', pending)).toMatchObject({ status: 'pending', signature: '' });
    const allGreen: GhCheckRun[] = [
      { name: 'build', status: 'completed', conclusion: 'success', url: 'u1' },
      { name: 'test', status: 'completed', conclusion: 'skipped', url: 'u2' },
    ];
    expect(summarizeCheckRuns('s1', allGreen)).toMatchObject({ status: 'green', checks: ['build', 'test'] });
    // A failed run's own output and annotations travel with the failure.
    expect(summarizeCheckRuns('s1', [{ name: 'test', status: 'completed', conclusion: 'failure', url: 'u3', output: 'The job was not started.', annotations: ['recent account payments have failed'] }]))
      .toMatchObject({ failures: [{ name: 'test', annotation: 'The job was not started. recent account payments have failed' }] });
    // Output and annotations are bounded and control-free.
    const bounded = summarizeCheckRuns('s1', [{
      name: 'test', status: 'completed', conclusion: 'failure', url: 'u4', id: 9, annotationCount: 50,
      output: `${'x'.repeat(200_000)}\u0000\u0007`,
      annotations: Array.from({ length: 50 }, (_, index) => `${String(index)}:${'y'.repeat(200_000)}\u0007`),
    }])?.failures[0]?.annotation ?? '';
    expect(bounded.length).toBeLessThanOrEqual(2000);
    expect(bounded.includes('\u0000')).toBe(false);
    expect(bounded.includes('\u0007')).toBe(false);
    expect(bounded.length).toBeGreaterThan(0);
  });

  it('classifyCheck and ciFailureTier split mechanical from judgment, failing toward attention', () => {
    expect(classifyCheck('Full suite (Node 22)')).toBe('mechanical');
    expect(classifyCheck('lint / typecheck')).toBe('mechanical');
    expect(classifyCheck('build-image')).toBe('mechanical');
    expect(classifyCheck('Perkins review')).toBe('judgment');
    expect(classifyCheck('Security scan')).toBe('judgment');
    expect(
      ciFailureTier([
        { name: 'build', conclusion: 'failure', url: null },
        { name: 'Perkins review', conclusion: 'failure', url: null },
      ]),
    ).toBe('judgment');
    expect(ciFailureTier([{ name: 'unit tests', conclusion: 'failure', url: null }])).toBe('mechanical');
  });

  it('nextBranchState carries the sha and CI only for the same head, and resets CI on a moved head', () => {
    const prev = state({ sha: 's1', ci: ci({ sha: 's1' }) });
    const same = nextBranchState(prev, { pull: pull({ headSha: 's1' }), ci: null });
    expect(same.sha).toBe('s1');
    expect(same.ci?.sha).toBe('s1');
    const moved = nextBranchState(prev, { pull: pull({ headSha: 's2' }), ci: null });
    expect(moved.sha).toBe('s2');
    // CI was not observed for the new head: never mislabel the old conclusion
    expect(moved.ci).toBeNull();
    expect(sameBranchState(prev, same)).toBe(false);
    expect(sameBranchState(same, nextBranchState(prev, { pull: pull({ headSha: 's1' }), ci: null }))).toBe(true);
  });

  it('readBranchState round-trips the dedupe cursor and re-observes on a malformed payload', () => {
    const h = makeLedger();
    try {
      const lane: TrackedLane = { jobId: 'job-1', repo: REPO, branch: 'gru/job-1', prNumber: 1, prUrl: null };
      const recorded = state({ sha: 's1', mergeableState: 'dirty', ci: ci({ sha: 's1', status: 'pending', signature: '', failures: [] }), prNumber: 1 });
      h.ledger.appendCustomEvent({ kind: BRANCH_STATE_EVENT, jobId: 'job-1', payload: branchStatePayload(lane, recorded) });
      expect(readBranchState(h.ledger, 'job-1')).toEqual(recorded);

      h.ledger.appendCustomEvent({ kind: BRANCH_STATE_EVENT, jobId: 'job-1', payload: 'not-an-object' });
      const messages: string[] = [];
      expect(readBranchState(h.ledger, 'job-1', (_level, msg) => messages.push(msg))).toBeNull();
      expect(messages.join(' ')).toContain('re-observing');
    } finally {
      h.cleanup();
    }
  });

  it('parseGitHubPrUrl accepts clean https PR URLs only', () => {
    expect(parseGitHubPrUrl('https://github.com/acme/app/pull/42')).toEqual({
      host: 'github.com',
      owner: 'acme',
      repo: 'app',
      number: 42,
    });
    expect(parseGitHubPrUrl(' https://github.com/acme/app/pull/42 ')).toMatchObject({ number: 42 });
    expect(parseGitHubPrUrl('https://github.com/acme/app/pull/42?diff=split')).toBeNull();
    expect(parseGitHubPrUrl('https://gitlab.com/acme/app/-/merge_requests/42')).toBeNull();
    expect(parseGitHubPrUrl('git@github.com:acme/app.git')).toBeNull();
    expect(parseGitHubPrUrl('not a url')).toBeNull();
  });
});

// ------------------------------------------------------------------
// Tracked lanes + gh adapter
// ------------------------------------------------------------------

describe('open pull requests for a lane branch (#488)', () => {
  const pull: GhPull = {
    number: 776, headRef: 'gru/rt-css', headSha: 'a'.repeat(40), state: 'open',
    merged: false, mergeableState: null, mergeCommitSha: null, url: 'https://github.com/acme/site/pull/776',
  };

  it('asks GitHub for the open pulls whose head is the lane branch', async () => {
    const listPullsForHead = vi.fn(async () => [pull]);
    const remote = { host: 'github.com', owner: 'acme', repo: 'site' };
    await expect(openPullRequestsForBranch({ listPullsForHead }, { repoPath: '/lanes/rt-css', remote, branch: 'gru/rt-css' }))
      .resolves.toEqual([pull]);
    expect(listPullsForHead).toHaveBeenCalledWith({ repo: remote, head: 'gru/rt-css' });
  });

  it('fails loud, naming the lane, for a non-GitHub or missing origin, and never asks GitHub', async () => {
    const listPullsForHead = vi.fn(async () => [pull]);
    const gitlab = openPullRequestsForBranch({ listPullsForHead }, {
      repoPath: '/lanes/gl', remote: { host: 'gitlab.com', owner: 'acme', repo: 'site' }, branch: 'gru/x',
    });
    await expect(gitlab).rejects.toBeInstanceOf(GhApiError);
    await expect(gitlab).rejects.toThrow('no GitHub remote resolves for lane "/lanes/gl"');
    const missing = openPullRequestsForBranch({ listPullsForHead }, { repoPath: '/lanes/none', remote: null, branch: 'gru/x' });
    await expect(missing).rejects.toBeInstanceOf(GhApiError);
    await expect(missing).rejects.toThrow('no GitHub remote resolves for lane "/lanes/none"');
    expect(listPullsForHead).not.toHaveBeenCalled();
  });
});

describe('tracked lanes', () => {
  it('prefers the recorded PR URL, falls back to the lane origin remote, and skips non-GitHub or terminal lanes', () => {
    const h = makeLedger();
    try {
      const register = (jobId: string, branch: string | null, repoPath: string): void => {
        h.ledger.registerWorktree({
          id: `wt-${jobId}`,
          kind: 'job',
          repoPath,
          repoName: 'app',
          path: `/lanes/${jobId}`,
          branch,
          sha: 'sha-0',
          jobId,
        });
      };
      const mkJob = (jobId: string, status: string, prUrl: string | null): void => {
        h.ledger.addJob({ id: jobId, repo: 'fixture-app', title: 't', briefing: 'b' });
        h.ledger.setJobStatus(jobId, 'working');
        if (prUrl !== null) h.ledger.setJobPr(jobId, prUrl);
        if (status !== 'working') h.ledger.setJobStatus(jobId, status);
      };

      mkJob('job-url', 'in-review', 'https://github.com/acme/app/pull/7');
      register('job-url', 'gru/job-url', '/repos/app');
      mkJob('job-remote', 'working', null);
      register('job-remote', 'gru/job-remote', '/repos/remote-app');
      mkJob('job-gitlab', 'working', null);
      register('job-gitlab', 'gru/job-gitlab', '/repos/gitlab-app');
      mkJob('job-no-lane', 'in-review', 'https://github.com/acme/app/pull/8');
      mkJob('job-merged', 'done', 'https://github.com/acme/app/pull/9');
      register('job-merged', 'gru/job-merged', '/repos/app');
      mkJob('job-binned', 'binned', 'https://github.com/acme/app/pull/10');
      register('job-binned', 'gru/job-binned', '/repos/app');

      const remotes = new Map<string, RepoRef>([
        ['/repos/app', REPO],
        ['/repos/remote-app', { host: 'github.com', owner: 'other', repo: 'remote-app' }],
        ['/repos/gitlab-app', { host: 'gitlab.com', owner: 'other', repo: 'gitlab-app' }],
      ]);
      const lanes = trackedLanes({
        ledger: h.ledger,
        resolveRemote: (repoPath) => remotes.get(repoPath) ?? null,
      });
      expect(lanes.map((lane) => ({ jobId: lane.jobId, repo: repoFullName(lane.repo), branch: lane.branch }))).toEqual([
        { jobId: 'job-no-lane', repo: 'acme/app', branch: 'gru/job-no-lane' },
        { jobId: 'job-remote', repo: 'other/remote-app', branch: 'gru/job-remote' },
        { jobId: 'job-url', repo: 'acme/app', branch: 'gru/job-url' },
      ]);
      expect(lanes.find((lane) => lane.jobId === 'job-url')?.prNumber).toBe(7);
      expect(lanes.find((lane) => lane.jobId === 'job-remote')?.prNumber).toBeNull();
    } finally {
      h.cleanup();
    }
  });
});

describe('gh CLI adapter', () => {
  it('builds hostname-scoped paths and maps pulls, detail, and check runs', async () => {
    const calls: string[][] = [];
    const responses: GhCommandResult[] = [
      {
        status: 0,
        stdout: JSON.stringify([
          {
            number: 7,
            head: { ref: 'gru/job-1', sha: 'sha-1' },
            state: 'open',
            merged_at: null,
            mergeable_state: null,
            merge_commit_sha: null,
            html_url: 'https://github.com/acme/app/pull/7',
          },
        ]),
        stderr: '',
      },
      {
        status: 0,
        stdout: JSON.stringify({
          number: 7,
          head: { ref: 'gru/job-1', sha: 'sha-1' },
          state: 'open',
          merged_at: null,
          mergeable_state: 'dirty',
          merge_commit_sha: null,
          html_url: 'https://github.com/acme/app/pull/7',
        }),
        stderr: '',
      },
      {
        status: 0,
        stdout: JSON.stringify({
          total_count: 1,
          check_runs: [
            { name: 'Full suite', status: 'completed', conclusion: 'failure', details_url: 'https://runs/1' },
          ],
        }),
        stderr: '',
      },
    ];
    const runner: GhCommandRunner = async (args) => {
      calls.push([...args]);
      const response = responses.shift();
      if (response === undefined) throw new Error('no scripted gh response');
      return response;
    };
    const api = new GhCliApi(runner);
    const pulls = await api.listPulls({ repo: REPO, limit: 5 });
    expect(pulls).toEqual([
      {
        number: 7,
        headRef: 'gru/job-1',
        headSha: 'sha-1',
        state: 'open',
        merged: false,
        mergeableState: null,
        mergeCommitSha: null,
        url: 'https://github.com/acme/app/pull/7',
      },
    ]);
    expect(await api.getPull({ repo: REPO, number: 7 })).toMatchObject({ mergeableState: 'dirty' });
    expect(await api.listCheckRuns({ repo: REPO, sha: 'sha-1' })).toEqual([
      { name: 'Full suite', status: 'completed', conclusion: 'failure', url: 'https://runs/1' },
    ]);
    expect(calls[0]).toEqual([
      'api',
      '--hostname',
      'github.com',
      'repos/acme/app/pulls?state=all&sort=updated&direction=desc&per_page=5',
    ]);
    expect(calls[1]).toEqual(['api', '--hostname', 'github.com', 'repos/acme/app/pulls/7']);
    expect(calls[2]).toEqual([
      'api',
      '--hostname',
      'github.com',
      'repos/acme/app/commits/sha-1/check-runs?per_page=100&filter=latest',
    ]);
  });

  it('listCheckRunAnnotations reads a check run\'s annotations and refuses a malformed response', async () => {
    const asked: string[][] = [];
    const runner: GhCommandRunner = async (args) => {
      asked.push([...args]);
      return { status: 0, stdout: JSON.stringify([{ message: 'The job was not started because recent account payments have failed.' }, { message: '  ' }, null]), stderr: '' };
    };
    const api = new GhCliApi(runner);
    expect(await api.listCheckRunAnnotations({ repo: REPO, checkRunId: 9001 })).toEqual(['The job was not started because recent account payments have failed.']);
    expect(asked).toEqual([['api', '--hostname', 'github.com', 'repos/acme/app/check-runs/9001/annotations?per_page=100']]);
    const wrong = new GhCliApi(async () => ({ status: 0, stdout: JSON.stringify({ message: 'nope' }), stderr: '' }));
    await expect(wrong.listCheckRunAnnotations({ repo: REPO, checkRunId: 9001 })).rejects.toThrow(/expected a JSON array/u);
    const many: GhCommandRunner = async () => ({
      status: 0,
      stdout: JSON.stringify(Array.from({ length: 25 }, (_, index) => ({ message: `${String(index)}:${'z'.repeat(5000)}\u0000` }))),
      stderr: '',
    });
    const bounded = await new GhCliApi(many).listCheckRunAnnotations({ repo: REPO, checkRunId: 9001 });
    expect(bounded).toHaveLength(20);
    expect(bounded.every((message) => message.length <= 1000 && !message.includes('\u0000'))).toBe(true);
  });

  it('listPullsForHead asks the owner-qualified head filter and returns only that head (issue #243 R2-M5)', async () => {
    const asked: string[] = [];
    const runner: GhCommandRunner = async (args) => {
      const path = args[args.length - 1] ?? '';
      asked.push(path);
      // Query-dependent: only the requested owner:branch returns a pull, so
      // a dropped `head` parameter would change the returned identity.
      const matches = path.includes('head=acme%3Agru%2Fjob-1');
      const pulls = [
        {
          number: matches ? 11 : 12,
          head: { ref: matches ? 'gru/job-1' : 'other', sha: matches ? 'sha-a' : 'sha-b' },
          state: 'open',
          merged_at: null,
          mergeable_state: null,
          merge_commit_sha: null,
          html_url: matches
            ? 'https://github.com/acme/app/pull/11'
            : 'https://github.com/acme/app/pull/12',
        },
      ];
      return { status: 0, stdout: JSON.stringify(pulls), stderr: '' };
    };
    const api = new GhCliApi(runner);
    const pulls = await api.listPullsForHead({ repo: REPO, head: 'gru/job-1' });
    expect(pulls.map((pull) => pull.number)).toEqual([11]);
    expect(asked[0]).toContain('head=acme%3Agru%2Fjob-1');
    expect(asked[0]).toContain('state=open');
  });

  it('commentOnPull POSTs the body as one raw field; listIssueComments pages to a short page and never reads a truncated history as complete (#427)', async () => {
    const calls: string[][] = [];
    const page = (count: number, from: number): unknown[] =>
      Array.from({ length: count }, (_, index) => ({ id: from + index, body: `comment ${String(from + index)}`, html_url: `https://github.com/acme/app/pull/7#issuecomment-${String(from + index)}`, created_at: '2026-10-17T12:00:00Z', user: { login: 'gru-bot' } }));
    const body = '@not-a-file <!-- gru:onboarding-proof job=onboard-app head=abc -->\nline two';
    const runner: GhCommandRunner = async (args) => {
      calls.push([...args]);
      if (args.includes('POST')) {
        return { status: 0, stdout: JSON.stringify({ id: 99, body, html_url: 'https://github.com/acme/app/pull/7#issuecomment-99', user: { login: 'gru-bot' } }), stderr: '' };
      }
      const pageNumber = Number(/[?&]page=(\d+)/u.exec(args.at(-1) ?? '')?.[1]);
      return { status: 0, stdout: JSON.stringify(pageNumber === 1 ? page(100, 1) : page(3, 101)), stderr: '' };
    };
    const api = new GhCliApi(runner);
    expect(await api.commentOnPull({ repo: REPO, number: 7, body })).toEqual({ id: 99, body, url: 'https://github.com/acme/app/pull/7#issuecomment-99', createdAt: null });
    // `-f` is a raw string: a leading @ is never read as a file.
    expect(calls[0]).toEqual(['api', '--hostname', 'github.com', '--method', 'POST', 'repos/acme/app/issues/7/comments', '-f', `body=${body}`]);
    const comments = await api.listIssueComments({ repo: REPO, number: 7 });
    expect(comments).toHaveLength(103);
    expect(comments[102]).toEqual({ id: 103, body: 'comment 103', url: 'https://github.com/acme/app/pull/7#issuecomment-103', createdAt: '2026-10-17T12:00:00Z' });
    expect(calls.slice(1).map((call) => call.at(-1))).toEqual([
      'repos/acme/app/issues/7/comments?per_page=100&page=1',
      'repos/acme/app/issues/7/comments?per_page=100&page=2',
    ]);
    const endless = new GhCliApi(async () => ({ status: 0, stdout: JSON.stringify(page(100, 1)), stderr: '' }));
    await expect(endless.listIssueComments({ repo: REPO, number: 7 })).rejects.toThrow(/more than 1000 comments; the rest were not read/);
    const refused = new GhCliApi(async () => ({ status: 1, stdout: '', stderr: 'HTTP 403: Resource not accessible by integration' }));
    await expect(refused.commentOnPull({ repo: REPO, number: 7, body })).rejects.toBeInstanceOf(GhApiError);
  });

  it('ghHttpStatus reads the status gh printed for a refused call, and is null when gh named none or the error is not gh\'s (#427)', async () => {
    const refusing = (stderr: string): GhCliApi => new GhCliApi(async () => ({ status: 1, stdout: '', stderr }));
    const refusal = async (api: GhCliApi): Promise<unknown> => api.commentOnPull({ repo: REPO, number: 7, body: 'x' }).then(() => null, (error: unknown) => error);
    const forbidden = await refusal(refusing('gh: Resource not accessible by integration (HTTP 403)'));
    expect(forbidden).toBeInstanceOf(GhApiError);
    expect(ghHttpStatus(forbidden)).toBe(403);
    expect(ghHttpStatus(await refusal(refusing('gh: Validation Failed (HTTP 422)\n{"message":"Validation Failed"}')))).toBe(422);
    expect(ghHttpStatus(await refusal(refusing('gh: API rate limit exceeded (HTTP 429)')))).toBe(429);
    // No status printed, no cause kept, or not gh's error: null.
    expect(ghHttpStatus(await refusal(refusing('error connecting to api.github.com')))).toBeNull();
    expect(ghHttpStatus(await refusal(new GhCliApi(async () => ({ status: 0, stdout: 'not json', stderr: '' }))))).toBeNull();
    expect(ghHttpStatus(new GhApiError('comment on acme/app#7 (HTTP 403)'))).toBeNull();
    expect(ghHttpStatus(new Error('gh: Resource not accessible by integration (HTTP 403)'))).toBeNull();
    expect(ghHttpStatus('(HTTP 403)')).toBeNull();
  });

  it('ghRateLimited reads a primary or secondary rate limit as one, even when GitHub answered HTTP 403, so a caller never takes it as a refusal for good (#427)', async () => {
    const refusal = async (stderr: string): Promise<unknown> =>
      new GhCliApi(async () => ({ status: 1, stdout: '', stderr })).commentOnPull({ repo: REPO, number: 7, body: 'x' }).then(() => null, (error: unknown) => error);
    const secondary = await refusal('gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)');
    expect(secondary).toBeInstanceOf(GhRateLimitedError);
    expect(ghHttpStatus(secondary)).toBe(403);
    expect(ghRateLimited(secondary)).toBe(true);
    expect(ghRateLimited(new GhApiError('comment on acme/app#7: gh exited 1', 'gh: API rate limit exceeded for user ID 1 (HTTP 403)'))).toBe(true);
    expect(ghRateLimited(await refusal('gh: Resource not accessible by integration (HTTP 403)'))).toBe(false);
    expect(ghRateLimited(new Error('API rate limit exceeded'))).toBe(false);
    // GitHub's other throttling: the abuse detection mechanism, and content created too fast.
    const abuse = await refusal('gh: You have triggered an abuse detection mechanism. Please wait a few minutes before you try again. (HTTP 403)');
    expect(ghHttpStatus(abuse)).toBe(403);
    expect(ghRateLimited(abuse)).toBe(true);
    const tooQuickly = await refusal('gh: Validation Failed: was submitted too quickly (HTTP 422)');
    expect(ghHttpStatus(tooQuickly)).toBe(422);
    expect(ghRateLimited(tooQuickly)).toBe(true);
    expect(ghRateLimited(await refusal('gh: Validation Failed: body is too long (HTTP 422)'))).toBe(false);
  });

  it('fails loud on unavailability, rate limits, and malformed responses', async () => {
    const unavailable = new GhCliApi(async () => ({ status: -1, stdout: '', stderr: '', error: 'spawn gh ENOENT' }));
    await expect(unavailable.listPulls({ repo: REPO, limit: 1 })).rejects.toThrow(/gh is unavailable/);

    const limited = new GhCliApi(async () => ({
      status: 1,
      stdout: '',
      stderr: 'HTTP 403: API rate limit exceeded for user ID 1 (https://docs.github.com/rest/rate-limits)',
      error: undefined,
    }));
    await expect(limited.listPulls({ repo: REPO, limit: 1 })).rejects.toBeInstanceOf(GhRateLimitedError);

    const malformed = new GhCliApi(async () => ({ status: 0, stdout: 'not json', stderr: '' }));
    await expect(malformed.getPull({ repo: REPO, number: 1 })).rejects.toThrow(/invalid JSON/);

    const wrongShape = new GhCliApi(async () => ({ status: 0, stdout: JSON.stringify({ message: 'nope' }), stderr: '' }));
    await expect(wrongShape.listPulls({ repo: REPO, limit: 1 })).rejects.toThrow(/expected a JSON array/);
    await expect(wrongShape.listCheckRuns({ repo: REPO, sha: 'sha-1' })).rejects.toThrow(/no check_runs array/);
  });
});

// ------------------------------------------------------------------
// The poll tick (real ledger; scripted gh)
// ------------------------------------------------------------------

interface FakeCall {
  readonly kind: 'listPulls' | 'listPullsForHead' | 'getPull' | 'listCheckRuns' | 'listCheckRunAnnotations' | 'commentOnPull' | 'listIssueComments';
  readonly repo: string;
  readonly arg: number | string | null;
}

class FakeGhApi implements GhApiPort {
  readonly calls: FakeCall[] = [];
  readonly pulls = new Map<string, GhPull[]>();
  readonly details = new Map<string, GhPull>();
  readonly checks = new Map<string, GhCheckRun[]>();
  readonly annotations = new Map<number, readonly string[]>();
  readonly failList = new Map<string, Error>();
  readonly failDetail = new Map<string, Error>();

  async listPulls(input: { repo: RepoRef; limit: number }): Promise<readonly GhPull[]> {
    const repo = repoFullName(input.repo);
    this.calls.push({ kind: 'listPulls', repo, arg: input.limit });
    const failure = this.failList.get(repo);
    if (failure !== undefined) throw failure;
    return this.pulls.get(repo) ?? [];
  }

  async listPullsForHead(input: { repo: RepoRef; head: string }): Promise<readonly GhPull[]> {
    const repo = repoFullName(input.repo);
    this.calls.push({ kind: 'listPullsForHead', repo, arg: input.head });
    const failure = this.failList.get(repo);
    if (failure !== undefined) throw failure;
    // The fake's `pulls` map is the repo's pull set; the head filter is the
    // only extra behaviour the api-shaped method adds.
    return (this.pulls.get(repo) ?? []).filter((pull) => pull.headRef === input.head);
  }

  async getPull(input: { repo: RepoRef; number: number }): Promise<GhPull> {
    const repo = repoFullName(input.repo);
    this.calls.push({ kind: 'getPull', repo, arg: input.number });
    const key = `${repo}#${input.number}`;
    const failure = this.failDetail.get(key);
    if (failure !== undefined) throw failure;
    const detail = this.details.get(key);
    if (detail === undefined) throw new Error(`no fake detail for ${key}`);
    return detail;
  }

  async listCheckRuns(input: { repo: RepoRef; sha: string }): Promise<readonly GhCheckRun[]> {
    const repo = repoFullName(input.repo);
    this.calls.push({ kind: 'listCheckRuns', repo, arg: input.sha });
    return this.checks.get(`${repo}@${input.sha}`) ?? [];
  }

  async listCheckRunAnnotations(input: { repo: RepoRef; checkRunId: number }): Promise<readonly string[]> {
    this.calls.push({ kind: 'listCheckRunAnnotations', repo: repoFullName(input.repo), arg: input.checkRunId });
    return this.annotations.get(input.checkRunId) ?? [];
  }

  async commentOnPull(input: { repo: RepoRef; number: number; body: string }): Promise<GhIssueComment> {
    this.calls.push({ kind: 'commentOnPull', repo: repoFullName(input.repo), arg: input.number });
    throw new Error('the signal poll never comments');
  }

  async listIssueComments(input: { repo: RepoRef; number: number }): Promise<readonly GhIssueComment[]> {
    this.calls.push({ kind: 'listIssueComments', repo: repoFullName(input.repo), arg: input.number });
    return [];
  }

  count(kind: FakeCall['kind']): number {
    return this.calls.filter((call) => call.kind === kind).length;
  }
}

interface FakePost {
  readonly kind: string;
  readonly routing: string;
  readonly severity: string;
  readonly title: string;
  readonly detail?: string | null;
  readonly dedupe: string;
  readonly agentId?: string | null;
}

class FakeNotifications implements GitHubPollNotifications {
  readonly posts: FakePost[] = [];
  postIncident(input: FakePost): FakePost {
    this.posts.push(input);
    return input;
  }
}

function makeLedger(): { ledger: LedgerApi; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-github-poll-'));
  const db = new LedgerDb(dir);
  return {
    ledger: new LedgerApi(db.handle),
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function addTrackedJob(ledger: LedgerApi, jobId: string, prUrl: string | null, status = 'in-review'): void {
  ledger.addJob({ id: jobId, repo: 'fixture-app', title: `t-${jobId}`, briefing: 'b' });
  ledger.setJobStatus(jobId, 'working');
  if (prUrl !== null) ledger.setJobPr(jobId, prUrl);
  if (status !== 'working') ledger.setJobStatus(jobId, status);
}

function makePoll(input: {
  ledger: LedgerApi;
  api: FakeGhApi;
  notifications?: FakeNotifications;
  maxCallsPerTick?: number;
  logs?: string[];
}): GitHubSignalPoll {
  const notifications = input.notifications ?? new FakeNotifications();
  return new GitHubSignalPoll({
    ledger: input.ledger,
    notifications,
    api: input.api,
    resolveRemote: () => null,
    ...(input.maxCallsPerTick !== undefined ? { maxCallsPerTick: input.maxCallsPerTick } : {}),
    log: (level, msg, fields) => {
      input.logs?.push(`${level} ${msg}${fields !== undefined ? ` ${JSON.stringify(fields)}` : ''}`);
    },
  });
}

function eventCount(ledger: LedgerApi, jobId: string, kind: string): number {
  return ledger.listJobEvents(jobId, { limit: 100 }).filter((event) => event.kind === kind).length;
}

describe('github signal poll tick', () => {
  it('a previously binned PR is not polled or assumed merged without independent evidence', async () => {
    const h = makeLedger();
    try {
      addTrackedJob(h.ledger, 'job-no-proof', 'https://github.com/acme/app/pull/13');
      h.ledger.setJobStatus('job-no-proof', 'binned');
      const api = new FakeGhApi();
      api.pulls.set('acme/app', [pull({ number: 13, headRef: 'gru/job-no-proof', merged: true })]);
      const result = await makePoll({ ledger: h.ledger, api }).pollOnce();
      expect(result.tracked).toBe(0);
      expect(result.calls).toBe(0);
      expect(api.calls).toEqual([]);
      expect(h.ledger.getJob('job-no-proof')?.status).toBe('binned');
      expect(h.ledger.latestJobEvent('job-no-proof', 'github.pr-merged')).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  it('an in-flight batched fetch never starts fresh detail/CI calls for a now-binned lane', async () => {
    const h = makeLedger();
    try {
      addTrackedJob(h.ledger, 'job-binned-before-detail', 'https://github.com/acme/app/pull/15');
      const api = new FakeGhApi();
      api.pulls.set('acme/app', [pull({ number: 15, headRef: 'gru/job-binned-before-detail', headSha: 'sha-15' })]);
      const originalList = api.listPulls.bind(api);
      api.listPulls = async (input) => {
        const pulls = await originalList(input);
        h.ledger.setJobStatus('job-binned-before-detail', 'binned');
        return pulls;
      };
      const result = await makePoll({ ledger: h.ledger, api }).pollOnce();
      expect(result.tracked).toBe(1); // the lane was live at tick start
      expect(result.calls).toBe(1); // the already-running batched fetch only
      expect(api.calls.map((call) => call.kind)).toEqual(['listPulls']);
      expect(result.signals).toEqual([]);
      expect(h.ledger.latestJobEvent('job-binned-before-detail', 'github.branch-state')).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  it('binning during an in-flight detail request stops subsequent CI calls but retains an observed merge', async () => {
    for (const merged of [false, true]) {
      const h = makeLedger();
      try {
        const id = `job-detail-${String(merged)}`;
        addTrackedJob(h.ledger, id, 'https://github.com/acme/app/pull/16');
        const api = new FakeGhApi();
        api.pulls.set('acme/app', [pull({ number: 16, headRef: `gru/${id}`, headSha: 'sha-16' })]);
        api.details.set('acme/app#16', pull({ number: 16, headRef: `gru/${id}`, headSha: 'sha-16',
          merged, mergeCommitSha: merged ? 'real-mc-16' : null }));
        const originalGet = api.getPull.bind(api);
        api.getPull = async (input) => {
          const detail = await originalGet(input);
          h.ledger.setJobStatus(id, 'binned');
          return detail;
        };
        const result = await makePoll({ ledger: h.ledger, api }).pollOnce();
        expect(api.calls.map((call) => call.kind)).toEqual(['listPulls', 'getPull']);
        expect(result.calls).toBe(2);
        expect(result.signals.map((signal) => signal.kind))
          .toEqual(merged ? ['pr-merged'] : []);
        expect(h.ledger.getJob(id)?.status).toBe('binned');
        if (merged) {
          expect(h.ledger.latestJobEvent(id, 'github.pr-merged')?.payload)
            .toMatchObject({ applied: false, merge_commit_sha: 'real-mc-16' });
        } else {
          expect(h.ledger.latestJobEvent(id, 'github.pr-merged')).toBeNull();
        }
      } finally {
        h.cleanup();
      }
    }
  });

  it('a merge genuinely observed in-flight after binning records one no-effect receipt without resurrecting the lane', async () => {
    const h = makeLedger();
    try {
      // The lane is trackable when the tick starts and is DISCARDED (binned)
      // during the fetch — the apply-time race the defensive skip owns.
      addTrackedJob(h.ledger, 'job-binned', 'https://github.com/acme/app/pull/12');
      const api = new FakeGhApi();
      api.pulls.set('acme/app', [
        pull({ number: 12, headRef: 'gru/job-binned', headSha: 'sha-12', merged: true, mergeCommitSha: 'mc-12', url: 'https://github.com/acme/app/pull/12' }),
      ]);
      const originalList = api.listPulls.bind(api);
      let discarded = false;
      api.listPulls = async (input) => {
        const pulls = await originalList(input);
        if (!discarded) {
          discarded = true;
          h.ledger.setJobStatus('job-binned', 'binned');
        }
        return pulls;
      };
      const logs: string[] = [];
      const poll = makePoll({ ledger: h.ledger, api, logs });
      const result = await poll.pollOnce();
      expect(discarded).toBe(true);
      expect(result.signals.map((signal) => signal.kind)).toEqual(['pr-merged']);
      // A real fetched merge is evidence, but never success or a status hop
      // on a discarded lane. The durable no-effect receipt survives retry.
      expect(h.ledger.getJob('job-binned')?.status).toBe('binned');
      expect(h.ledger.latestJobEvent('job-binned', 'github.pr-merged')?.payload).toMatchObject({
        pr: 12, merge_commit_sha: 'mc-12', applied: false, reason: 'job is binned',
      });
      expect(logs.filter((line) => line.includes('could not close the lane'))).toEqual([]);
      await poll.pollOnce();
      expect(eventCount(h.ledger, 'job-binned', 'github.pr-merged')).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  it('reads the annotation of a failed check run into the branch-state failure', async () => {
    const h = makeLedger();
    try {
      addTrackedJob(h.ledger, 'job-annotation', 'https://github.com/acme/app/pull/21');
      const api = new FakeGhApi();
      api.pulls.set('acme/app', [pull({ number: 21, headRef: 'gru/job-annotation', headSha: 'sha-21' })]);
      api.details.set('acme/app#21', pull({ number: 21, headRef: 'gru/job-annotation', headSha: 'sha-21', mergeableState: 'clean' }));
      api.checks.set('acme/app@sha-21', [{ name: 'test', status: 'completed', conclusion: 'failure', url: 'https://runs/21', id: 9001, annotationCount: 1 }]);
      const annotation = 'The job was not started because recent account payments have failed or your spending limit needs to be increased.';
      api.annotations.set(9001, [annotation]);
      const result = await makePoll({ ledger: h.ledger, api }).pollOnce();
      expect(result.signals.map((signal) => signal.kind)).toContain('ci-failed');
      expect(api.calls.some((call) => call.kind === 'listCheckRunAnnotations' && call.arg === 9001)).toBe(true);
      const state = h.ledger.latestJobEvent('job-annotation', BRANCH_STATE_EVENT);
      expect((state?.payload as { ci?: { failures?: readonly { annotation?: string }[] } } | null)?.ci?.failures?.[0]?.annotation).toBe(annotation);
    } finally {
      h.cleanup();
    }
  });

  it('does not read the same failed check run\'s annotation again until its count changes', async () => {
    const h = makeLedger();
    try {
      addTrackedJob(h.ledger, 'job-annotation-cache', 'https://github.com/acme/app/pull/22');
      const api = new FakeGhApi();
      api.pulls.set('acme/app', [pull({ number: 22, headRef: 'gru/job-annotation-cache', headSha: 'sha-22' })]);
      api.details.set('acme/app#22', pull({ number: 22, headRef: 'gru/job-annotation-cache', headSha: 'sha-22', mergeableState: 'clean' }));
      api.checks.set('acme/app@sha-22', [{ name: 'test', status: 'completed', conclusion: 'failure', url: 'https://runs/22', id: 9002, annotationCount: 1 }]);
      const annotation = 'The job was not started because recent account payments have failed or your spending limit needs to be increased.';
      api.annotations.set(9002, [annotation]);
      const poll = makePoll({ ledger: h.ledger, api });
      await poll.pollOnce();
      expect(api.calls.filter((call) => call.kind === 'listCheckRunAnnotations')).toHaveLength(1);
      expect(eventCount(h.ledger, 'job-annotation-cache', BRANCH_STATE_EVENT)).toBe(1);
      await poll.pollOnce();
      expect(api.calls.filter((call) => call.kind === 'listCheckRunAnnotations')).toHaveLength(1);
      expect(eventCount(h.ledger, 'job-annotation-cache', BRANCH_STATE_EVENT)).toBe(1);
      // The host added an annotation: the count changed, so GC reads again.
      api.checks.set('acme/app@sha-22', [{ name: 'test', status: 'completed', conclusion: 'failure', url: 'https://runs/22', id: 9002, annotationCount: 2 }]);
      api.annotations.set(9002, [annotation, 'The job was not started because Actions minutes are exhausted.']);
      await poll.pollOnce();
      expect(api.calls.filter((call) => call.kind === 'listCheckRunAnnotations')).toHaveLength(2);
      expect(eventCount(h.ledger, 'job-annotation-cache', BRANCH_STATE_EVENT)).toBe(2);
    } finally {
      h.cleanup();
    }
  });

  it('records a late annotation on the same failed run and stops reading it after', async () => {
    const h = makeLedger();
    try {
      addTrackedJob(h.ledger, 'job-annotation-late', 'https://github.com/acme/app/pull/23');
      const api = new FakeGhApi();
      api.pulls.set('acme/app', [pull({ number: 23, headRef: 'gru/job-annotation-late', headSha: 'sha-23' })]);
      api.details.set('acme/app#23', pull({ number: 23, headRef: 'gru/job-annotation-late', headSha: 'sha-23', mergeableState: 'clean' }));
      api.checks.set('acme/app@sha-23', [{ name: 'test', status: 'completed', conclusion: 'failure', url: 'https://runs/23', id: 9003, annotationCount: 0 }]);
      const poll = makePoll({ ledger: h.ledger, api });
      await poll.pollOnce();
      expect(eventCount(h.ledger, 'job-annotation-late', BRANCH_STATE_EVENT)).toBe(1);
      expect(api.calls.filter((call) => call.kind === 'listCheckRunAnnotations')).toHaveLength(0);
      const annotation = 'The job was not started because recent account payments have failed or your spending limit needs to be increased.';
      api.checks.set('acme/app@sha-23', [{ name: 'test', status: 'completed', conclusion: 'failure', url: 'https://runs/23', id: 9003, annotationCount: 1 }]);
      api.annotations.set(9003, [annotation]);
      await poll.pollOnce();
      expect(api.calls.filter((call) => call.kind === 'listCheckRunAnnotations')).toHaveLength(1);
      expect(eventCount(h.ledger, 'job-annotation-late', BRANCH_STATE_EVENT)).toBe(2);
      const state = h.ledger.latestJobEvent('job-annotation-late', BRANCH_STATE_EVENT);
      expect((state?.payload as { ci?: { failures?: readonly { annotation?: string }[] } } | null)?.ci?.failures?.[0]?.annotation).toBe(annotation);
      await poll.pollOnce();
      expect(api.calls.filter((call) => call.kind === 'listCheckRunAnnotations')).toHaveLength(1);
      expect(eventCount(h.ledger, 'job-annotation-late', BRANCH_STATE_EVENT)).toBe(2);
    } finally {
      h.cleanup();
    }
  });

  it('a check-run result arriving after binning never posts a stale judgment CI alert', async () => {
    const h = makeLedger();
    try {
      addTrackedJob(h.ledger, 'job-binned-ci', 'https://github.com/acme/app/pull/14');
      const api = new FakeGhApi();
      api.pulls.set('acme/app', [pull({ number: 14, headRef: 'gru/job-binned-ci', headSha: 'sha-14' })]);
      api.details.set('acme/app#14', pull({ number: 14, headRef: 'gru/job-binned-ci', headSha: 'sha-14', mergeableState: 'clean' }));
      api.checks.set('acme/app@sha-14', [{ name: 'Perkins review', status: 'completed', conclusion: 'failure', url: 'https://runs/14' }]);
      const originalChecks = api.listCheckRuns.bind(api);
      api.listCheckRuns = async (input) => {
        const runs = await originalChecks(input);
        h.ledger.setJobStatus('job-binned-ci', 'binned');
        return runs;
      };
      const notifications = new FakeNotifications();
      const result = await makePoll({ ledger: h.ledger, api, notifications }).pollOnce();
      expect(api.calls.map((call) => call.kind)).toEqual(['listPulls', 'getPull', 'listCheckRuns']);
      expect(result.signals).toEqual([]);
      expect(h.ledger.getJob('job-binned-ci')?.status).toBe('binned');
      expect(eventCount(h.ledger, 'job-binned-ci', 'github.ci-failed')).toBe(0);
      expect(notifications.posts).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  it('one tick applies the merged and conflict mappings against a real ledger, with one cursor event per change', async () => {
    const h = makeLedger();
    try {
      addTrackedJob(h.ledger, 'job-merge', 'https://github.com/acme/app/pull/10');
      addTrackedJob(h.ledger, 'job-conflict', 'https://github.com/acme/app/pull/11');
      // The lane's worker is the existing agentId binding the escalation
      // row carries (tracked-review A4): the job is already validated by
      // the poll, so the row is bound without guessing. A second lane's
      // worker is registered after it (and sorts ahead on tie), so the
      // binding must pick by JOB, not by first-minion (followup V1).
      h.ledger.registerAgent({ id: 'minion-conflict', role: 'minion', jobId: 'job-conflict' });
      h.ledger.registerAgent({ id: 'a-minion-merge', role: 'minion', jobId: 'job-merge' });
      const api = new FakeGhApi();
      api.pulls.set('acme/app', [
        pull({ number: 10, headRef: 'gru/job-merge', headSha: 'sha-10', merged: true, mergeCommitSha: 'mc-10', url: 'https://github.com/acme/app/pull/10' }),
        pull({ number: 11, headRef: 'gru/job-conflict', headSha: 'sha-11', url: 'https://github.com/acme/app/pull/11' }),
      ]);
      api.details.set('acme/app#11', pull({ number: 11, headRef: 'gru/job-conflict', headSha: 'sha-11', mergeableState: 'dirty', url: 'https://github.com/acme/app/pull/11' }));
      const notifications = new FakeNotifications();
      const poll = makePoll({ ledger: h.ledger, api, notifications });

      const result = await poll.pollOnce();
      expect(result.tracked).toBe(2);
      expect(result.observed).toBe(2);
      expect(result.budgetExhausted).toBe(false);
      expect(result.rateLimited).toBe(false);
      expect(result.signals.map((signal) => signal.kind).sort()).toEqual(['pr-conflict', 'pr-merged']);

      expect(h.ledger.getJob('job-merge')?.status).toBe('merged');
      expect(h.ledger.latestJobEvent('job-merge', 'github.pr-merged')?.payload).toMatchObject({
        applied: true,
        pr: 10,
        merge_commit_sha: 'mc-10',
      });
      // merged is terminal: exactly one transition event
      expect(eventCount(h.ledger, 'job-merge', 'github.pr-merged')).toBe(1);

      expect(h.ledger.latestJobEvent('job-conflict', 'github.pr-conflict')?.payload).toMatchObject({
        pr: 11,
        mergeable_state: 'dirty',
      });
      expect(notifications.posts).toHaveLength(1);
      expect(notifications.posts[0]).toMatchObject({
        kind: 'github.pr-conflict:job-conflict',
        // Issue #215: mechanical tier routes fyi like mechanical CI —
        // the digest and board visibility carry the conflict, Gru is
        // never woken for it.
        routing: 'fyi',
        severity: 'error',
        dedupe: 'unacked',
        agentId: 'minion-conflict',
      });
      // Merge boundary (owner ruling 2026-10-10): the mechanical conflict
      // tier coordinates integration, never a rebase.
      expect(notifications.posts[0]?.detail).toContain('Silas coordinates the conflict integration within mandate');
      expect(notifications.posts[0]?.detail).not.toContain('rebase');

      // one dedupe cursor per job, recording the observed state
      for (const jobId of ['job-merge', 'job-conflict']) {
        expect(eventCount(h.ledger, jobId, BRANCH_STATE_EVENT)).toBe(1);
      }
      expect(readBranchState(h.ledger, 'job-merge')?.merged).toBe(true);
      expect(readBranchState(h.ledger, 'job-conflict')?.mergeableState).toBe('dirty');
    } finally {
      h.cleanup();
    }
  });

  it('a mechanical conflict posts fyi and is never a Gru wake candidate under notify_wake action-required (issue #215)', async () => {
    const h = makeLedger();
    try {
      addTrackedJob(h.ledger, 'job-dirty', 'https://github.com/acme/app/pull/21');
      const api = new FakeGhApi();
      api.pulls.set('acme/app', [pull({ number: 21, headRef: 'gru/job-dirty', headSha: 'sha-21' })]);
      api.details.set('acme/app#21', pull({ number: 21, headRef: 'gru/job-dirty', headSha: 'sha-21', mergeableState: 'dirty' }));
      const notifications = new FakeNotifications();
      const poll = makePoll({ ledger: h.ledger, api, notifications });

      const result = await poll.pollOnce();
      expect(result.signals.map((signal) => signal.kind)).toEqual(['pr-conflict']);
      // Same tier rule as mechanical CI: routing fyi means the
      // action-required wake policy never sees a candidate; the ledger
      // event stays the record.
      expect(notifications.posts).toHaveLength(1);
      expect(notifications.posts[0]).toMatchObject({
        kind: 'github.pr-conflict:job-dirty',
        routing: 'fyi',
        severity: 'error',
        dedupe: 'unacked',
      });
      expect(notifications.posts[0]?.title).toContain('conflicts with its base');
      expect(h.ledger.latestJobEvent('job-dirty', 'github.pr-conflict')).not.toBeNull();
    } finally {
      h.cleanup();
    }
  });

  it('a second identical tick applies nothing: no notifications, no events, no transitions', async () => {
    const h = makeLedger();
    try {
      addTrackedJob(h.ledger, 'job-merge', 'https://github.com/acme/app/pull/10');
      addTrackedJob(h.ledger, 'job-conflict', 'https://github.com/acme/app/pull/11');
      addTrackedJob(h.ledger, 'job-green', 'https://github.com/acme/app/pull/12');
      const api = new FakeGhApi();
      api.pulls.set('acme/app', [
        pull({ number: 10, headRef: 'gru/job-merge', headSha: 'sha-10', merged: true }),
        pull({ number: 11, headRef: 'gru/job-conflict', headSha: 'sha-11' }),
        pull({ number: 12, headRef: 'gru/job-green', headSha: 'sha-12' }),
      ]);
      api.details.set('acme/app#11', pull({ number: 11, headRef: 'gru/job-conflict', headSha: 'sha-11', mergeableState: 'dirty' }));
      api.details.set('acme/app#12', pull({ number: 12, headRef: 'gru/job-green', headSha: 'sha-12', mergeableState: 'clean' }));
      api.checks.set('acme/app@sha-12', [{ name: 'Full suite', status: 'completed', conclusion: 'success', url: 'https://runs/12' }]);
      const notifications = new FakeNotifications();
      const poll = makePoll({ ledger: h.ledger, api, notifications });

      const first = await poll.pollOnce();
      expect(first.signals.map((signal) => signal.kind).sort()).toEqual(['ci-green', 'pr-conflict', 'pr-merged']);
      const firstCounts = {
        mergeEvents: eventCount(h.ledger, 'job-merge', 'github.pr-merged'),
        conflictEvents: eventCount(h.ledger, 'job-conflict', 'github.pr-conflict'),
        greenEvents: eventCount(h.ledger, 'job-green', 'github.ci-green'),
        cursorEvents: eventCount(h.ledger, 'job-conflict', BRANCH_STATE_EVENT),
        posts: notifications.posts.length,
      };

      const second = await poll.pollOnce();
      expect(second.signals).toEqual([]);
      expect(eventCount(h.ledger, 'job-merge', 'github.pr-merged')).toBe(firstCounts.mergeEvents);
      expect(eventCount(h.ledger, 'job-conflict', 'github.pr-conflict')).toBe(firstCounts.conflictEvents);
      expect(eventCount(h.ledger, 'job-green', 'github.ci-green')).toBe(firstCounts.greenEvents);
      expect(eventCount(h.ledger, 'job-conflict', BRANCH_STATE_EVENT)).toBe(firstCounts.cursorEvents);
      expect(notifications.posts).toHaveLength(firstCounts.posts);
    } finally {
      h.cleanup();
    }
  });

  it('carries polled check-run URLs into the recorded event and the frozen CI receipt', async () => {
    const h = makeLedger();
    try {
      addTrackedJob(h.ledger, 'job-runs', 'https://github.com/acme/app/pull/50');
      const api = new FakeGhApi();
      api.pulls.set('acme/app', [pull({ number: 50, headRef: 'gru/job-runs', headSha: 'sha-50' })]);
      api.details.set('acme/app#50', pull({ number: 50, headRef: 'gru/job-runs', headSha: 'sha-50', mergeableState: 'clean' }));
      api.checks.set('acme/app@sha-50', [{
        name: 'Full suite (Node 22)',
        status: 'completed',
        conclusion: 'success',
        url: 'https://github.com/acme/app/actions/runs/37084763772',
      }]);
      const poll = makePoll({ ledger: h.ledger, api });
      await poll.pollOnce();
      const green = h.ledger.latestJobEvent('job-runs', 'github.ci-green');
      expect(green).not.toBeNull();
      expect((green!.payload as { runs?: Array<{ name: string; url: string }> }).runs).toEqual([
        { name: 'Full suite (Node 22)', url: 'https://github.com/acme/app/actions/runs/37084763772' },
      ]);
      // The cursor round-trip keeps the run identity too, so later ticks and
      // carried-forward states do not silently drop the URL.
      expect(readBranchState(h.ledger, 'job-runs')?.ci?.runs).toEqual([
        { name: 'Full suite (Node 22)', url: 'https://github.com/acme/app/actions/runs/37084763772' },
      ]);
      const receipt = renderRecordedCiEvidence({
        events: {
          branchState: h.ledger.latestJobEvent('job-runs', BRANCH_STATE_EVENT),
          ciGreen: green,
          ciFailed: null,
        },
        targetSha: 'sha-50',
        expectedRepo: 'acme/app',
        expectedPr: 50,
      });
      expect(receipt.record.state).toBe('green');
      expect(receipt.block).toContain('https://github.com/acme/app/actions/runs/37084763772');
    } finally {
      h.cleanup();
    }
  });

  it('a merged PR closes a blocked or delivered lane through the legal in-review hop', async () => {
    const h = makeLedger();
    try {
      addTrackedJob(h.ledger, 'job-blocked', 'https://github.com/acme/app/pull/20', 'blocked');
      addTrackedJob(h.ledger, 'job-delivered', 'https://github.com/acme/app/pull/21', 'delivered');
      const api = new FakeGhApi();
      api.pulls.set('acme/app', [
        pull({ number: 20, headRef: 'gru/job-blocked', headSha: 'sha-20', merged: true }),
        pull({ number: 21, headRef: 'gru/job-delivered', headSha: 'sha-21', merged: true }),
      ]);
      const poll = makePoll({ ledger: h.ledger, api });
      await poll.pollOnce();
      expect(h.ledger.getJob('job-blocked')?.status).toBe('merged');
      expect(h.ledger.getJob('job-delivered')?.status).toBe('merged');
      expect(h.ledger.getJob('job-blocked')?.status).not.toBe('done');
    } finally {
      h.cleanup();
    }
  });

  it('a conflict row with no bound worker stays unbound and live', async () => {
    const h = makeLedger();
    try {
      addTrackedJob(h.ledger, 'job-nominion', 'https://github.com/acme/app/pull/13');
      // Another lane's worker ranks first: the unbound lane must NOT
      // borrow it (followup V1). The other lane must exist as a real job
      // (the agent→job FK); it is not a tracked poll lane (no PR URL).
      h.ledger.addJob({ id: 'job-elsewhere', repo: 'fixture', title: 'other', briefing: 'b' });
      h.ledger.setJobStatus('job-elsewhere', 'working');
      h.ledger.registerAgent({ id: 'a-minion-other', role: 'minion', jobId: 'job-elsewhere' });
      const api = new FakeGhApi();
      api.pulls.set('acme/app', [
        pull({ number: 13, headRef: 'gru/job-nominion', headSha: 'sha-13', url: 'https://github.com/acme/app/pull/13' }),
      ]);
      api.details.set('acme/app#13', pull({ number: 13, headRef: 'gru/job-nominion', headSha: 'sha-13', mergeableState: 'dirty', url: 'https://github.com/acme/app/pull/13' }));
      const notifications = new FakeNotifications();
      const poll = makePoll({ ledger: h.ledger, api, notifications });

      await poll.pollOnce();
      expect(notifications.posts).toHaveLength(1);
      expect(notifications.posts[0]).toMatchObject({
        kind: 'github.pr-conflict:job-nominion',
        routing: 'fyi',
        agentId: null,
      });
    } finally {
      h.cleanup();
    }
  });

  it('a pre-#215 unacked action-required conflict row is re-triaged fyi so it stops waking Gru (issue #215)', async () => {
    const h = makeLedger();
    try {
      addTrackedJob(h.ledger, 'job-legacy', 'https://github.com/acme/app/pull/41');
      // A legacy row from before the routing change: postIncident dedupe
      // would reuse it forever with its old wake-eligible routing.
      const center = new NotificationCenter({ ledger: h.ledger, bus: new EventBus() });
      const legacy = center.postIncident({
        kind: 'github.pr-conflict:job-legacy',
        routing: 'action-required',
        severity: 'error',
        title: 'PR #41 conflicts with its base (acme/app)',
        dedupe: 'unacked',
        agentId: null,
      });
      expect(legacy.routing).toBe('action-required');
      const api = new FakeGhApi();
      api.pulls.set('acme/app', [pull({ number: 41, headRef: 'gru/job-legacy', headSha: 'sha-41' })]);
      api.details.set('acme/app#41', pull({ number: 41, headRef: 'gru/job-legacy', headSha: 'sha-41', mergeableState: 'dirty' }));
      const poll = new GitHubSignalPoll({
        ledger: h.ledger,
        notifications: {
          postIncident: (input: Parameters<NotificationCenter['postIncident']>[0]) => center.postIncident(input),
          retriageUnacked: (kind: string, routing: 'action-required' | 'fyi' | 'needs-owner', by: string) =>
            center.retriageUnacked(kind, routing, by),
        },
        api,
        resolveRemote: () => null,
      });

      await poll.pollOnce();
      const rows = h.ledger.listNotifications().filter((row) => row.kind === 'github.pr-conflict:job-legacy');
      expect(rows).toHaveLength(1);
      expect(rows[0]?.routing).toBe('fyi');
      expect(rows[0]?.id).toBe(legacy.id);
      expect(rows[0]?.ackedAt).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  it('routes CI failure by check kind: judgment is action-required, mechanical is fyi', async () => {
    const h = makeLedger();
    try {
      addTrackedJob(h.ledger, 'job-mech', 'https://github.com/acme/app/pull/30');
      addTrackedJob(h.ledger, 'job-judge', 'https://github.com/acme/app/pull/31');
      // The judgment lane's worker is the binding target; a second lane's
      // worker sorts first, so the binding must pick by job (followup V1).
      h.ledger.registerAgent({ id: 'a-minion-mech', role: 'minion', jobId: 'job-mech' });
      h.ledger.registerAgent({ id: 'minion-judge', role: 'minion', jobId: 'job-judge' });
      const api = new FakeGhApi();
      api.pulls.set('acme/app', [
        pull({ number: 30, headRef: 'gru/job-mech', headSha: 'sha-30' }),
        pull({ number: 31, headRef: 'gru/job-judge', headSha: 'sha-31' }),
      ]);
      api.details.set('acme/app#30', pull({ number: 30, headRef: 'gru/job-mech', headSha: 'sha-30', mergeableState: 'clean' }));
      api.details.set('acme/app#31', pull({ number: 31, headRef: 'gru/job-judge', headSha: 'sha-31', mergeableState: 'clean' }));
      api.checks.set('acme/app@sha-30', [{ name: 'Full suite (Node 22)', status: 'completed', conclusion: 'failure', url: 'https://runs/30' }]);
      api.checks.set('acme/app@sha-31', [{ name: 'Perkins review', status: 'completed', conclusion: 'failure', url: 'https://runs/31' }]);
      const notifications = new FakeNotifications();
      const poll = makePoll({ ledger: h.ledger, api, notifications });

      await poll.pollOnce();
      const byJob = new Map(notifications.posts.map((post) => [post.kind, post]));
      const mechanical = byJob.get('github.ci-failed:job-mech:sha-30');
      const judgment = byJob.get('github.ci-failed:job-judge:sha-31');
      expect(mechanical).toMatchObject({ routing: 'fyi', severity: 'error', dedupe: 'unacked' });
      expect(mechanical?.detail).toContain('https://runs/30');
      expect(mechanical?.detail).toContain('tier 1 (mechanical)');
      // Mechanical rows stay unbound; judgment rows bind the lane's worker.
      expect(mechanical?.agentId).toBeUndefined();
      expect(judgment).toMatchObject({ routing: 'action-required', severity: 'error', agentId: 'minion-judge' });
      expect(judgment?.detail).toContain('tier 2 (judgment)');
      expect(h.ledger.latestJobEvent('job-mech', 'github.ci-failed')?.payload).toMatchObject({ tier: 'mechanical' });
      expect(h.ledger.latestJobEvent('job-judge', 'github.ci-failed')?.payload).toMatchObject({ tier: 'judgment' });
    } finally {
      h.cleanup();
    }
  });

  it('poll tick budget: one pulls call per repo, one detail per open PR, one check-runs call per unique sha', async () => {
    const h = makeLedger();
    try {
      addTrackedJob(h.ledger, 'job-a1', 'https://github.com/acme/app/pull/40');
      addTrackedJob(h.ledger, 'job-a2', 'https://github.com/acme/app/pull/41');
      addTrackedJob(h.ledger, 'job-b1', 'https://github.com/acme/other/pull/42');
      const api = new FakeGhApi();
      api.pulls.set('acme/app', [
        pull({ number: 40, headRef: 'gru/job-a1', headSha: 'sha-shared' }),
        pull({ number: 41, headRef: 'gru/job-a2', headSha: 'sha-shared' }),
      ]);
      api.pulls.set('acme/other', [pull({ number: 42, headRef: 'gru/job-b1', headSha: 'sha-b1' })]);
      for (const number of [40, 41]) {
        api.details.set(`acme/app#${number}`, pull({ number, headRef: number === 40 ? 'gru/job-a1' : 'gru/job-a2', headSha: 'sha-shared', mergeableState: 'clean' }));
      }
      api.details.set('acme/other#42', pull({ number: 42, headRef: 'gru/job-b1', headSha: 'sha-b1', mergeableState: 'clean' }));

      const poll = makePoll({ ledger: h.ledger, api });
      const result = await poll.pollOnce();
      // 2 repos x 1 list + 3 open PRs x 1 detail + 2 unique shas x 1 check-runs
      expect(result.calls).toBe(7);
      expect(api.count('listPulls')).toBe(2);
      expect(api.count('getPull')).toBe(3);
      expect(api.count('listCheckRuns')).toBe(2);
      expect(result.observed).toBe(3);
    } finally {
      h.cleanup();
    }
  });

  it('the per-tick call cap defers the remainder of the tick loudly', async () => {
    const h = makeLedger();
    try {
      addTrackedJob(h.ledger, 'job-a1', 'https://github.com/acme/app/pull/50');
      addTrackedJob(h.ledger, 'job-a2', 'https://github.com/acme/app/pull/51');
      const api = new FakeGhApi();
      api.pulls.set('acme/app', [
        pull({ number: 50, headRef: 'gru/job-a1', headSha: 'sha-a1' }),
        pull({ number: 51, headRef: 'gru/job-a2', headSha: 'sha-a2' }),
      ]);
      api.details.set('acme/app#50', pull({ number: 50, headRef: 'gru/job-a1', headSha: 'sha-a1', mergeableState: 'clean' }));
      api.details.set('acme/app#51', pull({ number: 51, headRef: 'gru/job-a2', headSha: 'sha-a2', mergeableState: 'clean' }));
      const logs: string[] = [];
      const poll = makePoll({ ledger: h.ledger, api, maxCallsPerTick: 3, logs });

      const result = await poll.pollOnce();
      expect(result.calls).toBe(3);
      expect(result.budgetExhausted).toBe(true);
      expect(api.count('listPulls')).toBe(1);
      // the second lane's detail call was never attempted
      expect(api.count('getPull')).toBe(1);
      expect(result.observed).toBe(1);
      expect(logs.join('\n')).toContain('budget exhausted');
    } finally {
      h.cleanup();
    }
  });

  it('a GitHub rate limit aborts the tick and is reported, never hammered', async () => {
    const h = makeLedger();
    try {
      addTrackedJob(h.ledger, 'job-rl', 'https://github.com/acme/app/pull/60');
      const api = new FakeGhApi();
      api.failList.set('acme/app', new GhRateLimitedError('HTTP 403: API rate limit exceeded'));
      const logs: string[] = [];
      const poll = makePoll({ ledger: h.ledger, api, logs });
      const result = await poll.pollOnce();
      expect(result.rateLimited).toBe(true);
      expect(result.budgetExhausted).toBe(false);
      expect(result.calls).toBe(1);
      expect(result.observed).toBe(0);
      expect(logs.join('\n')).toContain('rate limit');
    } finally {
      h.cleanup();
    }
  });

  it('a failing repo does not blind the others: its lanes are skipped, the rest observe', async () => {
    const h = makeLedger();
    try {
      addTrackedJob(h.ledger, 'job-bad', 'https://github.com/acme/broken/pull/70');
      addTrackedJob(h.ledger, 'job-good', 'https://github.com/acme/app/pull/71');
      const api = new FakeGhApi();
      api.failList.set('acme/broken', new GhApiError('boom'));
      api.pulls.set('acme/app', [pull({ number: 71, headRef: 'gru/job-good', headSha: 'sha-71', merged: true })]);
      const logs: string[] = [];
      const poll = makePoll({ ledger: h.ledger, api, logs });

      const result = await poll.pollOnce();
      expect(result.rateLimited).toBe(false);
      expect(result.budgetExhausted).toBe(false);
      expect(result.observed).toBe(1);
      expect(h.ledger.getJob('job-good')?.status).toBe('merged');
      expect(h.ledger.getJob('job-bad')?.status).toBe('in-review');
      expect(logs.join('\n')).toContain('boom');
    } finally {
      h.cleanup();
    }
  });
});

describe('byte-correct bounded gh command transport', () => {
  afterEach(() => { vi.useRealTimers(); vi.mocked(spawn).mockClear(); });
  function childFixture() {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(() => true),
    });
    vi.mocked(spawn).mockReturnValueOnce(child as never);
    return child;
  }

  it('preserves split UTF-8 codepoints, BOM bytes and the exact intake response byte hash', async () => {
    const child = childFixture();
    const bytes = Buffer.from('\uFEFF' + JSON.stringify({ number: 296, html_url: 'https://github.com/owner/demo/issues/296', title: '雪🙂', body: 'café', updated_at: '2026-10-10T12:00:00Z' }) + '\n');
    const captured = captureSources('/explicit-repo', { kind: 'issue', reference: '#296' }, {
      uploadsDir: '/explicit-uploads', remote: () => ({ host: 'github.com', owner: 'owner', repo: 'demo' }),
    });
    // Every byte is a distinct OS chunk: deterministic splits inside both
    // three- and four-byte codepoints, not timing-dependent child writes.
    for (const byte of bytes) child.stdout.emit('data', Buffer.from([byte]));
    child.emit('close', 0);
    const capture = await captured;
    expect(capture.gaps).toEqual([]);
    expect(capture.snapshots[0]?.raw).toBe(bytes.toString('utf8'));
    expect(capture.snapshots[0]?.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(capture.snapshots[0]?.text).toBe('雪🙂\n\ncafé');
    expect(spawn).toHaveBeenCalledWith('gh', ['api', '--hostname', 'github.com', 'repos/owner/demo/issues/296'], { stdio: ['ignore', 'pipe', 'pipe'] });
  });

  it('kills intake transport immediately at 256 KiB and bounds stderr without preserving a truncated snapshot', async () => {
    const child = childFixture();
    const captured = captureSources('/explicit-repo', { kind: 'issue', reference: '#296' }, {
      uploadsDir: '/explicit-uploads', remote: () => ({ host: 'github.com', owner: 'owner', repo: 'demo' }),
    });
    child.stderr.emit('data', Buffer.alloc(8192, 'e'));
    child.stdout.emit('data', Buffer.alloc(INTAKE_MAX_SOURCE_BYTES, 'a'));
    expect(child.kill).not.toHaveBeenCalled();
    child.stdout.emit('data', Buffer.from('é'));
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    // More bytes and close cannot change the already-settled refusal.
    child.stdout.emit('data', Buffer.alloc(INTAKE_MAX_SOURCE_BYTES, 'b'));
    child.emit('close', 0);
    const capture = await captured;
    expect(capture.snapshots).toEqual([]);
    expect(capture.gaps[0]).toMatchObject({ code: 'GhApiError' });
    expect(capture.gaps[0]?.question).toContain('exceeds 262144 bytes');
    const bounded = childFixture();
    const result = defaultGhRunner('gh', { maxOutputBytes: 8, maxStderrBytes: 4 })([]);
    bounded.stderr.emit('data', Buffer.from('abcdef'));
    bounded.emit('close', 1);
    expect((await result).stderr).toBe('abcd');
  });

  it('retains the shared 16 MiB output and 30-second timeout defaults with optional narrower timeout', async () => {
    vi.useFakeTimers();
    const shared = childFixture();
    const result = defaultGhRunner()([]);
    shared.stdout.emit('data', Buffer.alloc(INTAKE_MAX_SOURCE_BYTES + 1, 'a'));
    expect(shared.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(29999);
    expect(shared.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(shared.kill).toHaveBeenCalledWith('SIGKILL');
    expect((await result).error).toContain('30000 ms');
    const narrow = childFixture();
    const limited = defaultGhRunner('gh', { timeoutMs: 25 })([]);
    await vi.advanceTimersByTimeAsync(25);
    expect(narrow.kill).toHaveBeenCalledWith('SIGKILL');
    expect((await limited).error).toContain('25 ms');
    const full = childFixture();
    const fullResult = defaultGhRunner()([]);
    full.stdout.emit('data', Buffer.alloc(16 * 1024 * 1024, 'a'));
    expect(full.kill).not.toHaveBeenCalled();
    full.stdout.emit('data', Buffer.from('b'));
    expect(full.kill).toHaveBeenCalledWith('SIGKILL');
    expect((await fullResult).error).toContain('16777216 bytes');
  });

  it('refuses invalid intake UTF-8 byte chunks while retaining the request and inventing no snapshot or requirements', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'gc-intake-invalid-utf8-')));
    try {
      const repoPath = join(root, 'workspace', 'demo');
      mkdirSync(repoPath, { recursive: true });
      execFileSync('git', ['init', '-q', repoPath]);
      const dataDir = join(root, 'private-home');
      const service = new IntakeService({ dataDir, workspaceRoot: join(root, 'workspace'), uploadsDir: join(dataDir, 'uploads'), managedRepos: () => [repoPath], remote: () => ({ host: 'github.com', owner: 'owner', repo: 'demo' }) });
      const request = { repoPath, intakeId: 'intake-296', requestId: 'r1', source: { kind: 'issue' as const, reference: '#296' } };
      const child = childFixture();
      const pending = service.preview(request);
      const bytes = Buffer.concat([Buffer.from('{"number":296,"html_url":"https://github.com/owner/demo/issues/296","title":"Issue","body":"'), Buffer.from([0xc3, 0x28]), Buffer.from('","updated_at":"2026-10-10T12:00:00Z"}')]);
      for (const byte of bytes) child.stdout.emit('data', Buffer.from([byte]));
      child.emit('close', 0);
      const proposal = await pending;
      expect(proposal.gaps[0]).toMatchObject({ code: 'GhApiError', question: expect.stringContaining('not valid UTF-8') });
      expect(proposal.snapshots).toEqual([]);
      expect(proposal.requirements).toEqual([]);
      expect(proposal.plan.heists).toEqual([]);
      expect(proposal.executable).toBe(false);
      const prefix = join(dataDir, 'projects', digest(repoPath), 'intakes', request.intakeId, 'operational', 'requests/r1');
      expect(JSON.parse(readFileSync(join(prefix, 'input.json'), 'utf8')).source).toEqual({ ...request.source, commentIds: [] });
      expect(JSON.parse(readFileSync(join(prefix, 'capture.json'), 'utf8')).snapshots).toEqual([]);
      const limited = childFixture();
      const retry = service.preview({ ...request, requestId: 'r2', source: { ...request.source, commentIds: [91] } });
      limited.stdout.emit('data', bytes);
      limited.stderr.emit('data', Buffer.from('API rate limit exceeded'));
      limited.emit('close', 1);
      const stopped = await retry;
      expect(stopped.snapshots).toEqual([]);
      expect(stopped.requirements).toEqual([]);
      expect(stopped.gaps.map((gap) => gap.code)).toEqual(['GhRateLimitedError', 'intake_supporting_source_unattempted']);
      expect(stopped.gaps[0]?.question).toContain('rate limit');
      expect(spawn).toHaveBeenCalledTimes(2); // never attempts the selected comment
      expect(existsSync(join(dataDir, 'jobs'))).toBe(false);
      expect(execFileSync('git', ['-C', repoPath, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' }).match(/^worktree /gmu)).toHaveLength(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('leaves ordinary shared replacement decoding unchanged while offering strict intake-only decoding', async () => {
    const shared = childFixture();
    const ordinary = defaultGhRunner()([]);
    shared.stdout.emit('data', Buffer.from([0xc3, 0x28]));
    shared.emit('close', 0);
    expect(await ordinary).toEqual({ status: 0, stdout: '\uFFFD(', stderr: '' });
    const strict = childFixture();
    const exact = defaultGhRunner('gh', { strictUtf8: true })([]);
    strict.stdout.emit('data', Buffer.from([0xc3]));
    strict.stdout.emit('data', Buffer.from([0x28]));
    strict.emit('close', 0);
    expect(await exact).toMatchObject({ status: -1, stdout: '', error: expect.stringContaining('not valid UTF-8') });
  });

  it('retains exact valid timeout-prefix evidence without any complete-source identity or planning text', async () => {
    vi.useFakeTimers();
    const child = childFixture();
    const raw = '\uFEFF{"number":296,"title":"雪🙂"';
    const captured = captureSources('/explicit-repo', { kind: 'issue', reference: '#296' }, {
      uploadsDir: '/explicit-uploads', remote: () => ({ host: 'github.com', owner: 'owner', repo: 'demo' }),
    });
    for (const byte of Buffer.from(raw)) child.stdout.emit('data', Buffer.from([byte]));
    await vi.advanceTimersByTimeAsync(30_000);
    const capture = await captured;
    expect(capture.gaps[0]).toMatchObject({ code: 'GhApiError', question: expect.stringContaining('30000 ms') });
    expect(capture.snapshots).toHaveLength(1);
    expect(capture.snapshots[0]).toMatchObject({ raw, sha256: digest(Buffer.from(raw)), revision: `sha256:${digest(Buffer.from(raw))}`, text: '', identifiers: {} });
    expect(capture.requirements).toEqual([]);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

});
