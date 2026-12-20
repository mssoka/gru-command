import { spawnSync } from 'node:child_process';
import type { EventRecord, LedgerApi } from '../ledger/api.js';
import { repositoryGitEnv } from '../git-env.js';
import { renderRecordedVerification } from '../verify/evidence.js';
import { MANIFEST_DIR, MANIFEST_FILE } from '../worktrees/manifest-path.js';
import { parseWorktreeManifest } from '../worktrees/manifest.js';
import {
  GhBudgetExceededError,
  GhRateLimitedError,
  repoFullName,
  type GhHeadChecks,
  type GhPull,
  type NormalizedBranchState,
  type RepoRef,
  type TrackedLane,
} from './github-poll.js';
import type { LogLevel } from '../logger.js';

/**
 * "No checks run on this pull request" as an observed fact (issue: a
 * reviewed, mergeable PR in a repository whose pull requests run no GitHub
 * checks never reached FOR YOU).
 *
 * The GitHub poll's own read cannot say it: it reads one page of check runs,
 * drops an entry it cannot parse, never reads commit statuses, and records
 * `ci: null` both for "zero runs" and for "not read this tick". So the poll
 * takes one more read, and only where it can matter: a lane whose job is in
 * review with its newest round approved at the PR's head, whose own run read
 * found no check run at that head. That read is `readHeadChecks` (check runs
 * and the combined commit status, each with GitHub's total), and its answer
 * is recorded as a `github.head-checks` event bound to the head AND to the
 * approved round:
 *
 *   - `none`: zero check runs and zero statuses, both read in full;
 *   - `some`: anything reported (the existing rule decides: a status-only
 *     head stays without a row, as before);
 *   - `unreadable`: GitHub holds more than one page of either.
 *
 * Why after the verdict: a reading taken before the review could catch a
 * repository whose checks had not registered yet. The verdict comes after
 * Perkins read that exact head (and, where a verify command exists, after
 * GC's own full run of it), so the head has been on GitHub for the whole
 * review. The read repeats every `rereadMs` while the head stays READY with
 * no check runs, so a check that appears later withdraws the row on the
 * next read, and the board drops a proof older than two re-read periods
 * (a poll that stopped cannot leave the row standing).
 *
 * A failed read records nothing: the lane stays due and is read again on
 * the next tick. Reads are capped per tick across all lanes.
 *
 * GC's own verification: the record says whether the head declares a full
 * verify command (`[verify] full` in its committed `.gru-command/worktree.toml`,
 * or a job scope named `full`). Where it does, the gate needs GC's newest
 * full run at that exact head to have passed; where it does not, the row is
 * offered and says nothing was run.
 */

/** The event kind: one per read whose answer changed, and one per re-read. */
export const HEAD_CHECKS_EVENT = 'github.head-checks';

/** How often a READY, check-less head is read again (at least one poll
 * interval: the poll cannot read faster than it ticks). */
export const HEAD_CHECKS_REREAD_MS = 5 * 60_000;

/** Head-check reads one poll tick may make across all lanes (each read is
 * two GitHub requests): a repository with many waiting lanes cannot burst,
 * and lanes over the cap are read on the next ticks. */
export const HEAD_CHECKS_READS_PER_TICK = 4;

/** The board drops a proof older than this many re-read periods. */
export const HEAD_CHECKS_MAX_AGE_PERIODS = 2;

/** The longest re-read period a record may claim (a malformed or absurd
 * value proves nothing). */
const MAX_REREAD_MS = 24 * 60 * 60_000;

/** The re-read period for a poll that ticks every `pollIntervalMs`: never
 * shorter than one tick, so a proof does not lapse between two reads. */
export function headChecksRereadMs(pollIntervalMs: number): number {
  return Math.min(MAX_REREAD_MS, Math.max(HEAD_CHECKS_REREAD_MS, Number.isSafeInteger(pollIntervalMs) ? pollIntervalMs : 0));
}

export type HeadChecksOutcome = 'none' | 'some' | 'unreadable';

/** One recorded head-check read. */
export interface HeadChecksRecord {
  readonly sha: string;
  readonly roundId: string;
  readonly outcome: HeadChecksOutcome;
  readonly checkRuns: number;
  readonly statuses: number;
  /** Whether the head declares GC's full verify command. */
  readonly fullVerify: 'declared' | 'none';
  readonly rereadMs: number;
  /** The recording event's time and seq. */
  readonly at: string;
  readonly seq: number;
}

/** What one complete read of a head's checks says. Only zero runs and zero
 * statuses, each against GitHub's own total, is `none`. */
export function headChecksOutcome(checks: GhHeadChecks): HeadChecksOutcome {
  if (checks.checkRunTotal !== checks.checkRuns.length || checks.statusTotal !== checks.statuses.length) return 'unreadable';
  return checks.checkRunTotal === 0 && checks.statusTotal === 0 ? 'none' : 'some';
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** A recorded read, or null when the event is not one this reader trusts. */
export function readHeadChecksRecord(event: Pick<EventRecord, 'ts' | 'seq' | 'payload'> | null): HeadChecksRecord | null {
  if (event === null || typeof event.payload !== 'object' || event.payload === null || Array.isArray(event.payload)) return null;
  const payload = event.payload as Record<string, unknown>;
  const sha = payload['sha'];
  const roundId = payload['round_id'];
  const outcome = payload['outcome'];
  const checkRuns = count(payload['check_runs']);
  const statuses = count(payload['statuses']);
  const fullVerify = payload['full_verify'];
  const rereadMs = count(payload['reread_ms']);
  if (typeof sha !== 'string' || sha === '' || typeof roundId !== 'string' || roundId === '') return null;
  if (outcome !== 'none' && outcome !== 'some' && outcome !== 'unreadable') return null;
  if (checkRuns === null || statuses === null || (fullVerify !== 'declared' && fullVerify !== 'none')) return null;
  if (rereadMs === null || rereadMs <= 0 || rereadMs > MAX_REREAD_MS) return null;
  // `none` is zero of each, never a claim beside counts that say otherwise.
  if (outcome === 'none' && (checkRuns !== 0 || statuses !== 0)) return null;
  return { sha, roundId, outcome, checkRuns, statuses, fullVerify, rereadMs, at: event.ts, seq: event.seq };
}

/** The ledger reads that decide whether a head is READY for this purpose. */
export type ApprovedRoundLedger = Pick<LedgerApi, 'getJob' | 'listRounds' | 'latestRoundEvent'>;

/** The job's newest round when it is an approved verdict at exactly `sha`
 * with its verdict recorded and no final pass owed; its id and the
 * verdict's seq (a proof must be recorded after it). */
export function approvedRoundAtHead(ledger: Pick<LedgerApi, 'listRounds' | 'latestRoundEvent'>, jobId: string, sha: string):
  { readonly id: string; readonly verdictSeq: number } | null {
  const round = ledger.listRounds(jobId).at(-1);
  if (round === undefined || round.status !== 'verdict-posted' || round.verdict !== 'approved' || round.targetRef !== sha) return null;
  if (ledger.latestRoundEvent(round.id, 'round.final-pass-required') !== null) return null;
  const verdict = ledger.latestRoundEvent(round.id, 'round.verdict');
  if (verdict === null) return null;
  return { id: round.id, verdictSeq: verdict.seq };
}

/** GC's newest full verification run at exactly `sha`: passed, failed, or
 * none (no complete, clean run of that head was recorded). The newest run
 * decides: a newer dirty or moved run is not skipped for an older pass. */
export function fullVerificationAt(ledger: Pick<LedgerApi, 'iterateJobVerificationCompleted'>, jobId: string, sha: string):
  { readonly state: 'passed' | 'failed'; readonly runId: string } | { readonly state: 'none' } {
  for (const event of ledger.iterateJobVerificationCompleted(jobId)) {
    const payload = typeof event.payload === 'object' && event.payload !== null && !Array.isArray(event.payload)
      ? event.payload as Record<string, unknown> : null;
    if (payload === null || payload['scope'] !== 'full' || payload['sha'] !== sha) continue;
    if (renderRecordedVerification(event, sha) === null) return { state: 'none' };
    const runId = typeof payload['run_id'] === 'string' ? payload['run_id'] : '';
    return { state: payload['ok'] === true && payload['exit_code'] === 0 ? 'passed' : 'failed', runId };
  }
  return { state: 'none' };
}

/** Why a head has no proof of "no checks", or the proof the gate uses. */
export type NoChecksProof =
  | {
    readonly kind: 'proof';
    readonly sha: string;
    readonly at: string;
    /** When the board stops offering the row unless a newer read lands. */
    readonly validUntil: string;
    readonly testRun: 'passed' | 'not-run';
  }
  | { readonly kind: 'none'; readonly why: string };

export type NoChecksProofLedger = Pick<LedgerApi, 'latestJobEvent' | 'listRounds' | 'latestRoundEvent' | 'iterateJobVerificationCompleted'>;

/**
 * The proof that `sha` runs no checks, read from the ledger for the gate
 * (src/board/owner-actions.ts): the newest `github.head-checks` record says
 * `none` at this head, for the job's newest round, recorded after that
 * round's verdict and no older than two re-read periods; and GC's newest
 * full run at this head passed where the head declares one.
 */
export function readNoChecksProof(ledger: NoChecksProofLedger, jobId: string, sha: string, now: number): NoChecksProof {
  const notRead = { kind: 'none', why: 'GC has not yet read GitHub\'s checks at this head since the approval; it reads them within a few minutes' } as const;
  const record = readHeadChecksRecord(ledger.latestJobEvent(jobId, HEAD_CHECKS_EVENT));
  if (record === null || record.sha !== sha) return notRead;
  const round = approvedRoundAtHead(ledger, jobId, sha);
  if (round === null) return { kind: 'none', why: 'the newest review round is not an approval of this head' };
  if (record.roundId !== round.id || record.seq <= round.verdictSeq) return notRead;
  if (record.outcome === 'some') return { kind: 'none', why: 'this head has commit statuses but no check runs; GC counts only passed check runs as green' };
  if (record.outcome === 'unreadable') return { kind: 'none', why: 'GitHub holds more checks at this head than GC reads at once' };
  const recordedAt = Date.parse(record.at);
  const validUntil = recordedAt + HEAD_CHECKS_MAX_AGE_PERIODS * record.rereadMs;
  if (!Number.isFinite(recordedAt) || now > validUntil) {
    return { kind: 'none', why: `GC's last read of GitHub's checks at this head is more than ${String(Math.round(HEAD_CHECKS_MAX_AGE_PERIODS * record.rereadMs / 60_000))} minutes old` };
  }
  let testRun: 'passed' | 'not-run' = 'not-run';
  if (record.fullVerify === 'declared') {
    const run = fullVerificationAt(ledger, jobId, sha);
    if (run.state === 'none') return { kind: 'none', why: 'no checks run on this pull request and GC\'s full test run has not run at this head' };
    if (run.state === 'failed') return { kind: 'none', why: 'no checks run on this pull request and GC\'s full test run failed at this head' };
    testRun = 'passed';
  }
  return { kind: 'proof', sha, at: record.at, validUntil: new Date(validUntil).toISOString(), testRun };
}

/** Whether the head declares GC's full verify command; null when it cannot
 * be told (the lane's repository is unknown or its manifest cannot be read):
 * then nothing is recorded. */
export type FullVerifyDeclared = (input: { readonly jobId: string; readonly sha: string }) => boolean | null;

/** The production reader: a job scope named `full`, or `[verify] full` in
 * the manifest committed at `sha`, read from the job lane's repository. */
export function gitFullVerifyDeclared(
  ledger: Pick<LedgerApi, 'listWorktrees' | 'getJobVerifyScope'>,
  log: (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void = () => {},
): FullVerifyDeclared {
  return ({ jobId, sha }) => {
    if (ledger.getJobVerifyScope(jobId, 'full') !== null) return true;
    const lane = ledger.listWorktrees({ jobId }).find((candidate) => candidate.kind === 'job');
    if (lane === undefined) return null;
    const git = (args: readonly string[]) => spawnSync('git', ['-C', lane.repoPath, ...args],
      { encoding: 'utf8', env: repositoryGitEnv(false), timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
    const path = `${MANIFEST_DIR}/${MANIFEST_FILE}`;
    const listed = git(['ls-tree', '--name-only', sha, '--', path]);
    if (listed.error !== undefined || listed.status !== 0) {
      log('warn', 'head checks: cannot read the manifest at the pull request head', { job: jobId, sha, error: listed.error?.message ?? listed.stderr.trim().slice(0, 200) });
      return null;
    }
    if (listed.stdout.trim() === '') return false;
    const shown = git(['show', `${sha}:${path}`]);
    if (shown.error !== undefined || shown.status !== 0) {
      log('warn', 'head checks: cannot read the manifest at the pull request head', { job: jobId, sha, error: shown.error?.message ?? shown.stderr.trim().slice(0, 200) });
      return null;
    }
    try {
      return Object.hasOwn(parseWorktreeManifest(shown.stdout, `${sha.slice(0, 12)}:${path}`).verify, 'full');
    } catch (error) {
      log('warn', 'head checks: the manifest at the pull request head does not parse', { job: jobId, sha, error: String(error).slice(0, 300) });
      return null;
    }
  };
}

/** The reads the poll's head-check step makes. */
export interface HeadChecksPort {
  readHeadChecks(input: { readonly repo: RepoRef; readonly sha: string }): Promise<GhHeadChecks>;
}

export type HeadChecksLedger = ApprovedRoundLedger & Pick<LedgerApi, 'latestJobEvent' | 'appendCustomEvent'>;

export interface HeadChecksOptions {
  readonly ledger: HeadChecksLedger;
  readonly host: HeadChecksPort;
  readonly fullVerifyDeclared: FullVerifyDeclared;
  /** Default {@link HEAD_CHECKS_REREAD_MS}. */
  readonly rereadMs?: number;
  /** Default {@link HEAD_CHECKS_READS_PER_TICK}. */
  readonly readsPerTick?: number;
  readonly now?: () => number;
  readonly log?: (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;
}

/** One poll tick's share of head-check reads. */
export interface HeadChecksTick {
  reads: number;
}

/** What the poll hands the step for one observed lane. */
export interface HeadChecksConsideration {
  readonly lane: TrackedLane;
  readonly pull: GhPull | null;
  /** The lane's branch state after this tick's observation. */
  readonly state: NormalizedBranchState;
  /** The poll's budgeted call wrapper. */
  readonly call: <T>(label: string, work: () => Promise<T>) => Promise<T>;
}

export interface HeadChecksStep {
  beginTick(): HeadChecksTick;
  consider(tick: HeadChecksTick, input: HeadChecksConsideration): Promise<void>;
}

/** The poll's head-check step (see the module comment). */
export class HeadChecksWatch implements HeadChecksStep {
  private readonly ledger: HeadChecksLedger;
  private readonly host: HeadChecksPort;
  private readonly fullVerifyDeclared: FullVerifyDeclared;
  private readonly rereadMs: number;
  private readonly readsPerTick: number;
  private readonly now: () => number;
  private readonly log: (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

  constructor(opts: HeadChecksOptions) {
    const rereadMs = opts.rereadMs ?? HEAD_CHECKS_REREAD_MS;
    if (!Number.isSafeInteger(rereadMs) || rereadMs <= 0 || rereadMs > MAX_REREAD_MS) {
      throw new Error(`HeadChecksWatch: rereadMs must be whole milliseconds from 1 to ${String(MAX_REREAD_MS)}, got ${String(rereadMs)}`);
    }
    const readsPerTick = opts.readsPerTick ?? HEAD_CHECKS_READS_PER_TICK;
    if (!Number.isSafeInteger(readsPerTick) || readsPerTick <= 0) {
      throw new Error(`HeadChecksWatch: readsPerTick must be a positive whole number, got ${String(readsPerTick)}`);
    }
    this.ledger = opts.ledger;
    this.host = opts.host;
    this.fullVerifyDeclared = opts.fullVerifyDeclared;
    this.rereadMs = rereadMs;
    this.readsPerTick = readsPerTick;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
  }

  beginTick(): HeadChecksTick {
    return { reads: 0 };
  }

  /** The approved round this lane's head waits on, when a read is due. */
  private due(input: HeadChecksConsideration): { readonly sha: string; readonly roundId: string } | null {
    const { pull, state, lane } = input;
    if (pull === null || pull.merged || pull.state !== 'open' || pull.headSha === null) return null;
    const sha = pull.headSha;
    // A head with check runs is decided by them (the existing rule).
    if (state.sha !== sha || state.ci !== null) return null;
    if (this.ledger.getJob(lane.jobId)?.status !== 'in-review') return null;
    const round = approvedRoundAtHead(this.ledger, lane.jobId, sha);
    if (round === null) return null;
    const last = readHeadChecksRecord(this.ledger.latestJobEvent(lane.jobId, HEAD_CHECKS_EVENT));
    if (last !== null && last.sha === sha && last.roundId === round.id && last.seq > round.verdictSeq) {
      // Counts only grow: a head that reported anything, or more than a
      // page, never reads as `none` again.
      if (last.outcome !== 'none') return null;
      const at = Date.parse(last.at);
      if (Number.isFinite(at) && this.now() - at < this.rereadMs) return null;
    }
    return { sha, roundId: round.id };
  }

  async consider(tick: HeadChecksTick, input: HeadChecksConsideration): Promise<void> {
    const due = this.due(input);
    if (due === null) return;
    if (tick.reads >= this.readsPerTick) return; // read on a later tick
    const { lane } = input;
    const fullVerify = this.fullVerifyDeclared({ jobId: lane.jobId, sha: due.sha });
    if (fullVerify === null) return;
    tick.reads += 1;
    let checks: GhHeadChecks;
    try {
      checks = await input.call(`head checks ${repoFullName(lane.repo)}@${due.sha.slice(0, 12)}`, () => this.host.readHeadChecks({ repo: lane.repo, sha: due.sha }));
    } catch (error) {
      if (error instanceof GhBudgetExceededError || error instanceof GhRateLimitedError) throw error;
      // Nothing recorded: the lane stays due and is read on the next tick.
      this.log('warn', 'head checks: the read failed; nothing recorded, read again next tick', {
        job: lane.jobId, sha: due.sha, error: String(error).slice(0, 300),
      });
      return;
    }
    // The job may have moved on while the read was out.
    if (this.ledger.getJob(lane.jobId)?.status !== 'in-review') return;
    const round = approvedRoundAtHead(this.ledger, lane.jobId, due.sha);
    if (round === null || round.id !== due.roundId) return;
    const outcome = headChecksOutcome(checks);
    this.ledger.appendCustomEvent({
      kind: HEAD_CHECKS_EVENT,
      jobId: lane.jobId,
      payload: {
        repo: repoFullName(lane.repo),
        pr_number: input.pull?.number ?? null,
        pr_url: input.pull?.url ?? null,
        sha: due.sha,
        round_id: due.roundId,
        outcome,
        check_runs: checks.checkRunTotal,
        statuses: checks.statusTotal,
        full_verify: fullVerify ? 'declared' : 'none',
        reread_ms: this.rereadMs,
      },
    });
  }
}
