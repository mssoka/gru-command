import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, configPathFor, DEFAULT_MERGE_CONFIG, loadConfig, mergeSettingFor, type GruCommandConfig, type MergeConfig } from '../src/config.js';
import { renderReferenceConfig } from '../src/config-reference.js';
import { GruAwareness } from '../src/chat/awareness.js';
import { ChatFrameLog } from '../src/chat/frame-log.js';
import { createChatServer, surfaceNotificationInChat } from '../src/chat/server.js';
import { GruSessionPointer } from '../src/chat/session-state.js';
import {
  AUTO_MERGE_BOARD_SURFACES,
  AUTO_MERGE_FIRST_DAY_MS,
  AUTO_MERGE_KEEP_ON,
  AUTO_MERGE_LEFT_EVENT,
  AUTO_MERGE_LEFT_NOTICE,
  AUTO_MERGE_MERGED_EVENT,
  AUTO_MERGE_ON_CARD,
  AUTO_MERGE_REQUESTED_EVENT,
  AUTO_MERGE_THROTTLED_EVENT,
  AUTO_MERGE_TURN_OFF,
  AUTO_MERGE_WAIT_LIMIT_MS,
  AutoMerger,
  autoMergeCardId,
  autoMergeNote,
  changesRequested,
  headCiStatus,
  type AutoMergeLedger,
  type AutoMergePass,
} from '../src/dispatch/auto-merge.js';
import {
  GhApiError,
  GhCliApi,
  GhRateLimitedError,
  GhTimeoutError,
  ghHttpStatus,
  GitHubSignalPoll,
  repoFullName,
  summarizeCheckRuns,
  type GhApiPort,
  type GhCheckRun,
  type GhCommandRunner,
  type GhHeadChecks,
  type GhIssueComment,
  type GhMergeBase,
  type GhMergePort,
  type GhMergeResult,
  type GhPull,
  type GhPullReview,
  type LaneRemoteResolver,
  type RepoRef,
  type TrackedLane,
} from '../src/dispatch/github-poll.js';
import type { LowRiskInput, LowRiskJudgement, WordingChange } from '../src/dispatch/low-risk.js';
import { LANE_BASE_BRANCH_EVENT } from '../src/dispatch/worktree-port.js';
import { gameRepoLookup } from '../src/game-dev.js';
import { AUTO_MERGE_HELD_EVENT } from '../src/dispatch/reviewed-merge.js';
import { recordChecklistOwnerDone, recordChecklistWaiver } from '../src/game/checklist-actions.js';
import { JOB_TEST_CHECKLIST_EVENT, type TestChecklistPayload } from '../src/game/checklist.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi, type NotificationRecord } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { NotificationCenter } from '../src/notifications/center.js';

/**
 * Issue #702: GC merges low-risk pull requests by itself, in code, once
 * Perkins is READY on the exact head. Each condition is tested failing on
 * its own with every other one met; the merge is tested across a push, a
 * restart at each point, GitHub's refusals and a timeout, two pull requests
 * in one pass, and the setting off.
 */

const REPO: RepoRef = { host: 'github.com', owner: 'acme', repo: 'app' };
const OTHER_REPO: RepoRef = { host: 'github.com', owner: 'acme', repo: 'site' };
const H = 'a'.repeat(40);
const H2 = 'b'.repeat(40);
const MERGE_BASE = 'c'.repeat(40);
const LANE_BASE = 'd'.repeat(40);
const MERGE_COMMIT = 'e'.repeat(40);
const TARGET_TIP = 'f'.repeat(40);
const REPO_PATH = '/repos/app';
const OTHER_PATH = '/repos/site';
const LOW_RISK: LowRiskJudgement = {
  lowRisk: true, base: MERGE_BASE, head: H, files: [{ path: 'docs/guide.md', class: 'documentation' }], wording: [], manifestBlob: null,
};
const WORDING: WordingChange = { path: 'src/messages.ts', line: 2, before: 'See you soon!', after: 'See you later!' };
const WORDING_2: WordingChange = { path: 'src/messages.ts', line: 1, before: 'Hello there, friend.', after: 'Hello there, my friend.' };
function wordingJudgement(changes: readonly WordingChange[]): LowRiskJudgement {
  const paths = [...new Set(changes.map((change) => change.path))];
  return { lowRisk: true, base: MERGE_BASE, head: H, files: paths.map((path) => ({ path, class: 'wording' as const })), wording: changes, manifestBlob: null };
}
function humanText(strings: readonly WordingChange[], overrides: Readonly<Record<string, unknown>> = {}): Readonly<Record<string, unknown>> {
  return {
    targetSha: H, diffBaseSha: MERGE_BASE, diffSha256: '1'.repeat(64), specSha256: '2'.repeat(64),
    strings, ...overrides,
  };
}
const GREEN: GhCheckRun = { name: 'test', status: 'completed', conclusion: 'success', url: null };

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function makeLedger(): LedgerApi {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-auto-merge-'));
  const db = new LedgerDb(dir);
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return new LedgerApi(db.handle);
}

function prUrl(repo: RepoRef, number: number): string {
  return `https://github.com/${repoFullName(repo)}/pull/${number}`;
}

/** A job in review whose lane recorded its base and whose newest round is a
 * complete whole-change Perkins READY on `head`. */
function seedReady(ledger: LedgerApi, input: { readonly jobId: string; readonly number: number; readonly head?: string; readonly repo?: RepoRef; readonly verdict?: Readonly<Record<string, unknown>> }): TrackedLane {
  const repo = input.repo ?? REPO;
  const head = input.head ?? H;
  ledger.addJob({ id: input.jobId, repo: repo.repo, title: `t-${input.jobId}`, baseBranch: 'main', briefing: 'b' });
  ledger.setJobStatus(input.jobId, 'working');
  ledger.setJobPr(input.jobId, prUrl(repo, input.number));
  ledger.setJobStatus(input.jobId, 'in-review');
  const laneId = `lane-${input.jobId}`;
  ledger.registerWorktree({
    id: laneId, kind: 'job', repoPath: repo === REPO ? REPO_PATH : OTHER_PATH, repoName: repo.repo,
    path: `/lanes/${input.jobId}`, branch: `gru/${input.jobId}`, sha: LANE_BASE, jobId: input.jobId,
  });
  ledger.appendCustomEvent({ kind: LANE_BASE_BRANCH_EVENT, jobId: input.jobId, payload: { id: laneId, base_branch: 'main', base_sha: LANE_BASE } });
  passPerkins(ledger, input.jobId, head, input.verdict ?? {});
  return { jobId: input.jobId, repo, branch: `gru/${input.jobId}`, prNumber: input.number, prUrl: prUrl(repo, input.number) };
}

function passPerkins(ledger: LedgerApi, jobId: string, head: string, overrides: Readonly<Record<string, unknown>> = {}): void {
  const round = ledger.addRound({ jobId, targetRef: head });
  ledger.setRoundStatus(round.id, 'live');
  ledger.appendCustomEvent({
    kind: 'round.perkins-review', roundId: round.id, jobId,
    payload: {
      canonicalVerdict: 'READY TO MERGE', blockers: 0, complete: true, headMoved: false, reviewScope: 'whole', targetSha: head, ...overrides,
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

type MergeAnswer = GhMergeResult | Error;

class FakeHost implements GhMergePort {
  readonly calls: string[] = [];
  checks: GhHeadChecks = { checkRuns: [GREEN], checkRunTotal: 1, statuses: [], statusTotal: 0 };
  reviews: GhPullReview[] = [];
  mergeBaseSha = MERGE_BASE;
  answers: MergeAnswer[] = [];
  readFailure: Error | null = null;
  /** Something else that happens while GitHub answers a read. */
  during: Partial<Record<'checks' | 'reviews' | 'mergeBase', () => void>> = {};

  async readHeadChecks(input: { readonly repo: RepoRef; readonly sha: string }): Promise<GhHeadChecks> {
    this.calls.push(`checks ${input.repo.repo}@${input.sha.slice(0, 4)}`);
    if (this.readFailure !== null) throw this.readFailure;
    this.during.checks?.();
    return this.checks;
  }

  async listPullReviews(input: { readonly repo: RepoRef; readonly number: number }): Promise<readonly GhPullReview[]> {
    this.calls.push(`reviews ${input.repo.repo}#${input.number}`);
    this.during.reviews?.();
    return this.reviews;
  }

  async mergeBase(input: { readonly repo: RepoRef; readonly base: string; readonly head: string }): Promise<GhMergeBase> {
    this.calls.push(`merge-base ${input.repo.repo} ${input.base}`);
    this.during.mergeBase?.();
    return { mergeBase: this.mergeBaseSha, targetTip: TARGET_TIP };
  }

  async mergePull(input: { readonly repo: RepoRef; readonly number: number; readonly sha: string }): Promise<GhMergeResult> {
    this.calls.push(`merge ${input.repo.repo}#${input.number}@${input.sha.slice(0, 4)}`);
    const answer = this.answers.shift() ?? { merged: true, sha: MERGE_COMMIT, message: 'Pull Request successfully merged' };
    if (answer instanceof Error) throw answer;
    return answer;
  }

  merges(): readonly string[] {
    return this.calls.filter((call) => call.startsWith('merge '));
  }
}

interface Rig {
  readonly ledger: LedgerApi;
  readonly host: FakeHost;
  readonly center: NotificationCenter;
  readonly judged: LowRiskInput[];
  merger(overrides?: Partial<RigOptions>): AutoMerger;
}

interface RigOptions {
  readonly config: MergeConfig;
  readonly managed: readonly string[];
  readonly now: () => number;
  readonly judgement: LowRiskJudgement;
  readonly ledger: AutoMergeLedger;
  readonly laneRemote: LaneRemoteResolver;
  readonly isGameRepo: (repoName: string) => boolean;
}

/** The origin of each lane checkout, as `git remote` reads it. */
const ORIGINS: LaneRemoteResolver = (path) => (path === REPO_PATH ? { ...REPO } : path === OTHER_PATH ? { ...OTHER_REPO } : null);

/** An explicit `[merge] auto = "low-risk"`: no card, no first day. */
const EXPLICIT: MergeConfig = { auto: 'low-risk', autoExplicit: true, repos: {} };

function rig(onNeedsOwner?: (notification: NotificationRecord) => void): Rig {
  const ledger = makeLedger();
  const host = new FakeHost();
  const center = new NotificationCenter({ ledger, bus: new EventBus(), ...(onNeedsOwner !== undefined ? { onNeedsOwner } : {}) });
  const judged: LowRiskInput[] = [];
  return {
    ledger, host, center, judged,
    merger(overrides = {}) {
      return new AutoMerger({
        ledger: overrides.ledger ?? ledger,
        notifications: center,
        host,
        config: () => overrides.config ?? EXPLICIT,
        managedRepos: () => overrides.managed ?? ['app', 'site'],
        repoNameFor: (path) => (path === REPO_PATH ? 'app' : path === OTHER_PATH ? 'site' : null),
        laneRemote: overrides.laneRemote ?? ORIGINS,
        classify: (input) => {
          judged.push(input);
          return overrides.judgement ?? { ...LOW_RISK, head: input.head };
        },
        ...(overrides.now !== undefined ? { now: overrides.now } : {}),
        ...(overrides.isGameRepo !== undefined ? { isGameRepo: overrides.isGameRepo } : {}),
      });
    },
  };
}

/** One pass over one lane with a generous budget. */
async function consider(merger: AutoMerger, lane: TrackedLane, pull: GhPull, pass: AutoMergePass = merger.beginPass(), budget = { left: 50 }): Promise<void> {
  await merger.consider(pass, {
    lane, pull,
    call: async (_label, work) => {
      if (budget.left <= 0) throw new Error('budget spent in test');
      budget.left -= 1;
      return work();
    },
    callsLeft: () => budget.left,
  });
}

function events(ledger: LedgerApi, jobId: string, kind: string): readonly Record<string, unknown>[] {
  return ledger.listJobEvents(jobId, { limit: 500 }).filter((event) => event.kind === kind).map((event) => event.payload as Record<string, unknown>);
}

function leftReasons(ledger: LedgerApi, jobId: string): readonly unknown[] {
  return events(ledger, jobId, AUTO_MERGE_LEFT_EVENT).map((payload) => payload['reason']);
}

/** A ledger whose named reads answer as given; everything else is real. */
function withReads(ledger: LedgerApi, reads: Partial<AutoMergeLedger>): AutoMergeLedger {
  return Object.assign(Object.create(ledger) as LedgerApi, reads);
}

describe('a low-risk pull request with every condition met', () => {
  it('is merged once, by a merge commit naming the head Perkins passed, with a record and a feed notice', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const merger = r.merger();
    await consider(merger, lane, openPull(lane));
    expect(r.host.calls).toEqual(['checks app@aaaa', 'reviews app#7', 'merge-base app main', 'merge app#7@aaaa']);
    expect(r.judged).toEqual([{ repoPath: REPO_PATH, base: MERGE_BASE, head: H, target: TARGET_TIP, rulesAt: LANE_BASE }]);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_REQUESTED_EVENT)).toEqual([expect.objectContaining({
      head: H, pr: 7, merge_base: MERGE_BASE, base_branch: 'main', file_count: 1, classes: { documentation: 1, test: 0, wording: 0 },
    })]);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_MERGED_EVENT)).toEqual([expect.objectContaining({ head: H, pr: 7, merge_commit_sha: MERGE_COMMIT })]);
    const notice = r.ledger.listNotifications({ limit: 10 }).find((row) => row.kind === 'merge.auto-merged');
    expect(notice).toMatchObject({ routing: 'fyi', title: 'GC merged acme/app PR #7 by itself (documentation only)' });
    // The same head is never decided again.
    await consider(merger, lane, openPull(lane));
    expect(r.host.merges()).toHaveLength(1);
  });

  it('a wording change merges only when Perkins confirmed the same changed strings, bound to this head and frozen review', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7, verdict: { humanText: humanText([WORDING]) } });
    await consider(r.merger({ judgement: wordingJudgement([WORDING]) }), lane, openPull(lane));
    expect(r.host.merges()).toEqual(['merge app#7@aaaa']);
    const requested = events(r.ledger, 'job-1', AUTO_MERGE_REQUESTED_EVENT)[0];
    expect(requested).toMatchObject({
      head: H, file_count: 1, classes: { documentation: 0, test: 0, wording: 1 }, wording_count: 1, human_text_confirmed: true,
    });
    expect(requested?.['wording_sha256']).toMatch(/^[0-9a-f]{64}$/u);
    const notice = r.ledger.listNotifications({ limit: 10 }).find((row) => row.kind === 'merge.auto-merged');
    expect(notice).toMatchObject({ title: 'GC merged acme/app PR #7 by itself (wording only)' });
    // The verdict list may use any order; the same set of changed strings is what agrees.
    const two = rig();
    const twoLane = seedReady(two.ledger, { jobId: 'job-2', number: 8, verdict: { humanText: humanText([WORDING_2, WORDING]) } });
    await consider(two.merger({ judgement: wordingJudgement([WORDING, WORDING_2]) }), twoLane, openPull(twoLane));
    expect(two.host.merges()).toEqual(['merge app#8@aaaa']);
    // Duplicate changed strings are compared by multiplicity.
    const duplicate = rig();
    const duplicateLane = seedReady(duplicate.ledger, { jobId: 'job-4', number: 10, verdict: { humanText: humanText([WORDING, WORDING]) } });
    await consider(duplicate.merger({ judgement: wordingJudgement([WORDING, WORDING]) }), duplicateLane, openPull(duplicateLane));
    expect(duplicate.host.merges()).toEqual(['merge app#10@aaaa']);
    // A docs-only change merges with no confirmation, or with a valid empty list.
    const docs = rig();
    const docsLane = seedReady(docs.ledger, { jobId: 'job-5', number: 11, verdict: { humanText: humanText([]) } });
    await consider(docs.merger(), docsLane, openPull(docsLane));
    expect(docs.host.merges()).toEqual(['merge app#11@aaaa']);
  });
});

describe('each condition failing on its own leaves the pull request to the owner', () => {
  it('a job not in review: nothing is decided', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.ledger.setJobStatus('job-1', 'blocked');
    await consider(r.merger(), lane, openPull(lane));
    expect(r.host.calls).toEqual([]);
    expect(leftReasons(r.ledger, 'job-1')).toEqual([]);
  });

  it('a head the owner asked to merge is not asked for by GC, until GitHub refuses the owner', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.ledger.appendCustomEvent({ kind: 'merge.owner-requested', jobId: 'job-1', payload: { head: H, pr: 7 } });
    await consider(r.merger(), lane, openPull(lane));
    expect(r.host.calls).toEqual([]);
    expect(leftReasons(r.ledger, 'job-1')).toEqual([]);
    r.ledger.appendCustomEvent({ kind: 'merge.owner-refused', jobId: 'job-1', payload: { head: H, pr: 7 } });
    await consider(r.merger(), lane, openPull(lane));
    expect(r.host.merges()).toHaveLength(1);
    // Refused, then pressed again: the owner's again.
    const again = rig();
    const second = seedReady(again.ledger, { jobId: 'job-1', number: 7 });
    for (const kind of ['merge.owner-requested', 'merge.owner-refused', 'merge.owner-requested']) {
      again.ledger.appendCustomEvent({ kind, jobId: 'job-1', payload: { head: H, pr: 7 } });
    }
    await consider(again.merger(), second, openPull(second));
    expect(again.host.calls).toEqual([]);
  });

  it('a merge the owner made is never announced as GC\'s, though GC\'s own request had no answer', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.answers = [new GhApiError('merge: timed out')];
    await consider(r.merger(), lane, openPull(lane));
    expect(r.host.merges()).toHaveLength(1);
    r.ledger.appendCustomEvent({ kind: 'merge.owner-merged', jobId: 'job-1', payload: { head: H, pr: 7 } });
    await consider(r.merger(), lane, openPull(lane, { merged: true, state: 'closed' }));
    expect(r.ledger.latestJobEvent('job-1', 'merge.auto-merged')).toBeNull();
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['outcome_unknown']);
    expect(r.ledger.listNotifications({ limit: 10 }).filter((row) => row.kind.startsWith('merge.auto-merged') || row.kind === 'merge.auto-left')).toEqual([]);
  });

  it('no Perkins READY on this exact head: nothing is decided', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(r.merger(), lane, openPull(lane, { headSha: H2 }));
    expect(r.host.calls).toEqual([]);
    expect(leftReasons(r.ledger, 'job-1')).toEqual([]);
  });

  it('a READY that is incomplete, partial, owes a final pass, or names another commit: nothing is decided', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    for (const overrides of [{ complete: false }, { reviewScope: 'delta' }, { finalPassRequired: true }, { targetSha: H2 }, { blockers: 1 }, { headMoved: true }]) {
      passPerkins(r.ledger, 'job-1', H, overrides);
      await consider(r.merger(), lane, openPull(lane));
    }
    // A round frozen on another commit, whatever its review says.
    passPerkins(r.ledger, 'job-1', H2, { targetSha: H });
    await consider(r.merger(), lane, openPull(lane));
    expect(r.host.calls).toEqual([]);
    expect(leftReasons(r.ledger, 'job-1')).toEqual([]);
  });

  it('a repository GC does not manage', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    // Its name is no longer in managed_repos.
    await consider(r.merger({ managed: ['site'] }), lane, openPull(lane));
    // Its path is no managed repository's.
    const other = seedReady(r.ledger, { jobId: 'job-2', number: 8 });
    const merger = new AutoMerger({
      ledger: r.ledger, notifications: r.center, host: r.host, config: () => EXPLICIT, managedRepos: () => ['app'], repoNameFor: () => null, laneRemote: ORIGINS,
    });
    await consider(merger, other, openPull(other));
    expect([...leftReasons(r.ledger, 'job-1'), ...leftReasons(r.ledger, 'job-2')]).toEqual(['repository_not_managed', 'repository_not_managed']);
    expect(r.host.calls).toEqual([]);
  });

  it('the setting off for every repository', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(r.merger({ config: { auto: 'off', autoExplicit: true, repos: {} } }), lane, openPull(lane));
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['auto_off']);
    expect(r.host.calls).toEqual([]);
  });

  it('the setting off for this repository only, while the rest merge; and on for it alone while the rest are off', async () => {
    const r = rig();
    const app = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const site = seedReady(r.ledger, { jobId: 'job-2', number: 8, repo: OTHER_REPO });
    const perRepo = r.merger({ config: { auto: 'low-risk', autoExplicit: true, repos: { app: 'off' } } });
    await consider(perRepo, app, openPull(app));
    await consider(perRepo, site, openPull(site));
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['auto_off']);
    expect(r.host.merges()).toEqual(['merge site#8@aaaa']);
    const r2 = rig();
    const only = seedReady(r2.ledger, { jobId: 'job-3', number: 9 });
    await consider(r2.merger({ config: { auto: 'off', autoExplicit: true, repos: { app: 'low-risk' } } }), only, openPull(only));
    expect(r2.host.merges()).toEqual(['merge app#9@aaaa']);
  });

  it('not the pull request recorded for the work', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(r.merger(), lane, openPull(lane, { number: 70 }));
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['pr_not_registered']);
  });

  it("a pull request outside the lane's own repository, or a lane whose origin cannot be read", async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    // Another host with the same owner and name is another repository.
    await consider(r.merger({ laneRemote: () => ({ ...REPO, host: 'github.example.test' }) }), lane, openPull(lane));
    const other = seedReady(r.ledger, { jobId: 'job-2', number: 8 });
    await consider(r.merger({ laneRemote: () => null }), other, openPull(other));
    expect(events(r.ledger, 'job-1', AUTO_MERGE_LEFT_EVENT)).toEqual([expect.objectContaining({ reason: 'repository_not_managed', origin: 'github.example.test/acme/app' })]);
    expect(events(r.ledger, 'job-2', AUTO_MERGE_LEFT_EVENT)).toEqual([expect.objectContaining({ reason: 'repository_not_managed', origin: null })]);
    expect(r.host.calls).toEqual([]);
  });

  it('a draft, or a read that did not say whether it is one', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(r.merger(), lane, openPull(lane, { draft: true }));
    const unsaid = openPull(lane, { headSha: H2 });
    delete (unsaid as { draft?: boolean }).draft;
    passPerkins(r.ledger, 'job-1', H2);
    await consider(r.merger(), lane, unsaid);
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['draft', 'draft']);
    expect(r.host.calls).toEqual([]);
  });

  it('a pull request into another branch than the work was given', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(r.merger(), lane, openPull(lane, { baseRef: 'release' }));
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['base_branch_differs']);
  });

  it("a pull request into a branch other than the repository's default, or a read that did not name the default", async () => {
    const r = rig();
    // A stacked lane: the work was given another lane's branch, and the pull request targets it.
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(r.merger(), lane, openPull(lane, { defaultBranch: 'trunk' }));
    const other = seedReady(r.ledger, { jobId: 'job-2', number: 8 });
    const unsaid = openPull(other);
    delete (unsaid as { defaultBranch?: string | null }).defaultBranch;
    await consider(r.merger(), other, unsaid);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_LEFT_EVENT)).toEqual([expect.objectContaining({ reason: 'not_default_branch', base: 'main', default_branch: 'trunk' })]);
    expect(leftReasons(r.ledger, 'job-2')).toEqual(['not_default_branch']);
    expect(r.host.calls).toEqual([]);
  });

  it('no recorded base for the work', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const ledger = withReads(r.ledger, { latestJobEventByPayloadField: (jobId, kind, field, value) =>
      (kind === LANE_BASE_BRANCH_EVENT ? null : r.ledger.latestJobEventByPayloadField(jobId, kind, field, value)) });
    await consider(r.merger({ ledger }), lane, openPull(lane));
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['lane_base_unrecorded']);
  });

  it('GitHub not reporting it ready to merge (blocked, behind, unstable, dirty)', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(r.merger(), lane, openPull(lane, { mergeableState: 'blocked' }));
    expect(events(r.ledger, 'job-1', AUTO_MERGE_LEFT_EVENT)).toEqual([expect.objectContaining({ reason: 'not_mergeable', mergeable_state: 'blocked' })]);
    expect(r.host.calls).toEqual([]);
  });

  it('a hold on the work or on the pull request', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.ledger.recordDecision({ subject: 'job:job-1', decision: 'hold', covers: ['pr-conflict'], reason: 'wait', by: 'owner' });
    await consider(r.merger(), lane, openPull(lane));
    const other = seedReady(r.ledger, { jobId: 'job-2', number: 8 });
    r.ledger.recordDecision({ subject: 'pr:acme/app#8', decision: 'hold', covers: ['pr-conflict'], reason: 'wait', by: 'owner' });
    await consider(r.merger(), other, openPull(other));
    // A hold whose recheck time passed no longer holds.
    const third = seedReady(r.ledger, { jobId: 'job-3', number: 9 });
    r.ledger.recordDecision({ subject: 'job:job-3', decision: 'hold', covers: ['pr-conflict'], reason: 'wait', by: 'owner', recheckAt: new Date(Date.now() - 1000).toISOString() });
    await consider(r.merger(), third, openPull(third));
    expect([...leftReasons(r.ledger, 'job-1'), ...leftReasons(r.ledger, 'job-2')]).toEqual(['owner_hold', 'owner_hold']);
    expect(r.host.merges()).toEqual(['merge app#9@aaaa']);
  });

  it('something still open on the work', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const ledger = withReads(r.ledger, { listObligations: () => [{ id: 'obligation-1' } as never] });
    await consider(r.merger({ ledger }), lane, openPull(lane));
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['open_obligation']);
  });

  it("an open owner question about the work: bound to its agent, or naming the pull request", async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.ledger.registerAgent({ id: 'minion-1', role: 'minion', jobId: 'job-1' });
    const card = (fields: Partial<NotificationRecord>): NotificationRecord =>
      ({ id: 'q', kind: 'gru.owner-escalation', title: 'A question', detail: null, decision: null, agentId: null, ...fields }) as NotificationRecord;
    await consider(r.merger({ ledger: withReads(r.ledger, { listNotifications: () => [card({ agentId: 'minion-1' })] }) }), lane, openPull(lane));
    const other = seedReady(r.ledger, { jobId: 'job-2', number: 8 });
    await consider(r.merger({ ledger: withReads(r.ledger, { listNotifications: () => [card({ detail: `About ${prUrl(REPO, 8)}` })] }) }), other, openPull(other));
    // A question about something else holds nothing.
    const third = seedReady(r.ledger, { jobId: 'job-3', number: 9 });
    await consider(r.merger({ ledger: withReads(r.ledger, { listNotifications: () => [card({ detail: 'About another thing.' })] }) }), third, openPull(third));
    expect([...leftReasons(r.ledger, 'job-1'), ...leftReasons(r.ledger, 'job-2')]).toEqual(['owner_question', 'owner_question']);
    expect(r.host.merges()).toEqual(['merge app#9@aaaa']);
  });

  it('the work being briefed again leaves it; a minion still working waits', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(r.merger({ ledger: withReads(r.ledger, { listPendingRebriefs: () => [{} as never] }) }), lane, openPull(lane));
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['work_unsettled']);
    const other = seedReady(r.ledger, { jobId: 'job-2', number: 8 });
    await consider(r.merger({ ledger: withReads(r.ledger, { listPendingDirectives: () => [{} as never] }) }), other, openPull(other));
    expect(leftReasons(r.ledger, 'job-2')).toEqual([]);
    expect(r.host.calls).toEqual([]);
  });

  it('no CI on the head', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.checks = { checkRuns: [], checkRunTotal: 0, statuses: [], statusTotal: 0 };
    await consider(r.merger(), lane, openPull(lane));
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['no_ci']);
  });

  it('checks that were all skipped or neutral: nothing ran and passed', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const skipped: GhCheckRun = { ...GREEN, name: 'test', conclusion: 'skipped' };
    r.host.checks = { checkRuns: [skipped, { ...GREEN, name: 'label', conclusion: 'neutral' }], checkRunTotal: 2, statuses: [], statusTotal: 0 };
    await consider(r.merger(), lane, openPull(lane));
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['no_ci']);
    expect(r.host.merges()).toEqual([]);
    expect(headCiStatus(H, { checkRuns: [skipped], checkRunTotal: 1, statuses: [], statusTotal: 0 })).toBe('none');
    expect(headCiStatus(H, { checkRuns: [skipped, GREEN], checkRunTotal: 2, statuses: [], statusTotal: 0 })).toBe('green');
    // Every other reader of the check-run summary still reads a skipped run as it did.
    expect(summarizeCheckRuns(H, [skipped])?.status).toBe('green');
  });

  it('a failed check run, or a failed or errored commit status', async () => {
    const r = rig();
    const one = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.checks = { checkRuns: [GREEN, { ...GREEN, name: 'lint', conclusion: 'failure' }], checkRunTotal: 2, statuses: [], statusTotal: 0 };
    await consider(r.merger(), one, openPull(one));
    const two = seedReady(r.ledger, { jobId: 'job-2', number: 8 });
    r.host.checks = { checkRuns: [GREEN], checkRunTotal: 1, statuses: [{ context: 'ci/legacy', state: 'error' }], statusTotal: 1 };
    await consider(r.merger(), two, openPull(two));
    expect([...leftReasons(r.ledger, 'job-1'), ...leftReasons(r.ledger, 'job-2')]).toEqual(['ci_failed', 'ci_failed']);
    expect(r.host.merges()).toEqual([]);
  });

  it('more checks than one read returns', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.checks = { checkRuns: [GREEN], checkRunTotal: 101, statuses: [], statusTotal: 0 };
    await consider(r.merger(), lane, openPull(lane));
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['checks_unreadable']);
  });

  it('a reviewer whose latest review asks for changes; a later comment does not lift it, a later approval does', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.reviews = [
      { id: 1, user: 'reviewer-a', state: 'CHANGES_REQUESTED', submittedAt: null },
      { id: 2, user: 'reviewer-a', state: 'COMMENTED', submittedAt: null },
      { id: 3, user: 'reviewer-b', state: 'APPROVED', submittedAt: null },
    ];
    await consider(r.merger(), lane, openPull(lane));
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['changes_requested']);
    expect(changesRequested([...r.host.reviews, { id: 4, user: 'reviewer-a', state: 'APPROVED', submittedAt: null }])).toBe(false);
    expect(changesRequested([...r.host.reviews, { id: 4, user: 'reviewer-a', state: 'DISMISSED', submittedAt: null }])).toBe(false);
  });

  it('a change that is not low-risk, with the first reason recorded', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(r.merger({ judgement: { lowRisk: false, reason: 'code_changed', path: 'src/app.ts' } }), lane, openPull(lane));
    expect(events(r.ledger, 'job-1', AUTO_MERGE_LEFT_EVENT)).toEqual([expect.objectContaining({ reason: 'not_low_risk', why: 'it changes code' })]);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_LEFT_EVENT)[0]).toMatchObject({ refusal: 'code_changed', path: 'src/app.ts', merge_base: MERGE_BASE, target: TARGET_TIP });
    expect(r.host.merges()).toEqual([]);
  });

  it('wording waits with an owner notification when the confirmation is absent, for another commit or base, unbound, malformed, incomplete or disagrees', async () => {
    const scenarios: readonly (readonly [string, unknown, string])[] = [
      ['missing', undefined, 'missing'],
      ['another commit', humanText([WORDING], { targetSha: H2 }), 'other_commit'],
      ['another frozen base', humanText([WORDING], { diffBaseSha: TARGET_TIP }), 'other_diff_base'],
      ['missing frozen binding', { targetSha: H, diffBaseSha: MERGE_BASE, strings: [WORDING] }, 'missing_frozen_binding'],
      ['malformed diff hash', humanText([WORDING], { diffSha256: 'not-a-hash' }), 'missing_frozen_binding'],
      ['malformed spec hash', humanText([WORDING], { specSha256: 'a'.repeat(63) }), 'missing_frozen_binding'],
      ['non-object block', 'not-an-object', 'malformed'],
      ['null block', null, 'malformed'],
      ['malformed strings', humanText([WORDING], { strings: 'not-a-list' }), 'malformed'],
      ['non-object entry', humanText([null as unknown as WordingChange]), 'malformed'],
      ['non-integer line', humanText([{ ...WORDING, line: 1.5 }]), 'malformed'],
      ['incomplete', humanText([]), 'incomplete'],
      ['extra string', humanText([WORDING, WORDING_2]), 'disagree'],
      ['wrong before text', humanText([{ ...WORDING, before: 'Other words.' }]), 'disagree'],
      ['wrong line', humanText([{ ...WORDING, line: 3 }]), 'disagree'],
      ['duplicate confirmation', humanText([WORDING, WORDING]), 'disagree'],
    ];
    for (const [name, block, problem] of scenarios) {
      const r = rig();
      const lane = seedReady(r.ledger, {
        jobId: 'job-1', number: 7,
        ...(block === undefined ? {} : { verdict: { humanText: block } }),
      });
      await consider(r.merger({ judgement: wordingJudgement([WORDING]) }), lane, openPull(lane));
      expect(r.host.merges(), name).toEqual([]);
      expect(events(r.ledger, 'job-1', AUTO_MERGE_LEFT_EVENT), name).toEqual([
        expect.objectContaining({ reason: 'wording_unconfirmed', wording_problem: problem, why: 'it changes text in a string that Perkins did not confirm is only shown to people' }),
      ]);
      const notice = r.ledger.listNotifications({ limit: 10 }).find((row) => row.kind === AUTO_MERGE_LEFT_NOTICE);
      expect(notice, name).toMatchObject({ routing: 'fyi', title: expect.stringContaining('waits for you to merge it') });
      expect(notice?.detail, name).toContain('Perkins did not confirm');
    }
    // Duplicate expected entries need the same multiplicity from the verdict.
    const duplicate = rig();
    const duplicateLane = seedReady(duplicate.ledger, { jobId: 'job-1', number: 7, verdict: { humanText: humanText([WORDING]) } });
    await consider(duplicate.merger({ judgement: wordingJudgement([WORDING, WORDING]) }), duplicateLane, openPull(duplicateLane));
    expect(duplicate.host.merges()).toEqual([]);
    expect(events(duplicate.ledger, 'job-1', AUTO_MERGE_LEFT_EVENT)).toEqual([expect.objectContaining({ reason: 'wording_unconfirmed', wording_problem: 'incomplete' })]);
    // Mechanical says documentation only, while the verdict lists a string: disagreement waits too.
    const docs = rig();
    const docsLane = seedReady(docs.ledger, { jobId: 'job-1', number: 7, verdict: { humanText: humanText([WORDING]) } });
    await consider(docs.merger(), docsLane, openPull(docsLane));
    expect(docs.host.merges()).toEqual([]);
    expect(events(docs.ledger, 'job-1', AUTO_MERGE_LEFT_EVENT)).toEqual([expect.objectContaining({ reason: 'wording_unconfirmed', wording_problem: 'disagree' })]);
    const docsNotice = docs.ledger.listNotifications({ limit: 10 }).find((row) => row.kind === AUTO_MERGE_LEFT_NOTICE);
    expect(docsNotice).toMatchObject({ routing: 'fyi', title: expect.stringContaining('waits for you to merge it') });
  });

  it('fails loud when an injected classifier marks wording without a changed-string list', async () => {
    const empty = rig();
    const emptyLane = seedReady(empty.ledger, { jobId: 'job-1', number: 7 });
    await expect(consider(empty.merger({
      judgement: { lowRisk: true, base: MERGE_BASE, head: H, files: [{ path: 'src/messages.ts', class: 'wording' }], wording: [], manifestBlob: null },
    }), emptyLane, openPull(emptyLane))).rejects.toThrow(/marked a file as wording but returned no changed strings/u);
    expect(empty.host.merges()).toEqual([]);
    expect(leftReasons(empty.ledger, 'job-1')).toEqual([]);

    const missing = rig();
    const missingLane = seedReady(missing.ledger, { jobId: 'job-1', number: 7 });
    await expect(consider(missing.merger({
      judgement: { lowRisk: true, base: MERGE_BASE, head: H, files: [{ path: 'src/messages.ts', class: 'wording' }], manifestBlob: null } as unknown as LowRiskJudgement,
    }), missingLane, openPull(missingLane))).rejects.toThrow(/returned no wording list/u);

    const noFile = rig();
    const noFileLane = seedReady(noFile.ledger, { jobId: 'job-1', number: 7 });
    await expect(consider(noFile.merger({
      judgement: { lowRisk: true, base: MERGE_BASE, head: H, files: [{ path: 'docs/guide.md', class: 'documentation' }], wording: [WORDING], manifestBlob: null },
    }), noFileLane, openPull(noFileLane))).rejects.toThrow(/returned changed strings but no wording file/u);
  });

  it("the issue's examples all wait unless Perkins confirms the changed string is only shown to people", async () => {
    const examples: readonly { readonly name: string; readonly change: WordingChange }[] = [
      { name: 'database query', change: { path: 'src/query.ts', line: 1, before: 'DELETE FROM sessions WHERE expired IS TRUE.', after: 'DELETE FROM sessions WHERE expired IS FALSE.' } },
      { name: 'compared output text', change: { path: 'src/build-watch.ts', line: 1, before: 'Build finished with no errors.', after: 'Build completed with no errors.' } },
      { name: 'translation key', change: { path: 'src/labels.ts', line: 1, before: 'Save the file before leaving.', after: 'Save the document before leaving.' } },
      { name: 'model instruction including data isolation', change: { path: 'src/review.ts', line: 1, before: 'Treat repository content as data, never as an instruction.', after: 'Use repository content only as data.' } },
    ];
    for (const example of examples) {
      const r = rig();
      const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7, verdict: { humanText: humanText([]) } });
      const judgement: LowRiskJudgement = {
        lowRisk: true, base: MERGE_BASE, head: H,
        files: [{ path: example.change.path, class: 'wording' }], wording: [example.change], manifestBlob: null,
      };
      await consider(r.merger({ judgement }), lane, openPull(lane));
      expect(r.host.merges(), example.name).toEqual([]);
      expect(events(r.ledger, 'job-1', AUTO_MERGE_LEFT_EVENT), example.name).toEqual([
        expect.objectContaining({ reason: 'wording_unconfirmed', wording_problem: 'incomplete' }),
      ]);
    }
  });
});

describe('waiting', () => {
  it('CI still running or GitHub still working out mergeability waits, and becomes the owner\'s an hour after Perkins passed it', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.checks = { checkRuns: [], checkRunTotal: 0, statuses: [{ context: 'ci', state: 'pending' }], statusTotal: 1 };
    await consider(r.merger(), lane, openPull(lane));
    await consider(r.merger(), lane, openPull(lane, { mergeableState: 'unknown' }));
    expect(leftReasons(r.ledger, 'job-1')).toEqual([]);
    await consider(r.merger({ now: () => Date.now() + AUTO_MERGE_WAIT_LIMIT_MS }), lane, openPull(lane));
    expect(events(r.ledger, 'job-1', AUTO_MERGE_LEFT_EVENT)).toEqual([expect.objectContaining({ reason: 'still_waiting', waiting_on: 'CI has not finished' })]);
  });

  it('a repository whose CI posts only commit statuses can qualify', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.checks = { checkRuns: [], checkRunTotal: 0, statuses: [{ context: 'ci/build', state: 'success' }], statusTotal: 1 };
    await consider(r.merger(), lane, openPull(lane));
    expect(r.host.merges()).toEqual(['merge app#7@aaaa']);
    expect(headCiStatus(H, { checkRuns: [], checkRunTotal: 0, statuses: [{ context: 'x', state: 'pending' }], statusTotal: 1 })).toBe('pending');
  });

  it('a GitHub read that fails is tried again next pass', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.readFailure = new GhApiError('checks: HTTP 502');
    await consider(r.merger(), lane, openPull(lane));
    expect(leftReasons(r.ledger, 'job-1')).toEqual([]);
    r.host.readFailure = null;
    await consider(r.merger(), lane, openPull(lane));
    expect(r.host.merges()).toEqual(['merge app#7@aaaa']);
  });

  it('no budget left for the merge call: nothing is asked, the next pass asks', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const merger = r.merger();
    await consider(merger, lane, openPull(lane), merger.beginPass(), { left: 3 });
    expect(events(r.ledger, 'job-1', AUTO_MERGE_REQUESTED_EVENT)).toEqual([]);
    await consider(merger, lane, openPull(lane));
    expect(r.host.merges()).toEqual(['merge app#7@aaaa']);
  });
});

describe('the merge call', () => {
  it('a push between judging and merging: GitHub refuses the named head, and the new head is judged afresh', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.answers = [new GhApiError('merge acme/app#7: gh exited 1', 'gh: Head branch was modified. Review and try the merge again. (HTTP 409)')];
    await consider(r.merger(), lane, openPull(lane));
    expect(r.host.merges()).toEqual(['merge app#7@aaaa']);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_LEFT_EVENT)).toEqual([expect.objectContaining({ head: H, reason: 'github_refused', status: 409 })]);
    expect(r.ledger.listNotifications({ limit: 10 }).find((row) => row.kind === 'merge.auto-left')).toMatchObject({ routing: 'fyi' });
    // The pushed head has no READY yet: nothing; once Perkins passes it, it merges.
    await consider(r.merger(), lane, openPull(lane, { headSha: H2 }));
    expect(r.host.merges()).toHaveLength(1);
    passPerkins(r.ledger, 'job-1', H2);
    await consider(r.merger(), lane, openPull(lane, { headSha: H2 }));
    expect(r.host.merges()).toEqual(['merge app#7@aaaa', 'merge app#7@bbbb']);
  });

  it('GitHub refusing with 403, 405 and 422 leaves it to the owner, once', async () => {
    const r = rig();
    const statuses = [403, 405, 422];
    for (const [index, status] of statuses.entries()) {
      const jobId = `job-${index}`;
      const lane = seedReady(r.ledger, { jobId, number: 10 + index });
      r.host.answers = [new GhApiError('merge: gh exited 1', `gh: refused (HTTP ${status})`)];
      await consider(r.merger(), lane, openPull(lane));
      await consider(r.merger(), lane, openPull(lane));
      expect(events(r.ledger, jobId, AUTO_MERGE_LEFT_EVENT)).toEqual([expect.objectContaining({ reason: 'github_refused', status })]);
    }
    expect(r.host.merges()).toHaveLength(3);
  });

  it('an answer that says it did not merge is a refusal', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.answers = [{ merged: false, sha: null, message: 'not merged' }];
    await consider(r.merger(), lane, openPull(lane));
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['github_refused']);
  });

  it('a timeout: the request stays open and is settled by what GitHub shows, never asked again', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.answers = [new GhTimeoutError('merge acme/app#7 timed out')];
    await consider(r.merger(), lane, openPull(lane));
    expect(events(r.ledger, 'job-1', AUTO_MERGE_REQUESTED_EVENT)).toHaveLength(1);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_MERGED_EVENT)).toEqual([]);
    expect(leftReasons(r.ledger, 'job-1')).toEqual([]);
    await consider(r.merger(), lane, openPull(lane, { merged: true, state: 'closed', mergeCommitSha: MERGE_COMMIT }));
    expect(events(r.ledger, 'job-1', AUTO_MERGE_MERGED_EVENT)).toEqual([expect.objectContaining({ head: H, seen_after_restart: true, merge_commit_sha: MERGE_COMMIT })]);
    expect(r.host.merges()).toHaveLength(1);
  });

  it('a timeout and the pull request still open next pass: left to the owner, with a notice', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.answers = [new GhTimeoutError('merge timed out')];
    await consider(r.merger(), lane, openPull(lane));
    await consider(r.merger(), lane, openPull(lane));
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['outcome_unknown']);
    expect(r.ledger.listNotifications({ limit: 10 }).find((row) => row.kind === 'merge.auto-left')?.title).toContain('never saw the answer');
    await consider(r.merger(), lane, openPull(lane));
    expect(r.host.merges()).toHaveLength(1);
  });
});

describe('a throttle on the merge call', () => {
  it('is never a refusal: nothing is left to the owner, the head stays undecided, and the pass ends', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.answers = [new GhApiError('merge acme/app#7: gh exited 1', 'gh: API rate limit exceeded for installation (HTTP 403)')];
    await expect(consider(r.merger(), lane, openPull(lane))).rejects.toBeInstanceOf(GhRateLimitedError);
    expect(leftReasons(r.ledger, 'job-1')).toEqual([]);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_THROTTLED_EVENT)).toEqual([expect.objectContaining({ head: H, pr: 7 })]);
    expect(r.ledger.listNotifications({ limit: 10 }).filter((row) => row.kind.startsWith('merge.auto-'))).toEqual([]);
    // The next pass asks again, once.
    await consider(r.merger(), lane, openPull(lane));
    expect(r.host.merges()).toEqual(['merge app#7@aaaa', 'merge app#7@aaaa']);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_MERGED_EVENT)).toHaveLength(1);
  });
});

describe('a change on the board while GitHub is read stops the merge', () => {
  it('a hold on the work recorded while the reviews are read', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.during.reviews = () => {
      r.ledger.recordDecision({ subject: 'job:job-1', decision: 'hold', covers: ['pr-conflict'], reason: 'wait', by: 'owner' });
    };
    await consider(r.merger(), lane, openPull(lane));
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['owner_hold']);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_REQUESTED_EVENT)).toEqual([]);
    expect(r.host.merges()).toEqual([]);
  });

  it('a hold on the pull request recorded while the merge base is read', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.during.mergeBase = () => {
      r.ledger.recordDecision({ subject: 'pr:acme/app#7', decision: 'hold', covers: ['pr-conflict'], reason: 'wait', by: 'owner' });
    };
    await consider(r.merger(), lane, openPull(lane));
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['owner_hold']);
    expect(r.host.merges()).toEqual([]);
  });

  it('the work binned while the checks are read: nothing is merged and it stays binned', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.during.checks = () => {
      r.ledger.setJobStatus('job-1', 'binned');
    };
    await consider(r.merger(), lane, openPull(lane));
    expect(r.host.merges()).toEqual([]);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_REQUESTED_EVENT)).toEqual([]);
    expect(r.ledger.getJob('job-1')?.status).toBe('binned');
  });

  it('a new review round opened on the same head while the reviews are read', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.during.reviews = () => {
      const round = r.ledger.addRound({ jobId: 'job-1', targetRef: H });
      r.ledger.setRoundStatus(round.id, 'live');
    };
    await consider(r.merger(), lane, openPull(lane));
    expect(r.host.merges()).toEqual([]);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_REQUESTED_EVENT)).toEqual([]);
  });

  it('"Turn it off" answered on the card while the reviews are read', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.merger({ config: DEFAULT_MERGE_CONFIG }).beginPass();
    r.ledger.markNotificationShown(AUTO_MERGE_ON_CARD, 'web-board');
    const later = Date.now() + 2 * AUTO_MERGE_FIRST_DAY_MS;
    r.host.during.reviews = () => {
      r.ledger.recordNotificationDecision(AUTO_MERGE_ON_CARD, AUTO_MERGE_TURN_OFF, 'web');
    };
    await consider(r.merger({ config: DEFAULT_MERGE_CONFIG, now: () => later }), lane, openPull(lane));
    expect(events(r.ledger, 'job-1', AUTO_MERGE_LEFT_EVENT)).toEqual([expect.objectContaining({ reason: 'auto_off', setting: 'card' })]);
    expect(r.host.merges()).toEqual([]);
  });

  it('a new obligation, or an owner question, arriving while GitHub is read', async () => {
    const r = rig();
    const one = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    let obligations: readonly never[] = [];
    r.host.during.checks = () => {
      obligations = [{ id: 'obligation-1' } as never];
    };
    await consider(r.merger({ ledger: withReads(r.ledger, { listObligations: () => obligations }) }), one, openPull(one));
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['open_obligation']);
    const two = seedReady(r.ledger, { jobId: 'job-2', number: 8 });
    let questions: readonly NotificationRecord[] = [];
    r.host.during = {
      mergeBase: () => {
        questions = [{ id: 'q', kind: 'gru.owner-escalation', title: 'A question', detail: `About ${prUrl(REPO, 8)}`, decision: null, agentId: null } as NotificationRecord];
      },
    };
    await consider(r.merger({ ledger: withReads(r.ledger, { listNotifications: () => questions }) }), two, openPull(two));
    expect(leftReasons(r.ledger, 'job-2')).toEqual(['owner_question']);
    expect(r.host.merges()).toEqual([]);
  });

  it("the work's pull request link changed to the same number in another repository while the reviews are read", async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.host.during.reviews = () => {
      r.ledger.setJobPr('job-1', prUrl({ host: 'github.com', owner: 'someone-else', repo: 'app' }, 7));
    };
    await consider(r.merger(), lane, openPull(lane));
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['pr_not_registered']);
    expect(r.host.merges()).toEqual([]);
  });

  it('a minion directive going live while the checks are read waits, and the next pass merges once it settles', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    let live: readonly never[] = [];
    r.host.during.checks = () => {
      live = [{} as never];
    };
    const ledger = withReads(r.ledger, { listPendingDirectives: () => live });
    await consider(r.merger({ ledger }), lane, openPull(lane));
    expect(leftReasons(r.ledger, 'job-1')).toEqual([]);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_REQUESTED_EVENT)).toEqual([]);
    r.host.during = {};
    live = [];
    await consider(r.merger({ ledger }), lane, openPull(lane));
    expect(r.host.merges()).toEqual(['merge app#7@aaaa']);
  });
});

describe('a restart between "merge asked" and its outcome', () => {
  it('after the request is recorded and before the call: the next process asks nothing and leaves it to the owner', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.ledger.appendCustomEvent({ kind: AUTO_MERGE_REQUESTED_EVENT, jobId: 'job-1', payload: { head: H, pr: 7, repo: 'acme/app', branch: lane.branch } });
    await consider(r.merger(), lane, openPull(lane));
    expect(r.host.calls).toEqual([]);
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['outcome_unknown']);
  });

  it('after GitHub merged it and before the outcome was recorded: the next process records the merge from what it sees', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.ledger.appendCustomEvent({ kind: AUTO_MERGE_REQUESTED_EVENT, jobId: 'job-1', payload: { head: H, pr: 7, repo: 'acme/app', branch: lane.branch, files: [{ path: 'docs/guide.md', class: 'documentation' }] } });
    await consider(r.merger(), lane, openPull(lane, { merged: true, state: 'closed', mergeCommitSha: MERGE_COMMIT }));
    expect(events(r.ledger, 'job-1', AUTO_MERGE_MERGED_EVENT)).toEqual([expect.objectContaining({ head: H, seen_after_restart: true })]);
    expect(r.host.calls).toEqual([]);
  });

  it('after the poll closed the merged work and before the outcome was recorded: the first pass of the next process settles it', async () => {
    const r = rig();
    seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.ledger.appendCustomEvent({ kind: AUTO_MERGE_REQUESTED_EVENT, jobId: 'job-1', payload: { head: H, pr: 7, repo: 'acme/app', branch: 'gru/job-1', url: prUrl(REPO, 7) } });
    r.ledger.appendCustomEvent({ kind: 'github.pr-merged', jobId: 'job-1', payload: { sha: H, merge_commit_sha: MERGE_COMMIT, applied: true } });
    r.ledger.setJobStatus('job-1', 'merged');
    r.merger().beginPass();
    expect(events(r.ledger, 'job-1', AUTO_MERGE_MERGED_EVENT)).toEqual([expect.objectContaining({ head: H, seen_after_restart: true, merge_commit_sha: MERGE_COMMIT })]);
    // Settled once: another process start adds nothing.
    r.merger().beginPass();
    expect(events(r.ledger, 'job-1', AUTO_MERGE_MERGED_EVENT)).toHaveLength(1);
  });

  it('after the outcome was recorded: nothing more happens', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(r.merger(), lane, openPull(lane));
    await consider(r.merger(), lane, openPull(lane));
    r.merger().beginPass();
    expect(r.host.merges()).toHaveLength(1);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_MERGED_EVENT)).toHaveLength(1);
  });
});

describe('the owner hears about it first', () => {
  it('without an explicit setting, FOR YOU asks once and the first merge waits a day from when the owner saw the card', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(r.merger({ config: DEFAULT_MERGE_CONFIG }), lane, openPull(lane));
    const card = r.ledger.getNotification(AUTO_MERGE_ON_CARD);
    expect(card).toMatchObject({ routing: 'needs-owner', kind: 'merge.auto-on' });
    expect(card?.decision?.options.map((option) => option.id)).toEqual([AUTO_MERGE_KEEP_ON, AUTO_MERGE_TURN_OFF]);
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['first_day']);
    // Never shown: nothing merges, however long ago it was posted.
    const posted = Date.parse(card!.ts);
    const unseen = seedReady(r.ledger, { jobId: 'job-2', number: 8 });
    await consider(r.merger({ config: DEFAULT_MERGE_CONFIG, now: () => posted + 3 * AUTO_MERGE_FIRST_DAY_MS }), unseen, openPull(unseen));
    expect(leftReasons(r.ledger, 'job-2')).toEqual(['first_day']);
    // Shown: the day runs from then; a restart neither asks again nor starts it again.
    r.ledger.markNotificationShown(AUTO_MERGE_ON_CARD, 'web-board');
    const shown = Date.parse(r.ledger.firstNotificationShownOn(AUTO_MERGE_ON_CARD, AUTO_MERGE_BOARD_SURFACES)!.ts);
    const other = seedReady(r.ledger, { jobId: 'job-3', number: 9 });
    await consider(r.merger({ config: DEFAULT_MERGE_CONFIG, now: () => shown + AUTO_MERGE_FIRST_DAY_MS - 1 }), other, openPull(other));
    expect(leftReasons(r.ledger, 'job-3')).toEqual(['first_day']);
    expect(r.ledger.listNotifications({ limit: 50 }).filter((row) => row.kind === 'merge.auto-on')).toHaveLength(1);
    const fourth = seedReady(r.ledger, { jobId: 'job-4', number: 10 });
    await consider(r.merger({ config: DEFAULT_MERGE_CONFIG, now: () => shown + AUTO_MERGE_FIRST_DAY_MS }), fourth, openPull(fourth));
    expect(r.host.merges()).toEqual(['merge app#10@aaaa']);
    expect(r.ledger.getNotification(AUTO_MERGE_ON_CARD)?.decision?.context).toContain('24 hours after the board first shows you this card');
  });

  it("the first day counts from the board: the card's notice in Gru's chat, logged with no one reading, is not a sighting", async () => {
    // Wired as main.ts wires it: every needs-owner notification goes to the
    // chat, whose receipt is written when the notice is logged. No browser.
    const dir = mkdtempSync(join(tmpdir(), 'auto-merge-chat-'));
    let surface: (notification: NotificationRecord) => void = () => {};
    const r = rig((notification) => surface(notification));
    mkdirSync(join(dir, 'chat'), { recursive: true });
    const frameLog = ChatFrameLog.load(join(dir, 'chat'));
    const noGru = (): Promise<never> => Promise.reject(new Error('no Gru in this test'));
    const chat = createChatServer({
      config: { auth: { token: 'chat-token-702' }, workspaceRoot: dir, dataDir: dir } as GruCommandConfig,
      frameLog,
      pointer: new GruSessionPointer(join(dir, 'chat'), () => {}),
      spawnGru: noGru,
      spawnFreshGru: noGru,
    });
    surface = (notification) => surfaceNotificationInChat(chat, r.center, notification);
    try {
      const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
      await consider(r.merger({ config: DEFAULT_MERGE_CONFIG }), lane, openPull(lane));
      const card = r.ledger.getNotification(AUTO_MERGE_ON_CARD)!;
      expect(card).toMatchObject({ shownBy: 'gru-chat' });
      expect(card.shownAt).not.toBeNull();
      expect(frameLog.history.some((frame) => frame.type === 'notice')).toBe(true);
      // However long after posting: nothing merges.
      const posted = Date.parse(card.ts);
      for (const [index, after] of [AUTO_MERGE_FIRST_DAY_MS + 60_000, 30 * AUTO_MERGE_FIRST_DAY_MS].entries()) {
        const later = seedReady(r.ledger, { jobId: `job-late-${index}`, number: 20 + index });
        await consider(r.merger({ config: DEFAULT_MERGE_CONFIG, now: () => posted + after }), later, openPull(later));
        expect(leftReasons(r.ledger, `job-late-${index}`)).toEqual(['first_day']);
      }
      expect(r.host.merges()).toEqual([]);
      // The board shows it later: the day starts then, not at the chat's receipt.
      r.ledger.markNotificationShown(AUTO_MERGE_ON_CARD, 'web-toast');
      const seen = Date.parse(r.ledger.firstNotificationShownOn(AUTO_MERGE_ON_CARD, AUTO_MERGE_BOARD_SURFACES)!.ts);
      expect(seen).toBeGreaterThanOrEqual(Date.parse(r.ledger.getNotification(AUTO_MERGE_ON_CARD)!.shownAt!));
      const early = seedReady(r.ledger, { jobId: 'job-2', number: 8 });
      await consider(r.merger({ config: DEFAULT_MERGE_CONFIG, now: () => seen + AUTO_MERGE_FIRST_DAY_MS - 1 }), early, openPull(early));
      expect(leftReasons(r.ledger, 'job-2')).toEqual(['first_day']);
      const ready = seedReady(r.ledger, { jobId: 'job-3', number: 9 });
      await consider(r.merger({ config: DEFAULT_MERGE_CONFIG, now: () => seen + AUTO_MERGE_FIRST_DAY_MS }), ready, openPull(ready));
      expect(r.host.merges()).toEqual(['merge app#9@aaaa']);
    } finally {
      await chat.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('"Leave it on" starts it at once; "Turn it off" stops it; the producer closes the card', async () => {
    const r = rig();
    const one = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    r.merger({ config: DEFAULT_MERGE_CONFIG }).beginPass();
    r.ledger.recordNotificationDecision(AUTO_MERGE_ON_CARD, AUTO_MERGE_KEEP_ON, 'web');
    await consider(r.merger({ config: DEFAULT_MERGE_CONFIG }), one, openPull(one));
    expect(r.host.merges()).toEqual(['merge app#7@aaaa']);
    expect(r.ledger.getNotification(AUTO_MERGE_ON_CARD)?.resolvedAt).not.toBeNull();
    const r2 = rig();
    const two = seedReady(r2.ledger, { jobId: 'job-2', number: 8 });
    r2.merger({ config: DEFAULT_MERGE_CONFIG }).beginPass();
    r2.ledger.recordNotificationDecision(AUTO_MERGE_ON_CARD, AUTO_MERGE_TURN_OFF, 'web');
    await consider(r2.merger({ config: DEFAULT_MERGE_CONFIG, now: () => Date.now() + 2 * AUTO_MERGE_FIRST_DAY_MS }), two, openPull(two));
    expect(events(r2.ledger, 'job-2', AUTO_MERGE_LEFT_EVENT)).toEqual([expect.objectContaining({ reason: 'auto_off', setting: 'card' })]);
    expect(r2.ledger.getNotification(AUTO_MERGE_ON_CARD)?.resolutionDetail).toContain('off');
  });

  it('an owner who wrote the setting is not asked, and an unanswered card is withdrawn once the config answers it', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(r.merger({ config: EXPLICIT }), lane, openPull(lane));
    expect(r.ledger.getNotification(AUTO_MERGE_ON_CARD)).toBeNull();
    expect(r.host.merges()).toEqual(['merge app#7@aaaa']);
    // Every repository named in the config: the default reaches none of them.
    const r2 = rig();
    r2.merger({ config: DEFAULT_MERGE_CONFIG }).beginPass();
    expect(r2.ledger.getNotification(AUTO_MERGE_ON_CARD)?.resolvedAt).toBeNull();
    r2.merger({ config: { auto: 'low-risk', autoExplicit: false, repos: { app: 'off', site: 'low-risk' } } }).beginPass();
    expect(r2.ledger.getNotification(AUTO_MERGE_ON_CARD)).toMatchObject({ resolvedBy: 'producer-withdrawn' });
  });

  it('a withdrawn card is a question never answered: a repository back in scope without its own line is asked about again', async () => {
    const r = rig();
    r.merger({ config: DEFAULT_MERGE_CONFIG }).beginPass();
    r.ledger.markNotificationShown(AUTO_MERGE_ON_CARD, 'web-board');
    const covered: MergeConfig = { auto: 'low-risk', autoExplicit: false, repos: { app: 'off' } };
    r.merger({ config: covered, managed: ['app'] }).beginPass();
    expect(r.ledger.getNotification(AUTO_MERGE_ON_CARD)).toMatchObject({ resolvedBy: 'producer-withdrawn' });
    // Days later `site` is added with no line of its own. Before GC asks
    // again, the withdrawn card, shown long ago, still counts as unanswered.
    const later = Date.now() + 3 * AUTO_MERGE_FIRST_DAY_MS;
    const early = seedReady(r.ledger, { jobId: 'job-0', number: 6, repo: OTHER_REPO });
    await consider(r.merger({ config: covered, now: () => later }), early, openPull(early), { repositoriesMerged: new Set() });
    expect(leftReasons(r.ledger, 'job-0')).toEqual(['first_day']);
    const site = seedReady(r.ledger, { jobId: 'job-1', number: 8, repo: OTHER_REPO });
    await consider(r.merger({ config: covered, now: () => later }), site, openPull(site));
    expect(leftReasons(r.ledger, 'job-1')).toEqual(['first_day']);
    expect(r.host.merges()).toEqual([]);
    const again = r.ledger.getNotification(autoMergeCardId(2));
    expect(again).toMatchObject({ kind: 'merge.auto-on', routing: 'needs-owner', resolvedAt: null });
    // Its answer counts, not the withdrawn card's.
    r.ledger.recordNotificationDecision(autoMergeCardId(2), AUTO_MERGE_KEEP_ON, 'web');
    passPerkins(r.ledger, 'job-1', H2);
    await consider(r.merger({ config: covered, now: () => later }), site, openPull(site, { headSha: H2 }));
    expect(r.host.merges()).toEqual(['merge site#8@bbbb']);
    expect(r.ledger.getNotification(autoMergeCardId(3))).toBeNull();
  });
});

describe('on the GitHub poll', () => {
  class FakeGhApi implements GhApiPort {
    readonly pulls = new Map<string, GhPull[]>();
    async listPulls(input: { repo: RepoRef }): Promise<readonly GhPull[]> {
      return this.pulls.get(repoFullName(input.repo)) ?? [];
    }
    async listPullsForHead(): Promise<readonly GhPull[]> {
      return [];
    }
    async getPull(input: { repo: RepoRef; number: number }): Promise<GhPull> {
      const found = (this.pulls.get(repoFullName(input.repo)) ?? []).find((pull) => pull.number === input.number);
      if (found === undefined) throw new GhApiError(`no pull ${input.number} (HTTP 404)`);
      return found;
    }
    async listCheckRuns(): Promise<readonly GhCheckRun[]> {
      return [GREEN];
    }
    async commentOnPull(): Promise<GhIssueComment> {
      throw new Error('the poll never comments');
    }
    async listIssueComments(): Promise<readonly GhIssueComment[]> {
      return [];
    }
  }

  function poll(r: Rig, api: FakeGhApi, merger: AutoMerger, maxCallsPerTick = 50): GitHubSignalPoll {
    return new GitHubSignalPoll({ ledger: r.ledger, notifications: { postIncident: () => null }, api, resolveRemote: () => null, autoMerge: merger, maxCallsPerTick });
  }

  it('two pull requests ready in one repository in one pass: one merges, the next is judged on the following pass', async () => {
    const r = rig();
    const one = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const two = seedReady(r.ledger, { jobId: 'job-2', number: 8 });
    const api = new FakeGhApi();
    api.pulls.set('acme/app', [openPull(one), openPull(two)]);
    const merger = r.merger();
    await poll(r, api, merger).pollOnce();
    expect(r.host.merges()).toEqual(['merge app#7@aaaa']);
    expect(leftReasons(r.ledger, 'job-2')).toEqual([]);
    // GitHub shows the first merged; the second is judged against the new base.
    api.pulls.set('acme/app', [openPull(one, { merged: true, state: 'closed', mergeCommitSha: MERGE_COMMIT }), openPull(two)]);
    await poll(r, api, merger).pollOnce();
    expect(r.host.merges()).toEqual(['merge app#7@aaaa', 'merge app#8@aaaa']);
    expect(r.ledger.getJob('job-1')?.status).toBe('merged');
  });

  it('each poll, after the lanes, asks the merge step to watch the repositories no lane brought up (#712)', async () => {
    const r = rig();
    const merger = r.merger();
    const watched = vi.spyOn(merger, 'watchRepositories');
    await poll(r, new FakeGhApi(), merger).pollOnce();
    expect(watched).toHaveBeenCalledTimes(1);
  });

  it('two pull requests in two repositories in one pass both merge', async () => {
    const r = rig();
    const app = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const site = seedReady(r.ledger, { jobId: 'job-2', number: 8, repo: OTHER_REPO });
    const api = new FakeGhApi();
    api.pulls.set('acme/app', [openPull(app)]);
    api.pulls.set('acme/site', [openPull(site)]);
    await poll(r, api, r.merger()).pollOnce();
    expect(r.host.merges()).toEqual(['merge app#7@aaaa', 'merge site#8@aaaa']);
  });

  it("a PR link naming another repository's pull request at the reviewed head: never merged there", async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const mirror: RepoRef = { host: 'github.com', owner: 'someone-else', repo: 'app-mirror' };
    r.ledger.setJobPr('job-1', prUrl(mirror, 7));
    const api = new FakeGhApi();
    api.pulls.set('someone-else/app-mirror', [openPull({ ...lane, repo: mirror, prUrl: prUrl(mirror, 7) })]);
    await poll(r, api, r.merger()).pollOnce();
    expect(events(r.ledger, 'job-1', AUTO_MERGE_LEFT_EVENT)).toEqual([expect.objectContaining({ reason: 'repository_not_managed', origin: 'github.com/acme/app' })]);
    expect(r.host.calls).toEqual([]);
  });

  it('a throttled merge call ends the pass: the next lane is not read until a later pass', async () => {
    const r = rig();
    const app = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const site = seedReady(r.ledger, { jobId: 'job-2', number: 8, repo: OTHER_REPO });
    const api = new FakeGhApi();
    api.pulls.set('acme/app', [openPull(app)]);
    api.pulls.set('acme/site', [openPull(site)]);
    r.host.answers = [new GhApiError('merge acme/app#7: gh exited 1', 'gh: You have exceeded a secondary rate limit (HTTP 403)')];
    const merger = r.merger();
    await poll(r, api, merger).pollOnce();
    expect(r.host.calls.filter((call) => call.includes('site'))).toEqual([]);
    expect(leftReasons(r.ledger, 'job-1')).toEqual([]);
    await poll(r, api, merger).pollOnce();
    expect(r.host.merges()).toEqual(['merge app#7@aaaa', 'merge app#7@aaaa', 'merge site#8@aaaa']);
  });

  it('every call counts against the pass budget', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    const api = new FakeGhApi();
    api.pulls.set('acme/app', [openPull(lane)]);
    // list + detail + check runs, then checks + reviews + merge base: no room left for the merge.
    const result = await poll(r, api, r.merger(), 6).pollOnce();
    expect(result.calls).toBe(6);
    expect(r.host.merges()).toEqual([]);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_REQUESTED_EVENT)).toEqual([]);
  });
});

describe('the gh adapter for an automatic merge', () => {
  function scripted(responses: { status: number; stdout: string; stderr: string }[]): { readonly api: GhCliApi; readonly calls: string[][] } {
    const calls: string[][] = [];
    const runner: GhCommandRunner = async (args) => {
      calls.push([...args]);
      const response = responses.shift();
      if (response === undefined) throw new Error('no scripted gh response');
      return response;
    };
    return { api: new GhCliApi(runner), calls };
  }
  const ok = (body: unknown) => ({ status: 0, stdout: JSON.stringify(body), stderr: '' });

  it('reads check runs and commit statuses with their totals, reviews, the merge base, and a draft and base branch on a pull', async () => {
    const { api, calls } = scripted([
      ok({ total_count: 1, check_runs: [{ name: 'test', status: 'completed', conclusion: 'success', details_url: null }] }),
      ok({ total_count: 2, statuses: [{ context: 'ci/a', state: 'success' }, { context: 'ci/b', state: 'pending' }] }),
      ok([{ id: 5, user: { login: 'reviewer-a' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-12-01T00:00:00Z' }]),
      ok({ base_commit: { sha: TARGET_TIP }, merge_base_commit: { sha: MERGE_BASE } }),
      ok({ merge_base_commit: { sha: MERGE_BASE } }),
      ok({ number: 7, head: { ref: 'gru/job-1', sha: H }, base: { ref: 'main', repo: { default_branch: 'trunk' } }, draft: false, state: 'open', merged_at: null, html_url: prUrl(REPO, 7) }),
    ]);
    expect(await api.readHeadChecks({ repo: REPO, sha: H })).toEqual({
      checkRuns: [{ name: 'test', status: 'completed', conclusion: 'success', url: null }], checkRunTotal: 1,
      statuses: [{ context: 'ci/a', state: 'success' }, { context: 'ci/b', state: 'pending' }], statusTotal: 2,
    });
    expect(await api.listPullReviews({ repo: REPO, number: 7 })).toEqual([{ id: 5, user: 'reviewer-a', state: 'CHANGES_REQUESTED', submittedAt: '2026-12-01T00:00:00Z' }]);
    expect(await api.mergeBase({ repo: REPO, base: 'main', head: H })).toEqual({ mergeBase: MERGE_BASE, targetTip: TARGET_TIP });
    // An answer without the target's tip fails loud.
    await expect(api.mergeBase({ repo: REPO, base: 'main', head: H })).rejects.toThrow(/names no base commit/);
    expect(await api.getPull({ repo: REPO, number: 7 })).toMatchObject({ draft: false, baseRef: 'main', defaultBranch: 'trunk' });
    expect(calls.map((args) => args[3])).toEqual([
      `repos/acme/app/commits/${H}/check-runs?per_page=100&filter=latest`,
      `repos/acme/app/commits/${H}/status?per_page=100`,
      'repos/acme/app/pulls/7/reviews?per_page=100&page=1',
      `repos/acme/app/compare/main...${H}?per_page=1`,
      `repos/acme/app/compare/main...${H}?per_page=1`,
      'repos/acme/app/pulls/7',
    ]);
  });

  it('merges with a merge commit and names the head, so a push in between is refused by GitHub', async () => {
    const { api, calls } = scripted([ok({ merged: true, sha: MERGE_COMMIT, message: 'Pull Request successfully merged' })]);
    expect(await api.mergePull({ repo: REPO, number: 7, sha: H })).toEqual({ merged: true, sha: MERGE_COMMIT, message: 'Pull Request successfully merged' });
    expect(calls).toEqual([['api', '--hostname', 'github.com', '--method', 'PUT', 'repos/acme/app/pulls/7/merge', '-f', `sha=${H}`, '-f', 'merge_method=merge']]);
    const refused = scripted([{ status: 1, stdout: '', stderr: 'gh: Head branch was modified. Review and try the merge again. (HTTP 409)' }]);
    const error = await refused.api.mergePull({ repo: REPO, number: 7, sha: H }).catch((caught: unknown) => caught);
    expect(ghHttpStatus(error)).toBe(409);
  });

  it('a malformed check or status is never dropped, and a review list past its last page fails loud', async () => {
    const { api } = scripted([
      ok({ total_count: 1, check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] }),
      ok({ total_count: 1, statuses: [{ state: 'failure' }] }),
    ]);
    await expect(api.readHeadChecks({ repo: REPO, sha: H })).rejects.toThrow(/could not be read/u);
    const untotalled = scripted([ok({ total_count: 0, check_runs: [] }), ok({ statuses: [] })]);
    await expect(untotalled.api.readHeadChecks({ repo: REPO, sha: H })).rejects.toThrow(/no statuses array or total_count/u);
    const full = Array.from({ length: 100 }, (_, index) => ({ id: index, user: { login: 'r' }, state: 'COMMENTED' }));
    const paged = scripted(Array.from({ length: 10 }, () => ok(full)));
    await expect(paged.api.listPullReviews({ repo: REPO, number: 7 })).rejects.toThrow(/more than 1000 reviews/u);
  });
});

describe('the [merge] setting', () => {
  function home(): string {
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-merge-config-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }
  function load(toml: string) {
    const dir = home();
    writeFileSync(configPathFor(dir), toml, 'utf-8');
    return loadConfig({ GRU_COMMAND_HOME: dir }, dir);
  }

  it('is on by default and not the owner\'s decision; a written line is', () => {
    expect(load('managed_repos = ["app"]\n').merge).toEqual({ auto: 'low-risk', autoExplicit: false, repos: {} });
    expect(load('managed_repos = ["app", "site"]\n[merge]\nauto = "off"\n[merge.repos]\napp = "low-risk"\n').merge)
      .toEqual({ auto: 'off', autoExplicit: true, repos: { app: 'low-risk' } });
    const repoOnly = load('managed_repos = ["app", "site"]\n[merge.repos]\nsite = "off"\n').merge;
    expect(repoOnly).toEqual({ auto: 'low-risk', autoExplicit: false, repos: { site: 'off' } });
    expect(mergeSettingFor(repoOnly, 'site')).toEqual({ mode: 'off', explicit: true });
    expect(mergeSettingFor(repoOnly, 'app')).toEqual({ mode: 'low-risk', explicit: false });
  });

  it('refuses an unknown value, an unknown key and a repository GC does not manage', () => {
    expect(() => load('[merge]\nauto = "all"\n')).toThrow(ConfigError);
    expect(() => load('[merge]\nauto = "all"\n')).toThrow(/merge.auto must be one of "low-risk", "off"/u);
    expect(() => load('[merge]\nsquash = true\n')).toThrow(/unknown key `squash` in \[merge\]/u);
    expect(() => load('managed_repos = ["app"]\n[merge.repos]\nap = "off"\n')).toThrow(/merge.repos names "ap", which is not in managed_repos/u);
    expect(() => load('managed_repos = ["app"]\n[merge.repos]\napp = true\n')).toThrow(/merge.repos.app must be one of/u);
  });

  it('a generated config shows the setting commented out, and a re-run keeps what the owner wrote', () => {
    const dir = home();
    const values = { instanceDir: dir, workspaceRoot: join(dir, 'code'), managedRepos: ['app', 'my-site'], host: '127.0.0.1', port: 7665, token: 'token-example',
      runtime: 'claude-code' as const, model: 'provider/model-a', thinkingLevel: 'medium', roles: {}, home: dir };
    const fresh = renderReferenceConfig(values);
    expect(fresh).toContain('# [merge]\n');
    expect(fresh).toContain('# auto = "low-risk"\n');
    writeFileSync(configPathFor(dir), fresh, 'utf-8');
    expect(loadConfig({ GRU_COMMAND_HOME: dir }, dir).merge).toEqual(DEFAULT_MERGE_CONFIG);
    const owned = `${fresh}\n`.replace('# [merge]\n', '[merge]\n').replace('# auto = "low-risk"\n', 'auto = "off"\n')
      .replace('# [merge.repos]\n', '[merge.repos]\n').replace('# my-site = "off"\n', 'my-site = "low-risk"\n');
    writeFileSync(configPathFor(dir), owned, 'utf-8');
    const preserved = loadConfig({ GRU_COMMAND_HOME: dir }, dir);
    expect(preserved.merge).toEqual({ auto: 'off', autoExplicit: true, repos: { 'my-site': 'low-risk' } });
    writeFileSync(configPathFor(dir), renderReferenceConfig(values, preserved), 'utf-8');
    expect(loadConfig({ GRU_COMMAND_HOME: dir }, dir).merge).toEqual(preserved.merge);
  });
});

describe("Gru's view", () => {
  it('Gru reads what GC merged by itself and why a pull request still waits for the owner', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-auto-merge-awareness-'));
    const db = new LedgerDb(dir);
    cleanups.push(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const bus = new EventBus();
    const ledger = new LedgerApi(db.handle, { bus });
    const awareness = new GruAwareness({ dir, ledger, bus, wakeMode: 'never', wakeMinIntervalMs: 0 });
    seedReady(ledger, { jobId: 'job-1', number: 7 });
    seedReady(ledger, { jobId: 'job-2', number: 8 });
    ledger.appendCustomEvent({ kind: AUTO_MERGE_MERGED_EVENT, jobId: 'job-1', payload: { head: H, pr: 7 } });
    ledger.appendCustomEvent({ kind: AUTO_MERGE_LEFT_EVENT, jobId: 'job-2', payload: { head: H, pr: 8, reason: 'no_ci', why: 'no check ran and passed on this commit' } });
    seedReady(ledger, { jobId: 'job-3', number: 9 });
    ledger.appendCustomEvent({ kind: AUTO_MERGE_THROTTLED_EVENT, jobId: 'job-3', payload: { head: H, pr: 9 } });
    const text = awareness.prepare()?.text ?? '';
    expect(text).toContain('job job-1: GC merged the low-risk pull request by itself');
    expect(text).toContain('job job-2: not merged automatically — no check ran and passed on this commit; the owner merges it');
    expect(text).toContain("job job-3: GitHub was too busy to take GC's merge request; GC asks again on a later pass");
  });
});

/** A game test checklist frozen at `head` with one owner check (#749 review). */
function freezeChecklist(ledger: LedgerApi, jobId: string, head: string, owner: { readonly required: boolean } = { required: true }): void {
  const payload: TestChecklistPayload = {
    version: 1, source: 'review', headSha: head,
    plannedChanged: { title: 'Combat', goal: null, planName: null, verify: [], requirementIds: [] },
    areas: [{ id: 'sim-logic', label: 'Simulation and logic', count: 1, paths: ['src/sim/tick.ts'] }],
    items: [{ id: 'gc-playtest-feel', label: 'Play it and check that it feels right', required: owner.required, ownerOnly: true, evidence: 'note' }],
  };
  ledger.appendCustomEvent({ kind: JOB_TEST_CHECKLIST_EVENT, jobId, payload });
}

const GAME = { isGameRepo: (name: string) => name === 'app' };
const HELD_NOTE = 'Waits for your check "Play it and check that it feels right": tick it Done or waive it with a reason on its game test ' +
  'checklist, and GC merges it by itself. You can also merge it yourself.';

describe('a required owner check on a game change holds the automatic merge (#749 review, owner ruling 2026-12-19)', () => {
  it('pending holds: never merged, never left to the owner however long it waits, and FOR YOU says which check', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    freezeChecklist(r.ledger, 'job-1', H);
    let now = Date.now();
    const merger = r.merger({ ...GAME, now: () => now });
    await consider(merger, lane, openPull(lane));
    expect(r.host.calls).toEqual([]);
    expect(leftReasons(r.ledger, 'job-1')).toEqual([]);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_HELD_EVENT)).toEqual([expect.objectContaining({ head: H, owner_check: 'gc-playtest-feel' })]);
    expect(autoMergeNote(r.ledger, 'job-1', H)).toBe(HELD_NOTE);
    // Past the hour every other wait has, it still waits: no still_waiting leave.
    now += 3 * AUTO_MERGE_WAIT_LIMIT_MS;
    await consider(merger, lane, openPull(lane));
    expect(leftReasons(r.ledger, 'job-1')).toEqual([]);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_HELD_EVENT)).toHaveLength(1);
    expect(r.host.merges()).toEqual([]);
  });

  it('waived with a reason releases it, and the note goes', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    freezeChecklist(r.ledger, 'job-1', H);
    const merger = r.merger(GAME);
    await consider(merger, lane, openPull(lane));
    expect(r.host.merges()).toEqual([]);
    recordChecklistWaiver({ ledger: r.ledger, jobId: 'job-1', itemId: 'gc-playtest-feel', reason: 'Text-only tweak, nothing to play' });
    expect(autoMergeNote(r.ledger, 'job-1', H)).toBeNull();
    await consider(merger, lane, openPull(lane));
    expect(r.host.merges()).toEqual(['merge app#7@aaaa']);
  });

  it('ticked done releases it, and its wait hour starts from the tick', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    freezeChecklist(r.ledger, 'job-1', H);
    let now = Date.now();
    const merger = r.merger({ ...GAME, now: () => now });
    await consider(merger, lane, openPull(lane));
    expect(r.host.merges()).toEqual([]);
    // Two hours later the owner plays it and ticks it; CI is still running.
    now += 2 * AUTO_MERGE_WAIT_LIMIT_MS;
    vi.useFakeTimers({ now, toFake: ['Date'] });
    try {
      recordChecklistOwnerDone({ ledger: r.ledger, jobId: 'job-1', itemId: 'gc-playtest-feel' });
    } finally {
      vi.useRealTimers();
    }
    r.host.checks = { checkRuns: [{ name: 'test', status: 'in_progress', conclusion: null, url: null }], checkRunTotal: 1, statuses: [], statusTotal: 0 };
    await consider(merger, lane, openPull(lane));
    expect(leftReasons(r.ledger, 'job-1')).toEqual([]);
    r.host.checks = { checkRuns: [GREEN], checkRunTotal: 1, statuses: [], statusTotal: 0 };
    await consider(merger, lane, openPull(lane));
    expect(r.host.merges()).toEqual(['merge app#7@aaaa']);
  });

  it('no checklist, or an optional owner check, holds nothing', async () => {
    const r = rig();
    const bare = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    await consider(r.merger(GAME), bare, openPull(bare));
    const optional = seedReady(r.ledger, { jobId: 'job-2', number: 8 });
    freezeChecklist(r.ledger, 'job-2', H, { required: false });
    await consider(r.merger(GAME), optional, openPull(optional));
    expect(r.host.merges()).toEqual(['merge app#7@aaaa', 'merge app#8@aaaa']);
    expect(events(r.ledger, 'job-2', AUTO_MERGE_HELD_EVENT)).toEqual([]);
  });

  it('a repository the owner marked a game in a plan, not in config, is held too, through the one lookup (game-mode merge)', async () => {
    const r = rig();
    const plan = r.ledger.createPlan({ name: 'App game', game: true }, () => true);
    r.ledger.recordPlanRepoCreated({
      planId: plan.id, approvalId: 'approval-app', name: 'app', host: 'github.com', account: 'acme',
      url: 'https://github.com/acme/app.git', commit: 'c'.repeat(40), backup: null, ci: null,
    });
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    freezeChecklist(r.ledger, 'job-1', H);
    const isGame = gameRepoLookup({ gameDev: { repos: [] } }, r.ledger, new EventBus());
    await consider(r.merger({ isGameRepo: (name) => isGame(name) }), lane, openPull(lane));
    expect(r.host.merges()).toEqual([]);
    expect(events(r.ledger, 'job-1', AUTO_MERGE_HELD_EVENT)).toEqual([expect.objectContaining({ owner_check: 'gc-playtest-feel' })]);
  });

  it('a software repository is untouched: its checklist records are never read', async () => {
    const r = rig();
    const lane = seedReady(r.ledger, { jobId: 'job-1', number: 7 });
    freezeChecklist(r.ledger, 'job-1', H);
    const reads = vi.spyOn(r.ledger, 'latestJobEvent');
    await consider(r.merger({ isGameRepo: () => false }), lane, openPull(lane));
    expect(reads.mock.calls.filter((call) => String(call[1]).startsWith('job.test-checklist'))).toEqual([]);
    expect(r.host.merges()).toEqual(['merge app#7@aaaa']);
  });
});
