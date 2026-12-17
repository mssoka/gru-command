import type { EventRecord } from '../../ledger/api.js';
import { redactCredentials } from '../../redaction.js';
import {
  GITLAB_MR_OBSERVED_EVENT,
  GITLAB_MR_READ_FAILED_EVENT,
  type ChangeMergeability,
  type GitLabMrReadErrorKind,
} from '../../review-inputs/ci-evidence.js';
import { isGitLabMrHost, parseGitLabMrLink, parseGitLabMrPath, type RepoRemote } from '../review-path.js';
import { PROBE_TIMEOUT_MS } from './fresh-head.js';

/**
 * Exact-head CI evidence for a GitLab merge request (#519).
 *
 * Right before a native round freezes its inputs the host reads the job's
 * merge request ONCE (`GET /api/v4/projects/<path>/merge_requests/<iid>`, the
 * request the freeze head probe already makes) and records what GitLab said as
 * one durable job event: `gitlab.mr-observed` or `gitlab.mr-read-failed`.
 * `ci-evidence.ts` binds that event, and only that event, to the frozen
 * target. The same reader is the GitLab signal poll's one read (#568): the
 * poll passes `roundId: null` and its own record-on-change gates, so a poll
 * observation is never bindable to a round. Nothing is read for a job whose
 * link is not a GitLab merge request on a host `isGitLabRemote` accepts.
 *
 * The link must also name the lane's own origin (host and project, as the
 * verdict poster requires): a minion-reported link to another project or host
 * makes no request and carries no token anywhere.
 *
 * The token goes in a `PRIVATE-TOKEN` header to that one host. A recorded
 * detail is credential-redacted and has the token value itself replaced, so a
 * hostile or chatty endpoint cannot put the credential into the ledger.
 */

const MAX_RESPONSE_CHARS = 4 * 1024 * 1024;
const MAX_DETAIL_CHARS = 300;
/** No recorded response field is longer: a hostile or broken endpoint cannot
 * inflate the ledger payload or the frozen manifest. */
const MAX_FIELD_CHARS = 2048;
const TOKEN_PLACEHOLDER = '[redacted]';

export type GitLabMrFetch = typeof fetch;

/** The merge request the job's link names, as a read request. */
export interface GitLabMrReadRequest {
  readonly host: string;
  readonly project: string;
  readonly iid: number;
}

export interface GitLabMrHeadPipeline {
  readonly id: number;
  readonly sha: string;
  readonly status: string;
  readonly source: string | null;
  readonly web_url: string | null;
  /** The pipeline's own failure_reason, when GitLab sent one. */
  readonly failure_reason?: string | null;
  /** The pipeline's jobs' failure_reasons, when read. */
  readonly failure_reasons?: readonly string[];
}

/** What GitLab said, identity taken from the response's own `web_url` (never
 * from the request): the `gitlab.mr-observed` payload before its round id. */
export interface GitLabMrObservedFacts {
  /** The exact supported link used for the request, independent of the
   * response's web_url and iid. */
  readonly request_host: string;
  readonly request_project: string;
  readonly request_mr_iid: number;
  readonly host: string;
  readonly project: string;
  readonly mr_iid: number;
  /** IID independently named by the response's web URL. */
  readonly url_mr_iid: number | null;
  readonly state: string;
  readonly head_sha: string;
  readonly head_pipeline: GitLabMrHeadPipeline | null;
  /** The commit GitLab created when it merged, or null. Null is the honest
   * value for an unmerged request (GitLab sends `null`), and it is what an
   * empty or missing field records: the poll's dedupe reads it, the CI
   * binding never consults it. */
  readonly merge_commit_sha: string | null;
  /** Mergeability normalized here, at the ingress: GitLab's modern
   * `detailed_merge_status` decides when present, otherwise the legacy
   * `merge_status` + `has_conflicts` + `blocking_discussions_resolved`
   * triple must prove it. Absence records `unknown` and is tolerated —
   * never a read failure and never a default of clean. */
  readonly mergeable: ChangeMergeability;
  /** Only the exact modern GitLab conjunction proves a conflict or a clean
   * interval. This is deliberately independent of coarse mergeability. */
  readonly conflict_proof: 'conflict' | 'clean' | 'unknown';
  readonly source_branch: string | null;
  readonly source_project_id: number | null;
  readonly target_project_id: number | null;
}

export interface GitLabMrReadFailure {
  readonly host: string;
  readonly project: string;
  readonly mr_iid: number;
  readonly error_kind: GitLabMrReadErrorKind;
  readonly detail: string;
}

export type GitLabMrReadOutcome =
  | { readonly ok: true; readonly observed: GitLabMrObservedFacts }
  | { readonly ok: false; readonly failure: GitLabMrReadFailure };

export interface GitLabMrReadDeps {
  /** Test seam; production uses the global `fetch`. */
  readonly fetch?: GitLabMrFetch;
  /** Test seam; production reads the process environment. */
  readonly env?: NodeJS.ProcessEnv;
  /** Cancels the request with the caller's setup (shutdown, supersession). */
  readonly signal?: AbortSignal;
  /** Read the failed pipeline's jobs once for their failure_reason (the CI
   * poll uses it for the set-up card); false by default. */
  readonly pipelineFailureReasons?: boolean;
  /** The failed pipeline's job reasons already recorded for this same
   * pipeline id and status, if any: the poll skips reading jobs again and
   * keeps those reasons on the observation. */
  readonly previousPipelineFailureReasons?: {
    readonly id: number;
    readonly status: string;
    readonly failureReasons: readonly string[];
  };
}

/** Every spelling of the token a response or an error message could echo. */
function tokenForms(token: string): readonly string[] {
  return [...new Set([token, token.trim()])].filter((form) => form !== '');
}

/** A bounded, single-line, credential-free rendering of an untrusted string. */
function safeDetail(raw: string, token: string | null): string {
  let text = raw;
  for (const form of token === null ? [] : tokenForms(token)) text = text.split(form).join(TOKEN_PLACEHOLDER);
  return redactCredentials(text).replace(/[\r\n]+/gu, ' ').trim().slice(0, MAX_DETAIL_CHARS);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function safeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

function positiveSafeInteger(value: unknown): number | null {
  const integer = safeInteger(value);
  return integer !== null && integer > 0 ? integer : null;
}

/** Detailed statuses under which the legacy `merge_status` is not read for
 * a clean merge: GitLab reports a conflict, or has not finished checking. */
const NO_LEGACY_CLEAN_PROOF: ReadonlySet<string> = new Set(['conflict', 'checking', 'unchecked', 'preparing']);

/** Git mergeability only, from exact literal conjunctions. A conflict is
 * `detailed_merge_status: conflict` with `has_conflicts: true`. A clean
 * merge is `has_conflicts: false` with `detailed_merge_status: mergeable`,
 * or with `merge_status: can_be_merged` while GitLab reports neither a
 * conflict nor an unfinished check: approval, CI and discussion rules
 * (`not_approved`, `ci_must_pass`, ...) block the merge button, not the
 * merge, so they do not hide a settled no-conflict answer. Anything else (a
 * missing field, a check in progress, a contradictory answer) proves
 * neither. This is not the owner gate's `mergeable`, which stays strict. */
function conflictProof(response: Record<string, unknown>): GitLabMrObservedFacts['conflict_proof'] {
  const detailed = response['detailed_merge_status'];
  if (detailed === 'conflict' && response['has_conflicts'] === true) return 'conflict';
  if (response['has_conflicts'] !== false) return 'unknown';
  if (detailed === 'mergeable') return 'clean';
  return response['merge_status'] === 'can_be_merged' && !(typeof detailed === 'string' && NO_LEGACY_CLEAN_PROOF.has(detailed))
    ? 'clean' : 'unknown';
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  return cause instanceof Error && cause.message !== '' ? `${error.message} (${cause.message})` : error.message;
}

function statusKind(status: number): GitLabMrReadErrorKind {
  switch (status) {
    case 401: return 'auth';
    case 403: return 'permission';
    case 404: return 'not-found';
    case 429: return 'rate-limit';
    default: return 'other';
  }
}

/** The response's mergeability as the one normalized value the owner gate
 * reads. `detailed_merge_status` decides whenever GitLab sent it; the legacy
 * triple is accepted only when all three fields prove mergeability. */
function mergeability(response: Record<string, unknown>): ChangeMergeability {
  const detailed = nonEmpty(response['detailed_merge_status']);
  if (detailed !== null) return detailed === 'mergeable' ? 'clean' : 'not-clean';
  return response['merge_status'] === 'can_be_merged' &&
    response['has_conflicts'] === false &&
    response['blocking_discussions_resolved'] === true
    ? 'clean'
    : 'unknown';
}

/** The response body as an observation, or the reason it is not one. */
function parseMergeRequest(body: string, request: GitLabMrReadRequest): { readonly observed: GitLabMrObservedFacts } | { readonly problem: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(0, MAX_RESPONSE_CHARS));
  } catch {
    return { problem: 'the merge request response was not valid JSON' };
  }
  if (!isRecord(parsed)) return { problem: 'the merge request response was not a JSON object' };
  const iid = safeInteger(parsed['iid']);
  const state = nonEmpty(parsed['state']);
  const headSha = nonEmpty(parsed['sha']);
  const webUrl = nonEmpty(parsed['web_url']);
  if (iid === null || state === null || headSha === null || webUrl === null) {
    return { problem: 'the merge request response lacks web_url, iid, state or sha' };
  }
  let identity: { readonly host: string; readonly project: string; readonly urlIid: number | null } | null = null;
  try {
    const url = new URL(webUrl);
    const path = parseGitLabMrPath(url.pathname);
    if (path !== null) {
      identity = {
        host: url.host, project: path.project,
        urlIid: url.protocol === 'https:' && url.username === '' && url.password === ''
          ? positiveSafeInteger(Number(path.iid)) : null,
      };
    }
  } catch {
    // Not a URL: reported below as an unusable web_url.
  }
  if (identity === null) return { problem: 'the merge request response web_url is not a merge request URL' };
  const rawPipeline = parsed['head_pipeline'];
  let headPipeline: GitLabMrHeadPipeline | null = null;
  if (rawPipeline !== null && rawPipeline !== undefined) {
    const id = isRecord(rawPipeline) ? safeInteger(rawPipeline['id']) : null;
    const sha = isRecord(rawPipeline) ? nonEmpty(rawPipeline['sha']) : null;
    const status = isRecord(rawPipeline) ? nonEmpty(rawPipeline['status']) : null;
    if (!isRecord(rawPipeline) || id === null || sha === null || status === null) {
      return { problem: 'the merge request response head_pipeline lacks id, sha or status' };
    }
    const failureReason = nonEmpty(rawPipeline['failure_reason']);
    headPipeline = {
      id, sha, status, source: nonEmpty(rawPipeline['source']), web_url: nonEmpty(rawPipeline['web_url']),
      ...(failureReason === null ? {} : { failure_reason: failureReason }),
    };
  }
  const mergeCommitSha = nonEmpty(parsed['merge_commit_sha']);
  const sourceBranch = nonEmpty(parsed['source_branch']);
  const fields = [
    state, headSha, webUrl, mergeCommitSha, sourceBranch,
    headPipeline?.sha, headPipeline?.status, headPipeline?.source, headPipeline?.web_url, headPipeline?.failure_reason,
  ];
  if (fields.some((field) => typeof field === 'string' && field.length > MAX_FIELD_CHARS)) {
    return { problem: `a merge request response field is longer than ${MAX_FIELD_CHARS} characters` };
  }
  return {
    observed: {
      request_host: request.host, request_project: request.project, request_mr_iid: request.iid,
      host: identity.host, project: identity.project, mr_iid: iid, url_mr_iid: identity.urlIid, state, head_sha: headSha,
      head_pipeline: headPipeline, merge_commit_sha: mergeCommitSha, mergeable: mergeability(parsed),
      conflict_proof: conflictProof(parsed), source_branch: sourceBranch,
      source_project_id: positiveSafeInteger(parsed['source_project_id']),
      target_project_id: positiveSafeInteger(parsed['target_project_id']),
    },
  };
}

/**
 * Read one merge request. Never throws for anything the network or GitLab
 * does: every outcome is an `ok` observation or a classified failure.
 * Callers pass only a link `parseGitLabMrLink` called `supported`; the host
 * is checked again here, where the token is attached.
 */
export async function readGitLabMr(request: GitLabMrReadRequest, deps: GitLabMrReadDeps = {}): Promise<GitLabMrReadOutcome> {
  if (!isGitLabMrHost(request.host)) {
    throw new Error(`refusing to send a GitLab token to ${request.host}: not a GitLab host this service supports`);
  }
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetch ?? fetch;
  const failure = (error_kind: GitLabMrReadErrorKind, detail: string, token: string | null): GitLabMrReadOutcome => ({
    ok: false,
    failure: {
      host: request.host, project: request.project, mr_iid: request.iid, error_kind, detail: safeDetail(detail, token),
    },
  });
  const token = env['GITLAB_TOKEN'] ?? env['GL_TOKEN'];
  if (token === undefined || token.trim() === '') {
    return failure('token-missing', 'GITLAB_TOKEN or GL_TOKEN is required to read the merge request', null);
  }
  let status: number;
  let ok: boolean;
  let body: string;
  try {
    // `redirect: 'manual'`: the credential is never forwarded to a redirect target.
    const response = await fetchImpl(
      `https://${request.host}/api/v4/projects/${encodeURIComponent(request.project)}/merge_requests/${request.iid}`,
      {
        headers: { 'PRIVATE-TOKEN': token },
        signal: deps.signal === undefined
          ? AbortSignal.timeout(PROBE_TIMEOUT_MS)
          : AbortSignal.any([AbortSignal.timeout(PROBE_TIMEOUT_MS), deps.signal]),
        redirect: 'manual',
      },
    );
    status = response.status;
    ok = response.ok;
    body = await response.text();
  } catch (error) {
    const name = typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined;
    return failure(name === 'TimeoutError' ? 'timeout' : 'other', describeError(error), token);
  }
  if (!ok) return failure(statusKind(status), `GitLab answered HTTP ${status}: ${body.slice(0, 1024)}`, token);
  const parsed = parseMergeRequest(body, request);
  if ('problem' in parsed) return failure('other', parsed.problem, token);
  let observed = parsed.observed;
  const rawHeadPipeline = observed.head_pipeline;
  if (rawHeadPipeline !== null && rawHeadPipeline.failure_reason !== undefined && rawHeadPipeline.failure_reason !== null) {
    observed = { ...observed, head_pipeline: { ...rawHeadPipeline, failure_reason: safeDetail(rawHeadPipeline.failure_reason, token) } };
  }
  const headPipeline = observed.head_pipeline;
  if (deps.pipelineFailureReasons === true && headPipeline !== null
    && ['failed', 'canceled', 'skipped'].includes(headPipeline.status)) {
    const prior = deps.previousPipelineFailureReasons;
    if (prior !== undefined && prior.id === headPipeline.id && prior.status === headPipeline.status && prior.failureReasons.length > 0) {
      return { ok: true, observed: { ...observed, head_pipeline: { ...headPipeline, failure_reasons: prior.failureReasons } } };
    }
    const reasons = await readPipelineFailureReasons(request, headPipeline.id, token, fetchImpl, deps);
    if (reasons.length > 0) {
      return { ok: true, observed: { ...observed, head_pipeline: { ...headPipeline, failure_reasons: reasons } } };
    }
  }
  return { ok: true, observed };
}

/** The failed pipeline's jobs' failure_reason codes; [] when the read says
 * nothing usable. Best effort: the merge request observation stands without
 * them. */
async function readPipelineFailureReasons(
  request: GitLabMrReadRequest,
  pipelineId: number,
  token: string,
  fetchImpl: GitLabMrFetch,
  deps: GitLabMrReadDeps,
): Promise<readonly string[]> {
  try {
    const response = await fetchImpl(
      `https://${request.host}/api/v4/projects/${encodeURIComponent(request.project)}/pipelines/${String(pipelineId)}/jobs?per_page=100`,
      {
        headers: { 'PRIVATE-TOKEN': token },
        signal: deps.signal === undefined
          ? AbortSignal.timeout(PROBE_TIMEOUT_MS)
          : AbortSignal.any([AbortSignal.timeout(PROBE_TIMEOUT_MS), deps.signal]),
        redirect: 'manual',
      },
    );
    if (!response.ok) return [];
    const parsed: unknown = JSON.parse((await response.text()).slice(0, MAX_RESPONSE_CHARS));
    if (!Array.isArray(parsed)) return [];
    const reasons: string[] = [];
    for (const job of parsed) {
      if (!isRecord(job)) continue;
      const reason = nonEmpty(job['failure_reason']);
      if (reason === null) continue;
      const bounded = safeDetail(reason, token).slice(0, 100);
      if (bounded !== '' && !reasons.includes(bounded)) reasons.push(bounded);
      if (reasons.length >= 20) break;
    }
    return reasons;
  } catch {
    return [];
  }
}

type Log = (level: 'info' | 'warn', msg: string, fields?: Record<string, unknown>) => void;

/** The one ledger write a read makes: the append, with the round it belongs to
 * (null for a poll observation no round may bind). `LedgerApi` satisfies it. */
export interface GitLabMrReadLedger {
  appendCustomEvent(fields: {
    kind: string;
    jobId?: string | null;
    roundId?: string | null;
    payload?: unknown;
  }): EventRecord;
}

/** A host as a URL parser writes it: lower-case, without the default https
 * port (the link's host has already been through one; an origin may spell it). */
export function normalizedHost(host: string): string {
  return host.toLowerCase().replace(/:443$/u, '');
}

/** Why a link does not name the lane's origin, or null when it does. Host (with
 * its port) and project path compare case-insensitively, as the verdict poster
 * compares them. */
export function originMismatch(link: GitLabMrReadRequest, origin: RepoRemote | null): string | null {
  if (origin === null) {
    return `the merge request link names ${link.host}/${link.project}, but this lane has no resolvable origin remote to bind it to; no request was made`;
  }
  const originProject = `${origin.owner}/${origin.repo}`;
  if (normalizedHost(origin.host) === normalizedHost(link.host) && originProject.toLowerCase() === link.project.toLowerCase()) return null;
  return `the merge request link names ${link.host}/${link.project}, which is not this lane's origin (${origin.host}/${originProject}); no request was made`;
}

/**
 * The one read of a job's merge request. Returns null — no request, no event —
 * unless the job's PR link is a GitLab merge request on an accepted host.
 * Otherwise appends exactly one `gitlab.mr-observed` / `gitlab.mr-read-failed`
 * event to the job and returns it with the link identity the binding compares
 * the response against. `roundId` is the reading round for a freeze read and
 * null for a poll observation (which no round may ever bind). The optional
 * gates let the poll record on change: a declined read records nothing and
 * returns null.
 *
 * A link that does not name the lane's `origin` makes no request and records
 * an `other` failure saying so. A read cancelled by `signal` (the setup was
 * cancelled while the request was in flight) records its `other` failure like
 * any other: the caller is already unwinding.
 */
export async function recordGitLabMrRead(input: {
  readonly ledger: GitLabMrReadLedger;
  readonly jobId: string;
  readonly roundId: string | null;
  readonly prUrl: string | null;
  readonly deps?: GitLabMrReadDeps;
  readonly signal?: AbortSignal;
  /** The lane's origin remote, looked up only for a link that would be read. */
  readonly origin: () => RepoRemote | null;
  /** Record-on-change gate for a successful read (the poll's dedupe, consulted
   * with the observation before anything is appended). Omitted, every
   * observation is recorded. */
  readonly recordObservation?: (observed: GitLabMrObservedFacts) => boolean;
  /** Record gate for a failed read (the poll suppresses a repeated failure of
   * the same kind). Omitted, every failure is recorded. */
  readonly recordFailure?: (failure: GitLabMrReadFailure) => boolean;
  readonly log?: Log;
}): Promise<{ readonly event: EventRecord; readonly link: GitLabMrReadRequest } | null> {
  const parsed = input.prUrl === null ? null : parseGitLabMrLink(input.prUrl);
  if (parsed === null || parsed.kind !== 'supported') return null;
  const link: GitLabMrReadRequest = { host: parsed.host, project: parsed.project, iid: parsed.iid };
  const mismatch = originMismatch(link, input.origin());
  const deps: GitLabMrReadDeps = { ...(input.deps ?? {}), pipelineFailureReasons: true, ...(input.signal === undefined ? {} : { signal: input.signal }) };
  const outcome: GitLabMrReadOutcome = mismatch !== null
    ? {
        ok: false,
        failure: { host: link.host, project: link.project, mr_iid: link.iid, error_kind: 'other', detail: safeDetail(mismatch, null) },
      }
    : await readGitLabMr(link, deps);
  const records = outcome.ok
    ? input.recordObservation === undefined || input.recordObservation(outcome.observed)
    : input.recordFailure === undefined || input.recordFailure(outcome.failure);
  if (!records) return null;
  const event = outcome.ok
    ? input.ledger.appendCustomEvent({
        kind: GITLAB_MR_OBSERVED_EVENT,
        jobId: input.jobId,
        roundId: input.roundId,
        payload: { ...outcome.observed, round_id: input.roundId },
      })
    : input.ledger.appendCustomEvent({
        kind: GITLAB_MR_READ_FAILED_EVENT,
        jobId: input.jobId,
        roundId: input.roundId,
        payload: { ...outcome.failure, round_id: input.roundId },
      });
  input.log?.(outcome.ok ? 'info' : 'warn', outcome.ok ? 'GitLab merge request read for the CI evidence' : 'GitLab merge request read failed', {
    job: input.jobId,
    round: input.roundId,
    host: link.host,
    project: link.project,
    mr_iid: link.iid,
    event: event.kind,
    seq: event.seq,
    ...(outcome.ok ? { state: outcome.observed.state } : { error_kind: outcome.failure.error_kind, detail: outcome.failure.detail }),
  });
  return { event, link };
}
