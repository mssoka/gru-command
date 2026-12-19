import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, configPathFor, loadConfig, mergeWaitFor, mergeWaitMatch, type MergeConfig } from '../src/config.js';
import { renderReferenceConfig } from '../src/config-reference.js';
import { GruAwareness } from '../src/chat/awareness.js';
import {
  AUTO_MERGE_LEFT_EVENT,
  AUTO_MERGE_MERGED_EVENT,
  AUTO_MERGE_ON_CARD,
  AUTO_MERGE_REQUESTED_EVENT,
  AUTO_MERGE_WAIT_LIMIT_MS,
  AutoMerger,
  AutoMergeUndoRefusal,
  autoMergeNote,
  REVERT_SCAN_EVERY_MS,
  type AutoMergePass,
} from '../src/dispatch/auto-merge.js';
import {
  GhApiError,
  GhCliApi,
  GhTimeoutError,
  repoFullName,
  type GhCheckRun,
  type GhCommandRunner,
  type GhHeadChecks,
  type GhMergeBase,
  type GhMergePort,
  type GhMergeResult,
  type GhPull,
  type GhPullReview,
  type LaneRemoteResolver,
  type RepoRef,
  type TrackedLane,
} from '../src/dispatch/github-poll.js';
import type { LowRiskInput, LowRiskJudgement } from '../src/dispatch/low-risk.js';
import type { ReviewedInput, ReviewedJudgement } from '../src/dispatch/reviewed-change.js';
import {
  AUTO_MERGE_MAIN_CHECKED_EVENT,
  AUTO_MERGE_REVERT_SCAN_EVENT,
  AUTO_MERGE_SETTING_EVENT,
  AUTO_MERGE_START_AGAIN,
  AUTO_MERGE_STARTED_EVENT,
  AUTO_MERGE_STOPPED_EVENT,
  AUTO_MERGE_UNDO_FAILED_EVENT,
  AUTO_MERGE_UNDO_OPENED_EVENT,
  currentStop,
  GhReviewedApi,
  githubSentence,
  mainChecksOutcome,
  MAIN_CHECKS_LIMIT_MS,
  NOTHING_RAN_AFTER_MS,
  recordedAutoMerges,
  recordStop,
  redMainWorkflow,
  REVERT_SCAN_MAX_COMMITS,
  revertedMerge,
  RevertScanGapError,
  stopCardId,
  type BranchCommit,
  type FoundRevert,
  type GhReviewedPort,
  type RecordedAutoMerge,
} from '../src/dispatch/reviewed-merge.js';
import { LANE_BASE_BRANCH_EVENT } from '../src/dispatch/worktree-port.js';
import { recordChecklistOwnerDone } from '../src/game/checklist-actions.js';
import { JOB_TEST_CHECKLIST_EVENT } from '../src/game/checklist.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi, NotificationDecisionRefusal } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { DEFAULT_BRANCH_CI_EVENT } from '../src/repos/default-branch-ci.js';

/**
 * Issue #712: in a repository set to `"reviewed"`, GC merges code Perkins
 * passed by itself, under #702's conditions and more: the branch is up to
 * date with the main branch Perkins read it against, the main branch is
 * green, GC's previous merge there passed its checks, and nothing that
 * always waits for the owner changed. Undo, a revert, or failed checks on
 * GC's merge stop it until the owner starts it again.
 */

const REPO: RepoRef = { host: 'github.com', owner: 'acme', repo: 'app' };
const H = 'a'.repeat(40);
const H2 = 'b'.repeat(40);
const TIP = 'c'.repeat(40);
const LANE_BASE = 'd'.repeat(40);
const MERGE_COMMIT = 'e'.repeat(40);
const MERGE_COMMIT_2 = '1'.repeat(40);
const OLD_TIP = '2'.repeat(40);
const NEW_TIP = '3'.repeat(40);
const REPO_PATH = '/repos/app';
const GREEN: GhCheckRun = { name: 'test', status: 'completed', conclusion: 'success', url: null };
const RUNNING: GhCheckRun = { name: 'test', status: 'in_progress', conclusion: null, url: null };
const FAILED: GhCheckRun = { name: 'test', status: 'completed', conclusion: 'failure', url: null };
const REVIEWED: MergeConfig = { auto: 'low-risk', autoExplicit: true, repos: { app: 'reviewed' } };

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function makeLedger(bus?: EventBus): LedgerApi {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-reviewed-merge-'));
  const db = new LedgerDb(dir);
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return new LedgerApi(db.handle, bus !== undefined ? { bus } : undefined);
}

function prUrl(number: number): string {
  return `https://github.com/${repoFullName(REPO)}/pull/${number}`;
}

/** A job in review whose newest round is a complete Perkins READY on `head`,
 * read against `diffBase` (the merge base when the review froze). */
function seedReady(ledger: LedgerApi, input: { readonly jobId: string; readonly number: number; readonly head?: string; readonly diffBase?: string }): TrackedLane {
  const head = input.head ?? H;
  ledger.addJob({ id: input.jobId, repo: REPO.repo, title: `t-${input.jobId}`, baseBranch: 'main', briefing: 'b' });
  ledger.setJobStatus(input.jobId, 'working');
  ledger.setJobPr(input.jobId, prUrl(input.number));
  ledger.setJobStatus(input.jobId, 'in-review');
  const laneId = `lane-${input.jobId}`;
  ledger.registerWorktree({
    id: laneId, kind: 'job', repoPath: REPO_PATH, repoName: REPO.repo,
    path: `/lanes/${input.jobId}`, branch: `gru/${input.jobId}`, sha: LANE_BASE, jobId: input.jobId,
  });
  ledger.appendCustomEvent({ kind: LANE_BASE_BRANCH_EVENT, jobId: input.jobId, payload: { id: laneId, base_branch: 'main', base_sha: LANE_BASE } });
  passPerkins(ledger, input.jobId, head, input.diffBase ?? TIP);
  return { jobId: input.jobId, repo: REPO, branch: `gru/${input.jobId}`, prNumber: input.number, prUrl: prUrl(input.number) };
}

function passPerkins(ledger: LedgerApi, jobId: string, head: string, diffBase: string): void {
  const round = ledger.addRound({ jobId, targetRef: head });
  ledger.setRoundStatus(round.id, 'live');
  ledger.appendCustomEvent({
    kind: 'round.perkins-review', roundId: round.id, jobId,
    payload: {
      canonicalVerdict: 'READY TO MERGE', blockers: 0, complete: true, headMoved: false, reviewScope: 'whole', targetSha: head,
      baseRefSha: TIP, diffBaseSha: diffBase,
    },
  });
  ledger.setRoundVerdict(round.id, 'approved');
  ledger.setRoundStatus(round.id, 'verdict-posted');
}

function openPull(lane: TrackedLane, overrides: Partial<GhPull> = {}): GhPull {
  return {
    number: lane.prNumber!, headRef: lane.branch, headSha: H, state: 'open', merged: false, mergeableState: 'clean',
    mergeCommitSha: null, url: lane.prUrl, draft: false, baseRef: 'main', defaultBranch: 'main', ...overrides,
  };
}

class FakeHost implements GhMergePort, GhReviewedPort {
  readonly calls: string[] = [];
  /** Checks by commit; the head's by default. */
  checks = new Map<string, GhHeadChecks>();
  mergeBaseSha = TIP;
  targetTip = TIP;
  mergeCommits = [MERGE_COMMIT, MERGE_COMMIT_2];
  branchCommits: BranchCommit[] = [];
  tip: string | null = NEW_TIP;
  gap: number | null = null;
  revertAnswer: { readonly number: number; readonly url: string } | Error = { number: 99, url: prUrl(99) };
  during: Partial<Record<'checks' | 'reviews' | 'mergeBase' | 'revert', () => void>> = {};

  async readHeadChecks(input: { readonly repo: RepoRef; readonly sha: string }): Promise<GhHeadChecks> {
    this.calls.push(`checks ${input.sha.slice(0, 4)}`);
    this.during.checks?.();
    return this.checks.get(input.sha) ?? { checkRuns: [GREEN], checkRunTotal: 1, statuses: [], statusTotal: 0 };
  }

  async listPullReviews(input: { readonly repo: RepoRef; readonly number: number }): Promise<readonly GhPullReview[]> {
    this.calls.push(`reviews #${input.number}`);
    this.during.reviews?.();
    return [];
  }

  async mergeBase(): Promise<GhMergeBase> {
    this.calls.push('merge-base');
    this.during.mergeBase?.();
    return { mergeBase: this.mergeBaseSha, targetTip: this.targetTip };
  }

  async mergePull(input: { readonly repo: RepoRef; readonly number: number; readonly sha: string }): Promise<GhMergeResult> {
    this.calls.push(`merge #${input.number}`);
    return { merged: true, sha: this.mergeCommits.shift() ?? MERGE_COMMIT, message: 'merged' };
  }

  existingRevert: FoundRevert | Error | null = null;

  async findRevertPull(input: { readonly repo: RepoRef; readonly number: number }): Promise<FoundRevert | null> {
    this.calls.push(`find reverts #${input.number}`);
    if (this.existingRevert instanceof Error) throw this.existingRevert;
    return this.existingRevert;
  }

  async branchTip(input: { readonly repo: RepoRef; readonly branch: string }): Promise<string | null> {
    this.calls.push(`tip of ${input.branch}`);
    if (this.goneBranches.has(input.branch)) throw this.notFound(`tip of ${input.branch}`);
    return this.tip;
  }

  laterRuns: 'passed' | 'failed' | 'pending' = 'pending';

  async laterRunsVerdict(input: { readonly repo: RepoRef; readonly sha: string; readonly branch: string }): Promise<'passed' | 'failed' | 'pending'> {
    this.calls.push(`later runs ${input.sha.slice(0, 4)} on ${input.branch}`);
    return this.laterRuns;
  }

  readonly dropped = new Set<string>();
  /** Branches GitHub no longer has: it answers 404 for them. */
  readonly goneBranches = new Set<string>();
  /** Commits GitHub does not know: a compare answers 404. */
  readonly unknownCommits = new Set<string>();

  private notFound(label: string): GhApiError {
    return new GhApiError(`${label}: gh exited 1: gh: Not Found (HTTP 404)`, 'gh: Not Found (HTTP 404)');
  }

  async commitsSince(input: { readonly repo: RepoRef; readonly from: string; readonly branch: string }): Promise<{ readonly commits: readonly BranchCommit[]; readonly tip: string }> {
    this.calls.push(`commits since ${input.from.slice(0, 4)} on ${input.branch}`);
    if (this.gap !== null) throw new RevertScanGapError('too many', this.gap, this.tip);
    return { commits: this.branchCommits, tip: this.branchCommits.at(-1)?.sha ?? input.from };
  }

  async onBranch(input: { readonly repo: RepoRef; readonly sha: string; readonly branch: string }): Promise<boolean> {
    this.calls.push(`is ${input.sha.slice(0, 4)} on ${input.branch}`);
    if (this.goneBranches.has(input.branch) || this.unknownCommits.has(input.sha)) throw this.notFound('compare');
    return !this.dropped.has(input.sha);
  }

  async revertPull(input: { readonly repo: RepoRef; readonly number: number }): Promise<{ readonly number: number; readonly url: string }> {
    this.calls.push(`revert #${input.number}`);
    this.during.revert?.();
    if (this.revertAnswer instanceof Error) throw this.revertAnswer;
    return this.revertAnswer;
  }

  merges(): readonly string[] {
    return this.calls.filter((call) => call.startsWith('merge #'));
  }
}

const ORIGINS: LaneRemoteResolver = (path) => (path === REPO_PATH ? { ...REPO } : null);
const CODE: ReviewedJudgement = { mergeable: true, base: TIP, head: H, files: [{ path: 'src/app.ts', status: 'M' }, { path: 'src/new.ts', status: 'A' }] };

interface Rig {
  readonly ledger: LedgerApi;
  readonly host: FakeHost;
  readonly center: NotificationCenter;
  readonly judged: ReviewedInput[];
  readonly lowRiskJudged: LowRiskInput[];
  merger(overrides?: {
    readonly config?: MergeConfig; readonly now?: () => number; readonly judgement?: ReviewedJudgement; readonly managed?: readonly string[];
    readonly log?: (level: string, msg: string, fields?: Record<string, unknown>) => void;
  }): AutoMerger;
}

function rig(bus?: EventBus): Rig {
  const ledger = makeLedger(bus);
  const host = new FakeHost();
  const center = new NotificationCenter({ ledger, bus: new EventBus() });
  const judged: ReviewedInput[] = [];
  const lowRiskJudged: LowRiskInput[] = [];
  return {
    ledger, host, center, judged, lowRiskJudged,
    merger(overrides = {}) {
      return new AutoMerger({
        ledger,
        notifications: center,
        host,
        reviewedHost: host,
        config: () => overrides.config ?? REVIEWED,
        managedRepos: () => overrides.managed ?? ['app'],
        repoNameFor: (path) => (path === REPO_PATH ? 'app' : null),
        laneRemote: ORIGINS,
        classify: (input): LowRiskJudgement => {
          lowRiskJudged.push(input);
          return { lowRisk: false, reason: 'code_changed', path: 'src/app.ts' };
        },
        judgeReviewed: (input) => {
          judged.push(input);
          return overrides.judgement ?? { ...CODE, head: input.head };
        },
        ...(overrides.now !== undefined ? { now: overrides.now } : {}),
        ...(overrides.log !== undefined ? { log: overrides.log } : {}),
      });
    },
  };
}

async function consider(merger: AutoMerger, lane: TrackedLane, pull: GhPull, pass: AutoMergePass = merger.beginPass()): Promise<void> {
  await merger.consider(pass, { lane, pull, call: async (_label, work) => work(), callsLeft: () => 50 });
}

function events(ledger: LedgerApi, jobId: string, kind: string): readonly Record<string, unknown>[] {
  return ledger.listJobEvents(jobId, { limit: 500 }).filter((event) => event.kind === kind).map((event) => event.payload as Record<string, unknown>);
}

function allEvents(ledger: LedgerApi, kind: string): readonly Record<string, unknown>[] {
  return ledger.listEvents({ limit: 5000 }).filter((event) => event.kind === kind).sort((left, right) => left.seq - right.seq)
    .map((event) => event.payload as Record<string, unknown>);
}

function leftReasons(ledger: LedgerApi, jobId: string): readonly unknown[] {
  return events(ledger, jobId, AUTO_MERGE_LEFT_EVENT).map((payload) => payload['reason']);
}

function notices(ledger: LedgerApi, kind: string): readonly { readonly id: string; readonly title: string; readonly detail: string | null; readonly resolvedAt: string | null }[] {
  return ledger.listNotifications({ limit: 200 }).filter((row) => row.kind === kind);
}

/** #446's newest cursor for one default-branch workflow. */
function mainCi(ledger: LedgerApi, verdict: 'red' | 'passed', workflow = '1'): void {
  ledger.appendCustomEvent({
    kind: DEFAULT_BRANCH_CI_EVENT,
    payload: { scope: `ACME/app:${workflow}`, repo: 'ACME/App', host: 'github.com', workflow_id: workflow, workflow: 'CI', verdict, sha: TIP },
  });
}

/** Merge one pull request in the repository, then return a second one
 * Perkins passed, waiting behind it. */
async function afterOneMerge(r: Rig, now?: () => number): Promise<{ readonly merger: AutoMerger; readonly second: TrackedLane }> {
  const first = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
  const merger = r.merger(now !== undefined ? { now } : {});
  await consider(merger, first, openPull(first));
  expect(r.host.merges()).toEqual(['merge #7']);
  const second = seedReady(r.ledger, { jobId: 'job-2', number: 8, head: H2 });
  return { merger, second };
}

describe('the "reviewed" setting', () => {
  function load(text: string): MergeConfig {
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-reviewed-config-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(configPathFor(dir), text, 'utf-8');
    return loadConfig({ GRU_COMMAND_HOME: dir }, dir).merge;
  }

  it('is written per repository, with the paths that always wait there', () => {
    const merge = load('managed_repos = ["app", "site"]\n[merge.repos]\napp = "reviewed"\n[merge.wait]\napp = ["payments/**", "db/*.sql"]\n');
    expect(merge.repos).toEqual({ app: 'reviewed' });
    expect(mergeWaitFor(merge, 'app')).toEqual(['payments/**', 'db/*.sql']);
    expect(mergeWaitFor(merge, 'site')).toEqual([]);
    // Without [merge.wait] the setting reads exactly as before #712.
    expect(load('managed_repos = ["app"]\n')).toEqual({ auto: 'low-risk', autoExplicit: false, repos: {} });
  });

  it('wait paths read like .gitignore lines, with letter case folded', () => {
    const holds = (pattern: string, path: string): boolean => mergeWaitMatch([pattern], path) === pattern;
    // A bare name is a file or folder of that name at any depth, and all under it.
    for (const path of ['payments/charge.ts', 'src/payments/a/b.ts', 'Payments/charge.ts', 'src/payments']) expect([path, holds('payments', path)]).toEqual([path, true]);
    expect(holds('payments', 'src/payments.ts')).toBe(false);
    // A * pattern matches at any depth, and stays inside one folder level.
    expect(holds('*.sql', 'db/queries/x.sql')).toBe(true);
    expect(holds('*.SQL', 'x.sql')).toBe(true);
    expect(holds('db/*.sql', 'db/a/x.sql')).toBe(false);
    expect(holds('db/**/*.sql', 'db/a/b/x.sql')).toBe(true);
    // A leading / or a / inside ties it to the top; a trailing / is a folder only.
    expect(holds('/docs/legal', 'docs/legal/terms.md')).toBe(true);
    expect(holds('/docs/legal', 'web/docs/legal/terms.md')).toBe(false);
    expect(holds('docs/legal', 'web/docs/legal/terms.md')).toBe(false);
    expect(holds('payments/', 'payments/a.ts')).toBe(true);
    expect(holds('payments/', 'src/payments')).toBe(false);
    expect(holds('payments/**', 'Payments/charge.ts')).toBe(true);
    expect(holds('**', 'any/thing.ts')).toBe(true);
    expect(mergeWaitMatch(['db', 'payments'], 'payments/x.ts')).toBe('payments');
    expect(mergeWaitMatch([], 'payments/x.ts')).toBeNull();
  });

  it('is never global, and a wait list names a managed repository and paths that can match something', () => {
    expect(() => load('managed_repos = ["app"]\n[merge]\nauto = "reviewed"\n')).toThrow(ConfigError);
    expect(() => load('managed_repos = ["app"]\n[merge]\nauto = "reviewed"\n')).toThrow(/only in a repository you name under \[merge\.repos\]/u);
    expect(() => load('managed_repos = ["app"]\n[merge.repos]\nother = "reviewed"\n')).toThrow(/not in managed_repos/u);
    expect(() => load('managed_repos = ["app"]\n[merge.wait]\nother = ["x/**"]\n')).toThrow(/not in managed_repos/u);
    expect(() => load('managed_repos = ["app"]\n[merge.wait]\napp = "x/**"\n')).toThrow(/must be a list/u);
    for (const pattern of ['', '   ', '!payments', '#', '# payments', '/', 'a//b', '../x', '[ab].ts', '*.{ts,js}']) {
      expect(() => load(`managed_repos = ["app"]\n[merge.wait]\napp = [${JSON.stringify(pattern)}]\n`)).toThrow(`the path ${JSON.stringify(pattern)}`);
    }
    expect(() => load('managed_repos = ["app"]\n[merge.repos]\napp = "yes"\n')).toThrow(/"low-risk", "off", "reviewed"/u);
  });

  it('the generated config says what it means before anything else, and a re-run keeps it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-reviewed-render-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const values = { instanceDir: dir, workspaceRoot: join(dir, 'code'), managedRepos: ['app'], host: '127.0.0.1', port: 7665, token: 'token-example',
      runtime: 'claude-code' as const, model: 'provider/model-a', thinkingLevel: 'medium', roles: {}, home: dir };
    const rendered = renderReferenceConfig(values);
    const comment = rendered.split('\n').filter((line) => line.startsWith('#')).join(' ').replace(/#\s*/gu, '');
    expect(comment).toContain('"reviewed" is off unless you write it');
    expect(comment).toContain('Code that Perkins passed reaches your main branch without you reading it first. Where that main branch goes live by itself, these merges go live too.');
    expect(comment.indexOf('Code that Perkins passed')).toBeLessThan(comment.indexOf('GC merges only when'));
    writeFileSync(configPathFor(dir), `${rendered}`.replace('# [merge.repos]', '[merge.repos]').replace('# my-app = "reviewed"', 'app = "reviewed"')
      .replace('# [merge.wait]', '[merge.wait]').replace('# my-app = ["payments", "*.sql"]', 'app = ["payments", "*.sql"]'), 'utf-8');
    const preserved = loadConfig({ GRU_COMMAND_HOME: dir }, dir);
    expect(preserved.merge.repos).toEqual({ app: 'reviewed' });
    writeFileSync(configPathFor(dir), renderReferenceConfig(values, preserved), 'utf-8');
    const again = loadConfig({ GRU_COMMAND_HOME: dir }, dir).merge;
    expect(again.repos).toEqual({ app: 'reviewed' });
    expect(mergeWaitFor(again, 'app')).toEqual(['payments', '*.sql']);
  });
});

describe('a pull request Perkins passed in a "reviewed" repository', () => {
  it('merges with every condition met, says what it merged, and is judged with the owner\'s wait list', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(r.merger({ config: { ...REVIEWED, wait: { app: ['payments/**'] } } }), lane, openPull(lane));
    expect(r.host.calls).toEqual(['checks aaaa', 'reviews #7', 'merge-base', 'merge #7']);
    expect(r.judged).toEqual([{ repoPath: REPO_PATH, base: TIP, head: H, target: TIP, ownerWait: ['payments/**'] }]);
    expect(r.lowRiskJudged).toEqual([]);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_REQUESTED_EVENT)).toEqual([expect.objectContaining({
      mode: 'reviewed', repo_name: 'app', file_count: 2, files: [{ path: 'src/app.ts', status: 'M' }, { path: 'src/new.ts', status: 'A' }],
    })]);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_MERGED_EVENT)).toEqual([expect.objectContaining({ mode: 'reviewed', merge_commit_sha: MERGE_COMMIT, host: 'github.com' })]);
    const [notice] = notices(r.ledger, 'merge.auto-merged');
    expect(notice?.title).toBe('GC merged acme/app PR #7 by itself (code Perkins passed)');
    expect(notice?.detail).toContain('- src/app.ts: changed');
    expect(notice?.detail).toContain('Undo opens a pull request that reverts this one');
    // What happens when nothing runs on the merge is said too (review L-e).
    expect(notice?.detail).toContain('GC merges nothing else here until the checks on this merge pass, or until ten minutes pass with nothing running on it; if they fail within the hour, it stops and asks you.');
  });

  it('a game change waits for a required owner check here too, then merges once the owner ticks it (#749 review)', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.ledger.appendCustomEvent({
      kind: JOB_TEST_CHECKLIST_EVENT, jobId: 'job-1',
      payload: {
        version: 1, source: 'review', headSha: H,
        plannedChanged: { title: 'Combat', goal: null, planName: null, verify: [], requirementIds: [] },
        areas: [{ id: 'sim-logic', label: 'Simulation and logic', count: 1, paths: ['src/app.ts'] }],
        items: [{ id: 'gc-playtest-feel', label: 'Play it and check that it feels right', required: true, ownerOnly: true, evidence: 'note' }],
      },
    });
    const merger = r.merger();
    await consider(merger, lane, openPull(lane));
    expect(r.host.merges()).toEqual([]);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_LEFT_EVENT)).toEqual([]);
    expect(autoMergeNote(r.ledger, 'job-1', H)).toMatch(/^Waits for your check "Play it and check that it feels right": tick it Done/u);
    recordChecklistOwnerDone({ ledger: r.ledger, jobId: 'job-1', itemId: 'gc-playtest-feel' });
    await consider(merger, lane, openPull(lane));
    expect(r.host.merges()).toEqual(['merge #7']);
  });

  it('needs no card and no first day: writing the line is the answer, and it is announced once in the feed', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const merger = r.merger({ config: { auto: 'low-risk', autoExplicit: false, repos: { app: 'reviewed' } } });
    await consider(merger, lane, openPull(lane));
    expect(r.ledger.getNotification(AUTO_MERGE_ON_CARD)).toBeNull();
    expect(r.host.merges()).toEqual(['merge #7']);
    merger.beginPass();
    r.merger().beginPass();
    const announced = notices(r.ledger, 'merge.reviewed-on');
    expect(announced).toHaveLength(1);
    expect(announced[0]?.detail?.startsWith('Code that Perkins passed reaches your main branch without you reading it first. Where that main branch goes live by itself, these merges go live too.')).toBe(true);
  });

  it('a repository written "low-risk" or "off" is never widened to code', async () => {
    for (const mode of ['low-risk', 'off'] as const) {
      const r = rig();
      const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
      await consider(r.merger({ config: { auto: 'low-risk', autoExplicit: true, repos: { app: mode } } }), lane, openPull(lane));
      expect(r.judged).toEqual([]);
      expect(r.host.merges()).toEqual([]);
      expect(leftReasons(r.ledger, 'job-1')).toEqual([mode === 'off' ? 'auto_off' : 'not_low_risk']);
    }
  });

  it('the owner\'s own paths hold a low-risk merge too', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const config: MergeConfig = { auto: 'low-risk', autoExplicit: true, repos: {}, wait: { app: ['docs/legal'] } };
    const merger = new AutoMerger({
      ledger: r.ledger, notifications: r.center, host: r.host, reviewedHost: r.host, config: () => config, managedRepos: () => ['app'],
      repoNameFor: () => 'app', laneRemote: ORIGINS, judgeReviewed: (input) => ({ ...CODE, head: input.head }),
      classify: (input) => ({ lowRisk: true, base: input.base, head: input.head, files: [{ path: 'docs/Legal/terms.md', class: 'documentation' }], wording: [], manifestBlob: null }),
    });
    await consider(merger, lane, openPull(lane));
    expect(r.host.merges()).toEqual([]);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_LEFT_EVENT)).toEqual([expect.objectContaining({
      reason: 'kept_for_owner', refusal: 'owner_wait_path', path: 'docs/Legal/terms.md', why: 'it changes a path you asked GC to always leave to you',
    })]);
  });

  it('a change that always waits for the owner is left with the reason, in the feed and on its FOR YOU row', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(r.merger({ judgement: { mergeable: false, reason: 'dependencies', path: 'package.json' } }), lane, openPull(lane));
    expect(r.host.merges()).toEqual([]);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_LEFT_EVENT)).toEqual([expect.objectContaining({
      reason: 'kept_for_owner', refusal: 'dependencies', path: 'package.json', mode: 'reviewed',
      why: 'it changes the project\'s dependencies, which bring in code Perkins does not see',
    })]);
    expect(notices(r.ledger, 'merge.auto-left')[0]?.detail).toContain('The file: package.json');
    expect(autoMergeNote(r.ledger, 'job-1', H)).toBe('GC left this one to you: it changes the project\'s dependencies, which bring in code Perkins does not see.');
    // Held by a word in its path: the reason names the word.
    const worded = rig();
    const panel = seedReady(worded.ledger, { jobId: 'job-1', number: 7 });
    const judgement = { mergeable: false, reason: 'settings_or_data', path: 'src/components/ConfigPanel.tsx', word: 'config' } as const;
    await consider(worded.merger({ judgement }), panel, openPull(panel));
    expect(events(worded.ledger, 'job-1', AUTO_MERGE_LEFT_EVENT)).toEqual([expect.objectContaining({
      refusal: 'settings_or_data', word: 'config', why: 'its path names configuration, so it may change the settings the project runs with',
    })]);
    expect(autoMergeNote(worded.ledger, 'job-1', H)).toBe('GC left this one to you: its path names configuration, so it may change the settings the project runs with.');
  });
});

describe('a branch behind the main branch waits to be updated', () => {
  it('when the main branch moved on since the review, and the board and feed say what it waits for', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.targetTip = NEW_TIP;
    await consider(r.merger(), lane, openPull(lane));
    expect(r.host.merges()).toEqual([]);
    expect(r.judged).toEqual([]);
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['behind_base']);
    const [notice] = notices(r.ledger, 'merge.auto-left');
    expect(notice?.title).toBe('acme/app PR #7 waits for its branch to be updated');
    expect(notice?.detail).toContain('GC merges it by itself once its branch is updated and Perkins and CI pass the new head.');
    expect(autoMergeNote(r.ledger, 'job-1', H)).toMatch(/^Waits for its branch to be updated: .*once Perkins and CI pass the updated branch/u);
  });

  it('when Perkins read it against another base than the one it would merge on', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7, diffBase: OLD_TIP });
    await consider(r.merger(), lane, openPull(lane));
    expect(r.host.merges()).toEqual([]);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_LEFT_EVENT)).toEqual([expect.objectContaining({ reason: 'behind_base', reviewed_base: OLD_TIP })]);
  });

  it('when GitHub itself says the branch is behind', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(r.merger(), lane, openPull(lane, { mergeableState: 'behind' }));
    expect(r.host.calls).toEqual([]);
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['behind_base']);
  });

  it('the updated head, passed again, merges', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.targetTip = NEW_TIP;
    const merger = r.merger();
    await consider(merger, lane, openPull(lane));
    r.host.mergeBaseSha = NEW_TIP;
    passPerkins(r.ledger, 'job-1', H2, NEW_TIP);
    await consider(merger, lane, openPull(lane, { headSha: H2 }));
    expect(r.host.merges()).toEqual(['merge #7']);
  });
});

describe('a red main branch pauses every automatic merge, and green lifts the pause', () => {
  it('in a "reviewed" repository and a low-risk one alike, whoever turned it red', async () => {
    for (const config of [REVIEWED, { auto: 'low-risk', autoExplicit: true, repos: {} } satisfies MergeConfig]) {
      const r = rig();
      const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
      mainCi(r.ledger, 'passed', '1');
      mainCi(r.ledger, 'red', '2');
      const merger = new AutoMerger({
        ledger: r.ledger, notifications: r.center, host: r.host, reviewedHost: r.host, config: () => config, managedRepos: () => ['app'],
        repoNameFor: () => 'app', laneRemote: ORIGINS, judgeReviewed: (input) => ({ ...CODE, head: input.head }),
        classify: (input) => ({ lowRisk: true, base: input.base, head: input.head, files: [{ path: 'docs/a.md', class: 'documentation' }], wording: [], manifestBlob: null }),
      });
      await consider(merger, lane, openPull(lane));
      expect(r.host.calls).toEqual([]);
      expect(leftReasons(r.ledger, 'job-1')).toEqual([]);
      // No stop: a red main branch GC did not cause asks the owner nothing.
      expect(currentStop(r.ledger, REPO)).toBeNull();
      mainCi(r.ledger, 'passed', '2');
      await consider(merger, lane, openPull(lane));
      expect(r.host.merges()).toEqual(['merge #7']);
    }
  });

  it('a red that lands while GitHub is read holds the merge', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.during.mergeBase = () => mainCi(r.ledger, 'red');
    await consider(r.merger(), lane, openPull(lane));
    expect(r.host.merges()).toEqual([]);
    expect(leftReasons(r.ledger, 'job-1')).toEqual([]);
  });

  it('a pause that outlasts the hour leaves the head to the owner, saying why', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    mainCi(r.ledger, 'red');
    await consider(r.merger({ now: () => Date.now() + AUTO_MERGE_WAIT_LIMIT_MS }), lane, openPull(lane));
    expect(events(r.ledger, 'job-1', AUTO_MERGE_LEFT_EVENT)).toEqual([expect.objectContaining({ reason: 'still_waiting', waiting_on: 'the main branch is red', mode: 'reviewed' })]);
    expect(autoMergeNote(r.ledger, 'job-1', H)).toContain('it still waited (the main branch is red)');
  });

  it('red counts only from a push, for at most 7 days without a newer run, with the repository\'s case folded', async () => {
    const r = rig();
    const daysAgo = (days: number): string => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const cursor = (scope: string, fields: Readonly<Record<string, unknown>>): void => {
      r.ledger.appendCustomEvent({
        kind: DEFAULT_BRANCH_CI_EVENT,
        payload: { scope, repo: scope.split(':')[0], host: 'github.com', workflow: 'Nightly', sha: TIP, ...fields },
      });
    };
    // A scheduled run's failure holds nothing.
    cursor('acme/app:2', { workflow_id: 2, verdict: 'red', event: 'schedule', run_id: 20, created_at: daysAgo(0) });
    // A push run's failure stays red under a newer scheduled pass or failure,
    // and only a newer push run clears it.
    cursor('acme/app:7', { workflow_id: 7, verdict: 'red', event: 'push', run_id: 70, created_at: daysAgo(1), workflow: 'Build' });
    cursor('acme/app:7', { workflow_id: 7, verdict: 'passed', event: 'schedule', run_id: 71, created_at: daysAgo(0) });
    expect(redMainWorkflow(r.ledger, REPO, Date.now()).red).toEqual({ workflow: 'Build', sha: TIP });
    cursor('acme/app:7', { workflow_id: 7, verdict: 'passed', event: 'push', run_id: 72, created_at: daysAgo(0) });
    // An older red under another case is replaced by the newer pass.
    cursor('Acme/App:3', { workflow_id: 3, verdict: 'red', event: 'push', run_id: 30, created_at: daysAgo(1) });
    cursor('acme/app:3', { workflow_id: 3, verdict: 'passed', event: 'push', run_id: 31, created_at: daysAgo(0) });
    // A push's failure with no newer run for 8 days counts no more.
    cursor('acme/app:4', { workflow_id: 4, verdict: 'red', event: 'push', run_id: 40, created_at: daysAgo(8), workflow: 'Release' });
    expect(redMainWorkflow(r.ledger, REPO, Date.now())).toEqual({ red: null, expired: [{ workflowId: '4', runId: '40', workflow: 'Release' }] });
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const merger = r.merger();
    await consider(merger, lane, openPull(lane));
    await consider(merger, lane, openPull(lane));
    expect(r.host.merges()).toEqual(['merge #7']);
    expect(notices(r.ledger, 'merge.red-main-expired').map((row) => row.title)).toEqual(['GC no longer waits for the workflow "Release" in acme/app']);
    // Where merging is off, nothing is said about it.
    const quiet = rig();
    quiet.ledger.appendCustomEvent({ kind: DEFAULT_BRANCH_CI_EVENT, payload: {
      scope: 'acme/app:4', repo: 'acme/app', host: 'github.com', sha: TIP, workflow_id: 4, verdict: 'red', event: 'push', run_id: 40, created_at: daysAgo(8), workflow: 'Release',
    } });
    const off = seedReady(quiet.ledger, { jobId: 'job-1', number: 7 });
    await consider(quiet.merger({ config: { auto: 'low-risk', autoExplicit: true, repos: { app: 'off' } } }), off, openPull(off));
    expect(notices(quiet.ledger, 'merge.red-main-expired')).toEqual([]);
    expect(quiet.host.merges()).toEqual([]);
    // Another host's repository of the same name holds nothing here.
    cursor('acme/app:6', { workflow_id: 6, verdict: 'red', event: 'push', run_id: 60, created_at: daysAgo(0), host: 'git.example.org' });
    expect(redMainWorkflow(r.ledger, REPO, Date.now()).red).toBeNull();
    // A push's failure six days ago still holds.
    cursor('acme/app:5', { workflow_id: 5, verdict: 'red', event: 'push', run_id: 50, created_at: daysAgo(6), workflow: 'CI' });
    expect(redMainWorkflow(r.ledger, REPO, Date.now()).red).toEqual({ workflow: 'CI', sha: TIP });
  });
});

describe('one at a time: the next merge waits for the checks on GC\'s last one', () => {
  it('waits while they run, then merges once they pass, reading them once', async () => {
    const r = rig();
    r.host.checks.set(MERGE_COMMIT, { checkRuns: [RUNNING], checkRunTotal: 1, statuses: [], statusTotal: 0 });
    const { merger, second } = await afterOneMerge(r);
    await consider(merger, second, openPull(second, { headSha: H2 }));
    expect(r.host.merges()).toEqual(['merge #7']);
    expect(leftReasons(r.ledger, 'job-2')).toEqual([]);
    r.host.checks.set(MERGE_COMMIT, { checkRuns: [GREEN], checkRunTotal: 1, statuses: [], statusTotal: 0 });
    await consider(merger, second, openPull(second, { headSha: H2 }));
    expect(r.host.merges()).toEqual(['merge #7', 'merge #8']);
    expect(allEvents(r.ledger, AUTO_MERGE_MAIN_CHECKED_EVENT)).toEqual([expect.objectContaining({ result: 'passed', merge_commit_sha: MERGE_COMMIT })]);
    expect(r.host.calls.filter((call) => call === 'checks eeee')).toHaveLength(2);
  });

  it('where nothing runs on the main branch, the merge counts as passed ten minutes after it', async () => {
    const r = rig();
    r.host.checks.set(MERGE_COMMIT, { checkRuns: [], checkRunTotal: 0, statuses: [], statusTotal: 0 });
    let offset = 0;
    const { merger, second } = await afterOneMerge(r, () => Date.now() + offset);
    offset = NOTHING_RAN_AFTER_MS - 5_000;
    await consider(merger, second, openPull(second, { headSha: H2 }));
    expect(r.host.merges()).toEqual(['merge #7']);
    offset = NOTHING_RAN_AFTER_MS + 1_000;
    await consider(merger, second, openPull(second, { headSha: H2 }));
    expect(r.host.merges()).toEqual(['merge #7', 'merge #8']);
    expect(allEvents(r.ledger, AUTO_MERGE_MAIN_CHECKED_EVENT)).toEqual([expect.objectContaining({ result: 'nothing_ran', checks: 'none' })]);
  });

  it('checks that report late on a "nothing ran" merge still stop GC within its hour, and are read no more after it', async () => {
    async function lateFailure(atMs: number): Promise<Rig> {
      const r = rig();
      r.host.checks.set(MERGE_COMMIT, { checkRuns: [], checkRunTotal: 0, statuses: [], statusTotal: 0 });
      r.host.checks.set(MERGE_COMMIT_2, { checkRuns: [GREEN], checkRunTotal: 1, statuses: [], statusTotal: 0 });
      let offset = 0;
      const { merger, second } = await afterOneMerge(r, () => Date.now() + offset);
      offset = NOTHING_RAN_AFTER_MS + 1_000;
      await consider(merger, second, openPull(second, { headSha: H2 }));
      expect(r.host.merges()).toEqual(['merge #7', 'merge #8']);
      // Outside CI reports a failure on #7 after it counted as "nothing ran".
      offset = atMs;
      r.host.checks.set(MERGE_COMMIT, { checkRuns: [FAILED], checkRunTotal: 1, statuses: [], statusTotal: 0 });
      const third = seedReady(r.ledger, { jobId: 'job-3', number: 9, head: '4'.repeat(40) });
      await consider(merger, third, openPull(third, { headSha: '4'.repeat(40) }));
      return r;
    }
    const within = await lateFailure(12 * 60 * 1000);
    expect(within.host.merges()).toEqual(['merge #7', 'merge #8']);
    expect(currentStop(within.ledger, REPO)?.payload).toMatchObject({ reason: 'main_red_after_merge', merge_commit: MERGE_COMMIT });
    expect(allEvents(within.ledger, AUTO_MERGE_MAIN_CHECKED_EVENT).map((payload) => [payload['merge_commit_sha'], payload['result'], payload['late'] ?? false]))
      .toEqual([[MERGE_COMMIT, 'nothing_ran', false], [MERGE_COMMIT_2, 'passed', false], [MERGE_COMMIT, 'failed', true]]);
    const after = await lateFailure(MAIN_CHECKS_LIMIT_MS + 60_000);
    expect(currentStop(after.ledger, REPO)).toBeNull();
    expect(after.host.calls.filter((call) => call === 'checks eeee')).toHaveLength(2);
  });

  it('GC\'s merge is watched with no lane to bring it up: failed checks stop GC; a merge older than 7 days or watched this pass is not read again', async () => {
    const r = rig();
    r.host.checks.set(MERGE_COMMIT, { checkRuns: [RUNNING], checkRunTotal: 1, statuses: [], statusTotal: 0 });
    const first = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    let now = Date.now();
    const merger = r.merger({ now: () => now });
    await consider(merger, first, openPull(first));
    expect(allEvents(r.ledger, 'merge.auto-merged')).toEqual([expect.objectContaining({ pr: 7, branch: 'main' })]);
    const call = async <T>(_label: string, work: () => Promise<T>): Promise<T> => work();
    // Watched by a lane this pass (its checks still running): not read again.
    const pass = merger.beginPass();
    await consider(merger, first, openPull(first), pass);
    expect(r.host.calls.filter((entry) => entry === `checks ${MERGE_COMMIT.slice(0, 4)}`)).toHaveLength(1);
    await merger.watchRepositories(pass, call, () => 50);
    expect(r.host.calls.filter((entry) => entry === `checks ${MERGE_COMMIT.slice(0, 4)}`)).toHaveLength(1);
    // With no lane at all, the next pass reads it and stops GC.
    const quiet = rig();
    quiet.host.checks.set(MERGE_COMMIT, { checkRuns: [FAILED], checkRunTotal: 1, statuses: [], statusTotal: 0 });
    const merging = seedReady(quiet.ledger, { jobId: 'job-1', number: 7 });
    const alone = quiet.merger({ now: () => now });
    await consider(alone, merging, openPull(merging));
    expect(currentStop(quiet.ledger, REPO)).toBeNull();
    await alone.watchRepositories(alone.beginPass(), call, () => 50);
    expect(quiet.host.calls).toContain(`checks ${MERGE_COMMIT.slice(0, 4)}`);
    expect(currentStop(quiet.ledger, REPO)?.payload).toMatchObject({ reason: 'main_red_after_merge', merge_commit: MERGE_COMMIT });
    // A merge older than 7 days is not watched this way.
    const old = rig();
    const oldLane = seedReady(old.ledger, { jobId: 'job-1', number: 7 });
    const late = old.merger({ now: () => now });
    await consider(late, oldLane, openPull(oldLane));
    now += 7 * 24 * 60 * 60 * 1000 + 60_000;
    const calls = old.host.calls.length;
    await late.watchRepositories(late.beginPass(), call, () => 50);
    expect(old.host.calls.slice(calls)).toEqual([]);
  });

  it('a cancelled run on GC\'s merge decides nothing: only that workflow\'s next finished run on a later commit does', async () => {
    const CANCELLED: GhCheckRun = { name: 'test', status: 'completed', conclusion: 'cancelled', url: null };
    async function cancelledThen(later: 'passed' | 'failed'): Promise<Rig> {
      const r = rig();
      r.host.checks.set(MERGE_COMMIT, { checkRuns: [CANCELLED], checkRunTotal: 1, statuses: [], statusTotal: 0 });
      // The tip's own checks (a docs check that passed) decide nothing.
      r.host.checks.set(NEW_TIP, { checkRuns: [GREEN], checkRunTotal: 1, statuses: [], statusTotal: 0 });
      const { merger, second } = await afterOneMerge(r);
      // No later run of the workflow yet: the merge waits, and nothing stops.
      await consider(merger, second, openPull(second, { headSha: H2 }));
      expect(r.host.calls).toContain(`later runs ${MERGE_COMMIT.slice(0, 4)} on main`);
      expect(r.host.calls).not.toContain(`checks ${NEW_TIP.slice(0, 4)}`);
      expect(r.host.merges()).toEqual(['merge #7']);
      expect(currentStop(r.ledger, REPO)).toBeNull();
      expect(allEvents(r.ledger, AUTO_MERGE_MAIN_CHECKED_EVENT)).toEqual([]);
      r.host.laterRuns = later;
      await consider(merger, second, openPull(second, { headSha: H2 }));
      return r;
    }
    const passed = await cancelledThen('passed');
    expect(passed.host.merges()).toEqual(['merge #7', 'merge #8']);
    expect(currentStop(passed.ledger, REPO)).toBeNull();
    expect(allEvents(passed.ledger, AUTO_MERGE_MAIN_CHECKED_EVENT)).toEqual([expect.objectContaining({ result: 'passed', merge_commit_sha: MERGE_COMMIT, decided_by: 'later_runs' })]);
    const failed = await cancelledThen('failed');
    expect(failed.host.merges()).toEqual(['merge #7']);
    expect(currentStop(failed.ledger, REPO)?.payload).toMatchObject({ reason: 'main_red_after_merge', merge_commit: MERGE_COMMIT });
  });

  it('only skipped checks count as nothing ran', () => {
    expect(mainChecksOutcome('none', NOTHING_RAN_AFTER_MS)).toBe('nothing_ran');
    expect(mainChecksOutcome('none', NOTHING_RAN_AFTER_MS - 1)).toBeNull();
    expect(mainChecksOutcome('green', 0)).toBe('passed');
    expect(mainChecksOutcome('failed', 0)).toBe('failed');
    expect(mainChecksOutcome('pending', MAIN_CHECKS_LIMIT_MS - 1)).toBeNull();
    expect(mainChecksOutcome('pending', MAIN_CHECKS_LIMIT_MS)).toBe('undecided');
    expect(mainChecksOutcome('unreadable', MAIN_CHECKS_LIMIT_MS)).toBe('undecided');
  });

  it('an outcome is never written without its stop: a stop that cannot be written leaves the merge unsettled, so nothing merges next', async () => {
    const r = rig();
    r.host.checks.set(MERGE_COMMIT, { checkRuns: [FAILED], checkRunTotal: 1, statuses: [], statusTotal: 0 });
    const { merger, second } = await afterOneMerge(r);
    const append = r.ledger.appendCustomEvent.bind(r.ledger);
    let busy = true;
    vi.spyOn(r.ledger, 'appendCustomEvent').mockImplementation((fields) => {
      if (busy && fields.kind === AUTO_MERGE_STOPPED_EVENT) throw new Error('database is locked');
      return append(fields);
    });
    await expect(consider(merger, second, openPull(second, { headSha: H2 }))).rejects.toThrow('database is locked');
    expect(allEvents(r.ledger, 'merge.auto-main-checked')).toEqual([]);
    busy = false;
    await consider(merger, second, openPull(second, { headSha: H2 }));
    expect(r.host.merges()).toEqual(['merge #7']);
    expect(currentStop(r.ledger, REPO)?.payload).toMatchObject({ reason: 'main_red_after_merge' });
    expect(allEvents(r.ledger, 'merge.auto-main-checked')).toEqual([expect.objectContaining({ result: 'failed' })]);
  });

  it('failed checks on GC\'s merge stop the repository and ask the owner; the waiting pull request waits, and its row says why', async () => {
    const r = rig();
    r.host.checks.set(MERGE_COMMIT, { checkRuns: [FAILED], checkRunTotal: 1, statuses: [], statusTotal: 0 });
    const { merger, second } = await afterOneMerge(r);
    await consider(merger, second, openPull(second, { headSha: H2 }));
    await consider(merger, second, openPull(second, { headSha: H2 }));
    expect(r.host.merges()).toEqual(['merge #7']);
    expect(leftReasons(r.ledger, 'job-2')).toEqual([]);
    expect(events(r.ledger, 'job-2', 'merge.auto-held')).toHaveLength(1);
    expect(autoMergeNote(r.ledger, 'job-2', H2)).toBe('Waits: GC stopped merging by itself in this repository (the checks on the main branch failed on a merge GC made). ' +
      'Once you answer "Start again" on FOR YOU, GC looks at this one again; you can also merge it yourself.');
    const stop = currentStop(r.ledger, REPO);
    expect(stop?.payload).toMatchObject({ reason: 'main_red_after_merge', merge_commit: MERGE_COMMIT });
    const card = r.ledger.getNotification(stopCardId(stop!.seq));
    expect(card).toMatchObject({ routing: 'needs-owner', kind: 'merge.auto-stopped', title: 'GC stopped merging by itself in app' });
    expect(card?.decision?.options.map((option) => option.id)).toEqual([AUTO_MERGE_START_AGAIN]);
    // Pull requests that waited do not merge at once: one behind the main
    // branch must be updated first (review L-e).
    expect(card?.decision?.options[0]?.consequence).toBe(
      'GC merges by itself in app again, under the same rules. A pull request behind the main branch, as one is after a revert merges, must be updated first.');
    // What the card says is true in either setting: a new "low-risk" line
    // lifts the stop at once and GC still merges documentation and tests.
    expect(card?.decision?.question).toBe('Should GC start merging by itself in app again?');
    expect(card?.decision?.context).toContain('GC merges nothing there by itself, low-risk pull requests included');
    expect(card?.detail).toContain('"low-risk" means it merges only documentation, tests or text people read (with Perkins\'s confirmation) there by itself');
    expect(card?.detail).not.toContain('for good');
  });

  it('checks still undecided an hour after GC\'s merge stop the repository', async () => {
    const r = rig();
    r.host.checks.set(MERGE_COMMIT, { checkRuns: [RUNNING], checkRunTotal: 1, statuses: [], statusTotal: 0 });
    let offset = 0;
    const { merger, second } = await afterOneMerge(r, () => Date.now() + offset);
    offset = MAIN_CHECKS_LIMIT_MS + 1_000;
    passPerkins(r.ledger, 'job-2', H2, TIP);
    await consider(merger, second, openPull(second, { headSha: H2 }));
    expect(currentStop(r.ledger, REPO)?.payload).toMatchObject({ reason: 'main_checks_undecided' });
    expect(r.host.merges()).toEqual(['merge #7']);
  });

  it('is settled even when no pull request waits: the next pass of any lane there reads the checks', async () => {
    const r = rig();
    r.host.checks.set(MERGE_COMMIT, { checkRuns: [FAILED], checkRunTotal: 1, statuses: [], statusTotal: 0 });
    const { merger, second } = await afterOneMerge(r);
    // The second lane's pull request is a draft: nothing to merge, but the
    // watch still runs.
    await consider(merger, second, openPull(second, { headSha: H2, draft: true }));
    expect(currentStop(r.ledger, REPO)?.payload).toMatchObject({ reason: 'main_red_after_merge' });
  });

  it('a merge from before the repository was set to "reviewed" does not hold the next one', async () => {
    const r = rig();
    r.host.checks.set(MERGE_COMMIT, { checkRuns: [FAILED], checkRunTotal: 1, statuses: [], statusTotal: 0 });
    const lowRisk: MergeConfig = { auto: 'low-risk', autoExplicit: true, repos: {} };
    const first = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(new AutoMerger({
      ledger: r.ledger, notifications: r.center, host: r.host, reviewedHost: r.host, config: () => lowRisk, managedRepos: () => ['app'],
      repoNameFor: () => 'app', laneRemote: ORIGINS,
      classify: (input) => ({ lowRisk: true, base: input.base, head: input.head, files: [{ path: 'docs/a.md', class: 'documentation' }], wording: [], manifestBlob: null }),
    }), first, openPull(first));
    expect(r.host.merges()).toEqual(['merge #7']);
    const second = seedReady(r.ledger, { jobId: 'job-2', number: 8, head: H2 });
    await consider(r.merger(), second, openPull(second, { headSha: H2 }));
    expect(r.host.merges()).toEqual(['merge #7', 'merge #8']);
    expect(currentStop(r.ledger, REPO)).toBeNull();
  });

  it('waits while GitHub has not answered GC\'s last merge request there', async () => {
    const r = rig();
    seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const merger = r.merger();
    merger.beginPass();
    r.ledger.appendCustomEvent({ kind: AUTO_MERGE_REQUESTED_EVENT, jobId: 'job-1', payload: { head: H, pr: 7, repo: 'acme/app', mode: 'reviewed' } });
    const second = seedReady(r.ledger, { jobId: 'job-2', number: 8, head: H2 });
    await consider(merger, second, openPull(second, { headSha: H2 }));
    expect(r.host.merges()).toEqual([]);
  });

  it('a merge request from before the repository\'s setting never holds a merge after it', async () => {
    const r = rig();
    seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const merger = r.merger();
    merger.beginPass();
    r.ledger.appendCustomEvent({ kind: AUTO_MERGE_REQUESTED_EVENT, jobId: 'job-1', payload: { head: H, pr: 7, repo: 'acme/app', mode: 'reviewed' } });
    r.merger({ config: { auto: 'low-risk', autoExplicit: true, repos: { app: 'low-risk' } } }).beginPass();
    merger.beginPass();
    const second = seedReady(r.ledger, { jobId: 'job-2', number: 8, head: H2 });
    await consider(merger, second, openPull(second, { headSha: H2 }));
    expect(r.host.merges()).toEqual(['merge #8']);
  });
});

describe('a stop holds until the owner starts GC again', () => {
  it('a stop that lands while GitHub is read holds the merge', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.during.mergeBase = () => {
      recordStop(r.ledger, r.center, { repo: REPO, repoName: 'app', reason: 'reverted', detail: { pull_request: prUrl(1) } });
    };
    await consider(r.merger(), lane, openPull(lane));
    expect(r.host.merges()).toEqual([]);
    expect(leftReasons(r.ledger, 'job-1')).toEqual([]);
    expect(events(r.ledger, 'job-1', 'merge.auto-held')).toEqual([expect.objectContaining({ head: H, stop_reason: 'reverted' })]);
  });

  it('a pull request a stop held merges after "Start again", and its hour counts from then', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = Date.parse('2026-12-01T10:00:00.000Z');
      vi.setSystemTime(start);
      const r = rig();
      const merger = r.merger();
      merger.beginPass();
      const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
      const stop = recordStop(r.ledger, r.center, { repo: REPO, repoName: 'app', reason: 'undo', detail: { pull_request: prUrl(1) } });
      await consider(merger, lane, openPull(lane));
      // Hours later, still stopped: it still waits, never left to the owner.
      vi.setSystemTime(start + 3 * 3600_000);
      await consider(merger, lane, openPull(lane));
      expect(leftReasons(r.ledger, 'job-1')).toEqual([]);
      r.ledger.recordNotificationDecision(stopCardId(stop.seq), AUTO_MERGE_START_AGAIN, 'web');
      merger.beginPass();
      // CI still runs on it: within the hour after "Start again" it waits.
      r.host.checks.set(H, { checkRuns: [RUNNING], checkRunTotal: 1, statuses: [], statusTotal: 0 });
      vi.setSystemTime(start + 3 * 3600_000 + 30 * 60_000);
      await consider(merger, lane, openPull(lane));
      expect(leftReasons(r.ledger, 'job-1')).toEqual([]);
      r.host.checks.delete(H);
      await consider(merger, lane, openPull(lane));
      expect(r.host.merges()).toEqual(['merge #7']);
      expect(autoMergeNote(r.ledger, 'job-1', H)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('"Start again" lifts it; doing nothing keeps it; a second stop keeps the first card', async () => {
    const r = rig();
    const merger = r.merger();
    merger.beginPass();
    const stop = recordStop(r.ledger, r.center, { repo: REPO, repoName: 'app', reason: 'undo', detail: { pull_request: prUrl(1) } });
    recordStop(r.ledger, r.center, { repo: REPO, repoName: 'app', reason: 'reverted', detail: { pull_request: prUrl(2) } });
    expect(r.ledger.listNotifications({ limit: 50 }).filter((row) => row.kind === 'merge.auto-stopped')).toHaveLength(1);
    merger.beginPass();
    expect(currentStop(r.ledger, REPO)?.seq).toBe(stop.seq);
    r.ledger.recordNotificationDecision(stopCardId(stop.seq), AUTO_MERGE_START_AGAIN, 'web');
    merger.beginPass();
    expect(currentStop(r.ledger, REPO)).toBeNull();
    expect(r.ledger.getNotification(stopCardId(stop.seq))?.resolvedAt).not.toBeNull();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(merger, lane, openPull(lane));
    expect(r.host.merges()).toEqual(['merge #7']);
  });

  it('a stop holds a low-risk merge too, until "Start again"', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const config: MergeConfig = { auto: 'low-risk', autoExplicit: true, repos: {} };
    const merger = new AutoMerger({
      ledger: r.ledger, notifications: r.center, host: r.host, reviewedHost: r.host, config: () => config, managedRepos: () => ['app'],
      repoNameFor: () => 'app', laneRemote: ORIGINS, judgeReviewed: (input) => ({ ...CODE, head: input.head }),
      classify: (input) => ({ lowRisk: true, base: input.base, head: input.head, files: [{ path: 'docs/guide.md', class: 'documentation' }], wording: [], manifestBlob: null }),
    });
    merger.beginPass();
    const stop = recordStop(r.ledger, r.center, { repo: REPO, repoName: 'app', reason: 'undo', detail: { pull_request: prUrl(1) } });
    await consider(merger, lane, openPull(lane));
    expect(r.host.merges()).toEqual([]);
    expect(leftReasons(r.ledger, 'job-1')).toEqual([]);
    expect(events(r.ledger, 'job-1', 'merge.auto-held')).toHaveLength(1);
    r.ledger.recordNotificationDecision(stopCardId(stop.seq), AUTO_MERGE_START_AGAIN, 'web');
    await consider(merger, lane, openPull(lane));
    expect(r.host.merges()).toEqual(['merge #7']);
  });

  it('a decided card that could not be closed never lifts a newer stop', () => {
    const r = rig();
    const merger = r.merger();
    merger.beginPass();
    const first = recordStop(r.ledger, r.center, { repo: REPO, repoName: 'app', reason: 'undo', detail: { pull_request: prUrl(1) } });
    vi.spyOn(r.ledger, 'resolveOwnerDecision').mockImplementation(() => { throw new NotificationDecisionRefusal('undecided', 'the card could not be closed'); });
    r.ledger.recordNotificationDecision(stopCardId(first.seq), AUTO_MERGE_START_AGAIN, 'web');
    merger.beginPass();
    expect(currentStop(r.ledger, REPO)).toBeNull();
    const second = recordStop(r.ledger, r.center, { repo: REPO, repoName: 'app', reason: 'reverted', detail: { pull_request: prUrl(2) } });
    merger.beginPass();
    merger.beginPass();
    expect(currentStop(r.ledger, REPO)?.seq).toBe(second.seq);
    expect(allEvents(r.ledger, AUTO_MERGE_STARTED_EVENT)).toHaveLength(1);
  });

  it('a new setting for the repository lifts it and closes its question', () => {
    const r = rig();
    r.merger().beginPass();
    const stop = recordStop(r.ledger, r.center, { repo: REPO, repoName: 'app', reason: 'undo', detail: { pull_request: prUrl(1) } });
    r.merger({ config: { auto: 'low-risk', autoExplicit: true, repos: { app: 'low-risk' } } }).beginPass();
    expect(currentStop(r.ledger, REPO)).toBeNull();
    expect(r.ledger.getNotification(stopCardId(stop.seq))).toMatchObject({ resolvedBy: 'producer-withdrawn' });
    expect(allEvents(r.ledger, AUTO_MERGE_SETTING_EVENT).map((payload) => payload['mode'])).toEqual(['reviewed', 'low-risk']);
  });

  it('a stop never stands without its card: a refused name moves into the detail, and a missing card is posted on the next look', async () => {
    const r = rig();
    const merger = r.merger();
    merger.beginPass();
    const refusing = { post: (): never => { throw new Error('the post failed'); } };
    expect(() => recordStop(r.ledger, refusing, { repo: REPO, repoName: 'dispatch', reason: 'undo', detail: { pull_request: prUrl(1) } })).toThrow('the post failed');
    const stop = currentStop(r.ledger, REPO)!;
    expect(r.ledger.getNotification(stopCardId(stop.seq))).toBeNull();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(merger, lane, openPull(lane));
    const card = r.ledger.getNotification(stopCardId(stop.seq));
    expect(card?.title).toBe('GC stopped merging by itself in this repository');
    expect(card?.decision?.question).toBe('Should GC start merging by itself in this repository again?');
    expect(card?.detail).toContain('Repository: dispatch (acme/app)');
    expect(card?.detail).toContain('pull request: ' + prUrl(1));
    expect(r.host.merges()).toEqual([]);
    await consider(merger, lane, openPull(lane));
    expect(r.ledger.listNotifications({ limit: 500 }).filter((row) => row.kind === 'merge.auto-stopped')).toHaveLength(1);
  });

  it('settings go by the exact managed name: two names that differ only in case neither repeat nor lift a stop', () => {
    const r = rig();
    const config: MergeConfig = { auto: 'low-risk', autoExplicit: true, repos: { app: 'reviewed', App: 'low-risk' } };
    const merger = r.merger({ config, managed: ['app', 'App'] });
    merger.beginPass();
    const stop = recordStop(r.ledger, r.center, { repo: REPO, repoName: 'app', reason: 'undo', detail: { pull_request: prUrl(1) } });
    merger.beginPass();
    merger.beginPass();
    expect(allEvents(r.ledger, AUTO_MERGE_SETTING_EVENT).map((payload) => [payload['repo_name'], payload['mode']])).toEqual([['app', 'reviewed'], ['App', 'low-risk']]);
    expect(notices(r.ledger, 'merge.reviewed-on')).toHaveLength(1);
    expect(currentStop(r.ledger, REPO)?.seq).toBe(stop.seq);
  });

  it('the board labels the repository', () => {
    const r = rig();
    const merger = r.merger();
    const row = { key: 'app', host: 'github.com', fullName: 'acme/app' };
    expect(merger.repositoryLabel(row)).toMatchObject({ state: 'reviewed', label: 'Merges code Perkins passed by itself' });
    recordStop(r.ledger, r.center, { repo: REPO, repoName: 'app', reason: 'undo', detail: { pull_request: prUrl(1) } });
    expect(merger.repositoryLabel(row)).toMatchObject({ state: 'stopped', label: 'Automatic merges stopped' });
    expect(r.merger({ config: { auto: 'low-risk', autoExplicit: true, repos: {} } }).repositoryLabel({ key: 'site', host: 'github.com', fullName: 'acme/site' })).toBeNull();
    expect(r.merger({ config: { auto: 'low-risk', autoExplicit: true, repos: { app: 'off' } } }).repositoryLabel(row)).toBeNull();
  });
});

describe('a revert of a pull request GC merged stops the repository', () => {
  const merged = (pr: number, commit: string | null, head = H): RecordedAutoMerge => ({ seq: pr, at: 0, jobId: null, pr, head, mergeCommit: commit, url: prUrl(pr) });

  it('found by git\'s revert message, GitHub\'s revert branch, or GitHub\'s revert text', () => {
    const merges = [merged(7, MERGE_COMMIT)];
    expect(revertedMerge([{ sha: NEW_TIP, message: `Revert "x"\n\nThis reverts commit ${MERGE_COMMIT}.` }], merges, REPO)?.merge.pr).toBe(7);
    expect(revertedMerge([{ sha: NEW_TIP, message: `Revert "x"\n\nThis reverts commit ${H.slice(0, 12)}.` }], merges, REPO)?.merge.pr).toBe(7);
    expect(revertedMerge([{ sha: NEW_TIP, message: 'Merge pull request #12 from acme/revert-7-gru/job-1\n\nRevert "x"' }], merges, REPO)?.commit).toBe(NEW_TIP);
    expect(revertedMerge([{ sha: NEW_TIP, message: 'Revert "x" (#12)\n\nReverts acme/app#7' }], merges, REPO)?.merge.pr).toBe(7);
    // Another repository's pull request 7, another number, or a commit
    // that is no GC merge: not a revert of GC's work.
    expect(revertedMerge([{ sha: NEW_TIP, message: 'Reverts acme/site#7' }], merges, REPO)).toBeNull();
    expect(revertedMerge([{ sha: NEW_TIP, message: 'Merge pull request #12 from acme/revert-17-x' }], merges, REPO)).toBeNull();
    expect(revertedMerge([{ sha: NEW_TIP, message: `This reverts commit ${'9'.repeat(40)}.` }], merges, REPO)).toBeNull();
  });

  it('found by its title alone when a squash merge kept only Revert "<title>" (#N)', async () => {
    const titled: RecordedAutoMerge = { ...merged(7, MERGE_COMMIT), title: 'Add the export button' };
    expect(revertedMerge([{ sha: NEW_TIP, message: 'Revert "Add the export button" (#12)' }], [titled], REPO)?.merge.pr).toBe(7);
    expect(revertedMerge([{ sha: NEW_TIP, message: 'Revert "Add the export button"' }], [titled], REPO)?.merge.pr).toBe(7);
    expect(revertedMerge([{ sha: NEW_TIP, message: 'Revert "Add the import button" (#12)' }], [titled], REPO)).toBeNull();
    expect(revertedMerge([{ sha: NEW_TIP, message: 'Revert "Add the export button" (#12)' }], [merged(7, MERGE_COMMIT)], REPO)).toBeNull();
    // The pull read carries the title, and GC records the title it merged under.
    const read = new GhCliApi(async () => ({
      status: 0, stdout: JSON.stringify({ number: 7, title: 'Add the export button', head: { ref: 'gru/job-1', sha: H }, state: 'open', merged_at: null }), stderr: '',
    }));
    expect(await read.getPull({ repo: REPO, number: 7 })).toMatchObject({ title: 'Add the export button' });
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(r.merger(), lane, openPull(lane, { title: 'Add the export button' }));
    expect(recordedAutoMerges(r.ledger, AUTO_MERGE_MERGED_EVENT, REPO, 1)[0]?.title).toBe('Add the export button');
  });

  it('a revert named by its title alone counts only for merges since the last look', async () => {
    async function titled(revertAfterLook: boolean): Promise<Rig> {
      const r = rig();
      const first = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
      const merger = r.merger();
      await consider(merger, first, openPull(first, { title: 'Update dependencies' }));
      const second = seedReady(r.ledger, { jobId: 'job-2', number: 8, head: H2 });
      if (revertAfterLook) {
        // A look after #7 (nothing to see), then #8 merges.
        r.host.branchCommits = [{ sha: OLD_TIP, message: 'docs: tidy' }];
        await consider(merger, second, openPull(second, { headSha: H2 }));
        expect(r.host.merges()).toEqual(['merge #7', 'merge #8']);
      }
      r.host.branchCommits = [{ sha: NEW_TIP, message: 'Revert "Update dependencies" (#50)' }];
      const third = seedReady(r.ledger, { jobId: 'job-3', number: 9, head: '4'.repeat(40) });
      await consider(merger, revertAfterLook ? third : second, openPull(revertAfterLook ? third : second, { headSha: revertAfterLook ? '4'.repeat(40) : H2 }));
      return r;
    }
    const fresh = await titled(false);
    expect(currentStop(fresh.ledger, REPO)?.payload).toMatchObject({ reason: 'reverted', pull_request: prUrl(7) });
    const older = await titled(true);
    expect(currentStop(older.ledger, REPO)).toBeNull();
    expect(older.host.merges()).toEqual(['merge #7', 'merge #8', 'merge #9']);
  });

  it('is looked for right before the next merge, from GC\'s first merge on, and the mark moves on', async () => {
    const r = rig();
    r.host.branchCommits = [{ sha: OLD_TIP, message: 'docs: tidy' }];
    const { merger, second } = await afterOneMerge(r);
    await consider(merger, second, openPull(second, { headSha: H2 }));
    expect(r.host.calls).toContain(`commits since ${MERGE_COMMIT.slice(0, 4)} on main`);
    expect(r.host.merges()).toEqual(['merge #7', 'merge #8']);
    expect(allEvents(r.ledger, AUTO_MERGE_REVERT_SCAN_EVENT).at(-1)).toMatchObject({ tip: OLD_TIP });
    r.host.branchCommits = [{ sha: NEW_TIP, message: 'Revert "x"\n\nReverts acme/app#7' }];
    const third = seedReady(r.ledger, { jobId: 'job-3', number: 9, head: '4'.repeat(40) });
    await consider(merger, third, openPull(third, { headSha: '4'.repeat(40) }));
    expect(r.host.calls).toContain(`commits since ${OLD_TIP.slice(0, 4)} on main`);
    expect(r.host.merges()).toEqual(['merge #7', 'merge #8']);
    expect(currentStop(r.ledger, REPO)?.payload).toMatchObject({ reason: 'reverted', revert_commit: NEW_TIP });
  });

  it('without a merge waiting it is looked for every few minutes, not every pass', async () => {
    const r = rig();
    let offset = 0;
    const { merger, second } = await afterOneMerge(r, () => Date.now() + offset);
    const draft = openPull(second, { headSha: H2, draft: true });
    const scans = (): number => r.host.calls.filter((call) => call.startsWith('commits since')).length;
    await consider(merger, second, draft);
    await consider(merger, second, draft);
    expect(scans()).toBe(1);
    offset = REVERT_SCAN_EVERY_MS;
    await consider(merger, second, draft);
    expect(scans()).toBe(2);
  });

  it('a gap too long to read stops the repository, and the next look starts at the tip it was found at', async () => {
    const r = rig();
    r.host.gap = REVERT_SCAN_MAX_COMMITS + 1;
    const { merger, second } = await afterOneMerge(r);
    await consider(merger, second, openPull(second, { headSha: H2 }));
    const stop = currentStop(r.ledger, REPO)!;
    expect(stop.payload).toMatchObject({ reason: 'reverts_unreadable', commits_since_last_look: REVERT_SCAN_MAX_COMMITS + 1 });
    expect(r.host.merges()).toEqual(['merge #7']);
    expect(allEvents(r.ledger, AUTO_MERGE_REVERT_SCAN_EVENT).at(-1)).toMatchObject({ tip: NEW_TIP, gap: REVERT_SCAN_MAX_COMMITS + 1 });
    // After "Start again", a revert of #7 landed after the gap is still read.
    r.host.gap = null;
    r.ledger.recordNotificationDecision(stopCardId(stop.seq), AUTO_MERGE_START_AGAIN, 'web');
    r.host.branchCommits = [{ sha: '5'.repeat(40), message: 'Revert "x"\n\nReverts acme/app#7' }];
    const before = r.host.calls.length;
    await consider(merger, second, openPull(second, { headSha: H2 }));
    expect(r.host.calls.slice(before)).toContain(`commits since ${NEW_TIP.slice(0, 4)} on main`);
    expect(r.host.merges()).toEqual(['merge #7']);
    expect(currentStop(r.ledger, REPO)?.payload).toMatchObject({ reason: 'reverted', revert_commit: '5'.repeat(40) });
  });

  it('each look asks whether GC\'s newest merge is still on the branch: kept, GC goes on; gone, GC stops once and the mark moves to the tip', async () => {
    const kept = rig();
    kept.host.branchCommits = [{ sha: OLD_TIP, message: 'docs: tidy' }];
    const first = await afterOneMerge(kept);
    await consider(first.merger, first.second, openPull(first.second, { headSha: H2 }));
    expect(kept.host.calls).toContain(`is ${MERGE_COMMIT.slice(0, 4)} on main`);
    expect(currentStop(kept.ledger, REPO)).toBeNull();
    expect(kept.host.merges()).toEqual(['merge #7', 'merge #8']);
    // #8 is dropped (a reset to before it); main has one new commit.
    kept.host.branchCommits = [{ sha: NEW_TIP, message: 'docs: after the reset' }];
    kept.host.dropped.add(MERGE_COMMIT_2);
    kept.host.dropped.add(OLD_TIP);
    const third = seedReady(kept.ledger, { jobId: 'job-3', number: 9, head: '4'.repeat(40) });
    const before = kept.host.calls.length;
    await consider(first.merger, third, openPull(third, { headSha: '4'.repeat(40) }));
    // The mark went with the reset: reverts are read from the oldest merge left.
    expect(kept.host.calls.slice(before)).toContain(`commits since ${MERGE_COMMIT.slice(0, 4)} on main`);
    const stop = currentStop(kept.ledger, REPO)!;
    expect(stop.payload).toMatchObject({ reason: 'merge_dropped', merge_commit: MERGE_COMMIT_2, pull_request: prUrl(8) });
    expect(kept.host.merges()).toEqual(['merge #7', 'merge #8']);
    expect(allEvents(kept.ledger, 'merge.auto-lost').map((payload) => payload['pr'])).toEqual([8]);
    expect(allEvents(kept.ledger, AUTO_MERGE_REVERT_SCAN_EVENT).at(-1)).toMatchObject({ tip: NEW_TIP, lost: 1 });
    // After "Start again" the same loss never stops GC again: #9 merges.
    kept.ledger.recordNotificationDecision(stopCardId(stop.seq), AUTO_MERGE_START_AGAIN, 'web');
    await consider(first.merger, third, openPull(third, { headSha: '4'.repeat(40) }));
    expect(allEvents(kept.ledger, AUTO_MERGE_STOPPED_EVENT)).toHaveLength(1);
    expect(kept.host.merges()).toEqual(['merge #7', 'merge #8', 'merge #9']);
    // The lost merge is settled: later looks ask about the newest one left.
    expect(allEvents(kept.ledger, 'merge.auto-lost')).toHaveLength(1);
  });

  it('when the newest merge is gone, older ones are checked once and named; an undone merge that is gone stops nothing', async () => {
    const both = rig();
    both.host.branchCommits = [{ sha: OLD_TIP, message: 'docs: tidy' }];
    const first = await afterOneMerge(both);
    await consider(first.merger, first.second, openPull(first.second, { headSha: H2 }));
    both.host.dropped.add(MERGE_COMMIT);
    both.host.dropped.add(MERGE_COMMIT_2);
    const third = seedReady(both.ledger, { jobId: 'job-3', number: 9, head: '4'.repeat(40) });
    await consider(first.merger, third, openPull(third, { headSha: '4'.repeat(40) }));
    expect(currentStop(both.ledger, REPO)?.payload).toMatchObject({ reason: 'merge_dropped', merge_commit: MERGE_COMMIT_2, merges_gone: 2 });
    expect(allEvents(both.ledger, 'merge.auto-lost').map((payload) => payload['pr'])).toEqual([8, 7]);
    // A merge the owner undid, then dropped by hand: Undo's own stop covers it.
    const undone = rig();
    const { merger, second } = await afterOneMerge(undone);
    await merger.undo(notices(undone.ledger, 'merge.auto-merged')[0]!.id);
    const undoStop = currentStop(undone.ledger, REPO)!;
    undone.ledger.recordNotificationDecision(stopCardId(undoStop.seq), AUTO_MERGE_START_AGAIN, 'web');
    undone.host.dropped.add(MERGE_COMMIT);
    await consider(merger, second, openPull(second, { headSha: H2 }));
    expect(allEvents(undone.ledger, AUTO_MERGE_STOPPED_EVENT)).toHaveLength(1);
    expect(undone.host.merges()).toEqual(['merge #7', 'merge #8']);
  });

  it('a loss does not skip the revert scan: one force-push that drops #8 and reverts #7 stops GC once, naming both', async () => {
    const r = rig();
    r.host.branchCommits = [{ sha: OLD_TIP, message: 'docs: tidy' }];
    const first = await afterOneMerge(r);
    await consider(first.merger, first.second, openPull(first.second, { headSha: H2 }));
    expect(allEvents(r.ledger, AUTO_MERGE_REVERT_SCAN_EVENT).at(-1)).toMatchObject({ tip: OLD_TIP });
    // The push drops #8, and the commit that replaces it reverts #7.
    r.host.dropped.add(MERGE_COMMIT_2);
    r.host.branchCommits = [{ sha: NEW_TIP, message: 'Revert "x"\n\nReverts acme/app#7' }];
    const third = seedReady(r.ledger, { jobId: 'job-3', number: 9, head: '4'.repeat(40) });
    await consider(first.merger, third, openPull(third, { headSha: '4'.repeat(40) }));
    // The revert is read from the last mark still on the branch.
    expect(r.host.calls).toContain(`commits since ${OLD_TIP.slice(0, 4)} on main`);
    expect(allEvents(r.ledger, AUTO_MERGE_STOPPED_EVENT)).toHaveLength(1);
    expect(currentStop(r.ledger, REPO)?.payload).toMatchObject({
      reason: 'merge_dropped', pull_request: prUrl(8), merge_commit: MERGE_COMMIT_2, reverted_pull_request: prUrl(7), revert_commit: NEW_TIP,
    });
    expect(allEvents(r.ledger, AUTO_MERGE_REVERT_SCAN_EVENT).at(-1)).toMatchObject({ tip: NEW_TIP, lost: 1 });
    expect(r.host.merges()).toEqual(['merge #7', 'merge #8']);
  });

  it('a merge is checked only against the branch it went into: one into an earlier main branch is settled without a stop, and the log says why', async () => {
    const r = rig();
    const logged: string[] = [];
    const first = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const merger = r.merger({ log: (_level, msg, fields) => logged.push(`${msg} ${JSON.stringify(fields)}`) });
    await consider(merger, first, openPull(first));
    // The repository's main branch is now `trunk`; #7 went into `main`.
    r.host.dropped.add(MERGE_COMMIT);
    const second = seedReady(r.ledger, { jobId: 'job-2', number: 8, head: H2 });
    await consider(merger, second, openPull(second, { headSha: H2, baseRef: 'trunk', defaultBranch: 'trunk' }));
    expect(r.host.calls).not.toContain(`is ${MERGE_COMMIT.slice(0, 4)} on trunk`);
    expect(currentStop(r.ledger, REPO)).toBeNull();
    expect(allEvents(r.ledger, 'merge.auto-lost')).toEqual([expect.objectContaining({ pr: 7, settled: 'other_branch', branch: 'main' })]);
    expect(logged.some((line) => line.includes('settled without a stop') && line.includes('it went into main, and the main branch is trunk now'))).toBe(true);
  });

  it('a branch GitHub no longer has settles its merges without a stop, once; a commit unknown on a live branch is lost', async () => {
    const r = rig();
    const logged: string[] = [];
    const first = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const merger = r.merger({ log: (_level, msg, fields) => logged.push(`${msg} ${JSON.stringify(fields)}`) });
    await consider(merger, first, openPull(first));
    r.host.goneBranches.add('main');
    const call = async <T>(_label: string, work: () => Promise<T>): Promise<T> => work();
    await merger.watchRepositories(merger.beginPass(), call, () => 50);
    expect(currentStop(r.ledger, REPO)).toBeNull();
    expect(allEvents(r.ledger, 'merge.auto-lost')).toEqual([expect.objectContaining({ pr: 7, settled: 'branch_gone' })]);
    expect(logged.some((line) => line.includes('GitHub no longer has the branch main'))).toBe(true);
    // Later passes ask nothing more about it.
    const calls = r.host.calls.length;
    const later = r.merger({ now: () => Date.now() + 10 * 60_000 });
    await later.watchRepositories(later.beginPass(), call, () => 50);
    expect(r.host.calls.slice(calls).filter((entry) => entry.startsWith('is ') || entry.startsWith('commits since'))).toEqual([]);
    // A 404 for the commit while the branch is there: the merge is gone.
    const lost = rig();
    const merging = seedReady(lost.ledger, { jobId: 'job-1', number: 7 });
    const alone = lost.merger();
    await consider(alone, merging, openPull(merging));
    lost.host.unknownCommits.add(MERGE_COMMIT);
    await alone.watchRepositories(alone.beginPass(), call, () => 50);
    expect(currentStop(lost.ledger, REPO)?.payload).toMatchObject({ reason: 'merge_dropped', merge_commit: MERGE_COMMIT });
  });

  it('a repository is one repository in both watches, however its name is spelled: GC\'s merge is read once a pass', async () => {
    const r = rig();
    r.host.checks.set(MERGE_COMMIT, { checkRuns: [RUNNING], checkRunTotal: 1, statuses: [], statusTotal: 0 });
    // The lane spells it `Acme/App`; GitHub `ACME/app`.
    const first = { ...seedReady(r.ledger, { jobId: 'job-1', number: 7 }), repo: { host: 'github.com', owner: 'Acme', repo: 'App' } };
    const merger = r.merger();
    const pull = openPull(first, { url: 'https://github.com/ACME/app/pull/7' });
    await consider(merger, first, pull);
    expect(allEvents(r.ledger, 'merge.auto-merged')).toEqual([expect.objectContaining({ url: 'https://github.com/ACME/app/pull/7' })]);
    const pass = merger.beginPass();
    await consider(merger, first, pull, pass);
    const call = async <T>(_label: string, work: () => Promise<T>): Promise<T> => work();
    await merger.watchRepositories(pass, call, () => 50);
    expect(r.host.calls.filter((entry) => entry === `checks ${MERGE_COMMIT.slice(0, 4)}`)).toHaveLength(1);
  });

  it('a stop the owner answered is not asked again when its follow-up write was cut off', async () => {
    const r = rig();
    r.host.checks.set(MERGE_COMMIT, { checkRuns: [FAILED], checkRunTotal: 1, statuses: [], statusTotal: 0 });
    const { merger, second } = await afterOneMerge(r);
    const append = r.ledger.appendCustomEvent.bind(r.ledger);
    let cut = true;
    vi.spyOn(r.ledger, 'appendCustomEvent').mockImplementation((fields) => {
      if (cut && fields.kind === AUTO_MERGE_MAIN_CHECKED_EVENT) throw new Error('cut off');
      return append(fields);
    });
    await expect(consider(merger, second, openPull(second, { headSha: H2 }))).rejects.toThrow('cut off');
    const stop = currentStop(r.ledger, REPO)!;
    r.ledger.recordNotificationDecision(stopCardId(stop.seq), AUTO_MERGE_START_AGAIN, 'web');
    cut = false;
    await consider(merger, second, openPull(second, { headSha: H2 }));
    expect(allEvents(r.ledger, AUTO_MERGE_STOPPED_EVENT)).toHaveLength(1);
    expect(allEvents(r.ledger, AUTO_MERGE_MAIN_CHECKED_EVENT)).toEqual([expect.objectContaining({ result: 'failed' })]);
    expect(r.host.merges()).toEqual(['merge #7', 'merge #8']);
  });

  it('only merges since the repository\'s setting are looked for: a revert of an older one stops nothing', async () => {
    const r = rig();
    r.host.branchCommits = [{ sha: OLD_TIP, message: 'docs: tidy' }];
    const { merger, second } = await afterOneMerge(r);
    r.merger({ config: { auto: 'low-risk', autoExplicit: true, repos: { app: 'low-risk' } } }).beginPass();
    merger.beginPass();
    await consider(merger, second, openPull(second, { headSha: H2 }));
    expect(r.host.merges()).toEqual(['merge #7', 'merge #8']);
    // #8 is the first merge since the setting; a revert of #7 lands after it.
    r.host.branchCommits = [{ sha: NEW_TIP, message: 'Revert "x"\n\nReverts acme/app#7' }];
    const third = seedReady(r.ledger, { jobId: 'job-3', number: 9, head: '4'.repeat(40) });
    await consider(merger, third, openPull(third, { headSha: '4'.repeat(40) }));
    expect(r.host.calls).toContain(`commits since ${MERGE_COMMIT_2.slice(0, 4)} on main`);
    expect(currentStop(r.ledger, REPO)).toBeNull();
    expect(r.host.merges()).toEqual(['merge #7', 'merge #8', 'merge #9']);
  });

  it('a mark from before the repository\'s setting is not used: the look starts at the first merge since', async () => {
    const r = rig();
    const NINTH = '5'.repeat(40);
    r.host.mergeCommits = [MERGE_COMMIT, MERGE_COMMIT_2, NINTH];
    r.host.branchCommits = [{ sha: OLD_TIP, message: 'docs: tidy' }];
    const { merger, second } = await afterOneMerge(r);
    // A look before #8 leaves a mark at OLD_TIP.
    await consider(merger, second, openPull(second, { headSha: H2 }));
    expect(allEvents(r.ledger, AUTO_MERGE_REVERT_SCAN_EVENT).at(-1)).toMatchObject({ tip: OLD_TIP });
    // The repository is set again ("low-risk", then "reviewed").
    r.merger({ config: { auto: 'low-risk', autoExplicit: true, repos: { app: 'low-risk' } } }).beginPass();
    r.merger().beginPass();
    const third = seedReady(r.ledger, { jobId: 'job-3', number: 9, head: '4'.repeat(40) });
    await consider(merger, third, openPull(third, { headSha: '4'.repeat(40) }));
    const fourth = seedReady(r.ledger, { jobId: 'job-4', number: 10, head: '6'.repeat(40) });
    r.host.checks.set(NINTH, { checkRuns: [GREEN], checkRunTotal: 1, statuses: [], statusTotal: 0 });
    const before = r.host.calls.length;
    await consider(merger, fourth, openPull(fourth, { headSha: '6'.repeat(40) }));
    expect(r.host.calls.slice(before).filter((call) => call.startsWith('commits since'))).toEqual([`commits since ${NINTH.slice(0, 4)} on main`]);
    expect(r.host.merges()).toEqual(['merge #7', 'merge #8', 'merge #9', 'merge #10']);
  });

  it('a revert scan GitHub does not answer holds the merge, and it is tried again', async () => {
    const r = rig();
    const { merger, second } = await afterOneMerge(r);
    const failing: GhReviewedPort = {
      commitsSince: async () => { throw new GhApiError('down'); }, revertPull: async () => { throw new GhApiError('down'); }, branchTip: async () => { throw new GhApiError('down'); },
      findRevertPull: async () => { throw new GhApiError('down'); }, onBranch: async () => { throw new GhApiError('down'); },
      laterRunsVerdict: async () => { throw new GhApiError('down'); },
    };
    const blind = new AutoMerger({
      ledger: r.ledger, notifications: r.center, host: r.host, reviewedHost: failing, config: () => REVIEWED, managedRepos: () => ['app'],
      repoNameFor: () => 'app', laneRemote: ORIGINS, judgeReviewed: (input) => ({ ...CODE, head: input.head }),
    });
    void merger;
    await consider(blind, second, openPull(second, { headSha: H2 }));
    expect(r.host.merges()).toEqual(['merge #7']);
    expect(leftReasons(r.ledger, 'job-2')).toEqual([]);
  });
});

describe('Undo', () => {
  async function merged(r: Rig): Promise<{ readonly merger: AutoMerger; readonly id: string }> {
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const merger = r.merger();
    await consider(merger, lane, openPull(lane));
    return { merger, id: notices(r.ledger, 'merge.auto-merged')[0]!.id };
  }

  it('has GitHub open the revert pull request for the owner to merge, stops the repository first, and answers again with the same revert', async () => {
    const r = rig();
    const { merger, id } = await merged(r);
    let stoppedBeforeGitHub = false;
    r.host.during.revert = () => {
      stoppedBeforeGitHub = currentStop(r.ledger, REPO) !== null;
    };
    expect(await merger.undo(id)).toEqual({ revertNumber: 99, revertUrl: prUrl(99), already: false });
    expect(stoppedBeforeGitHub).toBe(true);
    expect(r.host.calls.filter((call) => call.startsWith('revert'))).toEqual(['revert #7']);
    expect(currentStop(r.ledger, REPO)?.payload).toMatchObject({ reason: 'undo' });
    expect(allEvents(r.ledger, AUTO_MERGE_UNDO_OPENED_EVENT)).toEqual([expect.objectContaining({ revert_pr: 99, pr: 7 })]);
    expect(notices(r.ledger, 'merge.auto-undo')[0]?.title).toBe('GC opened PR #99, which reverts acme/app PR #7: merge it to undo the change');
    // True after "Start again" too (review round 2, L1 of what waits).
    expect(notices(r.ledger, 'merge.auto-undo')[0]?.detail?.split('\n').at(-1)).toBe('Pressing Undo stopped GC merging by itself in this repository until you start it again on FOR YOU.');
    expect(r.ledger.getNotification(id)?.resolvedAt).not.toBeNull();
    expect(await merger.undo(id)).toEqual({ revertNumber: 99, revertUrl: prUrl(99), already: true });
    expect(r.host.calls.filter((call) => call.startsWith('revert'))).toHaveLength(1);
    // GC never merges the revert: nothing but #7 was ever merged.
    expect(r.host.merges()).toEqual(['merge #7']);
  });

  it('a revert GitHub refused is recorded, the repository stays stopped, and each failure leaves its own unseen row quoting GitHub', async () => {
    const r = rig();
    const { merger, id } = await merged(r);
    const stderr = 'GraphQL: Pull request is not revertible (revertPullRequest)';
    r.host.revertAnswer = new GhApiError(`revert acme/app#7: gh exited 1: ${stderr}`, stderr);
    await expect(merger.undo(id)).rejects.toThrow('not revertible');
    expect(allEvents(r.ledger, AUTO_MERGE_UNDO_FAILED_EVENT)).toEqual([expect.objectContaining({ pr: 7, message: `revert acme/app#7: gh exited 1: ${stderr}` })]);
    expect(currentStop(r.ledger, REPO)).not.toBeNull();
    expect(r.ledger.getNotification(id)?.resolvedAt).toBeNull();
    const [missing] = notices(r.ledger, 'merge.auto-undo-missing');
    expect(missing).toMatchObject({ resolvedAt: null, title: 'GitHub did not open a revert of acme/app PR #7' });
    expect(r.ledger.getNotification(missing!.id)).toMatchObject({ routing: 'fyi', severity: 'error' });
    expect(missing?.detail?.split('\n')).toEqual([
      'GitHub said: "Pull request is not revertible".',
      `To undo it by hand, open ${prUrl(7)} on GitHub, press Revert, then merge the pull request GitHub opens. You can also press Undo again.`,
      'Pressing Undo stopped GC merging by itself in this repository until you start it again on FOR YOU.',
    ]);
    // Seen, then a second failure: a new unseen row (review M2).
    r.ledger.ackNotification(missing!.id, 'web');
    await expect(merger.undo(id)).rejects.toThrow('not revertible');
    const rows = notices(r.ledger, 'merge.auto-undo-missing');
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => r.ledger.getNotification(row.id)?.ackedAt === null)).toHaveLength(1);
    // A press that works ends every row.
    r.host.revertAnswer = { number: 99, url: prUrl(99) };
    await merger.undo(id);
    expect(rows.map((row) => r.ledger.getNotification(row.id)?.resolvedBy)).toEqual(['undo', 'undo']);
  });

  it('a lookup or a late answer that failed says GC could not tell whether a revert exists', async () => {
    const r = rig();
    const { merger, id } = await merged(r);
    // The lookup for an existing revert failed: nothing was asked of GitHub yet.
    const stderr = 'gh: Not Found (HTTP 404)';
    r.host.existingRevert = new GhApiError(`find reverts: gh exited 1: ${stderr}`, stderr);
    await expect(merger.undo(id)).rejects.toThrow('Not Found');
    // The revert request got no answer in time.
    r.host.existingRevert = null;
    r.host.revertAnswer = new GhTimeoutError('revert acme/app#7: gh is unavailable (timed out)', 'timed out');
    await expect(merger.undo(id)).rejects.toThrow('timed out');
    // GitHub's own fault may have opened it anyway.
    const failing = 'HTTP 502: Bad Gateway (https://api.github.com/graphql)';
    r.host.revertAnswer = new GhApiError(`revert acme/app#7: gh exited 1: ${failing}`, failing);
    await expect(merger.undo(id)).rejects.toThrow('Bad Gateway');
    // In failure order: each id ends with its failure's event number.
    const rows = [...notices(r.ledger, 'merge.auto-undo-missing')].sort((left, right) => Number(left.id.split(':').at(-1)) - Number(right.id.split(':').at(-1)))
      .map((row) => [row.title, row.detail?.split('\n')[0]]);
    expect(rows).toEqual([
      ['GC could not tell whether a revert of acme/app PR #7 exists', 'GitHub said: "Not Found".'],
      ['GC could not tell whether a revert of acme/app PR #7 exists', 'GitHub did not answer in time, or GC could not read its answer.'],
      ['GC could not tell whether a revert of acme/app PR #7 exists', 'GitHub said: "Bad Gateway".'],
    ]);
    expect(notices(r.ledger, 'merge.auto-undo-missing')[0]?.detail).toContain(`Look on GitHub for a pull request that reverts ${prUrl(7)}; if there is none, press Undo again`);
  });

  it('quotes GitHub\'s own sentence, never gh\'s raw error', () => {
    const said = (stderr: string, message = `x: gh exited 1: ${stderr}`): string | null => githubSentence(new GhApiError(message, stderr));
    expect(said('gh: Resource not accessible by integration (HTTP 403)')).toBe('Resource not accessible by integration');
    expect(said('HTTP 422: Validation Failed (https://docs.github.com/rest)\n{"message":"x"}')).toBe('Validation Failed');
    expect(said('GraphQL: Could not resolve to a PullRequest with the number of 7. (repository.pullRequest)')).toBe('Could not resolve to a PullRequest with the number of 7.');
    expect(said('   ')).toBeNull();
    // gh did not run, or the answer was late: GitHub said nothing.
    expect(said('spawn gh ENOENT', 'x: gh is unavailable (spawn gh ENOENT)')).toBeNull();
    expect(githubSentence(new GhTimeoutError('x: gh exited 1: late', 'late'))).toBeNull();
    expect(githubSentence(new GhApiError('x: the answer carries no list'))).toBeNull();
    expect(githubSentence(new Error('x'))).toBeNull();
  });

  it('a revert made by hand after a failed Undo ends its row, and stops nothing again', async () => {
    const r = rig();
    const { merger, id } = await merged(r);
    r.host.revertAnswer = new GhApiError('revert: refused');
    await expect(merger.undo(id)).rejects.toThrow('revert: refused');
    const [row] = notices(r.ledger, 'merge.auto-undo-missing');
    const stop = currentStop(r.ledger, REPO)!;
    r.ledger.recordNotificationDecision(stopCardId(stop.seq), AUTO_MERGE_START_AGAIN, 'web');
    merger.beginPass();
    r.host.branchCommits = [{ sha: NEW_TIP, message: `Revert "Merge pull request #7"\n\nThis reverts commit ${MERGE_COMMIT}.` }];
    const second = seedReady(r.ledger, { jobId: 'job-2', number: 8, head: H2 });
    await consider(merger, second, openPull(second, { headSha: H2 }));
    expect(r.ledger.getNotification(row!.id)).toMatchObject({ resolvedBy: 'revert-found' });
    expect(currentStop(r.ledger, REPO)).toBeNull();
    expect(r.host.merges()).toEqual(['merge #7', 'merge #8']);
  });

  it('a revert merged with GitHub\'s Revert button ends the failure row, even after a new setting; an open one or a seen row does not ask', async () => {
    const r = rig();
    const { merger, id } = await merged(r);
    r.host.revertAnswer = new GhApiError('revert: refused');
    await expect(merger.undo(id)).rejects.toThrow('revert: refused');
    const [row] = notices(r.ledger, 'merge.auto-undo-missing');
    // The setting changes and comes back: the revert scan reads nothing.
    r.merger({ config: { auto: 'low-risk', autoExplicit: true, repos: { app: 'low-risk' } } }).beginPass();
    merger.beginPass();
    const second = seedReady(r.ledger, { jobId: 'job-2', number: 8, head: H2 });
    r.host.existingRevert = { number: 50, url: prUrl(50), merged: false };
    await consider(merger, second, openPull(second, { headSha: H2 }));
    expect(r.host.calls).toContain('find reverts #7');
    expect(r.ledger.getNotification(row!.id)?.resolvedAt).toBeNull();
    r.host.existingRevert = { number: 50, url: prUrl(50), merged: true };
    merger.beginPass();
    await consider(merger, second, openPull(second, { headSha: H2 }));
    expect(r.ledger.getNotification(row!.id)).toMatchObject({ resolvedBy: 'revert-found' });
    // A row the owner has seen is not asked about.
    const quiet = rig();
    const done = await merged(quiet);
    quiet.host.revertAnswer = new GhApiError('revert: refused');
    await expect(done.merger.undo(done.id)).rejects.toThrow('revert: refused');
    quiet.ledger.ackNotification(notices(quiet.ledger, 'merge.auto-undo-missing')[0]!.id, 'web');
    const finds = quiet.host.calls.filter((call) => call === 'find reverts #7').length;
    const next = seedReady(quiet.ledger, { jobId: 'job-2', number: 8, head: H2 });
    done.merger.beginPass();
    await consider(done.merger, next, openPull(next, { headSha: H2 }));
    expect(quiet.host.calls.filter((call) => call === 'find reverts #7')).toHaveLength(finds);
  });

  it('merging the revert Undo opened does not stop GC again', async () => {
    const r = rig();
    const { merger, id } = await merged(r);
    await merger.undo(id);
    const stop = currentStop(r.ledger, REPO)!;
    r.ledger.recordNotificationDecision(stopCardId(stop.seq), AUTO_MERGE_START_AGAIN, 'web');
    merger.beginPass();
    r.host.branchCommits = [{ sha: NEW_TIP, message: 'Merge pull request #99 from acme/revert-7-gru/job-1\n\nReverts acme/app#7' }];
    const second = seedReady(r.ledger, { jobId: 'job-2', number: 8, head: H2 });
    await consider(merger, second, openPull(second, { headSha: H2 }));
    expect(allEvents(r.ledger, AUTO_MERGE_STOPPED_EVENT)).toHaveLength(1);
    expect(currentStop(r.ledger, REPO)).toBeNull();
    expect(r.host.merges()).toEqual(['merge #7', 'merge #8']);
  });

  it('a revert already there (GitHub opened it before a crash cut off GC\'s record) is used, never a second one', async () => {
    const r = rig();
    const { merger, id } = await merged(r);
    r.host.existingRevert = { number: 99, url: prUrl(99), merged: false };
    expect(await merger.undo(id)).toEqual({ revertNumber: 99, revertUrl: prUrl(99), already: true });
    expect(r.host.calls.filter((call) => call.startsWith('revert'))).toEqual([]);
    expect(allEvents(r.ledger, AUTO_MERGE_UNDO_OPENED_EVENT)).toEqual([expect.objectContaining({ revert_pr: 99, found: true })]);
    expect(notices(r.ledger, 'merge.auto-undo')[0]?.title).toBe('PR #99 already reverts acme/app PR #7: if it is still open, merge it to undo the change');
  });

  it('a second press while GitHub is still answering the first is refused', async () => {
    const r = rig();
    const { merger, id } = await merged(r);
    let second: Promise<unknown> | null = null;
    r.host.during.revert = () => { second = merger.undo(id).catch((error: unknown) => error); };
    expect(await merger.undo(id)).toMatchObject({ revertNumber: 99, already: false });
    expect(await second).toMatchObject({ code: 'in_progress' });
    expect(r.host.calls.filter((call) => call.startsWith('revert'))).toEqual(['revert #7']);
  });

  it('only a notice of a merge GC made can be undone', async () => {
    const r = rig();
    const { merger } = await merged(r);
    await expect(merger.undo('merge.reviewed-on:app:1')).rejects.toBeInstanceOf(AutoMergeUndoRefusal);
    await expect(merger.undo('nothing')).rejects.toMatchObject({ code: 'not_found' });
    expect(allEvents(r.ledger, AUTO_MERGE_STOPPED_EVENT)).toEqual([]);
  });
});

describe('GitHub, for the default branch and the revert', () => {
  function runner(answers: readonly unknown[]): { readonly run: GhCommandRunner; readonly seen: (readonly string[])[] } {
    const seen: (readonly string[])[] = [];
    const queue = [...answers];
    return {
      seen,
      run: async (args) => {
        seen.push(args);
        return { status: 0, stdout: JSON.stringify(queue.shift()), stderr: '' };
      },
    };
  }

  it('the next finished run of a cancelled workflow on a later commit decides; a cancelled or skipped one, another workflow, or an earlier run does not', async () => {
    const LATER = 'b'.repeat(40);
    const at = (minutes: number): string => new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString();
    const own = { workflow_runs: [
      { workflow_id: 1, conclusion: 'cancelled', head_sha: MERGE_COMMIT, created_at: at(10) },
      { workflow_id: 2, conclusion: 'success', head_sha: MERGE_COMMIT, created_at: at(10) },
    ] };
    const verdict = async (runs: readonly Readonly<Record<string, unknown>>[]): Promise<string> =>
      new GhReviewedApi(runner([own, { workflow_runs: runs }]).run).laterRunsVerdict({ repo: REPO, sha: MERGE_COMMIT, branch: 'main' });
    // Only runs before it, on the merge itself, cancelled or skipped: nothing decided.
    expect(await verdict([
      { conclusion: 'failure', head_sha: OLD_TIP, created_at: at(5) },
      { conclusion: 'failure', head_sha: MERGE_COMMIT, created_at: at(20) },
      { conclusion: 'cancelled', head_sha: LATER, created_at: at(30) },
      { conclusion: 'skipped', head_sha: LATER, created_at: at(31) },
    ])).toBe('pending');
    // The next deciding run counts, not a newer one.
    expect(await verdict([
      { conclusion: 'success', head_sha: NEW_TIP, created_at: at(50) },
      { conclusion: 'failure', head_sha: LATER, created_at: at(40) },
    ])).toBe('failed');
    expect(await verdict([{ conclusion: 'success', head_sha: LATER, created_at: at(40) }])).toBe('passed');
    // A cancelled check that was no Actions run: nothing can decide it.
    expect(await new GhReviewedApi(runner([{ workflow_runs: [] }]).run).laterRunsVerdict({ repo: REPO, sha: MERGE_COMMIT, branch: 'main' })).toBe('pending');
    const asked = runner([own, { workflow_runs: [] }]);
    await new GhReviewedApi(asked.run).laterRunsVerdict({ repo: REPO, sha: MERGE_COMMIT, branch: 'main' });
    expect(asked.seen.map((args) => args.at(-1))).toEqual([
      `repos/acme/app/actions/runs?head_sha=${MERGE_COMMIT}&per_page=100`, 'repos/acme/app/actions/workflows/1/runs?branch=main&status=completed&per_page=100',
    ]);
  });

  it('finds a revert that is open or merged, never one that was closed unmerged', async () => {
    const pull = (number: number, ref: string, state: string, merged: boolean): Readonly<Record<string, unknown>> =>
      ({ number, html_url: prUrl(number), head: { ref }, state, merged_at: merged ? '2026-01-01T00:00:00Z' : null });
    const find = async (pulls: readonly Readonly<Record<string, unknown>>[]): Promise<unknown> =>
      new GhReviewedApi(runner([pulls]).run).findRevertPull({ repo: REPO, number: 7 });
    expect(await find([pull(30, 'revert-7-feature', 'closed', false)])).toBeNull();
    expect(await find([pull(30, 'revert-7-feature', 'closed', false), pull(29, 'revert-7-feature-1', 'open', false)])).toEqual({ number: 29, url: prUrl(29), merged: false });
    expect(await find([pull(28, 'revert-7-feature', 'closed', true)])).toEqual({ number: 28, url: prUrl(28), merged: true });
    // Another pull request's revert, or a branch that only starts alike, is not it.
    expect(await find([pull(27, 'revert-70-feature', 'open', false), pull(26, 'my-revert-7-x', 'open', false)])).toBeNull();
  });

  it('reads the commits since a mark page by page, and fails loud past its limit', async () => {
    const page = (from: number, count: number): unknown[] => Array.from({ length: count }, (_, index) => ({ sha: (from + index).toString(16).padStart(40, '0'), commit: { message: `m${from + index}` } }));
    const two = runner([{ total_commits: 150, commits: page(1, 100) }, { total_commits: 150, commits: page(101, 50) }]);
    const read = await new GhReviewedApi(two.run).commitsSince({ repo: REPO, from: OLD_TIP, branch: 'main' });
    expect(read.commits).toHaveLength(150);
    expect(read.tip).toBe((150).toString(16).padStart(40, '0'));
    expect(two.seen[1]).toContain(`repos/acme/app/compare/${OLD_TIP}...main?per_page=100&page=2`);
    const none = runner([{ total_commits: 0, commits: [] }]);
    expect(await new GhReviewedApi(none.run).commitsSince({ repo: REPO, from: OLD_TIP, branch: 'main' })).toEqual({ commits: [], tip: OLD_TIP });
    const far = runner([{ total_commits: REVERT_SCAN_MAX_COMMITS + 1, commits: page(1, 100) }, { object: { sha: NEW_TIP.toUpperCase() } }]);
    const gap = await new GhReviewedApi(far.run).commitsSince({ repo: REPO, from: OLD_TIP, branch: 'release/v2' }).catch((error: unknown) => error);
    expect(gap).toBeInstanceOf(RevertScanGapError);
    expect((gap as RevertScanGapError).tip).toBe(NEW_TIP);
    // A merge commit is on the branch when the branch is ahead of it or is
    // it; behind it (a reset) or beside it (a rewrite), it is gone.
    const onIt = runner([{ status: 'ahead' }, { status: 'identical' }, { status: 'behind' }, { status: 'diverged' }, {}]);
    const api = new GhReviewedApi(onIt.run);
    expect(await api.onBranch({ repo: REPO, sha: MERGE_COMMIT, branch: 'main' })).toBe(true);
    expect(await api.onBranch({ repo: REPO, sha: MERGE_COMMIT, branch: 'main' })).toBe(true);
    expect(await api.onBranch({ repo: REPO, sha: MERGE_COMMIT, branch: 'main' })).toBe(false);
    expect(await api.onBranch({ repo: REPO, sha: MERGE_COMMIT, branch: 'main' })).toBe(false);
    await expect(api.onBranch({ repo: REPO, sha: MERGE_COMMIT, branch: 'main' })).rejects.toBeInstanceOf(GhApiError);
    expect(far.seen[1]).toContain('repos/acme/app/git/ref/heads/release/v2');
    const broken = runner([{ total_commits: 1, commits: [{ sha: 'nope' }] }]);
    await expect(new GhReviewedApi(broken.run).commitsSince({ repo: REPO, from: OLD_TIP, branch: 'main' })).rejects.toBeInstanceOf(GhApiError);
  });

  it('asks GitHub for its revert pull request of a merged one, and refuses one not merged', async () => {
    const ok = runner([{ data: { repository: { pullRequest: { id: 'PR_1', merged: true } } } }, { data: { revertPullRequest: { revertPullRequest: { number: 12, url: prUrl(12) } } } }]);
    expect(await new GhReviewedApi(ok.run).revertPull({ repo: REPO, number: 7 })).toEqual({ number: 12, url: prUrl(12) });
    expect(ok.seen[0]).toEqual(expect.arrayContaining(['graphql', 'owner=acme', 'name=app']));
    expect(ok.seen[1]).toEqual(expect.arrayContaining(['graphql', 'id=PR_1']));
    const open = runner([{ data: { repository: { pullRequest: { id: 'PR_1', merged: false } } } }]);
    await expect(new GhReviewedApi(open.run).revertPull({ repo: REPO, number: 7 })).rejects.toThrow(/not merged/u);
    expect(open.seen).toHaveLength(1);
  });
});

describe('the ledger reads #712 adds', () => {
  it('the newest event per group, matching a value without letter case', () => {
    const ledger = makeLedger();
    mainCi(ledger, 'red', '1');
    mainCi(ledger, 'red', '2');
    mainCi(ledger, 'passed', '1');
    ledger.appendCustomEvent({ kind: DEFAULT_BRANCH_CI_EVENT, payload: { scope: 'acme/site:1', repo: 'acme/site', verdict: 'red' } });
    const latest = ledger.latestEventsPerPayloadGroup(DEFAULT_BRANCH_CI_EVENT, 'repo', 'acme/app', 'scope');
    expect(latest.map((event) => (event.payload as Record<string, unknown>)['verdict'])).toEqual(['red', 'passed']);
    expect(ledger.listEventsByPayloadFieldNoCase(DEFAULT_BRANCH_CI_EVENT, 'repo', 'ACME/APP', 2)).toHaveLength(2);
    expect(() => ledger.listEventsByPayloadFieldNoCase(DEFAULT_BRANCH_CI_EVENT, 'repo; drop', 'x', 1)).toThrow(/snake_case/u);
    // With `only`, an event naming another value is passed over; one naming none counts.
    ledger.appendCustomEvent({ kind: DEFAULT_BRANCH_CI_EVENT, payload: { scope: 'ACME/app:2', repo: 'acme/app', verdict: 'passed', event: 'schedule' } });
    const pushes = ledger.latestEventsPerPayloadGroup(DEFAULT_BRANCH_CI_EVENT, 'repo', 'acme/app', 'scope', { field: 'event', values: ['push'] });
    expect(pushes.map((event) => (event.payload as Record<string, unknown>)['verdict'])).toEqual(['red', 'passed']);
    expect(() => ledger.latestEventsPerPayloadGroup(DEFAULT_BRANCH_CI_EVENT, 'repo', 'acme/app', 'scope', { field: 'event', values: [] })).toThrow(/at least one/u);
    expect(() => ledger.latestEventsPerPayloadGroup(DEFAULT_BRANCH_CI_EVENT, 'repo', 'acme/app', 'scope', { field: 'event)', values: ['push'] })).toThrow(/snake_case/u);
  });
});

describe('Gru\'s view', () => {
  it('reads a stop, a code merge, and a branch that waits to be updated', async () => {
    const bus = new EventBus();
    const r = rig(bus);
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-reviewed-awareness-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const awareness = new GruAwareness({ dir, ledger: r.ledger, bus, wakeMode: 'never', wakeMinIntervalMs: 0 });
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.targetTip = NEW_TIP;
    const merger = r.merger();
    await consider(merger, lane, openPull(lane));
    r.host.targetTip = TIP;
    passPerkins(r.ledger, 'job-1', H2, TIP);
    await consider(merger, lane, openPull(lane, { headSha: H2 }));
    recordStop(r.ledger, r.center, { repo: REPO, repoName: 'app', reason: 'reverted', detail: { pull_request: prUrl(7) } });
    r.ledger.appendCustomEvent({ kind: AUTO_MERGE_STARTED_EVENT, payload: { repo_key: 'github.com/acme/app', repo: 'acme/app' } });
    const digest = awareness.prepare()?.text ?? '';
    expect(digest).toContain('its branch is behind the main branch; once the branch is updated and Perkins and CI pass it again, GC merges it');
    expect(digest).toContain('GC merged the pull request Perkins passed (code) by itself');
    expect(digest).toContain('GC stopped merging by itself in app — a pull request GC merged was reverted; only the owner starts it again, on FOR YOU');
    expect(digest).toContain('GC merges by itself again in acme/app');
  });
});
