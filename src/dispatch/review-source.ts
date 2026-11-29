import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { repositoryGitEnv } from '../git-env.js';
import { isGitHubRemote } from './review-path.js';
import type { LedgerApi } from '../ledger/api.js';
import { CI_BRANCH_STATE_EVENT, CI_FAILED_EVENT, CI_GREEN_EVENT, renderRecordedCiEvidence } from '../review-inputs/ci-evidence.js';
import { checkPrEvidence, PR_EVIDENCE_OPT_OUT, prBodyCountExceedsRollup, prBodyOptsOut, rollupFromCiRecord, type PrEvidenceFinding } from '../review-inputs/pr-evidence.js';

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
    const { stdout } = await execFileAsync('gh', ['api', '--hostname', pull.host, `repos/${pull.owner}/${pull.repo}/commits/${sha}/status`, '--jq', '.total_count'], {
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
