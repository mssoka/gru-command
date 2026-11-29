import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import type { LedgerApi } from '../ledger/api.js';
import { hasLineUnsafe, lineSafeLiteral } from './line-safe.js';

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
 * addition), or null when the range cannot be read. */
export function changedPaths(storeDir: string, base: string, target: string): ReadonlySet<string> | null {
  const result = spawnSync('git', ['diff', '--name-only', '--no-renames', '-z', base, target], { cwd: storeDir, encoding: 'utf-8', env: cleanGitEnv(), maxBuffer: 64 * 1024 * 1024 });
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

/** Bounds on a `review_delta`: the prior findings are rendered verbatim into
 * the brief, so their count and size are capped at the boundary. */
export const REVIEW_DELTA_MAX_ROUND = 1000;
export const REVIEW_DELTA_MAX_PRIOR_FINDINGS = 64;
export const REVIEW_FINDING_ID_MAX_LENGTH = 64;
export const REVIEW_FINDING_ANCHOR_MAX_LENGTH = 512;
export const REVIEW_FINDING_CLAIM_MAX_LENGTH = 500;

/** One finding of an earlier round, as the commissioner's triage logged it. */
export interface ReviewPriorFinding {
  /** The triage row's id, unique within the delta. */
  readonly id: string;
  /** `path` or `path:line` (repo-relative) the finding cited. */
  readonly anchor: string;
  readonly class: ReviewFindingClass;
  /** One line: what the finding claimed. */
  readonly claim: string;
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
}

/** The named boundary error for a malformed or unusable `review_delta`. */
export class ReviewDeltaError extends Error {
  constructor(message: string) { super(message); this.name = 'ReviewDeltaError'; }
}

export const REVIEW_DELTA_EVENT = 'job.review-delta-bound';

const FINDING_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const ANCHOR_LINE = /^(.+):([1-9][0-9]{0,8})$/u;

/** The path an anchor names (`path` or `path:line`). */
export function anchorPath(anchor: string): string {
  return ANCHOR_LINE.exec(anchor)?.[1] ?? anchor;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refuseUnknown(where: string, rest: Record<string, unknown>): void {
  const [extra] = Object.keys(rest);
  if (extra !== undefined) throw new ReviewDeltaError(`${where} has unknown field "${extra}"`);
}

/** The anchor's problem, or null: a repo-relative path inside the
 * repository, optionally `:line`, on one line. */
function anchorProblem(anchor: string): string | null {
  if (anchor.length > REVIEW_FINDING_ANCHOR_MAX_LENGTH) return `is longer than ${REVIEW_FINDING_ANCHOR_MAX_LENGTH} characters`;
  if (hasLineUnsafe(anchor)) return 'holds a control, separator or other line-unsafe character';
  if (anchor.trim() !== anchor) return 'must not start or end with whitespace';
  const path = anchorPath(anchor);
  if (path.startsWith('/') || path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return `must be a repo-relative path inside the repository, optionally followed by :line (got ${lineSafeLiteral(anchor)})`;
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
}): ReviewDelta {
  const { round, lastReviewedSha, priorFindings } = delta;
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
    throw new ReviewDeltaError(`review_delta.prior_findings carries ${priorFindings.length} findings; at most ${REVIEW_DELTA_MAX_PRIOR_FINDINGS} are accepted`);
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
    if (typeof anchor !== 'string' || anchor === '') throw new ReviewDeltaError(`${where}.anchor must be a non-empty string: path or path:line`);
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
  return { round, lastReviewedSha: lastReviewedSha.trim(), priorFindings: findings };
}

/** Parse the HTTP `review_delta` — `{round, last_reviewed_sha,
 * prior_findings?: [{id, anchor, class, claim}]}`. Present-but-malformed
 * fields fail loud; an absent `prior_findings` is none, a present one is a
 * non-empty array. */
export function parseReviewDelta(raw: unknown): ReviewDelta {
  if (!isRecord(raw)) throw new ReviewDeltaError('review_delta must be an object {round, last_reviewed_sha, prior_findings?}');
  const { round, last_reviewed_sha: lastReviewedSha, prior_findings: priorFindings, ...rest } = raw;
  refuseUnknown('review_delta', rest);
  if (priorFindings !== undefined && (!Array.isArray(priorFindings) || priorFindings.length === 0)) {
    throw new ReviewDeltaError('review_delta.prior_findings must be a non-empty array when supplied');
  }
  const findings = ((priorFindings ?? []) as readonly unknown[]).map((entry, index) => {
    if (!isRecord(entry)) return entry;
    const { id, anchor, class: findingClass, claim, ...extra } = entry;
    refuseUnknown(`review_delta.prior_findings[${index}]`, extra);
    return { id, anchor, class: findingClass, claim };
  });
  return checkReviewDelta({ round, lastReviewedSha, priorFindings: findings });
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
  if (binding.targetBase !== last || binding.rangeCommits === null) {
    throw new ReviewDeltaError(
      `job "${jobId}": review_delta.last_reviewed_sha ${delta.lastReviewedSha} is not the round's target_base ${binding.targetBase ?? '(none)'} — ` +
        'a round after the first reviews last_reviewed_sha..target_sha: send target_base equal to it, or omit target_base',
    );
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
  return {
    round: delta.round,
    lastReviewedSha: last,
    targetSha: binding.targetSha,
    rangeCommits: binding.rangeCommits,
    deltaPaths: [...changed].sort(),
    priorFindings: delta.priorFindings,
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
  };
}

/** The review delta a job's dispatch bound, read back from its durable
 * record so a fresh session on the same lane is briefed with the same delta.
 * null = the job carries no delta; a malformed record throws
 * ReviewSourceRecordError. */
export function recordedReviewDelta(ledger: Pick<LedgerApi, 'latestJobEvent'>, jobId: string): ReviewDeltaBinding | null {
  const event = ledger.latestJobEvent(jobId, REVIEW_DELTA_EVENT);
  if (event === null) return null;
  const payload = event.payload as Partial<Record<'round' | 'last_reviewed_sha' | 'target_sha' | 'range_commits' | 'delta_paths' | 'prior_findings', unknown>>;
  const malformed = (): ReviewSourceRecordError =>
    new ReviewSourceRecordError(`job "${jobId}": its review delta record (event ${String(event.seq)}) is malformed — the reviewer's delta cannot be re-delivered`);
  if (typeof payload.last_reviewed_sha !== 'string' || typeof payload.target_sha !== 'string' || typeof payload.range_commits !== 'number' ||
      !Array.isArray(payload.delta_paths) || !payload.delta_paths.every((path) => typeof path === 'string')) {
    throw malformed();
  }
  let delta: ReviewDelta;
  try {
    delta = checkReviewDelta({ round: payload.round, lastReviewedSha: payload.last_reviewed_sha, priorFindings: payload.prior_findings });
  } catch (error) {
    if (error instanceof ReviewDeltaError) throw malformed();
    throw error;
  }
  return {
    round: delta.round,
    lastReviewedSha: payload.last_reviewed_sha,
    targetSha: payload.target_sha,
    rangeCommits: payload.range_commits,
    deltaPaths: payload.delta_paths as readonly string[],
    priorFindings: delta.priorFindings,
  };
}

/** Briefing block for a round after the first: the last reviewed and new
 * heads, the delta range, exactly the files it changes, and (claims lenses
 * only) the prior findings with the two questions each must answer. */
export function renderReviewDeltaBlock(delta: ReviewDeltaBinding): readonly string[] {
  const inDelta = new Set(delta.deltaPaths);
  const shown = (path: string): string => (hasLineUnsafe(path) || path.startsWith('"') ? lineSafeLiteral(path) : path);
  return [
    `REVIEW DELTA (round ${delta.round}: this round is incremental; the host read the delta from git):`,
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
          ...delta.priorFindings.map((finding) =>
            `- ${finding.id} [${finding.class}] ${finding.anchor} (${inDelta.has(anchorPath(finding.anchor)) ? 'changed in this delta' : 'outside the delta, still in scope'}): ${finding.claim}`),
          'For each of these findings answer, by its id: (1) is it addressed at the new head? (2) did the surface it touched regress?',
          'Read each anchor at the new head, inside the delta or not.',
        ]),
    `Outside the delta${delta.priorFindings.length === 0 ? '' : ' and these anchors'} the change was reviewed at the last reviewed head; rely on that review unless the delta touches it.`,
  ];
}
