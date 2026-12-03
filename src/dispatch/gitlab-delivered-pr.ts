import type { RepoRef } from './github-poll.js';
import type { AutopilotPull, PrLookupFailureReason } from './silas-autopilot.js';
import { isGitLabMrHost, parseGitLabMrPath } from './review-path.js';
import { gitLabMrReadInit, gitLabMrReadToken, normalizedHost } from './perkins-review/gitlab-mr-read.js';
import { PROBE_TIMEOUT_MS } from './perkins-review/fresh-head.js';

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
  readonly fetch?: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
}

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_FIELD_CHARS = 2048;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

/** Re-check the supported-host rule at the credential boundary. Reject URL
 * delimiters and normalizations that could send a token to another authority. */
export function isGitLabDiscoveryHost(host: string): boolean {
  if (!isGitLabMrHost(host)) return false;
  try {
    const url = new URL(`https://${host}/`);
    return url.username === '' && url.password === '' && url.pathname === '/' &&
      url.search === '' && url.hash === '' && normalizedHost(url.host) === normalizedHost(host);
  } catch {
    return false;
  }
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

function statusReason(status: number): PrLookupFailureReason {
  switch (status) {
    case 401: return 'auth';
    case 403: return 'permission';
    case 404: return 'not-found';
    case 429: return 'rate-limit';
    default: return 'read-failed';
  }
}

type JsonRead =
  | { readonly kind: 'ok'; readonly value: unknown; readonly headers: Headers }
  | { readonly kind: 'failed'; readonly reason: PrLookupFailureReason };

/** Limit bytes as they are consumed, not merely after allocating a response
 * body. The same timeout signal covers the complete lookup, including pages. */
async function readJson(url: string, token: string, signal: AbortSignal, fetchImpl: typeof fetch): Promise<JsonRead> {
  try {
    const response = await fetchImpl(url, gitLabMrReadInit(token, signal));
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return { kind: 'failed', reason: statusReason(response.status) };
    }
    const reader = response.body?.getReader();
    if (reader === undefined) return { kind: 'failed', reason: 'invalid-response' };
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let body = '';
    let bytes = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > MAX_RESPONSE_BYTES) {
          void reader.cancel().catch(() => {});
          return { kind: 'failed', reason: 'invalid-response' };
        }
        try {
          body += decoder.decode(chunk.value, { stream: true });
        } catch {
          void reader.cancel().catch(() => {});
          return { kind: 'failed', reason: 'invalid-response' };
        }
      }
      try {
        body += decoder.decode();
      } catch {
        void reader.cancel().catch(() => {});
        return { kind: 'failed', reason: 'invalid-response' };
      }
    } finally {
      reader.releaseLock();
    }
    let value: unknown;
    try { value = JSON.parse(body) as unknown; } catch { return { kind: 'failed', reason: 'invalid-response' }; }
    return { kind: 'ok', value, headers: response.headers };
  } catch (error) {
    const name = typeof error === 'object' && error !== null ? (error as { readonly name?: unknown }).name : undefined;
    return { kind: 'failed', reason: signal.aborted || name === 'TimeoutError' ? 'timeout' : 'network' };
  }
}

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
 * claims uniqueness. Credentials are sent only to the validated origin, with
 * the same token precedence and no-redirect contract as GitLab MR reads.
 */
export async function readGitLabDeliveredPrs(
  input: GitLabDeliveredPrInput,
  deps: GitLabDeliveredPrDeps = {},
): Promise<GitLabDeliveredPrOutcome> {
  if (!isGitLabDiscoveryHost(input.repo.host)) return { kind: 'failed', reason: 'read-failed' };
  const env = deps.env ?? process.env;
  const token = gitLabMrReadToken(env);
  if (token === undefined || token.trim() === '') return { kind: 'failed', reason: 'token-missing' };
  const project = `${input.repo.owner}/${input.repo.repo}`;
  const projectUrl = `https://${input.repo.host}/api/v4/projects/${encodeURIComponent(project)}`;
  const fetchImpl = deps.fetch ?? fetch;
  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const projectRead = await readJson(projectUrl, token, signal, fetchImpl);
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
    const result = await readJson(`${projectUrl}/merge_requests?${params.toString()}`, token, signal, fetchImpl);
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
    const next = result.headers.get('x-next-page');
    const current = result.headers.get('x-page');
    const totalPages = result.headers.get('x-total-pages');
    const totalCount = result.headers.get('x-total');
    const pageSize = result.headers.get('x-per-page');
    const link = result.headers.get('link');
    if (next === null || (current !== null && (!/^[1-9]\d*$/u.test(current) || Number(current) !== page))) {
      return { kind: 'failed', reason: 'incomplete' };
    }
    const hasNext = next.trim() !== '';
    // Conflicting pagination evidence is not a proof of exhaustion. The
    // Link header is never followed (so it cannot redirect credentials).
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
