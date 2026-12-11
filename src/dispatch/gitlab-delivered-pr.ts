import { defaultGhRunner, type GhCommandRunner, type RepoRef } from './github-poll.js';
import type { AutopilotPull, PrLookupFailureReason } from './silas-autopilot.js';
import { isGitLabMrHost, parseGitLabMrPath } from './review-path.js';
import { normalizedHost } from './perkins-review/gitlab-mr-read.js';
import { PROBE_TIMEOUT_MS } from './perkins-review/fresh-head.js';
import { GITLAB_OVERVIEW_TIMEOUT_MS, GlabAccessError, GlabTimeoutError, readGlabApi } from '../repos/gitlab-overview.js';
import { RepoProviderError } from '../repos/overview.js';

/** A bounded read only. Nothing returned here contains provider error text. */
export type GitLabDeliveredPrOutcome =
  | { readonly kind: 'found'; readonly pulls: readonly AutopilotPull[] }
  | { readonly kind: 'failed'; readonly reason: PrLookupFailureReason };

export interface GitLabDeliveredPrInput {
  readonly repo: RepoRef;
  readonly head: string;
}

export type GitLabDeliveredPrReader = (input: GitLabDeliveredPrInput) => Promise<GitLabDeliveredPrOutcome>;

export interface GitLabDeliveredPrDeps {
  /** The `glab` runner; production runs the user's own glab CLI. */
  readonly run?: GhCommandRunner;
  /** Clock for the whole-lookup deadline. */
  readonly now?: () => number;
}

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_FIELD_CHARS = 2048;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

/** Re-check the supported-host rule before glab is run: a plain hostname
 * (letters, digits, dots, hyphens; no port, userinfo or delimiter) that the
 * GitLab MR host rule accepts. glab looks its login up by that name. */
export function isGitLabDiscoveryHost(host: string): boolean {
  return /^[A-Za-z0-9.-]+$/u.test(host) && isGitLabMrHost(host);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= MAX_FIELD_CHARS;
}

function hasControlOrSpace(value: string): boolean {
  return [...value].some((char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127);
}

/** A different branch is a definite nonmatch only if it is itself a valid
 * Git branch name. A malformed field could have concealed this branch. */
function validBranch(value: unknown): value is string {
  return nonempty(value) && value !== '@' && !hasControlOrSpace(value) &&
    !/[~^:?*\\]/u.test(value) && !value.includes('[') && !value.includes('..') && !value.includes('@{') &&
    !value.startsWith('/') && !value.endsWith('/') && !value.endsWith('.') &&
    value.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'));
}

/** The fixed lookup classification of a failed glab read. glab's own
 * missing/login/scope failures keep their names, so the pass reports the
 * fix rather than a generic auth failure; no glab or GitLab text crosses. */
function failureReason(error: unknown): PrLookupFailureReason {
  if (error instanceof GlabAccessError) return error.access;
  // A run killed at the runner's time bound is a slow host, not a bad answer.
  if (error instanceof GlabTimeoutError) return 'timeout';
  if (!(error instanceof RepoProviderError)) return 'read-failed';
  switch (error.kind) {
    case 'auth': return 'auth';
    case 'permission': return 'permission';
    case 'not-found': return 'not-found';
    case 'rate-limit': return 'rate-limit';
    default: return 'read-failed';
  }
}

type JsonRead =
  | { readonly kind: 'ok'; readonly value: unknown; readonly headers: ReadonlyMap<string, string> }
  | { readonly kind: 'failed'; readonly reason: PrLookupFailureReason };

/** One read through the user's glab login (the repos overview's reader). The
 * runner bounds each run's time and bytes; the caller's deadline bounds the
 * whole lookup, pages included. The deadline is checked only before each run
 * starts, so a run that starts just before it can still use its whole runner
 * bound: a lookup takes at most about the deadline plus one run's bound
 * (30 s + 15 s), not exactly the deadline. */
async function readJson(run: GhCommandRunner, repo: RepoRef, suffix: string, deadline: number, now: () => number): Promise<JsonRead> {
  if (now() >= deadline) return { kind: 'failed', reason: 'timeout' };
  try {
    const { body, headers } = await readGlabApi({ run, repo, label: 'delivered-branch discovery', suffix });
    return { kind: 'ok', value: body, headers };
  } catch (error) {
    return { kind: 'failed', reason: failureReason(error) };
  }
}

/** The glab runner discovery uses: the overview's per-run bound, this
 * reader's response bound and strict UTF-8, so a truncated or undecodable
 * listing is never a snapshot. `binary` is `glab` from the service's PATH. */
export function glabDiscoveryRunner(binary = 'glab'): GhCommandRunner {
  return defaultGhRunner(binary, { timeoutMs: GITLAB_OVERVIEW_TIMEOUT_MS, maxOutputBytes: MAX_RESPONSE_BYTES, strictUtf8: true });
}

let productionRunner: GhCommandRunner | undefined;

type Candidate =
  | { readonly kind: 'match'; readonly pull: AutopilotPull }
  | { readonly kind: 'nonmatch' }
  | { readonly kind: 'incomplete' };

/** A positively identified different state, branch, project or MR URL is a
 * non-match even if another field is absent. Everything else must establish
 * all identity fields before it can contribute to a uniqueness proof. */
function candidate(value: unknown, origin: RepoRef, projectId: number, branch: string): Candidate {
  if (!record(value)) return { kind: 'incomplete' };
  const state = value['state'];
  const sourceBranch = value['source_branch'];
  const sourceId = value['source_project_id'];
  const targetId = value['target_project_id'];
  const iid = value['iid'];
  if (state === 'closed' || state === 'merged' || state === 'locked' ||
      (validBranch(sourceBranch) && sourceBranch !== branch) ||
      (positiveId(sourceId) && sourceId !== projectId) || (positiveId(targetId) && targetId !== projectId)) {
    return { kind: 'nonmatch' };
  }

  const webUrl = value['web_url'];
  let url: URL | null = null;
  let path: ReturnType<typeof parseGitLabMrPath> = null;
  if (nonempty(webUrl)) {
    try {
      url = new URL(webUrl);
      path = parseGitLabMrPath(url.pathname);
    } catch {
      // An unreadable URL cannot establish either a match or a non-match.
    }
  }
  if (url !== null && path !== null) {
    const urlIid = Number(path.iid);
    if (normalizedHost(url.host) !== normalizedHost(origin.host) ||
        path.project.toLowerCase() !== `${origin.owner}/${origin.repo}`.toLowerCase()) {
      return { kind: 'nonmatch' };
    }
    // An origin URL and response IID that disagree do not prove that either
    // describes a different MR. The contradictory row may conceal a match.
    if (positiveId(iid) && positiveId(urlIid) && iid !== urlIid) return { kind: 'incomplete' };
  }
  if (state !== 'opened' || sourceBranch !== branch || sourceId !== projectId || targetId !== projectId ||
      !positiveId(iid) || !nonempty(webUrl) || hasControlOrSpace(webUrl) || url === null || path === null ||
      url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' ||
      !positiveId(Number(path.iid)) || Number(path.iid) !== iid) {
    return { kind: 'incomplete' };
  }
  return { kind: 'match', pull: { number: iid, url: webUrl } };
}

/**
 * Discover open MRs on one origin. Project metadata binds the numeric project
 * identity, so equal branch names in a fork cannot masquerade as this origin.
 * Page exhaustion must be explicit; a bounded but incomplete scan never
 * claims uniqueness. Every read goes through the user's own `glab` login
 * (`glab api --hostname <origin host>`), as the repos overview reads GitLab;
 * GC never reads or sends a GitLab token here. A missing glab, or one with
 * no usable login for the host, fails with its named reason.
 */
export async function readGitLabDeliveredPrs(
  input: GitLabDeliveredPrInput,
  deps: GitLabDeliveredPrDeps = {},
): Promise<GitLabDeliveredPrOutcome> {
  if (!isGitLabDiscoveryHost(input.repo.host)) return { kind: 'failed', reason: 'read-failed' };
  const project = `${input.repo.owner}/${input.repo.repo}`;
  const run = deps.run ?? (productionRunner ??= glabDiscoveryRunner());
  const now = deps.now ?? Date.now;
  // Checked before each glab run starts (see readJson), so one run started
  // just inside it can carry the lookup to about 45 s.
  const deadline = now() + PROBE_TIMEOUT_MS;
  const projectRead = await readJson(run, input.repo, '', deadline, now);
  if (projectRead.kind === 'failed') return projectRead;
  if (!record(projectRead.value) || !positiveId(projectRead.value['id']) ||
      !nonempty(projectRead.value['path_with_namespace']) ||
      projectRead.value['path_with_namespace'].toLowerCase() !== project.toLowerCase()) {
    return { kind: 'failed', reason: 'incomplete' };
  }
  const projectId = projectRead.value['id'];
  const matches: AutopilotPull[] = [];
  let incomplete = false;
  let count = 0;
  let expectedTotal: number | null = null;
  let expectedPages: number | null = null;
  let expectedPageSize: number | null = null;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const params = new URLSearchParams({ state: 'opened', source_branch: input.head, per_page: String(PAGE_SIZE), page: String(page) });
    const result = await readJson(run, input.repo, `/merge_requests?${params.toString()}`, deadline, now);
    if (result.kind === 'failed') return result;
    if (!Array.isArray(result.value) || result.value.length > PAGE_SIZE) return { kind: 'failed', reason: 'invalid-response' };
    count += result.value.length;
    for (const raw of result.value) {
      const item = candidate(raw, input.repo, projectId, input.head);
      if (item.kind === 'incomplete') incomplete = true;
      if (item.kind === 'match') {
        // A repeated IID is not proof of two MRs and signals an unreliable
        // listing, not a clean unique result.
        if (matches.some((match) => match.number === item.pull.number)) incomplete = true;
        else matches.push(item.pull);
      }
      // Two distinct positively proved matches already establish ambiguity,
      // even if an earlier candidate or the rest of the listing is unreadable.
      if (matches.length >= 2) return { kind: 'found', pulls: matches };
    }
    const header = (name: string): string | null => result.headers.get(name) ?? null;
    const next = header('x-next-page');
    const current = header('x-page');
    const totalPages = header('x-total-pages');
    const totalCount = header('x-total');
    const pageSize = header('x-per-page');
    const link = header('link');
    if (next === null || (current !== null && (!/^[1-9]\d*$/u.test(current) || Number(current) !== page))) {
      return { kind: 'failed', reason: 'incomplete' };
    }
    const hasNext = next.trim() !== '';
    // Conflicting pagination evidence is not a proof of exhaustion. The
    // Link header is never followed: every page is asked of the origin.
    const linkSaysNext = link !== null && /;\s*rel\s*=\s*(?:"[^"]*\bnext\b[^"]*"|next\b)/iu.test(link);
    if (!hasNext && linkSaysNext) return { kind: 'failed', reason: 'incomplete' };
    if (totalPages !== null) {
      if (!/^(?:0|[1-9]\d*)$/u.test(totalPages) || !Number.isSafeInteger(Number(totalPages))) return { kind: 'failed', reason: 'incomplete' };
      const pages = Number(totalPages);
      if (expectedPages !== null && expectedPages !== pages) return { kind: 'failed', reason: 'incomplete' };
      expectedPages = pages;
    }
    if (expectedPages !== null &&
        ((expectedPages === 0 && (page !== 1 || result.value.length !== 0 || hasNext)) ||
         (expectedPages > 0 && (page > expectedPages || (page < expectedPages) !== hasNext)))) {
      return { kind: 'failed', reason: 'incomplete' };
    }
    if (totalCount !== null) {
      if (!/^(?:0|[1-9]\d*)$/u.test(totalCount) || !Number.isSafeInteger(Number(totalCount))) return { kind: 'failed', reason: 'incomplete' };
      const total = Number(totalCount);
      if (expectedTotal !== null && expectedTotal !== total) return { kind: 'failed', reason: 'incomplete' };
      expectedTotal = total;
    }
    if (pageSize !== null) {
      if (!/^[1-9]\d*$/u.test(pageSize) || !Number.isSafeInteger(Number(pageSize))) return { kind: 'failed', reason: 'incomplete' };
      const size = Number(pageSize);
      if (size > PAGE_SIZE || (expectedPageSize !== null && expectedPageSize !== size)) return { kind: 'failed', reason: 'incomplete' };
      expectedPageSize = size;
    }
    if ((expectedPageSize !== null && result.value.length > expectedPageSize) ||
        (expectedTotal !== null && (count > expectedTotal || (hasNext ? count >= expectedTotal : count !== expectedTotal)))) {
      return { kind: 'failed', reason: 'incomplete' };
    }
    if (!hasNext) {
      // GitLab's offset pages are mutable: a close/reopen between requests can
      // shift an unread MR onto an already-read page without changing totals.
      // Two distinct matches prove ambiguity, but a multi-page scan cannot
      // prove zero or uniqueness without a provider snapshot. Fail closed.
      return incomplete || page > 1 ? { kind: 'failed', reason: 'incomplete' } : { kind: 'found', pulls: matches };
    }
    if (!/^[1-9]\d*$/u.test(next) || Number(next) !== page + 1) return { kind: 'failed', reason: 'incomplete' };
  }
  return { kind: 'failed', reason: 'incomplete' };
}
