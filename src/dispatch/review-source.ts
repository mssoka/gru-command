import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { devNull } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { repositoryGitEnv, reviewDiffArgv, reviewDiffEnv } from '../git-env.js';
import { githubCommitStatusPath, isGitHubRemote } from './review-path.js';
import { RecordNotFound, type LedgerApi, type StandingScopeFailure } from '../ledger/api.js';
import { isJobTerminal } from '../ledger/states.js';
import { isReportDeliverable } from '../ledger/obligations.js';
import { hasLineUnsafe, lineSafeLiteral } from './line-safe.js';
import { LANE_BASE_BRANCH_EVENT, type WorktreeLane } from './worktree-port.js';
import { compileCaptureGlob, type CaptureGlob } from '../media/capture-paths.js';
import { blindCoverageOf } from './blind-review.js';
import { DEFAULT_MANIFEST_REVIEW, MANIFEST_DIR, MANIFEST_FILE, parseWorktreeManifest, type ManifestReview } from '../worktrees/manifest.js';
import { CI_BRANCH_STATE_EVENT, CI_FAILED_EVENT, CI_GREEN_EVENT, renderRecordedCiEvidence } from '../review-inputs/ci-evidence.js';
import { checkPrEvidence, PR_EVIDENCE_OPT_OUT, prBodyCountExceedsRollup, prBodyOptsOut, rollupFromCiRecord, type PrEvidenceFinding } from '../review-inputs/pr-evidence.js';
import { deliveryCounts } from './review-request.js';

/**
 * Review-source preflight (issue #317). A report-review job is admitted
 * only after the ACTUAL object store it will review from — the repository
 * the worktree manager branches in, or a validated immutable source
 * package — has proven it holds the exact target commit, the focused-delta
 * base and range, and every required content input. Repository basename,
 * origin equality, advertised metadata and a clean HEAD prove nothing: two
 * clones of one origin can differ by exactly the commits under review.
 *
 * A preflight failure is a named refusal BEFORE any job row, worktree or
 * reviewer spawn: never a no-findings report, a completed review, or
 * authority for an automatic retry. The one repair is explicit and
 * commissioner-authorized: a source package pinned by sha256 is verified
 * as a git bundle and fetched into the SELECTED repository's object store
 * only (a private ref, never a checkout, reset or unrelated worktree).
 */

/** Lenses that may declare required inputs. Blind-isolated lenses never
 * receive claims inputs (blind isolation is governed separately, #316). */
export const REVIEW_INPUT_LENSES = ['claims'] as const;
export type ReviewInputLens = (typeof REVIEW_INPUT_LENSES)[number];

export interface ReviewRequiredInput {
  /** Repo-relative path that must exist as a file in the target tree. */
  readonly path: string;
  readonly lens: ReviewInputLens;
}

export interface ReviewSourcePackage {
  /** Absolute path of a git bundle holding the target. */
  readonly path: string;
  /** Pinned content hash: the package is immutable or it is refused. */
  readonly sha256: string;
}

export interface ReviewSourceRequest {
  readonly jobId: string;
  readonly repoPath: string;
  /** Exact commit (hex object id, abbreviated or full). */
  readonly targetSha: string;
  /** Focused-delta base: the range reviewed is `targetBase..targetSha`. */
  readonly targetBase?: string;
  readonly requiredInputs?: readonly ReviewRequiredInput[];
  readonly sourcePackage?: ReviewSourcePackage;
}

export interface ReviewBoundInput {
  readonly path: string;
  readonly lens: ReviewInputLens;
  readonly blob: string;
}

export interface ReviewSourceBinding {
  /** Canonical git common directory of the selected object store. */
  readonly objectStore: string;
  readonly repoPath: string;
  readonly targetSha: string;
  readonly targetBase: string | null;
  /** Commits in `targetBase..targetSha`; null when no base was named. */
  readonly rangeCommits: number | null;
  readonly inputs: readonly ReviewBoundInput[];
  readonly source: 'repository' | 'source-package';
  readonly packageSha256: string | null;
}

export type ReviewSourcePreflight = (request: ReviewSourceRequest) => ReviewSourceBinding;

/** The named boundary error: the selected source cannot provide what the
 * review names. Carries every concrete problem and the remedy. */
export class ReviewSourceUnavailableError extends Error {
  readonly problems: readonly string[];
  constructor(jobId: string, repoPath: string, problems: readonly string[], remedy: string) {
    super(
      `review source preflight refused job "${jobId}" — the object store of ${repoPath} cannot provide the review inputs: ` +
        `${problems.join('; ')}. No minion was spawned and no review ran; ${remedy}`,
    );
    this.name = 'ReviewSourceUnavailableError';
    this.problems = problems;
  }
}

const HEX_OBJECT_ID = /^[0-9a-f]{7,64}$/iu;
const SHA256_HEX = /^[0-9a-f]{64}$/iu;
const REMEDY_NO_PACKAGE =
  'dispatch to the repository that holds the commits, or re-dispatch with an explicit source_package ' +
  '({path, sha256} of a git bundle) authorizing a repair; this refusal is not a completed review and is not retried automatically';

/** Inherited repository-selection variables must never redirect the probe
 * away from the repository the caller named. */
function cleanGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) {
    delete env[key];
  }
  return env;
}

function git(cwd: string, args: readonly string[]): { readonly ok: boolean; readonly out: string; readonly err: string } {
  const result = spawnSync('git', args, { cwd, encoding: 'utf-8', env: cleanGitEnv(), maxBuffer: 64 * 1024 * 1024 });
  return {
    ok: result.error === undefined && result.status === 0,
    out: (result.stdout ?? '').trim(),
    err: (result.error?.message ?? result.stderr ?? '').trim(),
  };
}

interface Inspection {
  readonly problems: readonly string[];
  readonly targetSha: string | null;
  readonly targetBase: string | null;
  readonly rangeCommits: number | null;
  readonly inputs: readonly ReviewBoundInput[];
}

function resolveCommit(cwd: string, rev: string): string | null {
  const result = git(cwd, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
  return result.ok && result.out !== '' ? result.out : null;
}

function inspect(storeDir: string, request: ReviewSourceRequest): Inspection {
  const problems: string[] = [];
  const target = resolveCommit(storeDir, request.targetSha);
  if (target === null) {
    problems.push(`target commit ${request.targetSha} is not in the object store`);
  } else if (!git(storeDir, ['rev-list', '--objects', '--missing=error', '--max-count=1', target]).ok) {
    problems.push(`target commit ${target} is present but its tree is incomplete (missing objects)`);
  }
  let base: string | null = null;
  let rangeCommits: number | null = null;
  if (request.targetBase !== undefined) {
    base = resolveCommit(storeDir, request.targetBase);
    if (base === null) {
      problems.push(`focused-delta base ${request.targetBase} is not in the object store`);
    } else if (target !== null) {
      const range = `${base}..${target}`;
      const walk = git(storeDir, ['rev-list', '--objects', '--missing=error', '--count', range]);
      const count = git(storeDir, ['rev-list', '--count', range]);
      if (!walk.ok || !count.ok) {
        problems.push(`range ${request.targetBase}..${request.targetSha} cannot be walked (invalid revision range or missing objects)`);
      } else if (Number(count.out) === 0) {
        problems.push(`range ${request.targetBase}..${request.targetSha} contains no commits to review`);
      } else {
        rangeCommits = Number(count.out);
      }
    }
  }
  const inputs: ReviewBoundInput[] = [];
  if (target !== null) {
    for (const input of request.requiredInputs ?? []) {
      const spec = `${target}:${input.path}`;
      const blob = git(storeDir, ['rev-parse', '--verify', '--quiet', spec]);
      const kind = blob.ok ? git(storeDir, ['cat-file', '-t', blob.out]) : null;
      if (!blob.ok || kind === null || !kind.ok || kind.out !== 'blob') {
        problems.push(`required ${input.lens} input ${input.path} is not a file in the target tree`);
      } else {
        inputs.push({ path: input.path, lens: input.lens, blob: blob.out });
      }
    }
  }
  return { problems, targetSha: target, targetBase: base, rangeCommits, inputs };
}

/** The blob a commit's tree holds at a path, or null (absent, not a file). */
export function targetBlob(storeDir: string, commit: string, path: string): string | null {
  const blob = git(storeDir, ['rev-parse', '--verify', '--quiet', `${commit}:${path}`]);
  if (!blob.ok || blob.out === '') return null;
  const kind = git(storeDir, ['cat-file', '-t', blob.out]);
  return kind.ok && kind.out === 'blob' ? blob.out : null;
}

/** The full commit a revision names in the store, or null. */
export function storeCommit(storeDir: string, rev: string): string | null {
  return resolveCommit(storeDir, rev);
}

/** A blob's exact text at a commit's path, or null (absent, not a file,
 * unreadable). */
export function blobText(storeDir: string, commit: string, path: string): string | null {
  const result = spawnSync('git', ['cat-file', 'blob', `${commit}:${path}`], { cwd: storeDir, encoding: 'utf-8', env: cleanGitEnv(), maxBuffer: 64 * 1024 * 1024 });
  return result.error !== undefined || result.status !== 0 ? null : result.stdout;
}

/** Whether `base` is `target` or one of its ancestors in the store. */
export function isAncestorCommit(storeDir: string, base: string, target: string): boolean {
  const result = spawnSync('git', ['merge-base', '--is-ancestor', base, target], { cwd: storeDir, encoding: 'utf-8', env: cleanGitEnv() });
  return result.error === undefined && result.status === 0;
}

/** Every path `base..target` changes (renames as a deletion plus an
 * addition, a moved submodule pointer included whatever the machine's or the
 * change's git settings say), or null when the range cannot be read. */
export function changedPaths(storeDir: string, base: string, target: string): ReadonlySet<string> | null {
  const result = spawnSync('git', reviewDiffArgv(['--name-only', '--no-renames', '-z', base, target]), {
    cwd: storeDir, encoding: 'utf-8', env: reviewDiffEnv(cleanGitEnv()), maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error !== undefined || result.status !== 0) return null;
  return new Set((result.stdout ?? '').split('\0').filter((path) => path !== ''));
}

/** Verify the pinned bundle and fetch it into the selected repository. */
function repairFromPackage(request: ReviewSourceRequest, pkg: ReviewSourcePackage, repoDir: string): string[] {
  if (!SHA256_HEX.test(pkg.sha256)) return [`source package sha256 must be 64 hex characters`];
  if (!existsSync(pkg.path)) return [`source package ${pkg.path} does not exist`];
  const digest = createHash('sha256').update(readFileSync(pkg.path)).digest('hex');
  if (digest !== pkg.sha256.toLowerCase()) {
    return [`source package ${pkg.path} hash ${digest} does not match the pinned sha256 ${pkg.sha256.toLowerCase()} (not immutable)`];
  }
  const verified = git(repoDir, ['bundle', 'verify', pkg.path]);
  if (!verified.ok) return [`source package ${pkg.path} failed git bundle verify: ${verified.err.split('\n').pop() ?? ''}`];
  const heads = git(repoDir, ['bundle', 'list-heads', pkg.path]);
  const wanted = request.targetSha.toLowerCase();
  const carrier = heads.out
    .split('\n')
    .map((line) => line.trim().split(/\s+/u))
    .find(([oid, ref]) => oid !== undefined && ref !== undefined && oid.toLowerCase().startsWith(wanted));
  if (!carrier?.[1]) return [`source package ${pkg.path} carries no ref at target ${request.targetSha}`];
  const fetched = git(repoDir, ['fetch', '--quiet', '--no-tags', pkg.path, `${carrier[1]}:refs/gru/review-source/${request.jobId}`]);
  if (!fetched.ok) return [`fetching source package ${pkg.path} failed: ${fetched.err.split('\n').pop() ?? ''}`];
  return [];
}

/** The production preflight: git against the actual selected repository. */
export const gitReviewSourcePreflight: ReviewSourcePreflight = (request) => {
  if (!HEX_OBJECT_ID.test(request.targetSha)) {
    throw new ReviewSourceUnavailableError(request.jobId, request.repoPath, [`target_sha "${request.targetSha}" is not an exact commit id`], REMEDY_NO_PACKAGE);
  }
  if (request.targetBase !== undefined && !HEX_OBJECT_ID.test(request.targetBase)) {
    throw new ReviewSourceUnavailableError(request.jobId, request.repoPath, [`target_base "${request.targetBase}" is not an exact commit id`], REMEDY_NO_PACKAGE);
  }
  if (!existsSync(request.repoPath)) {
    throw new ReviewSourceUnavailableError(request.jobId, request.repoPath, ['repository path does not exist'], REMEDY_NO_PACKAGE);
  }
  const identity = git(request.repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!identity.ok) {
    throw new ReviewSourceUnavailableError(request.jobId, request.repoPath, ['path is not a git repository'], REMEDY_NO_PACKAGE);
  }
  const objectStore = realpathSync(identity.out);
  let source: ReviewSourceBinding['source'] = 'repository';
  let result = inspect(request.repoPath, request);
  if (result.problems.length > 0 && request.sourcePackage !== undefined) {
    const repairProblems = repairFromPackage(request, request.sourcePackage, request.repoPath);
    if (repairProblems.length > 0) {
      throw new ReviewSourceUnavailableError(request.jobId, request.repoPath, [...result.problems, ...repairProblems], 'the authorized source package could not repair the source; fix the package or the repository and re-dispatch explicitly');
    }
    source = 'source-package';
    result = inspect(request.repoPath, request);
  }
  if (result.problems.length > 0 || result.targetSha === null) {
    throw new ReviewSourceUnavailableError(
      request.jobId,
      request.repoPath,
      result.problems,
      request.sourcePackage === undefined ? REMEDY_NO_PACKAGE : 'even after the authorized source package repair; fix the package and re-dispatch explicitly',
    );
  }
  return {
    objectStore,
    repoPath: request.repoPath,
    targetSha: result.targetSha,
    targetBase: result.targetBase,
    rangeCommits: result.rangeCommits,
    inputs: result.inputs,
    source,
    packageSha256: source === 'source-package' && request.sourcePackage !== undefined ? request.sourcePackage.sha256.toLowerCase() : null,
  };
};

/** The reviewer lane must share the exact object store the preflight
 * proved — never "whatever happens to be in the reviewer worktree". */
export function assertLaneUsesBoundStore(jobId: string, binding: ReviewSourceBinding, lanePath: string): void {
  const lane = git(lanePath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const laneStore = lane.ok ? realpathSync(lane.out) : null;
  if (laneStore !== binding.objectStore) {
    throw new ReviewSourceUnavailableError(
      jobId,
      binding.repoPath,
      [`reviewer worktree ${lanePath} uses object store ${laneStore ?? 'unknown'}, not the verified ${binding.objectStore}`],
      'the lane was swept; no review ran',
    );
  }
}

/** The objects among `objects` that a lane's checkout cannot read as the
 * named type (`git cat-file --batch-check`). The objects, not the store's
 * path, are the identity: a moved repository whose lane was repaired still
 * reads them. A git failure is a fault and throws with git's own text. */
export function laneMissingObjects(lanePath: string, objects: readonly { readonly oid: string; readonly type: 'commit' | 'blob' }[]): readonly string[] {
  const result = spawnSync('git', ['cat-file', '--batch-check'], {
    cwd: lanePath, encoding: 'utf-8', env: cleanGitEnv(), input: objects.map(({ oid }) => `${oid}\n`).join(''), maxBuffer: 1024 * 1024,
  });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`git cannot read lane ${lanePath}: ${(result.error?.message ?? result.stderr ?? '').trim() || `exit ${String(result.status)}`}`);
  }
  const lines = (result.stdout ?? '').split('\n');
  return objects.filter((object, index) => lines[index]?.split(' ')[1] !== object.type).map(({ oid }) => oid);
}

/** What the REVIEW SOURCE block binds: the target, range and inputs. */
export type ReviewSourceBlock = Pick<ReviewSourceBinding, 'targetSha' | 'targetBase' | 'rangeCommits' | 'inputs'>;

/** A job's verified review source record cannot be read back. */
export class ReviewSourceRecordError extends Error {
  constructor(message: string) { super(message); this.name = 'ReviewSourceRecordError'; }
}

/** The review source a job's dispatch verified, read back from its durable
 * `job.review-source-verified` record so a fresh session on the same lane
 * is bound to the same objects. null = no preflight ran for the job; a
 * malformed record throws ReviewSourceRecordError. */
export function verifiedReviewSource(ledger: Pick<LedgerApi, 'latestJobEvent'>, jobId: string): ReviewSourceBlock | null {
  const event = ledger.latestJobEvent(jobId, 'job.review-source-verified');
  if (event === null) return null;
  const payload = event.payload as { target_sha?: unknown; target_base?: unknown; range_commits?: unknown; inputs?: unknown };
  const inputs = Array.isArray(payload.inputs) ? payload.inputs as readonly Partial<Record<keyof ReviewBoundInput, unknown>>[] : null;
  if (typeof payload.target_sha !== 'string' || (payload.target_base !== null && typeof payload.target_base !== 'string') ||
      (payload.range_commits !== null && typeof payload.range_commits !== 'number') || inputs === null ||
      !inputs.every((input) => typeof input.path === 'string' && typeof input.blob === 'string' &&
        (REVIEW_INPUT_LENSES as readonly unknown[]).includes(input.lens))) {
    throw new ReviewSourceRecordError(`job "${jobId}": its verified review source record (event ${String(event.seq)}) is malformed — the reviewer's source cannot be re-bound`);
  }
  return {
    targetSha: payload.target_sha,
    targetBase: payload.target_base,
    rangeCommits: payload.range_commits,
    inputs: inputs.map((input) => ({ path: input.path as string, lens: input.lens as ReviewInputLens, blob: input.blob as string })),
  };
}

/** Briefing block binding the exact target/range/inputs for the reviewer. */
export function renderReviewSourceBlock(binding: ReviewSourceBlock): readonly string[] {
  return [
    'REVIEW SOURCE (preflight-verified in the object store this worktree uses):',
    `Target commit: ${binding.targetSha}`,
    ...(binding.targetBase === null
      ? []
      : [`Range: ${binding.targetBase}..${binding.targetSha} (${binding.rangeCommits} commits)`]),
    ...binding.inputs.map(
      (input) => `Required ${input.lens} input: ${input.path} @ ${binding.targetSha} (blob ${input.blob}) — for ${input.lens}-needed lenses only`,
    ),
    'Read these exact objects (git show / git diff by sha); do not substitute the worktree checkout.',
  ];
}

// ---------------------------------------------------------------------------
// Incremental rounds (#636) and finding classes (#634)
// ---------------------------------------------------------------------------

/** What a lens finding is about (#634). `behaviour`: the code does the wrong
 * thing. `evidence`: the record does not match the code (counts, cited
 * names, docs). `process`: scope or manifest hygiene. */
export const REVIEW_FINDING_CLASSES = ['behaviour', 'evidence', 'process'] as const;
export type ReviewFindingClass = (typeof REVIEW_FINDING_CLASSES)[number];

/** Anchors for an evidence finding about a record outside the tree. */
export const REVIEW_RECORD_ANCHORS = ['record:pr-body', 'record:spec', 'record:triage-log'] as const;

/** Bounds on a `review_delta`: the prior findings and the delta's files are
 * rendered verbatim into the brief, so their count and size are capped. A
 * round that would exceed them reviews the whole change instead. */
export const REVIEW_DELTA_MAX_ROUND = 1000;
export const REVIEW_DELTA_MAX_PRIOR_FINDINGS = 64;
export const REVIEW_DELTA_MAX_PATHS = 500;
export const REVIEW_FINDING_ID_MAX_LENGTH = 64;
export const REVIEW_FINDING_ANCHOR_MAX_LENGTH = 512;
export const REVIEW_FINDING_CLAIM_MAX_LENGTH = 500;

/** One finding of an earlier round, as the commissioner's triage logged it. */
export interface ReviewPriorFinding {
  /** The triage row's id, unique within the delta. */
  readonly id: string;
  /** `path`, `path:line` or `path:line-line` (repo-relative), or one of
   * REVIEW_RECORD_ANCHORS for a record outside the tree. */
  readonly anchor: string;
  readonly class: ReviewFindingClass;
  /** One line: what the finding claimed. */
  readonly claim: string;
}

/** #703: what a review after the first is. A `round` is a full round: the
 * lens reviews everything since the last head it covered (#636). A
 * `fix-check` is a focused check of the one commit that fixes a round's
 * findings, sent only to the lenses whose findings it answers; the coverage
 * it gives is named `fix-check`, never a round's. */
export const REVIEW_DELTA_KINDS = ['round', 'fix-check'] as const;
export type ReviewDeltaKind = (typeof REVIEW_DELTA_KINDS)[number];

/** #703: bounds on a fix-check's `outside_reviewed`, whose paths are
 * rendered into the brief and whose reasons stay on the record. */
export const REVIEW_OUTSIDE_REVIEWED_MAX = 64;
export const REVIEW_OUTSIDE_REASON_MAX_LENGTH = 500;

/** #703: a file a fix commit changes outside the change the round reviewed,
 * named with the commissioner's reason why it changes no behaviour (a
 * regression test, say). Every lens sees the path and judges the file for
 * itself; the reason stays on the record for the handoff, never in a brief. */
export interface ReviewOutsideReviewed {
  /** Repo-relative path, exactly as git lists it. */
  readonly path: string;
  /** One line: why the file changes no behaviour. */
  readonly reason: string;
}

/** A review round after the first (#636), as the commissioner names it. */
export interface ReviewDelta {
  /** 2 or more: round 1 reviews the whole change and carries no delta. */
  readonly round: number;
  /** The head this lens last reviewed with counted coverage; the round
   * reviews `lastReviewedSha..targetSha`. */
  readonly lastReviewedSha: string;
  /** The earlier findings to re-check; empty for none (always empty for a
   * blind lens, which never receives a prior assessment). */
  readonly priorFindings: readonly ReviewPriorFinding[];
  /** #703: a full round (the default) or a focused check of one fix commit. */
  readonly kind: ReviewDeltaKind;
  /** #703: a fix-check's files outside the reviewed change; empty otherwise. */
  readonly outsideReviewed: readonly ReviewOutsideReviewed[];
}

/** A review delta as a caller hands it in: `kind` defaults to a full round
 * and `outsideReviewed` to none. */
export type ReviewDeltaRequest = Omit<ReviewDelta, 'kind' | 'outsideReviewed'> & {
  readonly kind?: ReviewDeltaKind;
  readonly outsideReviewed?: readonly ReviewOutsideReviewed[];
};

/** #703: the fix-check's standing, as admission proved it: the head a full
 * round reviewed that it stands on, and the carried receipt (#644) that
 * brought that coverage to the head it starts from, if one did. */
export interface ReviewFixCheckStanding {
  readonly roundHead: string;
  readonly carryReceipt: number | null;
}

/** A review delta bound to the verified object store: what the brief shows
 * and the `job.review-delta-bound` record keeps for a fresh session. */
export interface ReviewDeltaBinding {
  readonly round: number;
  /** Full oid of the last reviewed head (the verified target_base). */
  readonly lastReviewedSha: string;
  /** Full oid of the new head (the verified target). */
  readonly targetSha: string;
  readonly rangeCommits: number;
  /** Exactly the paths `lastReviewedSha..targetSha` changes, sorted. */
  readonly deltaPaths: readonly string[];
  readonly priorFindings: readonly ReviewPriorFinding[];
  readonly kind: ReviewDeltaKind;
  readonly outsideReviewed: readonly ReviewOutsideReviewed[];
  /** A fix-check's standing; null for a round. */
  readonly fixCheck: ReviewFixCheckStanding | null;
}

/** The named boundary error for a malformed or unusable `review_delta`. */
export class ReviewDeltaError extends Error {
  constructor(message: string) { super(message); this.name = 'ReviewDeltaError'; }
}

/** The embedding wired no review-source preflight, so a review that names
 * its source (a base, inputs, a package, a delta) cannot be proven. */
export class ReviewSourceUnwiredError extends Error {
  constructor(message: string) { super(message); this.name = 'ReviewSourceUnwiredError'; }
}

export const REVIEW_DELTA_EVENT = 'job.review-delta-bound';

const FINDING_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const ANCHOR_LINES = /^([^:]+):([1-9][0-9]{0,8})(?:-([1-9][0-9]{0,8}))?$/u;

function isRecordAnchor(anchor: string): boolean {
  return (REVIEW_RECORD_ANCHORS as readonly string[]).includes(anchor);
}

/** The repo path an anchor names (its `:line` or `:line-line` dropped), or
 * null for a record anchor outside the tree. */
export function anchorPath(anchor: string): string | null {
  if (isRecordAnchor(anchor)) return null;
  return ANCHOR_LINES.exec(anchor)?.[1] ?? anchor;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refuseUnknown(where: string, rest: Record<string, unknown>): void {
  const [extra] = Object.keys(rest);
  if (extra !== undefined) throw new ReviewDeltaError(`${where} has unknown field "${extra}"`);
}

/** The anchor's problem, or null: a record anchor, or a repo-relative path
 * inside the repository with an optional `:line` or `:line-line`, on one
 * line. Any other `:` suffix is refused, so a path holding a colon cannot be
 * anchored. */
function anchorProblem(anchor: string): string | null {
  if (anchor.length > REVIEW_FINDING_ANCHOR_MAX_LENGTH) return `is longer than ${REVIEW_FINDING_ANCHOR_MAX_LENGTH} characters`;
  if (hasLineUnsafe(anchor)) return 'holds a control, separator or other line-unsafe character';
  if (anchor.trim() !== anchor) return 'must not start or end with whitespace';
  if (isRecordAnchor(anchor)) return null;
  let path = anchor;
  if (anchor.includes(':')) {
    const lines = ANCHOR_LINES.exec(anchor);
    if (lines === null) {
      return `must be path, path:line or path:line-line (lines are positive integers), or one of ${REVIEW_RECORD_ANCHORS.join('|')} (got ${lineSafeLiteral(anchor)})`;
    }
    if (lines[3] !== undefined && Number(lines[3]) < Number(lines[2])) return `names the line range ${lines[2]}-${lines[3]}, which ends before it starts`;
    path = lines[1]!;
  }
  if (path.startsWith('/') || path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return `must be a repo-relative path inside the repository (got ${lineSafeLiteral(anchor)})`;
  }
  return null;
}

/** Validate a review delta's values (any caller: the HTTP parse below and
 * `DispatchService.dispatch` both run it). Fails loud on the first problem,
 * naming the wire field. */
export function checkReviewDelta(delta: {
  readonly round: unknown;
  readonly lastReviewedSha: unknown;
  readonly priorFindings: unknown;
  /** Absent: a full round. */
  readonly kind?: unknown;
  /** Absent: none. */
  readonly outsideReviewed?: unknown;
}): ReviewDelta {
  const { round, lastReviewedSha, priorFindings } = delta;
  const kind = delta.kind === undefined ? 'round' : delta.kind;
  if (typeof kind !== 'string' || !(REVIEW_DELTA_KINDS as readonly string[]).includes(kind)) {
    throw new ReviewDeltaError(
      `review_delta.kind must be one of ${REVIEW_DELTA_KINDS.join('|')} (got ${JSON.stringify(kind)}) — ` +
        '"round" reviews everything since the last head the lens covered; "fix-check" checks one fix commit against the findings it answers',
    );
  }
  if (typeof round !== 'number' || !Number.isInteger(round) || round < 2 || round > REVIEW_DELTA_MAX_ROUND) {
    throw new ReviewDeltaError(
      `review_delta.round must be an integer from 2 to ${REVIEW_DELTA_MAX_ROUND} (got ${JSON.stringify(round ?? null)}) — round 1 reviews the whole change and carries no review_delta`,
    );
  }
  if (typeof lastReviewedSha !== 'string' || !HEX_OBJECT_ID.test(lastReviewedSha.trim())) {
    throw new ReviewDeltaError(`review_delta.last_reviewed_sha must be an exact commit id (7-64 hex characters), the head the previous round reviewed`);
  }
  if (!Array.isArray(priorFindings)) throw new ReviewDeltaError('review_delta.prior_findings must be an array');
  if (priorFindings.length > REVIEW_DELTA_MAX_PRIOR_FINDINGS) {
    throw new ReviewDeltaError(
      `review_delta.prior_findings carries ${priorFindings.length} findings; at most ${REVIEW_DELTA_MAX_PRIOR_FINDINGS} are accepted — ` +
        'with more, review the whole change as a first round (no review_delta) rather than drop any',
    );
  }
  const seen = new Set<string>();
  const findings = (priorFindings as readonly unknown[]).map((entry, index): ReviewPriorFinding => {
    const where = `review_delta.prior_findings[${index}]`;
    if (!isRecord(entry)) throw new ReviewDeltaError(`${where} must be an object {id, anchor, class, claim}`);
    const { id, anchor, class: findingClass, claim } = entry;
    if (typeof id !== 'string' || id.length > REVIEW_FINDING_ID_MAX_LENGTH || !FINDING_ID.test(id)) {
      throw new ReviewDeltaError(`${where}.id must be 1-${REVIEW_FINDING_ID_MAX_LENGTH} characters of letters, digits, ".", "_" or "-", starting with a letter or digit`);
    }
    if (seen.has(id)) throw new ReviewDeltaError(`${where}.id "${id}" repeats an earlier finding's id; each prior finding needs its own`);
    seen.add(id);
    if (typeof anchor !== 'string' || anchor === '') {
      throw new ReviewDeltaError(`${where}.anchor must be a non-empty string: path, path:line, path:line-line or a record anchor`);
    }
    const problem = anchorProblem(anchor);
    if (problem !== null) throw new ReviewDeltaError(`${where}.anchor ${problem}`);
    if (typeof findingClass !== 'string' || !(REVIEW_FINDING_CLASSES as readonly string[]).includes(findingClass)) {
      throw new ReviewDeltaError(`${where}.class must be one of ${REVIEW_FINDING_CLASSES.join('|')} (got ${JSON.stringify(findingClass ?? null)})`);
    }
    if (typeof claim !== 'string' || claim.trim() === '') throw new ReviewDeltaError(`${where}.claim must be a non-empty string`);
    if (claim.length > REVIEW_FINDING_CLAIM_MAX_LENGTH) throw new ReviewDeltaError(`${where}.claim is longer than ${REVIEW_FINDING_CLAIM_MAX_LENGTH} characters`);
    if (hasLineUnsafe(claim)) throw new ReviewDeltaError(`${where}.claim must be one line with no control, separator or other line-unsafe character`);
    return { id, anchor, class: findingClass as ReviewFindingClass, claim: claim.trim() };
  });
  return {
    round, lastReviewedSha: lastReviewedSha.trim(), priorFindings: findings,
    kind: kind as ReviewDeltaKind, outsideReviewed: checkOutsideReviewed(kind as ReviewDeltaKind, delta.outsideReviewed),
  };
}

/** #703: a fix-check's `outside_reviewed`: at most
 * {@link REVIEW_OUTSIDE_REVIEWED_MAX} entries, each a repo-relative path
 * named once with a one-line reason. A round names none: it reviews
 * everything since the lens's last head anyway. */
function checkOutsideReviewed(kind: ReviewDeltaKind, raw: unknown): readonly ReviewOutsideReviewed[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new ReviewDeltaError('review_delta.outside_reviewed must be an array');
  if (raw.length === 0) return [];
  if (kind !== 'fix-check') {
    throw new ReviewDeltaError('review_delta.outside_reviewed applies to a fix-check only: a round reviews every file since the last head the lens covered');
  }
  if (raw.length > REVIEW_OUTSIDE_REVIEWED_MAX) {
    throw new ReviewDeltaError(
      `review_delta.outside_reviewed names ${raw.length} files; at most ${REVIEW_OUTSIDE_REVIEWED_MAX} are accepted — a fix that reaches that far earns a full round`,
    );
  }
  const seen = new Set<string>();
  return (raw as readonly unknown[]).map((entry, index): ReviewOutsideReviewed => {
    const where = `review_delta.outside_reviewed[${index}]`;
    if (!isRecord(entry)) throw new ReviewDeltaError(`${where} must be an object {path, reason}`);
    const { path, reason } = entry;
    if (typeof path !== 'string' || path === '') throw new ReviewDeltaError(`${where}.path must be a non-empty repo-relative path`);
    const problem = outsidePathProblem(path);
    if (problem !== null) throw new ReviewDeltaError(`${where}.path ${problem}`);
    if (seen.has(path)) throw new ReviewDeltaError(`${where}.path "${path}" is named twice; name each file once`);
    seen.add(path);
    if (typeof reason !== 'string' || reason.trim() === '') {
      throw new ReviewDeltaError(`${where}.reason must say why the file changes no behaviour (for example "regression test for R1-E1")`);
    }
    if (reason.length > REVIEW_OUTSIDE_REASON_MAX_LENGTH) throw new ReviewDeltaError(`${where}.reason is longer than ${REVIEW_OUTSIDE_REASON_MAX_LENGTH} characters`);
    if (hasLineUnsafe(reason)) throw new ReviewDeltaError(`${where}.reason must be one line with no control, separator or other line-unsafe character`);
    return { path, reason: reason.trim() };
  });
}

/** A named file's problem, or null: a repo-relative path inside the
 * repository, on one line, within the anchor length bound. */
function outsidePathProblem(path: string): string | null {
  if (path.length > REVIEW_FINDING_ANCHOR_MAX_LENGTH) return `is longer than ${REVIEW_FINDING_ANCHOR_MAX_LENGTH} characters`;
  if (hasLineUnsafe(path)) return 'holds a control, separator or other line-unsafe character';
  if (path.trim() !== path) return 'must not start or end with whitespace';
  if (path.startsWith('/') || path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return `must be a repo-relative path inside the repository (got ${lineSafeLiteral(path)})`;
  }
  return null;
}

/** Parse the HTTP `review_delta` — `{round, last_reviewed_sha,
 * prior_findings?: [{id, anchor, class, claim}]}`. Present-but-malformed
 * fields fail loud; an absent or empty `prior_findings` is none. */
export function parseReviewDelta(raw: unknown): ReviewDelta {
  if (!isRecord(raw)) throw new ReviewDeltaError('review_delta must be an object {round, last_reviewed_sha, prior_findings?}');
  const { round, last_reviewed_sha: lastReviewedSha, prior_findings: priorFindings, kind, outside_reviewed: outsideReviewed, ...rest } = raw;
  refuseUnknown('review_delta', rest);
  if (outsideReviewed !== undefined && Array.isArray(outsideReviewed)) {
    outsideReviewed.forEach((entry: unknown, index) => {
      if (!isRecord(entry)) return;
      refuseUnknown(`review_delta.outside_reviewed[${index}]`, Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'path' && key !== 'reason')));
    });
  }
  if (priorFindings !== undefined && !Array.isArray(priorFindings)) {
    throw new ReviewDeltaError('review_delta.prior_findings must be an array when supplied');
  }
  const findings = ((priorFindings ?? []) as readonly unknown[]).map((entry, index) => {
    if (!isRecord(entry)) return entry;
    const { id, anchor, class: findingClass, claim, ...extra } = entry;
    refuseUnknown(`review_delta.prior_findings[${index}]`, extra);
    return { id, anchor, class: findingClass, claim };
  });
  return checkReviewDelta({
    round, lastReviewedSha, priorFindings: findings,
    ...(kind !== undefined ? { kind } : {}),
    ...(outsideReviewed !== undefined ? { outsideReviewed } : {}),
  });
}

/** Refuse, before the preflight runs, a round whose new head is its last
 * reviewed head or an earlier one: there is nothing new to review, and the
 * preflight would only report an empty range (or attempt a package repair).
 * Heads the repository cannot resolve are left to the preflight's report.
 * #703: when the head is one a fix-check of `parent`'s was delivered on, a
 * full round earned on it is what the lens wants: the refusal names the
 * route, from the full-round head that check stood on. */
export function refuseEmptyReviewDelta(
  jobId: string,
  repoPath: string,
  delta: ReviewDelta,
  targetSha: string,
  parent?: { readonly ledger: LedgerApi; readonly jobId: string },
): void {
  const last = delta.lastReviewedSha.toLowerCase();
  const target = targetSha.trim().toLowerCase();
  if (!HEX_OBJECT_ID.test(target)) return;
  const spelledSame = last.startsWith(target) || target.startsWith(last);
  const lastCommit = spelledSame || !existsSync(repoPath) ? null : resolveCommit(repoPath, last);
  const targetCommit = lastCommit === null ? null : resolveCommit(repoPath, target);
  if (spelledSame || (lastCommit !== null && targetCommit !== null && isAncestorCommit(repoPath, targetCommit, lastCommit))) {
    const roundHead = (delta.kind ?? 'round') === 'round' && parent !== undefined && existsSync(repoPath)
      ? fixCheckedFrom(parent.ledger, parent.jobId, targetCommit ?? resolveCommit(repoPath, target))
      : null;
    throw new ReviewDeltaError(
      `job "${jobId}": nothing new since the last reviewed head — target_sha ${targetSha.trim()} is review_delta.last_reviewed_sha ` +
        `${delta.lastReviewedSha} or an earlier head, so the delta is empty; commission this lens again once the head moves past it` +
        (roundHead === null ? '' :
          `. A fix-check was delivered on ${targetSha.trim()}: if this lens's review of it was that fix-check and a full round is earned on it, ` +
          `commission the lens's round from its last full-round head instead (the check stood on ${roundHead}): set review_delta.last_reviewed_sha and target_base to it`),
    );
  }
}

/** The full-round head a delivered fix-check of exactly `commit` stood on,
 * or null when no fix-check of `jobId`'s was delivered there. */
function fixCheckedFrom(ledger: LedgerApi, jobId: string, commit: string | null): string | null {
  if (commit === null) return null;
  const sha = commit.toLowerCase();
  for (const review of ledger.listChildJobs(jobId)) {
    if (review.deliverable !== 'review' || (review.targetSha ?? '').trim().toLowerCase() !== sha || !deliveryCounts(ledger, review)) continue;
    const roundHead = recordedReviewDelta(ledger, review.id)?.fixCheck?.roundHead;
    if (roundHead !== undefined) return roundHead;
  }
  return null;
}

/** Bind a review delta to the verified source: its last reviewed head must
 * be the verified base and an ancestor of the target, and the delta's files
 * are read from git. A refusal throws before any job row exists. */
export function bindReviewDelta(jobId: string, binding: ReviewSourceBinding, delta: ReviewDelta): ReviewDeltaBinding {
  const store = binding.objectStore;
  const last = resolveCommit(store, delta.lastReviewedSha);
  if (last === null) {
    throw new ReviewSourceUnavailableError(jobId, binding.repoPath, [`last reviewed head ${delta.lastReviewedSha} is not in the object store`], REMEDY_NO_PACKAGE);
  }
  if (binding.targetBase !== last) {
    throw new ReviewDeltaError(
      `job "${jobId}": review_delta.last_reviewed_sha ${delta.lastReviewedSha} is not the round's target_base ${binding.targetBase ?? '(none)'} — ` +
        'a round after the first reviews last_reviewed_sha..target_sha: send target_base equal to it, or omit target_base',
    );
  }
  if (binding.rangeCommits === null || binding.rangeCommits === 0) {
    throw new ReviewDeltaError(`job "${jobId}": nothing new since the last reviewed head — ${last}..${binding.targetSha} holds no commits`);
  }
  if (!isAncestorCommit(store, last, binding.targetSha)) {
    throw new ReviewDeltaError(
      `job "${jobId}": review_delta.last_reviewed_sha ${last} is not an ancestor of target_sha ${binding.targetSha}, so the new head has no delta ` +
        '(a rebased or unrelated head) — review the whole change as a first round: dispatch without review_delta',
    );
  }
  const changed = changedPaths(store, last, binding.targetSha);
  if (changed === null) {
    throw new ReviewSourceUnavailableError(jobId, binding.repoPath, [`delta range ${last}..${binding.targetSha} cannot be read`], REMEDY_NO_PACKAGE);
  }
  if (changed.size > REVIEW_DELTA_MAX_PATHS) {
    throw new ReviewDeltaError(
      `job "${jobId}": the delta ${last}..${binding.targetSha} changes ${changed.size} files; at most ${REVIEW_DELTA_MAX_PATHS} are listed in a brief — ` +
        'review the whole change as a first round: dispatch without review_delta',
    );
  }
  return {
    round: delta.round,
    lastReviewedSha: last,
    targetSha: binding.targetSha,
    rangeCommits: binding.rangeCommits,
    deltaPaths: [...changed].sort(),
    priorFindings: delta.priorFindings,
    kind: delta.kind,
    outsideReviewed: delta.outsideReviewed,
    fixCheck: null,
  };
}

/** The `job.review-delta-bound` payload. */
export function reviewDeltaPayload(delta: ReviewDeltaBinding): Readonly<Record<string, unknown>> {
  return {
    round: delta.round,
    last_reviewed_sha: delta.lastReviewedSha,
    target_sha: delta.targetSha,
    range_commits: delta.rangeCommits,
    delta_paths: delta.deltaPaths,
    prior_findings: delta.priorFindings.map(({ id, anchor, class: findingClass, claim }) => ({ id, anchor, class: findingClass, claim })),
    // #703: what the round is, and for a fix-check what it stands on and
    // the files it names outside the reviewed change.
    kind: delta.kind,
    ...(delta.fixCheck === null ? {} : {
      round_head: delta.fixCheck.roundHead,
      carry_receipt: delta.fixCheck.carryReceipt,
      outside_reviewed: delta.outsideReviewed.map(({ path, reason }) => ({ path, reason })),
    }),
  };
}

/** The review delta a job's dispatch bound, read back from its durable
 * record so a fresh session on the same lane is briefed with the same delta.
 * Only the record's structure is checked, never today's admission limits:
 * a later change to a bound cannot strand an admitted round's re-brief.
 * null = the job carries no delta; a malformed record throws
 * ReviewSourceRecordError. */
export function recordedReviewDelta(ledger: Pick<LedgerApi, 'latestJobEvent'>, jobId: string): ReviewDeltaBinding | null {
  const event = ledger.latestJobEvent(jobId, REVIEW_DELTA_EVENT);
  if (event === null) return null;
  const payload = event.payload as Partial<Record<
    'round' | 'last_reviewed_sha' | 'target_sha' | 'range_commits' | 'delta_paths' | 'prior_findings' | 'kind' | 'round_head' | 'carry_receipt' | 'outside_reviewed',
    unknown
  >>;
  const strings = (value: unknown): value is readonly string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');
  const findings = Array.isArray(payload.prior_findings) ? payload.prior_findings as readonly unknown[] : null;
  // #703: a record from before kinds existed is a round.
  const kind = payload.kind ?? 'round';
  const fixCheck = kind === 'fix-check';
  const outside = fixCheck && Array.isArray(payload.outside_reviewed) ? payload.outside_reviewed as readonly unknown[] : null;
  const malformed = (): ReviewSourceRecordError =>
    new ReviewSourceRecordError(`job "${jobId}": its review delta record (event ${String(event.seq)}) is malformed — the reviewer's delta cannot be re-delivered`);
  if (typeof payload.round !== 'number' || typeof payload.last_reviewed_sha !== 'string' || typeof payload.target_sha !== 'string' ||
      typeof payload.range_commits !== 'number' || !strings(payload.delta_paths) || findings === null ||
      !findings.every((finding) => isRecord(finding) && ['id', 'anchor', 'class', 'claim'].every((key) => typeof finding[key] === 'string'))) {
    throw malformed();
  }
  if (typeof kind !== 'string' || !(REVIEW_DELTA_KINDS as readonly string[]).includes(kind)) throw malformed();
  if (fixCheck && (typeof payload.round_head !== 'string' || (payload.carry_receipt !== null && typeof payload.carry_receipt !== 'number') || outside === null ||
      !outside.every((entry) => isRecord(entry) && typeof entry['path'] === 'string' && typeof entry['reason'] === 'string'))) {
    throw malformed();
  }
  return {
    round: payload.round,
    lastReviewedSha: payload.last_reviewed_sha,
    targetSha: payload.target_sha,
    rangeCommits: payload.range_commits,
    deltaPaths: payload.delta_paths,
    priorFindings: (findings as readonly Record<string, string>[]).map((finding) => ({
      id: finding['id']!, anchor: finding['anchor']!, class: finding['class'] as ReviewFindingClass, claim: finding['claim']!,
    })),
    kind: kind as ReviewDeltaKind,
    outsideReviewed: ((outside ?? []) as readonly Record<string, string>[]).map((entry) => ({ path: entry['path']!, reason: entry['reason']! })),
    fixCheck: fixCheck ? { roundHead: payload.round_head as string, carryReceipt: payload.carry_receipt as number | null } : null,
  };
}

/** Briefing block for a round after the first: the last reviewed and new
 * heads, the delta range, exactly the files it changes, and (claims lenses
 * only) the prior findings with the two questions each must answer. A blind
 * lens never saw the earlier review, so its block states scope only. */
export function renderReviewDeltaBlock(delta: ReviewDeltaBinding, options: { readonly blind: boolean }): readonly string[] {
  const inDelta = new Set(delta.deltaPaths);
  const shown = (path: string): string => (hasLineUnsafe(path) || path.startsWith('"') ? lineSafeLiteral(path) : path);
  const where = (anchor: string): string => {
    const path = anchorPath(anchor);
    return path === null ? 'a record outside the tree' : inDelta.has(path) ? 'changed in this delta' : 'outside the delta, still in scope';
  };
  const records = delta.priorFindings.some((finding) => anchorPath(finding.anchor) === null);
  const fixCheck = delta.kind === 'fix-check';
  // #703: every lens is told which files lie outside the reviewed change (a
  // fact the host read from git) and judges each for itself. No lens reads
  // the commissioner's reasons: they stay on the record for the handoff,
  // since the edge-case lens gets no claims and the intent lens no author's
  // explanation (owner ruling 2026-10-17).
  const outside = !fixCheck || delta.outsideReviewed.length === 0 ? [] : [
    `Files this commit changes outside the change the last full round reviewed (${delta.outsideReviewed.length}): say for each whether it changes behaviour; one that does is a finding.`,
    ...delta.outsideReviewed.map((entry) => `- ${shown(entry.path)}`),
  ];
  return [
    fixCheck
      ? `REVIEW DELTA (round ${delta.round}: a focused check of one commit, not a full round; the host read it from git):`
      : `REVIEW DELTA (round ${delta.round}: this round is incremental; the host read the delta from git):`,
    `Last reviewed head: ${delta.lastReviewedSha}`,
    `New head: ${delta.targetSha}`,
    `Delta range: ${delta.lastReviewedSha}..${delta.targetSha} (${delta.rangeCommits} commits)`,
    ...(delta.deltaPaths.length === 0
      ? ['Files changed in the delta: none (its commits change no file).']
      : [`Files changed in the delta (exactly these ${delta.deltaPaths.length}):`, ...delta.deltaPaths.map((path) => `- ${shown(path)}`)]),
    'Read everything new in the delta in full: each file listed above gets a full review at the new head, whether or not a finding names it.',
    ...(delta.priorFindings.length === 0
      ? []
      : [
          `Findings to re-check (${delta.priorFindings.length}), each named by its triage id:`,
          ...delta.priorFindings.map((finding) => `- ${finding.id} [${finding.class}] ${finding.anchor} (${where(finding.anchor)}): ${finding.claim}`),
          'For each of these findings answer, by its id: (1) is it addressed at the new head? (2) did the surface it touched regress?',
          'Read each anchor at the new head, inside the delta or not.',
          ...(records ? ['A record anchor names a record outside the tree (the PR body, the spec, the triage log): judge it from what your brief quotes of that record, or say it was not supplied.'] : []),
        ]),
    ...outside,
    options.blind
      ? 'Your scope is the delta: every listed file in full, together with the callers, consumers and tests of anything it changes.'
      : 'Callers, consumers and tests of anything the delta changes stay in scope at the new head; only code unrelated to the delta may rely on the last review.',
  ];
}

// ------------------------------------------------------------------
// Coverage carry (#644): did a head move change anything reviewable?
// This relaxes a review gate, so every doubt answers "review it again".
// It spares an honest worker the judgement; it is not a defence against one
// that rewrites the repository's git directory (docs/REVIEW-INPUTS.md §9).
// ------------------------------------------------------------------

/** The last review's coverage stands for a new head. */
export const COVERAGE_CARRIED_EVENT = 'job.review-coverage-carried';
/** It does not: the new head needs another review round. */
export const COVERAGE_NOT_CARRIED_EVENT = 'job.review-coverage-not-carried';
/** How many changed paths a carried record lists, and how many bytes of
 * paths at most; it counts them all and keeps a SHA-256 of the whole list. */
export const COVERAGE_CARRIED_PATHS_MAX = 50;
export const COVERAGE_CARRIED_PATHS_MAX_BYTES = 4096;
/** How many answers a job may have recorded in the last hour; past it, its
 * questions are refused before any git call. */
export const COVERAGE_RECORDED_ANSWERS_PER_HOUR = 20;
/** The whole of one question: its git calls share this deadline, each cut
 * off at what is left of it, and its loops over the changed paths check it.
 * It all runs on the service's event loop. */
export const COVERAGE_CARRY_DEADLINE_MS = 5_000;
/** The output of one git read. The delta's records fill at most about half
 * of it ({@link REVIEW_DELTA_MAX_PATHS} paths of
 * {@link COVERAGE_PATH_MAX_BYTES}); a read cut off is never parsed. */
export const COVERAGE_GIT_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;
/** A longer changed path is refused before any glob sees it. */
export const COVERAGE_PATH_MAX_BYTES = 4096;
/** How long an identical refused question is refused again from memory. */
export const COVERAGE_MEMO_TTL_MS = 180_000;
/** How many refused questions a service remembers; the oldest goes first. */
export const COVERAGE_MEMO_MAX_ENTRIES = 512;
/** A job's questions that ran longer than this in total... */
export const COVERAGE_SLOW_ASK_MS = 1_000;
/** ...inside this window refuse its next questions until enough of them have
 * left the window. */
export const COVERAGE_COOL_DOWN_MS = 60_000;
/** A larger manifest at the lane's base is not read. Real ones reach a few
 * hundred KiB; parsing one this size takes about a second at worst. */
export const COVERAGE_MANIFEST_MAX_BYTES = 1024 * 1024;

export const COVERAGE_CARRY_CLASSES = ['documentation', 'base-integration'] as const;
export type CoverageCarryClass = (typeof COVERAGE_CARRY_CLASSES)[number];

/** Why coverage does not carry. Each is an ordinary answer with one remedy:
 * run the review round. */
export type CoverageNotCarriedReason =
  // the repository
  | 'lane_unavailable'
  | 'repository_unavailable'
  | 'shallow_repository'
  | 'deadline_exceeded'
  | 'cooling_down'
  | 'answer_budget_spent'
  // the two heads, and their tie to the job
  | 'last_reviewed_unknown'
  | 'target_unknown'
  | 'same_head'
  | 'last_not_reviewed'
  | 'target_not_lane_head'
  | 'not_ancestor'
  // the files last_reviewed_sha..target_sha changes
  | 'delta_unreadable'
  | 'delta_record_unreadable'
  | 'delta_too_large'
  | 'path_too_long'
  | 'gru_command_changed'
  // the repository's own rules, as they stood at the lane's verified base
  | 'lane_base_unrecorded'
  | 'manifest_unreadable'
  | 'disabled'
  // not documentation, and no base_sha named
  | 'documentation_off'
  | 'hidden_path'
  | 'instruction_file'
  | 'not_documentation'
  | 'not_a_plain_file'
  | 'merge_in_range'
  // not a base integration
  | 'base_unknown'
  | 'base_not_in_target'
  | 'base_branch_unresolved'
  | 'base_not_on_base_branch'
  | 'merge_base_ambiguous'
  | 'change_paths_differ'
  | 'change_files_differ'
  | 'newer_base_in_target'
  | 'base_changed_change_files';

export interface CoverageCarryRequest {
  readonly lastReviewedSha: string;
  readonly targetSha: string;
  /** The base commit the new commits merged in (base integration only). */
  readonly baseSha?: string;
}

/** #703: the kind of review the head a carry starts from had: `round` (a
 * full round's head), `fix-check` (only a fix-check made it count, so the
 * new head stays fix-checked), `partial-round` (round reviews, fewer than a
 * full round there needs), or `unknown` on a receipt recorded before kinds. */
export const CARRY_SOURCE_KINDS = ['round', 'fix-check', 'partial-round'] as const;
export type CarrySourceKind = (typeof CARRY_SOURCE_KINDS)[number] | 'unknown';

export type CoverageCarryAnswer =
  | { readonly carried: true; readonly class: CoverageCarryClass; readonly receipt: number; readonly source_kind: CarrySourceKind }
  | { readonly carried: false; readonly reason: CoverageNotCarriedReason };

/** A malformed coverage-carry request. */
export class CoverageCarryRequestError extends Error {
  constructor(message: string) { super(message); this.name = 'CoverageCarryRequestError'; }
}

/** A job that has no coverage to carry: finished, or itself a report. */
export class CoverageCarryJobError extends Error {
  constructor(readonly code: 'job_terminal' | 'report_job', message: string) { super(message); this.name = 'CoverageCarryJobError'; }
}

/** Check a request's values (the HTTP parse and the service both run it):
 * only exact commit ids ever reach git. */
export function checkCoverageCarryRequest(request: {
  readonly lastReviewedSha: unknown;
  readonly targetSha: unknown;
  readonly baseSha?: unknown;
}): CoverageCarryRequest {
  const commit = (value: unknown, field: string): string => {
    if (typeof value !== 'string' || !HEX_OBJECT_ID.test(value.trim())) {
      throw new CoverageCarryRequestError(`${field} must be an exact commit id (7-64 hex characters)`);
    }
    return value.trim().toLowerCase();
  };
  return {
    lastReviewedSha: commit(request.lastReviewedSha, 'last_reviewed_sha'),
    targetSha: commit(request.targetSha, 'target_sha'),
    ...(request.baseSha === undefined ? {} : { baseSha: commit(request.baseSha, 'base_sha') }),
  };
}

/** Parse the HTTP body `{last_reviewed_sha, target_sha, base_sha?}`. */
export function parseCoverageCarryRequest(body: Record<string, unknown>): CoverageCarryRequest {
  const { last_reviewed_sha: lastReviewedSha, target_sha: targetSha, base_sha: baseSha, ...rest } = body;
  const [extra] = Object.keys(rest);
  if (extra !== undefined) {
    throw new CoverageCarryRequestError(`unknown field "${extra}" (valid: last_reviewed_sha, target_sha, base_sha)`);
  }
  return checkCoverageCarryRequest({ lastReviewedSha, targetSha, ...(Object.hasOwn(body, 'base_sha') ? { baseSha } : {}) });
}

/** The question ran past its deadline: the answer is "not carried". The
 * low-risk merge classifier (#702) reads with the same reader and the same
 * deadline, and catches this the same way. */
export class CoverageDeadlineError extends Error {
  constructor() { super('the coverage question ran past its deadline'); this.name = 'CoverageDeadlineError'; }
}

/** The one deadline of a question. Every git call and every loop over the
 * changed paths checks it: the whole judgement runs on the event loop. */
export interface CarryDeadline {
  /** Milliseconds left. */
  readonly left: () => number;
  /** Throws {@link CoverageDeadlineError} once nothing is left. */
  readonly check: () => void;
}

export function carryDeadline(ms: number, now: () => number): CarryDeadline {
  const at = now() + ms;
  const left = (): number => at - now();
  return {
    left,
    check: () => {
      if (left() <= 0) throw new CoverageDeadlineError();
    },
  };
}

/** One git read of the question's repository. `overflow`: its output passed
 * {@link COVERAGE_GIT_OUTPUT_MAX_BYTES} and was cut off. */
export type CarryRead = (args: readonly string[]) => { readonly status: number | null; readonly stdout: Buffer; readonly overflow: boolean };

/**
 * The carry's git reads. The commits are read as they are, never as a local
 * `git replace` ref or a graft would show them (every lane shares the
 * repository's refs, so a worker can write one). Nothing is fetched: on a
 * partial clone a missing object is a failed read (`GIT_ALLOW_PROTOCOL=`
 * also closes every transport for a git too old to know
 * `GIT_NO_LAZY_FETCH`). Each call is cut off at the question's deadline, and
 * its output at {@link COVERAGE_GIT_OUTPUT_MAX_BYTES}.
 */
function carryReader(cwd: string, deadline: CarryDeadline): CarryRead {
  return (args) => {
    const left = Math.ceil(deadline.left());
    if (left <= 0) throw new CoverageDeadlineError();
    const result = spawnSync('git', ['--no-replace-objects', ...args], {
      cwd,
      env: { ...repositoryGitEnv(false), GIT_GRAFT_FILE: devNull, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' },
      maxBuffer: COVERAGE_GIT_OUTPUT_MAX_BYTES,
      timeout: left,
      killSignal: 'SIGKILL',
    });
    const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ETIMEDOUT') throw new CoverageDeadlineError();
    return { status: result.error === undefined ? result.status : null, stdout: result.stdout ?? Buffer.alloc(0), overflow: code === 'ENOBUFS' };
  };
}

/** The lane repository's object store: its reader and canonical common git
 * directory. */
export interface CarryStore {
  readonly read: CarryRead;
  readonly commonDir: string;
}

/** The lane repository's store, or why there is none. A shallow history
 * hides parents, so it proves no ancestry. */
export function carryStore(repoPath: string, deadline: CarryDeadline): CarryStore | 'repository_unavailable' | 'shallow_repository' {
  if (!existsSync(repoPath)) return 'repository_unavailable';
  const identity = carryReader(repoPath, deadline)(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (identity.status !== 0) return 'repository_unavailable';
  const commonDir = realpathSync(identity.stdout.toString('utf-8').trim());
  const read = carryReader(commonDir, deadline);
  const shallow = read(['rev-parse', '--is-shallow-repository']);
  const answer = shallow.stdout.toString('utf-8').trim();
  if (shallow.status !== 0 || (answer !== 'true' && answer !== 'false')) return 'repository_unavailable';
  return answer === 'true' ? 'shallow_repository' : { read, commonDir };
}

/** The commit an exact id names, or null. A ref spelled like the id never
 * stands in for it. */
export function carryCommit(read: CarryRead, id: string): string | null {
  const result = read(['rev-parse', '--verify', '--quiet', `${id}^{commit}`]);
  const commit = result.stdout.toString('utf-8').trim();
  return result.status === 0 && commit.startsWith(id) ? commit : null;
}

/** The tip of a ref named exactly (never as revision syntax), or null. */
function refTip(read: CarryRead, ref: string): string | null {
  const result = read(['show-ref', '--verify', '--hash', ref]);
  return result.status === 0 ? carryCommit(read, result.stdout.toString('utf-8').trim()) : null;
}

/** Whether `ancestor` is `commit` or one of its ancestors; null when git
 * cannot say. */
export function carryAncestor(read: CarryRead, ancestor: string, commit: string): boolean | null {
  const { status } = read(['merge-base', '--is-ancestor', ancestor, commit]);
  return status === 0 ? true : status === 1 ? false : null;
}

/** The one merge base of two commits, or null (none, several, or git
 * cannot say). */
export function soleMergeBase(read: CarryRead, one: string, other: string): string | null {
  const result = read(['merge-base', '--all', one, other]);
  const bases = result.stdout.toString('utf-8').split('\n').filter((line) => line !== '');
  return result.status === 0 && bases.length === 1 ? bases[0]! : null;
}

export interface CoverageDiffRecord {
  readonly status: 'A' | 'M' | 'D' | 'T';
  readonly path: string;
  /** The tree entry's mode on each side; `000000` where it is absent. */
  readonly oldMode: string;
  readonly newMode: string;
}

const RAW_DIFF_HEADER = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ ([AMDT])$/u;

/** Parse `git diff-tree -r -z --raw --no-renames` output: only a plain
 * addition, modification, deletion or type change is a record. Anything else
 * (another status, a rename or copy, a cut record, a path that is not UTF-8
 * and so cannot be told from another) makes the whole output unreadable.
 * `check` runs before each record: the question's deadline. */
export function parseCoverageDiff(raw: Buffer, check: () => void = () => {}): readonly CoverageDiffRecord[] | null {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    return null;
  }
  const fields = text.split('\0');
  if (fields.pop() !== '') return null;
  const records: CoverageDiffRecord[] = [];
  for (let index = 0; index < fields.length; index += 2) {
    check();
    const header = RAW_DIFF_HEADER.exec(fields[index]!);
    const path = fields[index + 1];
    if (header === null || path === undefined || path === '') return null;
    records.push({ status: header[3] as CoverageDiffRecord['status'], path, oldMode: header[1]!, newMode: header[2]! });
  }
  return records;
}

/** The tree changes `from..to`, a rename as a deletion and an addition (each
 * judged by its own path). A repository's `ignore` settings never hide a
 * moved submodule. Output the read cut off is more records than
 * {@link REVIEW_DELTA_MAX_PATHS} paths of {@link COVERAGE_PATH_MAX_BYTES}
 * can fill. */
export function carryDiff(
  read: CarryRead, from: string, to: string, check: () => void,
): readonly CoverageDiffRecord[] | 'delta_unreadable' | 'delta_record_unreadable' | 'delta_too_large' {
  const result = read(['diff-tree', '-r', '-z', '--raw', '--no-commit-id', '--no-renames', '--ignore-submodules=none', from, to, '--']);
  if (result.overflow) return 'delta_too_large';
  if (result.status !== 0) return 'delta_unreadable';
  return parseCoverageDiff(result.stdout, check) ?? 'delta_record_unreadable';
}

/** The paths `from..to` changes, or null when they cannot be read (too many
 * included). */
function carryPaths(read: CarryRead, from: string, to: string, check: () => void): ReadonlySet<string> | null {
  const diff = carryDiff(read, from, to, check);
  return typeof diff === 'string' ? null : new Set(diff.map((record) => record.path));
}

/** `.gru-command` or anything in it, in any letter case: a case-insensitive
 * checkout reads them all as the manifest folder. */
export function isGruCommandPath(path: string): boolean {
  const [first] = path.split('/');
  return first!.toLowerCase() === MANIFEST_DIR;
}

interface TreeEntry { readonly mode: string; readonly oid: string; readonly name: string }

/** A tree's entries named `name` in any letter case; null when the tree
 * cannot be read. */
function entriesNamed(read: CarryRead, tree: string, name: string): readonly TreeEntry[] | null {
  const result = read(['ls-tree', '-z', tree]);
  if (result.status !== 0) return null;
  const entries: TreeEntry[] = [];
  for (const line of result.stdout.toString('utf-8').split('\0')) {
    if (line === '') continue;
    const entry = /^([0-7]{6}) \w+ ([0-9a-f]+)\t([\s\S]+)$/u.exec(line);
    if (entry === null) return null;
    if (entry[3]!.toLowerCase() === name) entries.push({ mode: entry[1]!, oid: entry[2]!, name: entry[3]! });
  }
  return entries;
}

/** The `[review]` table of the manifest AS IT STOOD at `commit`: the
 * defaults when there was none, null when what stood there cannot be read as
 * the manifest. That includes the folder or file spelled in another letter
 * case (a case-insensitive checkout reads it) and a symlink. */
export function reviewRulesAt(read: CarryRead, commit: string): { readonly review: ManifestReview; readonly manifestBlob: string | null } | null {
  const none = { review: DEFAULT_MANIFEST_REVIEW, manifestBlob: null };
  const folders = entriesNamed(read, commit, MANIFEST_DIR);
  if (folders === null) return null;
  const [folder] = folders;
  if (folder === undefined) return none;
  if (folders.length !== 1 || folder.name !== MANIFEST_DIR || folder.mode !== '040000') return null;
  const files = entriesNamed(read, folder.oid, MANIFEST_FILE);
  if (files === null) return null;
  const [file] = files;
  if (file === undefined) return none;
  // A symlinked manifest's blob is a link target, not the manifest.
  if (files.length !== 1 || file.name !== MANIFEST_FILE || !file.mode.startsWith('100')) return null;
  const size = read(['cat-file', '-s', file.oid]);
  if (size.status !== 0 || !(Number(size.stdout.toString('utf-8')) <= COVERAGE_MANIFEST_MAX_BYTES)) return null;
  const blob = read(['cat-file', 'blob', file.oid]);
  if (blob.status !== 0) return null;
  try {
    return {
      review: parseWorktreeManifest(blob.stdout.toString('utf-8'), `${MANIFEST_DIR}/${MANIFEST_FILE} at ${commit}`).review,
      manifestBlob: file.oid,
    };
  } catch {
    return null;
  }
}

/** A regular file nobody can run, on each side it exists: no symlink, no
 * submodule, no executable bit. A change of type always has one of those on a
 * side. */
export function isPlainFile(record: CoverageDiffRecord): boolean {
  return [record.oldMode, record.newMode].every((mode) => mode === '000000' || mode === '100644');
}

/** A name as a case-folding filesystem may match it: compatibility forms
 * and full case folding (so the long s is an s, and `ß` is `ss`). Folding
 * more than a filesystem does only ever refuses more. */
function foldedName(name: string): string {
  return name.normalize('NFKC').toUpperCase().toLowerCase().normalize('NFKC');
}

/** The instruction-file family, whatever `[review] docs` says: a file whose
 * name is, or starts with, one of these prefixes without their dot
 * (`AGENTS.md`, `AGENTS.override.md`, `CLAUDE.local.md`, `GEMINI.md`, and
 * Warp's `WARP.md` and Qwen Code's `QWEN.md`, #712)... */
export const REVIEW_INSTRUCTION_FILE_PREFIXES: readonly string[] = ['AGENTS.', 'CLAUDE.', 'GEMINI.', 'WARP.', 'QWEN.'];
/** ...and these exact names: the runtimes GC hosts load them as instructions
 * or skills, and native review reads `CONTRIBUTING.md` as conventions. */
export const REVIEW_INSTRUCTION_FILE_NAMES: readonly string[] = ['SKILL.md', 'CONTRIBUTING.md'];
const INSTRUCTION_PREFIXES = REVIEW_INSTRUCTION_FILE_PREFIXES.map(foldedName);
const INSTRUCTION_NAMES = new Set(REVIEW_INSTRUCTION_FILE_NAMES.map(foldedName));

/** Whether a path's file name is in the instruction-file family, compared
 * after folding. A file an instruction file imports by path is not. */
export function isInstructionFile(path: string): boolean {
  const name = foldedName(path.slice(path.lastIndexOf('/') + 1));
  return INSTRUCTION_NAMES.has(name) || INSTRUCTION_PREFIXES.some((prefix) => name === prefix.slice(0, -1) || name.startsWith(prefix));
}

/** A dotfile or anything under a hidden folder: configuration, never
 * documentation, whatever its extension (`.claude/`, `.github/`). */
export function isHiddenPath(path: string): boolean {
  return path.split('/').some((segment) => segment.startsWith('.'));
}

/** Whether the globs count a path as documentation: an including glob
 * matches it and no excluding one does, as `[capture] paths` reads them.
 * `check` runs before every match: the question's deadline. */
export function isDocumentation(globs: readonly CaptureGlob[], path: string, check: () => void): boolean {
  for (const glob of globs) {
    check();
    if (glob.exclude && glob.matches(path)) return false;
  }
  for (const glob of globs) {
    check();
    if (!glob.exclude && glob.matches(path)) return true;
  }
  return false;
}

/** Why `last..target` does not carry as documentation, or null when it does. */
function documentationRefusal(
  read: CarryRead, last: string, target: string, records: readonly CoverageDiffRecord[], docs: readonly string[], check: () => void,
): CoverageNotCarriedReason | null {
  if (docs.length === 0) return 'documentation_off';
  if (records.some((record) => isHiddenPath(record.path))) return 'hidden_path';
  if (records.some((record) => isInstructionFile(record.path))) return 'instruction_file';
  const globs = docs.map(compileCaptureGlob);
  if (!records.every((record) => isDocumentation(globs, record.path, check))) return 'not_documentation';
  if (!records.every(isPlainFile)) return 'not_a_plain_file';
  // A merge can drop the other side's changes while changing no file here
  // (`git merge -s ours`), so only commits with one parent are judged by the
  // files they change; a merge is judged as a base integration.
  const merges = read(['rev-list', '--max-count=1', '--min-parents=2', `${last}..${target}`, '--']);
  if (merges.status !== 0) return 'delta_unreadable';
  return merges.stdout.length === 0 ? null : 'merge_in_range';
}

/** The job lane's base as the worktree manager recorded it at creation
 * (`LANE_BASE_BRANCH_EVENT`): only a verified origin fetch is recorded. */
interface LaneBase { readonly branch: string; readonly sha: string }

/**
 * Base integration: only the base moved underneath an unchanged change. The
 * merged commit `base` is in the target and on the lane's recorded base
 * branch, and the change (against its merge base with `base`) touches the
 * same paths at both heads with the same tree entries. Two further
 * conditions, each only ever a refusal: `base` is the newest base-branch
 * commit the target holds, and the base's own movement touches none of the
 * change's paths. `base_not_in_target` and `base_not_on_base_branch` name a
 * wrong base early: `newer_base_in_target` would refuse both too.
 */
function baseIntegration(
  read: CarryRead, last: string, target: string, base: string, delta: ReadonlySet<string>, baseBranch: string, check: () => void,
): { readonly baseSha: string; readonly baseBranch: string } | CoverageNotCarriedReason {
  const merged = carryCommit(read, base);
  if (merged === null) return 'base_unknown';
  const inTarget = carryAncestor(read, merged, target);
  if (inTarget !== true) return inTarget === false ? 'base_not_in_target' : 'delta_unreadable';
  const tip = refTip(read, `refs/remotes/origin/${baseBranch}`);
  if (tip === null) return 'base_branch_unresolved';
  const onBranch = carryAncestor(read, merged, tip);
  if (onBranch !== true) return onBranch === false ? 'base_not_on_base_branch' : 'delta_unreadable';
  const before = soleMergeBase(read, last, merged);
  const after = soleMergeBase(read, target, merged);
  if (before === null || after === null) return 'merge_base_ambiguous';
  const change = carryPaths(read, before, last, check);
  const changeNow = carryPaths(read, after, target, check);
  if (change === null || changeNow === null) return 'delta_unreadable';
  const paths = [...change];
  if (change.size !== changeNow.size || !paths.every((path) => changeNow.has(path))) return 'change_paths_differ';
  // Same paths; each must hold the same tree entry (object, mode and kind)
  // at both heads, so a mode change or a moved submodule pointer differs too.
  if (paths.some((path) => delta.has(path))) return 'change_files_differ';
  // A newer base commit the target also took in (say with `-s ours`) is the
  // change's real base, and nothing above looks at it.
  const newest = soleMergeBase(read, target, tip);
  if (newest !== merged) return newest === null ? 'merge_base_ambiguous' : 'newer_base_in_target';
  // The base edited a file the change edits, and the merge kept the change's
  // copy: the change now undoes the base's edit, which nobody reviewed.
  const moved = carryPaths(read, before, merged, check);
  if (moved === null) return 'delta_unreadable';
  if (paths.some((path) => moved.has(path))) return 'base_changed_change_files';
  return { baseSha: merged, baseBranch };
}

interface CoverageProof {
  readonly class: CoverageCarryClass;
  readonly changedPaths: readonly string[];
  readonly base: { readonly baseSha: string; readonly baseBranch: string } | null;
  readonly manifestBlob: string | null;
  /** The lane's recorded base whose rules the proof read. */
  readonly laneBaseSha: string;
}

/** Judge `last..target` (both resolved, and tied to the job) from the object
 * store alone. */
function judgeCoverage(
  read: CarryRead, last: string, target: string, base: string | undefined, laneBase: () => LaneBase | null, check: () => void,
): CoverageProof | CoverageNotCarriedReason {
  const descends = carryAncestor(read, last, target);
  if (descends !== true) return descends === false ? 'not_ancestor' : 'delta_unreadable';
  const delta = carryDiff(read, last, target, check);
  if (typeof delta === 'string') return delta;
  if (delta.length > REVIEW_DELTA_MAX_PATHS) return 'delta_too_large';
  // Refused before any matching: a glob's cost grows with the path.
  if (delta.some((record) => Buffer.byteLength(record.path, 'utf-8') > COVERAGE_PATH_MAX_BYTES)) return 'path_too_long';
  const changedPaths = delta.map((record) => record.path);
  if (changedPaths.some(isGruCommandPath)) return 'gru_command_changed';
  // The rules come from the base the lane was cut from: a change never brings
  // its own exemption.
  const recorded = laneBase();
  const rulesCommit = recorded === null ? null : carryCommit(read, recorded.sha);
  if (recorded === null || rulesCommit === null) return 'lane_base_unrecorded';
  const rules = reviewRulesAt(read, rulesCommit);
  if (rules === null) return 'manifest_unreadable';
  if (!rules.review.carry) return 'disabled';
  const { manifestBlob } = rules;
  const notDocumentation = documentationRefusal(read, last, target, delta, rules.review.docs, check);
  const laneBaseSha = recorded.sha;
  if (notDocumentation === null) return { class: 'documentation', changedPaths, base: null, manifestBlob, laneBaseSha };
  if (base === undefined) return notDocumentation;
  const integration = baseIntegration(read, last, target, base, new Set(changedPaths), recorded.branch, check);
  return typeof integration === 'string' ? integration : { class: 'base-integration', changedPaths, base: integration, manifestBlob, laneBaseSha };
}

/** Whether a review job's delivery still lends its coverage: a finished
 * one only with its delivery receipt, and one admitted as a blind review
 * only while its blind coverage qualifies (not released by the
 * commissioner, not invalidated by observed access;
 * `GET /api/dispatch/jobs/<id>/blind-coverage`). */
function reviewStillCounts(ledger: LedgerApi, review: Parameters<typeof deliveryCounts>[1]): boolean {
  if (!deliveryCounts(ledger, review)) return false;
  const blind = blindCoverageOf(ledger, review.id);
  return blind.role !== 'blind' || blind.qualifying;
}

function recordedLaneBase(ledger: LedgerApi, jobId: string, laneId: string): LaneBase | null {
  const record = ledger.latestJobEventByPayloadField(jobId, LANE_BASE_BRANCH_EVENT, 'id', laneId);
  const payload = record?.payload as { readonly base_branch?: unknown; readonly base_sha?: unknown } | null | undefined;
  const { base_branch: branch, base_sha: sha } = payload ?? {};
  return typeof branch === 'string' && branch !== '' && typeof sha === 'string' && HEX_OBJECT_ID.test(sha)
    ? { branch, sha: sha.toLowerCase() }
    : null;
}

/** A loose ref's commit id, read from its file without git; null when there
 * is no such file (a packed ref, a reftable repository), it is not a regular
 * file, or it holds anything else (a symbolic ref). At most a few bytes are
 * read, and never from a FIFO or a device: the read is synchronous. */
function readLooseRef(file: string): string | null {
  let fd: number | null = null;
  try {
    if (!lstatSync(file).isFile()) return null;
    fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return null;
    const buffer = Buffer.alloc(LOOSE_REF_MAX_BYTES);
    const value = buffer.toString('utf-8', 0, readSync(fd, buffer, 0, LOOSE_REF_MAX_BYTES, 0)).trim();
    return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value) ? value : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** A loose ref holds an id and a newline: 65 bytes at most. */
const LOOSE_REF_MAX_BYTES = 100;

/** A carried record's path list: as many of the paths, in order, as fit in
 * {@link COVERAGE_CARRIED_PATHS_MAX} entries and
 * {@link COVERAGE_CARRIED_PATHS_MAX_BYTES} bytes, with the count and a SHA-256
 * of the whole list (each path followed by a NUL). */
function carriedPathsRecord(paths: readonly string[]): { readonly changed_path_count: number; readonly changed_paths: readonly string[]; readonly changed_paths_sha256: string } {
  const listed: string[] = [];
  let bytes = 0;
  for (const path of paths) {
    bytes += Buffer.byteLength(path, 'utf-8');
    if (listed.length === COVERAGE_CARRIED_PATHS_MAX || bytes > COVERAGE_CARRIED_PATHS_MAX_BYTES) break;
    listed.push(path);
  }
  const digest = createHash('sha256');
  for (const path of paths) digest.update(path, 'utf-8').update('\0');
  return { changed_path_count: paths.length, changed_paths: listed, changed_paths_sha256: digest.digest('hex') };
}

interface RememberedRefusal {
  readonly reason: CoverageNotCarriedReason;
  readonly at: number;
  /** The lane branch's loose ref file, and the commit it named while the
   * question was judged. */
  readonly refFile: string;
  readonly laneHead: string;
}

/**
 * What a service remembers between coverage questions (#644), so that a
 * minion asking in a loop cannot keep the event loop busy or grow the ledger.
 * An identical question that was refused is refused again from memory, with
 * no git call and no ledger read, for {@link COVERAGE_MEMO_TTL_MS} while the
 * lane branch names the commit it named then. When a job's questions have
 * run for more than {@link COVERAGE_SLOW_ASK_MS} in total inside the last
 * {@link COVERAGE_COOL_DOWN_MS}, its next ones are refused before any git
 * call until enough have left that window. Past
 * {@link COVERAGE_RECORDED_ANSWERS_PER_HOUR} recorded answers in the last
 * hour, its questions are refused before any git call. Carried answers are
 * never remembered: a stored receipt is re-issued only after the job's ties
 * are checked again. A remembered refusal can only be stale towards "review
 * it again".
 */
export class CoverageCarryMemory {
  private readonly refusals = new Map<string, RememberedRefusal>();
  /** Each job's recent questions: when each ended and how long it ran. */
  private readonly questions = new Map<string, { readonly ended: number; readonly ms: number }[]>();
  readonly now: () => number;
  /** Wall-clock milliseconds, as the ledger stamps events. */
  readonly wallClock: () => number;
  readonly answersPerHour: number;
  private readonly slowMs: number;
  private readonly coolDownMs: number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(options: {
    readonly now?: () => number;
    readonly wallClock?: () => number;
    readonly slowMs?: number;
    readonly coolDownMs?: number;
    readonly ttlMs?: number;
    readonly maxEntries?: number;
    readonly answersPerHour?: number;
  } = {}) {
    this.now = options.now ?? (() => performance.now());
    this.wallClock = options.wallClock ?? (() => Date.now());
    this.slowMs = options.slowMs ?? COVERAGE_SLOW_ASK_MS;
    this.coolDownMs = options.coolDownMs ?? COVERAGE_COOL_DOWN_MS;
    this.ttlMs = options.ttlMs ?? COVERAGE_MEMO_TTL_MS;
    this.maxEntries = options.maxEntries ?? COVERAGE_MEMO_MAX_ENTRIES;
    this.answersPerHour = options.answersPerHour ?? COVERAGE_RECORDED_ANSWERS_PER_HOUR;
    if (!(Number.isInteger(this.answersPerHour) && this.answersPerHour >= 1) && this.answersPerHour !== Number.POSITIVE_INFINITY) {
      throw new Error(`CoverageCarryMemory answersPerHour must be a positive integer or Infinity, got ${String(this.answersPerHour)}`);
    }
  }

  /** The job's questions that ended inside the window before `at`. */
  private recent(jobId: string, at: number): readonly { readonly ended: number; readonly ms: number }[] {
    const kept = (this.questions.get(jobId) ?? []).filter((question) => at - question.ended < this.coolDownMs);
    if (kept.length === 0) this.questions.delete(jobId);
    else this.questions.set(jobId, kept);
    return kept;
  }

  /** Whether the job's questions are put off at `at`: those in the window ran
   * longer than the budget in total. */
  coolingDown(jobId: string, at: number): boolean {
    return this.recent(jobId, at).reduce((total, question) => total + question.ms, 0) > this.slowMs;
  }

  /** A question of the job ran from `started` to `ended`. */
  ran(jobId: string, started: number, ended: number): void {
    for (const job of [...this.questions.keys()]) if (job !== jobId) this.recent(job, ended);
    this.questions.set(jobId, [...this.recent(jobId, ended), { ended, ms: ended - started }]);
  }

  /** The remembered refusal of an identical question, if it still stands. */
  recall(key: string, at: number): CoverageNotCarriedReason | null {
    const entry = this.refusals.get(key);
    if (entry === undefined) return null;
    if (at - entry.at <= this.ttlMs && readLooseRef(entry.refFile) === entry.laneHead) return entry.reason;
    this.refusals.delete(key);
    return null;
  }

  remember(key: string, entry: RememberedRefusal): void {
    this.refusals.delete(key);
    this.refusals.set(key, entry);
    for (const oldest of this.refusals.keys()) {
      if (this.refusals.size <= this.maxEntries) break;
      this.refusals.delete(oldest);
    }
  }
}

/** Whether the job has as many recorded answers in the last hour as the
 * memory allows: read from the ledger, newest first, never more rows than the
 * budget. */
function answersSpent(ledger: LedgerApi, jobId: string, memory: CoverageCarryMemory): boolean {
  if (!Number.isFinite(memory.answersPerHour)) return false;
  const newest = ledger.listJobEventsByKinds(jobId, [COVERAGE_CARRIED_EVENT, COVERAGE_NOT_CARRIED_EVENT], { limit: memory.answersPerHour });
  const oldest = newest[memory.answersPerHour - 1];
  return oldest !== undefined && memory.wallClock() - Date.parse(oldest.ts) < 3_600_000;
}

/**
 * May the review coverage counted at `lastReviewedSha` stand for
 * `targetSha`? Judged from the repository the job's lane branched in and the
 * ledger's own records; nothing the caller says about the content is trusted.
 * The ties to the job (a qualifying review of this job delivered on the last
 * head; the target is the lane branch's head) are checked on every question,
 * so a stored receipt is re-issued only while they hold. A carried answer
 * records one `job.review-coverage-carried` per pair of heads (asked again:
 * the same receipt, no new record). A refusal is recorded as
 * `job.review-coverage-not-carried` once per pair and reason, and only once
 * both heads resolved to commits of the lane's repository: before that it is
 * answered and not recorded.
 */
export function carryReviewCoverage(
  ledger: LedgerApi,
  lanes: readonly WorktreeLane[],
  jobId: string,
  raw: CoverageCarryRequest,
  options: { readonly deadlineMs?: number; readonly memory?: CoverageCarryMemory } = {},
): CoverageCarryAnswer {
  const request = checkCoverageCarryRequest(raw);
  const job = ledger.getJob(jobId);
  if (job === null) throw new RecordNotFound(`job "${jobId}" not found`);
  if (isJobTerminal(job.status)) {
    throw new CoverageCarryJobError('job_terminal', `job "${jobId}" is ${job.status}: a finished job has no head to carry coverage to`);
  }
  if (job.deliverable !== null && isReportDeliverable(job.deliverable)) {
    throw new CoverageCarryJobError('report_job', `job "${jobId}" is itself a ${job.deliverable} job: ask on the job whose change was reviewed`);
  }
  const notCarried = (reason: CoverageNotCarriedReason): CoverageCarryAnswer => ({ carried: false, reason });
  const lane = lanes.find((candidate) => candidate.kind === 'job' && candidate.id === jobId);
  if (lane === undefined) return notCarried('lane_unavailable');
  const { memory } = options;
  const now = memory?.now ?? ((): number => performance.now());
  const started = now();
  if (memory?.coolingDown(jobId, started) === true) return notCarried('cooling_down');
  const key = [jobId, lane.id, lane.path, lane.sha, lane.branch ?? '', request.lastReviewedSha, request.targetSha, request.baseSha ?? ''].join('\0');
  const remembered = memory?.recall(key, started) ?? null;
  if (remembered !== null) return notCarried(remembered);
  if (memory !== undefined && answersSpent(ledger, jobId, memory)) return notCarried('answer_budget_spent');

  let heads: { readonly last: string; readonly target: string } | null = null;
  const refuse = (reason: CoverageNotCarriedReason): CoverageCarryAnswer => {
    if (heads !== null) {
      const refusal = `${heads.last}..${heads.target} ${reason}`;
      // A caller retrying the same question must not grow the ledger.
      if (ledger.latestJobEventByPayloadField(jobId, COVERAGE_NOT_CARRIED_EVENT, 'refusal', refusal) === null) {
        ledger.appendCustomEvent({
          kind: COVERAGE_NOT_CARRIED_EVENT, jobId,
          payload: { last_reviewed_sha: heads.last, target_sha: heads.target, reason, refusal },
        });
      }
    }
    return notCarried(reason);
  };
  let refFile: string | null = null;
  let laneHead: string | null = null;
  const deadline = carryDeadline(options.deadlineMs ?? COVERAGE_CARRY_DEADLINE_MS, now);
  const answer = ((): CoverageCarryAnswer => {
    try {
      const store = carryStore(lane.repoPath, deadline);
      if (typeof store === 'string') return refuse(store);
      const { read } = store;
      if (lane.branch !== null) {
        refFile = join(store.commonDir, 'refs', 'heads', lane.branch);
        laneHead = readLooseRef(refFile);
      }
      const last = carryCommit(read, request.lastReviewedSha);
      if (last === null) return refuse('last_reviewed_unknown');
      const target = carryCommit(read, request.targetSha);
      if (target === null) return refuse('target_unknown');
      heads = { last, target };
      if (last === target) return refuse('same_head');
      // Only a head a lens reviewed can lend its coverage, so carries never
      // chain; only the lane's own head can take it. Checked again on every
      // question, a stored receipt included.
      // One read of the job's reviews answers both whether the head lends
      // coverage and what kind of review it had.
      const standing = roundStandings(ledger, jobId).get(last);
      if (standing === undefined || standing.delivered === 0) return refuse('last_not_reviewed');
      if (lane.branch === null || refTip(read, `refs/heads/${lane.branch}`) !== target) return refuse('target_not_lane_head');
      const range = `${last}..${target}`;
      let laneBase: LaneBase | null | undefined;
      const currentLaneBase = (): LaneBase | null => (laneBase ??= recordedLaneBase(ledger, jobId, lane.id));
      const recorded = ledger.latestJobEventByPayloadField(jobId, COVERAGE_CARRIED_EVENT, 'range', range);
      const stored = recorded?.payload as { readonly class?: unknown; readonly lane_base_sha?: unknown; readonly source_kind?: unknown } | null | undefined;
      // A receipt stands only under the recorded base whose rules it was
      // judged by; under another, the pair is judged again.
      const judgedUnder = currentLaneBase();
      if (recorded !== null && judgedUnder !== null && stored?.lane_base_sha === judgedUnder.sha) {
        if (!(COVERAGE_CARRY_CLASSES as readonly unknown[]).includes(stored?.class)) {
          throw new ReviewSourceRecordError(`job "${jobId}": its carried coverage record (event ${String(recorded.seq)}) is malformed — the receipt cannot be re-issued`);
        }
        const sourceKind = (CARRY_SOURCE_KINDS as readonly unknown[]).includes(stored?.source_kind)
          ? stored!.source_kind as CarrySourceKind : 'unknown';
        return { carried: true, class: stored!.class as CoverageCarryClass, receipt: recorded.seq, source_kind: sourceKind };
      }
      const proof = judgeCoverage(read, last, target, request.baseSha, currentLaneBase, deadline.check);
      if (typeof proof === 'string') return refuse(proof);
      const sourceKind = carrySourceKind(standing);
      const event = ledger.appendCustomEvent({
        kind: COVERAGE_CARRIED_EVENT,
        jobId,
        payload: {
          range,
          last_reviewed_sha: last,
          target_sha: target,
          class: proof.class,
          ...carriedPathsRecord(proof.changedPaths),
          ...(proof.base === null ? {} : { base_sha: proof.base.baseSha, base_branch: proof.base.baseBranch }),
          manifest_blob: proof.manifestBlob,
          lane_base_sha: proof.laneBaseSha,
          source_kind: sourceKind,
        },
      });
      return { carried: true, class: proof.class, receipt: event.seq, source_kind: sourceKind };
    } catch (error) {
      if (error instanceof CoverageDeadlineError) return refuse('deadline_exceeded');
      throw error;
    } finally {
      memory?.ran(jobId, started, now());
    }
  })();
  // A review delivered later lifts `last_not_reviewed`, so that one is asked
  // again; every other refusal stands while the lane branch has not moved.
  if (memory !== undefined && !answer.carried && answer.reason !== 'last_not_reviewed' && refFile !== null && laneHead !== null
    && readLooseRef(refFile) === laneHead) {
    memory.remember(key, { reason: answer.reason, at: now(), refFile, laneHead });
  }
  return answer;
}

// ------------------------------------------------------------------
// One full review, then a check of only the fixes (#703). A focused check
// relaxes what a later review must cover, so it is admitted only on facts
// the service reads itself: the head it starts from was reviewed by a full
// round (or carries such a round's coverage, #644), the fix is one ordinary
// commit, and every file it changes outside the reviewed change is named
// with a reason kept on the record. Every doubt is a refusal that says a full
// round is earned.
// ------------------------------------------------------------------

const FULL_ROUND_EARNED = 'a full round is earned: dispatch it with review_delta.kind "round"';

const describeRuns = (failures: readonly StandingScopeFailure[]): string =>
  failures.map((failure) => `scope "${failure.scope}" run ${failure.runId}${failure.timedOut ? ' timed out' : ` exit ${String(failure.exitCode)}`}`).join('; ');

/** #703: a first round asked for on a head where one of the repository's
 * standing verify scopes last failed, and did not fail on the lane's merge
 * base too. Reviewers would spend a round on what the check already caught. */
export class ReviewHeadFailingError extends Error {
  constructor(
    jobId: string,
    readonly targetSha: string,
    readonly failures: readonly StandingScopeFailure[],
    /** The lane's merge base, where a run of the same scope that fails too
     * shows the failure is not this change's; null when it cannot be read
     * (`mergeBaseProblem` says why). */
    readonly mergeBaseSha: string | null,
    mergeBaseProblem: string | null = null,
  ) {
    super(
      `job "${jobId}": the repository's own checks failed on ${targetSha} (${describeRuns(failures)}). ` +
        'A first round starts on a head whose checks pass: fix the head, or run the scope again on it — a passing run clears this. ' +
        (mergeBaseSha !== null
          ? `When this change did not cause it, show that the same scope fails on the lane's merge base ${mergeBaseSha} too: ` +
            'switch the lane to it (detached), run the scope there, switch back and ask again — the round then starts, and the failure is recorded as pre-existing'
          : `The lane's merge base cannot be read (${mergeBaseProblem ?? 'unknown'}), so a failure there cannot show the failure is pre-existing: ` +
            'when the change did not cause it, report blocked with the failing run'),
    );
    this.name = 'ReviewHeadFailingError';
  }
}

/** #703: the record that a first round started on a red head because the
 * same standing scope fails on the lane's merge base too. */
export const REVIEW_HEAD_RED_ON_BASE_EVENT = 'job.review-head-red-on-base';

/** A first round's head that is red the way its base is (#703). */
export interface RedOnBase {
  readonly targetSha: string;
  readonly mergeBaseSha: string;
  readonly baseBranch: string;
  readonly scopes: readonly { readonly head: StandingScopeFailure; readonly base: StandingScopeFailure }[];
}

/** The event payload for {@link REVIEW_HEAD_RED_ON_BASE_EVENT}. */
export function redOnBasePayload(red: RedOnBase): Record<string, unknown> {
  const run = (failure: StandingScopeFailure) => ({ run_id: failure.runId, exit_code: failure.exitCode, timed_out: failure.timedOut });
  return {
    target_sha: red.targetSha,
    merge_base_sha: red.mergeBaseSha,
    base_branch: red.baseBranch,
    scopes: red.scopes.map(({ head, base }) => ({ scope: head.scope, head: run(head), base: run(base) })),
  };
}

/**
 * The ready gate before a first round (#703). Admits a head none of whose
 * standing scopes last failed; admits a red head when each failing scope's
 * newest clean run on the lane's merge base failed too (returned, to be
 * recorded as pre-existing); refuses anything else with
 * {@link ReviewHeadFailingError}, before any job row.
 */
export function admitReviewHead(input: {
  readonly ledger: LedgerApi;
  readonly jobId: string;
  readonly parentJobId: string;
  readonly targetSha: string;
  readonly lanes: readonly WorktreeLane[];
  readonly gitDir: string | null;
}): RedOnBase | null {
  const { ledger, jobId, parentJobId } = input;
  const target = input.targetSha.toLowerCase();
  const failures = ledger.failingStandingScopes(parentJobId, target);
  if (failures.length === 0) return null;
  const lane = input.lanes.find((candidate) => candidate.kind === 'job' && candidate.id === parentJobId);
  const laneBase = lane === undefined ? null : recordedLaneBase(ledger, parentJobId, lane.id);
  const gitDir = input.gitDir ?? lane?.path ?? null;
  if (lane === undefined || laneBase === null || gitDir === null) {
    throw new ReviewHeadFailingError(jobId, target, failures, null, lane === undefined ? 'the job has no lane' : 'its lane has no recorded base');
  }
  const base = laneMergeBase(gitDir, laneBase.branch, target);
  if (typeof base !== 'string') throw new ReviewHeadFailingError(jobId, target, failures, null, base.problem);
  const onBase = new Map(ledger.failingStandingScopes(parentJobId, base).map((failure) => [failure.scope, failure]));
  const ours = failures.filter((failure) => !onBase.has(failure.scope));
  if (ours.length > 0) throw new ReviewHeadFailingError(jobId, target, ours, base);
  return {
    targetSha: target,
    mergeBaseSha: base,
    baseBranch: laneBase.branch,
    scopes: failures.map((head) => ({ head, base: onBase.get(head.scope)! })),
  };
}

/** The single merge base of `commit` and `origin/<branch>` in `gitDir`, or
 * why it cannot be read. */
function laneMergeBase(gitDir: string, branch: string, commit: string): string | { readonly problem: string } {
  const branchTip = git(gitDir, ['show-ref', '--verify', '--hash', `refs/remotes/origin/${branch}`]);
  const tip = branchTip.ok ? resolveCommit(gitDir, branchTip.out) : null;
  if (tip === null) return { problem: `the base branch origin/${branch} is not in the repository` };
  const bases = git(gitDir, ['merge-base', '--all', commit, tip]);
  const found = bases.ok ? bases.out.split('\n').filter((line) => line !== '') : [];
  return found.length === 1 ? found[0]!.toLowerCase() : { problem: `no single merge base with origin/${branch}` };
}

/** The kind of review a review job's delivery gives: `round` for a first
 * round or a full round (and every review from before kinds existed),
 * `fix-check` for a focused check of one fix commit. */
export function reviewKindOf(ledger: Pick<LedgerApi, 'latestJobEvent'>, jobId: string): ReviewDeltaKind {
  return recordedReviewDelta(ledger, jobId)?.kind ?? 'round';
}

/** One head a job's reviews covered (#703), as the service reads it: how
 * many first or full rounds still count there, how many a round head needs,
 * and whether it is one. */
interface RoundStanding {
  /** Reviews of any kind whose delivery still counts there. */
  readonly delivered: number;
  readonly counted: number;
  readonly needed: number;
  readonly roundHead: boolean;
}

/**
 * The heads a job's reviews covered, in the order each was first
 * commissioned, with their round standing (#703). The service cannot tell
 * which lens a review job is, so a full round is known by its size: a head
 * is a round head when the first or full rounds that still count there are
 * at least as many as at the round head before it (at least one for the
 * first). A lone round review at a head — a replacement, or one lens sent
 * where a fix-check or a full round was due — never makes it a round head.
 * How many lenses the first round needed is the commissioner's to send:
 * the service takes the first round head's count as given.
 */
function roundStandings(ledger: LedgerApi, jobId: string): ReadonlyMap<string, RoundStanding> {
  const counted = new Map<string, { delivered: number; rounds: number }>();
  const reviews = ledger.listChildJobs(jobId);
  // A review a later one of its lens replaced no longer counts on its head.
  const replaced = replacedAmong(ledger, reviews);
  for (const review of reviews) {
    if (review.deliverable !== 'review' || review.targetSha === null) continue;
    const sha = review.targetSha.trim().toLowerCase();
    const head = counted.get(sha) ?? { delivered: 0, rounds: 0 };
    if (!replaced.has(review.id) && reviewStillCounts(ledger, review)) {
      head.delivered += 1;
      if (reviewKindOf(ledger, review.id) === 'round') head.rounds += 1;
    }
    counted.set(sha, head);
  }
  const standings = new Map<string, RoundStanding>();
  let previous = 0;
  for (const [sha, { delivered, rounds }] of counted) {
    const needed = Math.max(1, previous);
    const roundHead = rounds >= needed;
    if (roundHead) previous = rounds;
    standings.set(sha, { delivered, counted: rounds, needed, roundHead });
  }
  return standings;
}

/** #703: whether a review job of `jobId` delivered on exactly `commit` (a
 * later review answers a review only when one was delivered there). */
export function reviewDeliveredOn(ledger: LedgerApi, jobId: string, commit: string): boolean {
  const sha = commit.trim().toLowerCase();
  return ledger.listChildJobs(jobId).some((review) => review.deliverable === 'review' &&
    (review.targetSha ?? '').trim().toLowerCase() === sha && deliveryCounts(ledger, review));
}

/** #703: the kind of review a carry's source head had ({@link CarrySourceKind}). */
function carrySourceKind(standing: RoundStanding): Exclude<CarrySourceKind, 'unknown'> {
  if (standing.roundHead) return 'round';
  return standing.delivered > standing.counted ? 'fix-check' : 'partial-round';
}

/** Whether a full round of `jobId` reviewed exactly `commit` with coverage
 * that still counts ({@link roundStandings}). A fix-check's delivery is not
 * a round's. */
function roundReviewed(ledger: LedgerApi, jobId: string, commit: string): boolean {
  return roundStandings(ledger, jobId).get(commit)?.roundHead ?? false;
}

/** The carried receipts (#644) to be read when a fix-check starts from a
 * carried head: far more than a lane's hourly answer budget can write. */
const FIX_CHECK_CARRY_RECEIPTS_READ = 1_000;

/**
 * Admit a fix-check (#703), or refuse it naming why a full round is earned.
 * `delta` is bound to the verified object store; `parentJobId` is the job
 * whose change it checks and `lanes` that job's lanes. Returns the binding
 * with the standing it proved. Throws ReviewDeltaError, before any job row.
 */
export function admitFixCheck(input: {
  readonly ledger: LedgerApi;
  readonly jobId: string;
  readonly parentJobId: string | undefined;
  readonly lanes: readonly WorktreeLane[];
  readonly objectStore: string;
  readonly delta: ReviewDeltaBinding;
  readonly blind: boolean;
}): ReviewDeltaBinding {
  const { ledger, jobId, parentJobId, delta } = input;
  const store = input.objectStore;
  if (parentJobId === undefined) {
    throw new ReviewDeltaError(`job "${jobId}": a fix-check is commissioned by the job whose change it checks: send parent_job_id`);
  }
  const start = delta.lastReviewedSha.toLowerCase();
  const target = delta.targetSha.toLowerCase();
  const lane = input.lanes.find((candidate) => candidate.kind === 'job' && candidate.id === parentJobId);
  const laneBase = lane === undefined ? null : recordedLaneBase(ledger, parentJobId, lane.id);
  if (lane === undefined || laneBase === null) {
    throw new ReviewDeltaError(
      `job "${jobId}": job "${parentJobId}" has ${lane === undefined ? 'no lane' : 'no recorded base for its lane'}, so the change its round reviewed cannot be read — ${FULL_ROUND_EARNED}`,
    );
  }

  // 1. The head it starts from: reviewed by a full round, or carried from
  // such a head. Never a head only a fix-check reviewed, so a final head is
  // at most one fix commit (plus carries) away from a full round.
  let roundHead: string | null = roundReviewed(ledger, parentJobId, start) ? start : null;
  let carryReceipt: number | null = null;
  if (roundHead === null) {
    for (const event of ledger.listJobEventsByKinds(parentJobId, [COVERAGE_CARRIED_EVENT], { limit: FIX_CHECK_CARRY_RECEIPTS_READ })) {
      const payload = event.payload as { readonly target_sha?: unknown; readonly last_reviewed_sha?: unknown; readonly lane_base_sha?: unknown } | null;
      const from = payload?.last_reviewed_sha;
      if (payload?.target_sha !== start || typeof from !== 'string' || payload.lane_base_sha !== laneBase.sha) continue;
      if (!roundReviewed(ledger, parentJobId, from)) continue;
      roundHead = from;
      carryReceipt = event.seq;
      break;
    }
  }
  if (roundHead === null) {
    throw new ReviewDeltaError(
      `job "${jobId}": review_delta.last_reviewed_sha ${start} was not reviewed by a full round of job "${parentJobId}" ` +
        '(only a fix-check, or no review that still counts, delivered there), and no carried receipt brings a full round\'s coverage to it. ' +
        `A focused check starts only from a head a full round reviewed — ${FULL_ROUND_EARNED}`,
    );
  }

  // 2. One commit with one parent: the fixes of a round land together.
  const parents = git(store, ['rev-list', '--parents', '--max-count=1', target]);
  const parentCount = parents.ok ? parents.out.split(/\s+/u).length - 1 : null;
  if (delta.rangeCommits !== 1 || parentCount !== 1) {
    const what = delta.rangeCommits !== 1 ? `${start}..${target} holds ${delta.rangeCommits} commits`
      : parentCount === null ? `the parents of ${target} cannot be read` : `${target} is a merge commit`;
    throw new ReviewDeltaError(`job "${jobId}": a fix-check checks one fix commit with one parent on the reviewed head, but ${what} — ${FULL_ROUND_EARNED}`);
  }

  // 3. A claims lens checks the findings the commit answers for it.
  if (!input.blind && delta.priorFindings.length === 0) {
    throw new ReviewDeltaError(
      `job "${jobId}": a fix-check answers the findings this lens raised — name them in review_delta.prior_findings; ` +
        'a lens whose findings the commit does not answer is not commissioned for its check',
    );
  }

  // 4. Files outside the change the round reviewed: each named, with why it
  // changes no behaviour, or the fix reaches past what was reviewed.
  const mergeBase = laneMergeBase(store, laneBase.branch, roundHead);
  const reviewed = typeof mergeBase === 'string' ? changedPaths(store, mergeBase, roundHead) : null;
  if (reviewed === null) {
    throw new ReviewDeltaError(
      `job "${jobId}": the change the round reviewed at ${roundHead} cannot be read against origin/${laneBase.branch} ` +
        `(${typeof mergeBase === 'string' ? 'the diff is unreadable' : mergeBase.problem}) — ${FULL_ROUND_EARNED}`,
    );
  }
  const fixPaths = new Set(delta.deltaPaths);
  const named = new Set(delta.outsideReviewed.map((entry) => entry.path));
  const unnamed = delta.deltaPaths.filter((path) => !reviewed.has(path) && !named.has(path));
  const listed = (paths: readonly string[]): string =>
    `${paths.slice(0, 10).map(lineSafeLiteral).join(', ')}${paths.length > 10 ? ', …' : ''}`;
  for (const { path } of delta.outsideReviewed) {
    if (!fixPaths.has(path)) {
      // A misspelling (git's quoted form, another Unicode normal form) is
      // refused with the commit's own spelling of what is still unnamed.
      throw new ReviewDeltaError(
        `job "${jobId}": review_delta.outside_reviewed names ${lineSafeLiteral(path)}, which the fix commit does not change; ` +
          (unnamed.length === 0
            ? 'every file it changes outside the reviewed change is already named'
            : `the files it changes outside the reviewed change still unnamed, exactly as git spells them, are ${listed(unnamed)}`),
      );
    }
    if (reviewed.has(path)) {
      throw new ReviewDeltaError(
        `job "${jobId}": review_delta.outside_reviewed names ${lineSafeLiteral(path)}, which is inside the change the round reviewed: name only files outside it`,
      );
    }
  }
  if (unnamed.length > 0) {
    throw new ReviewDeltaError(
      `job "${jobId}": the fix commit changes ${unnamed.length} file(s) outside the change the round reviewed (${listed(unnamed)}): ` +
        `name each in review_delta.outside_reviewed with why it changes no behaviour, or, when it does change behaviour, ${FULL_ROUND_EARNED}`,
    );
  }
  return { ...delta, fixCheck: { roundHead, carryReceipt } };
}

// ------------------------------------------------------------------
// A replaced review (#703 review round 3)
// ------------------------------------------------------------------

/** #703: recorded on a review job that replaces another of its lens: the
 * replaced review no longer counts on its head; it stays on record. */
export const REVIEW_REPLACES_EVENT = 'job.review-replaces';
const REVIEW_REPLACEMENT_REASON_MAX = 500;

/** The review a new one replaces, and why (`replaces_review`). */
export interface ReviewReplacementRequest {
  readonly jobId: string;
  readonly reason: string;
}

/** A `replaces_review` that is malformed, or names a review the new one
 * cannot replace. Refused before any job row exists. */
export class ReviewReplacementError extends Error {
  constructor(message: string) { super(message); this.name = 'ReviewReplacementError'; }
}

/** Parse the HTTP `replaces_review` — `{job_id, reason}`. */
export function parseReviewReplacement(raw: unknown): ReviewReplacementRequest {
  if (!isRecord(raw)) throw new ReviewReplacementError('replaces_review must be an object {job_id, reason}');
  const { job_id: jobId, reason, ...rest } = raw;
  const [extra] = Object.keys(rest);
  if (extra !== undefined) throw new ReviewReplacementError(`replaces_review has unknown field "${extra}"`);
  if (typeof jobId !== 'string' || jobId.trim() === '' || jobId.trim() !== jobId || hasLineUnsafe(jobId)) {
    throw new ReviewReplacementError('replaces_review.job_id must be the id of the review it replaces');
  }
  if (typeof reason !== 'string' || reason.trim() === '' || reason.length > REVIEW_REPLACEMENT_REASON_MAX || hasLineUnsafe(reason)) {
    throw new ReviewReplacementError(`replaces_review.reason must say why, in 1-${REVIEW_REPLACEMENT_REASON_MAX} characters on one line`);
  }
  return { jobId, reason };
}

/** The reviews among `reviews` that a later one replaced, each with the
 * review that took its place and why. */
function replacedAmong(
  ledger: Pick<LedgerApi, 'latestJobEvent'>,
  reviews: readonly { readonly id: string }[],
): ReadonlyMap<string, { readonly by: string; readonly reason: string }> {
  const replaced = new Map<string, { readonly by: string; readonly reason: string }>();
  for (const review of reviews) {
    const record = ledger.latestJobEvent(review.id, REVIEW_REPLACES_EVENT);
    if (record === null) continue;
    const payload = record.payload as { readonly replaces?: unknown; readonly reason?: unknown } | null;
    if (typeof payload?.replaces !== 'string' || typeof payload.reason !== 'string') {
      throw new ReviewSourceRecordError(`job "${review.id}": its review replacement record (event ${String(record.seq)}) is malformed`);
    }
    if (!replaced.has(payload.replaces)) replaced.set(payload.replaces, { by: review.id, reason: payload.reason });
  }
  return replaced;
}

/** The review that replaced `jobId` and why, or null (#703). */
export function reviewReplacedBy(ledger: LedgerApi, jobId: string): { readonly by: string; readonly reason: string } | null {
  const parent = ledger.getJob(jobId)?.parentJobId ?? null;
  if (parent === null) return null;
  return replacedAmong(ledger, ledger.listChildJobs(parent)).get(jobId) ?? null;
}

/** Admit a review that replaces another (#703): the replaced one must be a
 * review the same job commissioned, of the same head and the same kind, and
 * not replaced already. Returns the record to write on the new job. */
export function admitReviewReplacement(ledger: LedgerApi, input: {
  readonly jobId: string;
  readonly deliverable: string | undefined;
  readonly parentJobId: string | undefined;
  readonly targetSha: string | undefined;
  readonly kind: ReviewDeltaKind;
  readonly replaces: ReviewReplacementRequest;
}): Record<string, unknown> {
  const { replaces } = input;
  const refuse = (why: string): never => {
    throw new ReviewReplacementError(`job "${input.jobId}": replaces_review names "${replaces.jobId}", ${why}`);
  };
  if (input.deliverable !== 'review' || input.parentJobId === undefined || input.targetSha === undefined) {
    return refuse('but only a review a job commissions, with parent_job_id and target_sha, replaces one');
  }
  if (replaces.jobId === input.jobId) return refuse('which is this review itself');
  const old = ledger.getJob(replaces.jobId);
  if (old === null) return refuse('which is not a job');
  if (old.deliverable !== 'review') return refuse('which is not a review');
  if ((old.parentJobId ?? null) !== input.parentJobId) {
    return refuse(`which job "${String(old.parentJobId)}" commissioned, not "${input.parentJobId}": a replacement stays in the same lane`);
  }
  const head = input.targetSha.trim().toLowerCase();
  if ((old.targetSha ?? '').trim().toLowerCase() !== head) {
    return refuse(`which reviewed ${String(old.targetSha)}, not ${input.targetSha}: a replacement reviews the same head`);
  }
  const oldKind = reviewKindOf(ledger, old.id);
  if (oldKind !== input.kind) return refuse(`which was a ${oldKind}, not a ${input.kind}: a replacement is the same kind of review`);
  const already = replacedAmong(ledger, ledger.listChildJobs(input.parentJobId)).get(old.id);
  if (already !== undefined && already.by !== input.jobId) return refuse(`which "${already.by}" already replaced`);
  return { replaces: old.id, reason: replaces.reason, target_sha: head, kind: input.kind };
}

/** One reviewed head of a job (#703): the review jobs on it and the kind of
 * review it had — `round` when any of them was a first or full round. A
 * round in kind is a round head (a fix-check may start there) only when its
 * first or full rounds that still count (`counted_rounds`) are at least
 * `rounds_needed`, the count at the round head before it. */
export interface ReviewRoundsHead {
  readonly sha: string;
  readonly kind: ReviewDeltaKind;
  readonly jobs: readonly string[];
  /** Reviews of any kind whose delivery still counts on the head: a head
   * with none is listed, never counted as a round or a fix-check. */
  readonly counted_reviews: number;
  readonly counted_rounds: number;
  readonly rounds_needed: number;
  readonly round_head: boolean;
  /** Reviews on the head a later review of the same lens replaced: on
   * record, never counted, each with the review that took its place and
   * why. */
  readonly replaced: readonly { readonly job_id: string; readonly replaced_by: string; readonly reason: string }[];
}

/** A job's reviews, counted (#703): every review job it commissioned, the
 * heads full rounds reviewed and the heads only fix-checks reviewed — a head
 * counts only when a review's delivery there still counts. A job from before
 * kinds existed reads as rounds only. */
export interface ReviewRounds {
  readonly job_id: string;
  readonly reviewer_jobs: number;
  readonly rounds: number;
  readonly fix_checks: number;
  readonly heads: readonly ReviewRoundsHead[];
}

/** Read a job's rounds and reviewer jobs from the ledger: its review jobs,
 * grouped by the head each reviewed, in the order they were commissioned. */
export function reviewRoundsOf(ledger: LedgerApi, jobId: string): ReviewRounds {
  if (ledger.getJob(jobId) === null) throw new RecordNotFound(`job "${jobId}" not found`);
  const reviews = ledger.listChildJobs(jobId).filter((review) => review.deliverable === 'review');
  const heads = new Map<string, { kind: ReviewDeltaKind; jobs: string[] }>();
  const replaced = replacedAmong(ledger, reviews);
  for (const review of reviews) {
    const sha = (review.targetSha ?? '').trim().toLowerCase();
    const kind = reviewKindOf(ledger, review.id);
    const head = heads.get(sha) ?? { kind, jobs: [] };
    if (kind === 'round') head.kind = 'round';
    head.jobs.push(review.id);
    heads.set(sha, head);
  }
  const standings = roundStandings(ledger, jobId);
  const list = [...heads].map(([sha, head]): ReviewRoundsHead => {
    const standing = standings.get(sha) ?? { delivered: 0, counted: 0, needed: 1, roundHead: false };
    return {
      sha, kind: head.kind, jobs: head.jobs, counted_reviews: standing.delivered,
      counted_rounds: standing.counted, rounds_needed: standing.needed, round_head: standing.roundHead,
      replaced: head.jobs.flatMap((id) => {
        const by = replaced.get(id);
        return by === undefined ? [] : [{ job_id: id, replaced_by: by.by, reason: by.reason }];
      }),
    };
  });
  return {
    job_id: jobId,
    reviewer_jobs: reviews.length,
    rounds: list.filter((head) => head.kind === 'round' && head.counted_reviews > 0).length,
    fix_checks: list.filter((head) => head.kind === 'fix-check' && head.counted_reviews > 0).length,
    heads: list,
  };
}

// ------------------------------------------------------------------
// PR-body evidence at review-lens dispatch (issue #635)
// ------------------------------------------------------------------

const EVIDENCE_GIT_TIMEOUT_MS = 10_000;
const EVIDENCE_GIT_MAX_BYTES = 64 * 1024 * 1024;
/** One code-host read (a body, a status count): short, and never fatal. */
const CODE_HOST_READ_TIMEOUT_MS = 10_000;
/** Total synchronous git time one evidence check may spend. */
export const EVIDENCE_GIT_BUDGET_MS = 5_000;
const execFileAsync = promisify(execFile);

/** C-locale git, so a missing path is recognized by git's own words. */
function cGitEnv(): NodeJS.ProcessEnv {
  return { ...repositoryGitEnv(true), LANGUAGE: 'C' };
}

/** One file's text at a commit; null when the path is not a file there
 * (missing, or outside the repository). Any other failure throws: the PR
 * evidence check then leaves that citation unchecked, never refused. */
export function fileAtCommit(repoPath: string, sha: string, path: string, timeoutMs = EVIDENCE_GIT_TIMEOUT_MS): string | null {
  const result = spawnSync('git', ['-C', repoPath, 'cat-file', 'blob', `${sha}:${path}`], {
    encoding: 'utf8', timeout: timeoutMs, maxBuffer: EVIDENCE_GIT_MAX_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'], env: cGitEnv(),
  });
  if (result.error !== undefined) throw result.error;
  if (result.status === 0) return result.stdout;
  const stderr = result.stderr ?? '';
  if (/does not exist in|exists on disk, but not in|Not a valid object name|outside repository|is not a blob/u.test(stderr)) return null;
  throw new Error(`git cat-file ${sha}:${path} exited ${String(result.status)}: ${stderr.trim().slice(0, 200)}`);
}

/** Every tracked path at a commit; null when the tree cannot be listed. */
export function treeAtCommit(repoPath: string, sha: string, timeoutMs = EVIDENCE_GIT_TIMEOUT_MS): readonly string[] | null {
  const result = spawnSync('git', ['-C', repoPath, 'ls-tree', '-r', '-z', '--name-only', sha], {
    encoding: 'utf8', timeout: timeoutMs, maxBuffer: EVIDENCE_GIT_MAX_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'], env: cGitEnv(),
  });
  if (result.error !== undefined || result.status !== 0) return null;
  return result.stdout.split('\0').filter((path) => path !== '');
}

/** The readers one evidence check uses at one commit, sharing a total git
 * time budget: past it, a read throws (the citation is noted "not fully
 * checked", never refused) and the tree is unlistable (bare names are not
 * checked). The tree is listed at most once. */
export function evidenceReaders(repoPath: string, sha: string, budgetMs = EVIDENCE_GIT_BUDGET_MS, now: () => number = Date.now): {
  readonly readFile: (path: string) => string | null;
  readonly findFiles: (basename: string) => readonly string[] | null;
} {
  let spent = 0;
  const timed = <T>(read: (timeoutMs: number) => T): T => {
    const left = budgetMs - spent;
    if (left <= 0) throw new Error(`the ${String(budgetMs)} ms git budget for this check is spent: not fully checked`);
    const started = now();
    try {
      return read(Math.min(EVIDENCE_GIT_TIMEOUT_MS, left));
    } finally {
      spent += Math.max(0, now() - started);
    }
  };
  let tree: readonly string[] | null | undefined;
  return {
    readFile: (path) => timed((timeoutMs) => fileAtCommit(repoPath, sha, path, timeoutMs)),
    findFiles: (basename) => {
      if (tree === undefined) {
        try {
          tree = timed((timeoutMs) => treeAtCommit(repoPath, sha, timeoutMs));
        } catch {
          tree = null;
        }
      }
      return tree === null ? null : tree.filter((path) => path === basename || path.endsWith(`/${basename}`));
    },
  };
}

const GITHUB_PULL = /^https:\/\/([^/\s]+)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)\/?$/u;

/** A GitHub pull request URL on a host the Perkins head probe accepts. */
function githubPull(prUrl: string): { readonly host: string; readonly owner: string; readonly repo: string; readonly number: number } | null {
  const match = GITHUB_PULL.exec(prUrl.trim());
  if (match === null || !isGitHubRemote(match[1] as string)) return null;
  return { host: match[1] as string, owner: match[2] as string, repo: match[3] as string, number: Number(match[4]) };
}

/** Read a GitHub pull request's description off the event loop (`gh api`).
 * Null for anything else, or on any failure: the gate fails open. */
export async function readGitHubPrBody(prUrl: string): Promise<string | null> {
  const pull = githubPull(prUrl);
  if (pull === null) return null;
  try {
    const { stdout } = await execFileAsync('gh', ['api', '--hostname', pull.host, `repos/${pull.owner}/${pull.repo}/pulls/${String(pull.number)}`, '--jq', '.body // ""'], {
      encoding: 'utf8', timeout: CODE_HOST_READ_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024,
    });
    return stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  } catch {
    return null;
  }
}

/** The number of legacy commit statuses (Vercel, codecov, …) on a GitHub
 * head: GitHub's "All N checks" counts them beside check runs, the recorded
 * rollup does not. Null on any failure (a count claim then fails open). */
export async function readGitHubCommitStatusCount(prUrl: string, sha: string): Promise<number | null> {
  const pull = githubPull(prUrl);
  if (pull === null || !/^[0-9a-f]{40}$/iu.test(sha)) return null;
  try {
    const { stdout } = await execFileAsync('gh', ['api', '--hostname', pull.host, githubCommitStatusPath(pull.owner, pull.repo, sha), '--jq', '.total_count'], {
      encoding: 'utf8', timeout: CODE_HOST_READ_TIMEOUT_MS, maxBuffer: 1024 * 1024,
    });
    const count = Number(stdout.trim());
    return Number.isSafeInteger(count) && count >= 0 ? count : null;
  } catch {
    return null;
  }
}

export interface ReviewEvidenceGateInput {
  readonly jobId: string;
  /** The review target the dispatch names (a PR url for review jobs). */
  readonly targetRef?: string;
  readonly parentJobId?: string;
  readonly source: ReviewSourceBinding;
}

export interface ReviewEvidenceGateOutcome {
  readonly findings: readonly PrEvidenceFinding[];
  /** Why the gate checked less than everything (fail-open), or null. */
  readonly note: string | null;
}

/** Runs before a review-lens job row exists; resolves the findings that
 * refuse the dispatch. Never rejects: any failure admits with a note. */
export type ReviewEvidenceGate = (input: ReviewEvidenceGateInput) => Promise<ReviewEvidenceGateOutcome>;

/** A pull-request reference a review dispatch can name. */
const PR_URL = /^https:\/\/\S+\/(?:pull|-\/merge_requests)\/\d+\/?$/u;
const GATE_CACHE_TTL_MS = 10 * 60 * 1000;
const GATE_CACHE_MAX = 64;

/**
 * The route-B gate: the PR named by the dispatch's `target_ref` (or, when
 * that is not a PR url, the parent job's registered PR) has its body read
 * and checked with the same rules as Perkins admission — cited tests at the
 * proven review target, count claims against the parent job's recorded
 * green GitHub rollup at that target (plus the head's commit statuses,
 * read only when a claim exceeds the check runs). Fail-open throughout: no
 * PR, an unreadable body, the opt-out marker, an unreadable status count or
 * any unexpected error admits the dispatch with a note. An outcome is
 * reused for the same PR, target and body for ten minutes, so the lenses of
 * one round pay for one check; git reads share a time budget.
 */
export function prEvidenceReviewGate(options: {
  readonly ledger: Pick<LedgerApi, 'getJob' | 'latestJobEvent'>;
  readonly readPrBody: (prUrl: string) => Promise<string | null>;
  readonly readStatusCount?: (prUrl: string, sha: string) => Promise<number | null>;
  readonly gitBudgetMs?: number;
  readonly now?: () => number;
}): ReviewEvidenceGate {
  const now = options.now ?? Date.now;
  const cache = new Map<string, { readonly at: number; readonly outcome: ReviewEvidenceGateOutcome }>();
  const judge = async (input: ReviewEvidenceGateInput): Promise<ReviewEvidenceGateOutcome> => {
    const named = input.targetRef?.trim();
    const parent = input.parentJobId === undefined ? null : options.ledger.getJob(input.parentJobId);
    const prUrl = named !== undefined && PR_URL.test(named) ? named : parent?.prUrl ?? null;
    if (prUrl === null) return { findings: [], note: 'no pull request is named or registered: PR-body evidence not checked' };
    let body: string | null;
    try {
      body = await options.readPrBody(prUrl);
    } catch {
      body = null;
    }
    if (body === null) return { findings: [], note: `the body of ${prUrl} could not be read: PR-body evidence not checked` };
    if (prBodyOptsOut(body)) return { findings: [], note: `${prUrl} carries ${PR_EVIDENCE_OPT_OUT}: PR-body evidence not checked` };
    const { targetSha, repoPath } = input.source;
    const key = `${prUrl}\0${targetSha}\0${createHash('sha256').update(body, 'utf8').digest('hex')}`;
    const cached = cache.get(key);
    if (cached !== undefined && now() - cached.at < GATE_CACHE_TTL_MS) return cached.outcome;
    const pull = GITHUB_PULL.exec(prUrl);
    const rollup = parent !== null && pull !== null
      ? rollupFromCiRecord(renderRecordedCiEvidence({
          events: {
            branchState: options.ledger.latestJobEvent(parent.id, CI_BRANCH_STATE_EVENT),
            ciGreen: options.ledger.latestJobEvent(parent.id, CI_GREEN_EVENT),
            ciFailed: options.ledger.latestJobEvent(parent.id, CI_FAILED_EVENT),
          },
          targetSha,
          expectedRepo: `${pull[2] as string}/${pull[3] as string}`,
          expectedPr: Number(pull[4]),
        }).record, targetSha)
      : null;
    let statuses: number | null = null;
    if (prBodyCountExceedsRollup(body, rollup) && options.readStatusCount !== undefined) {
      try {
        statuses = await options.readStatusCount(prUrl, targetSha);
      } catch {
        statuses = null;
      }
    }
    const readers = evidenceReaders(repoPath, targetSha, options.gitBudgetMs ?? EVIDENCE_GIT_BUDGET_MS, now);
    const result = checkPrEvidence({ body, rollup, statuses, readFile: readers.readFile, findFiles: readers.findFiles, head: targetSha });
    const outcome = { findings: result.findings, note: result.notes.length === 0 ? null : result.notes.join('; ') };
    // Only an admit is reused: a refusal is judged again, so a commit status
    // or a CI record that lands after it is seen at once.
    if (outcome.findings.length === 0) cache.set(key, { at: now(), outcome });
    while (cache.size > GATE_CACHE_MAX) cache.delete(cache.keys().next().value as string);
    return outcome;
  };
  return async (input) => {
    try {
      return await judge(input);
    } catch (error) {
      return { findings: [], note: `the PR-body evidence check failed unexpectedly (${error instanceof Error ? error.message : String(error)}): not checked` };
    }
  };
}
