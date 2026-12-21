import { execFile, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ManagedRepoWriteError } from '../config-managed-repos.js';
import { isGitHubRemote, isGitLabRemote, parseRepoRemote } from '../dispatch/review-path.js';
import type { GhCommandResult, GhCommandRunner } from '../dispatch/github-poll.js';
import { GC_GIT_IDENTITY, repositoryGitEnv } from '../git-env.js';
import { resolveManagedRepoPathSync } from '../repos/managed-names.js';

/**
 * A plan without a repository gets one when the owner approves its build
 * (#693 phase 3, docs/PLAN-ROOM.md, "A plan without a repository"). The
 * only outward act GC makes for a plan, and only inside the owner's
 * approval (src/plans/build-handoff.ts): a private repository on the code
 * host GC already uses, under the account its CLI is signed in as or one of
 * that account's organisations (GitLab: groups), as the owner chooses
 * (#805). Two values, never mixed: the account is who is signed in, the
 * owner is where the repository lives.
 *
 * Before the press, `check` only reads: is the name free in the workspace
 * and on the host, may the signed-in CLI create it and push its CI file,
 * can config.toml take it. `create` runs the steps in order, each first
 * asking whether it is done already, by GC, for this plan, so a press after
 * a crash or a failure finishes the job and never uses a folder or a
 * repository that is not provably GC's:
 *
 *   folder  workspace_root/.gc-new-<name>-<plan>, `git init -b main` with
 *           no template, and a marker in its .git naming the plan, the host,
 *           the account and the owner; then renamed to <name>
 *   commit  README.md, committed as GC (`Gru Command <gru-command@localhost>`);
 *           GC goes on only where every file and commit is its own
 *   remote  created private through `gh api` or `glab api`, its description
 *           naming the plan; one found is GC's only when private, so
 *           described, and empty or holding only GC's commit. From here
 *           the marker holds the host, the account and the owner: another
 *           is refused
 *   private read back from the host before anything is pushed
 *   push    `git push origin main`
 *   config  `managed_repos` in config.toml (src/config-managed-repos.ts)
 *   manage  the running registry, so no restart is needed
 *
 * Nothing is ever deleted. A failure is one plain line for the owner.
 */

export type NewRepoStep = 'check' | 'folder' | 'commit' | 'remote' | 'private' | 'push' | 'config' | 'manage';

/** The steps in order, with what the page says while each runs, in the
 * owner's words; `where` names the host ("GitHub", "GitLab", or a
 * self-hosted host's name). */
export const NEW_REPO_STEPS: readonly { readonly step: NewRepoStep; readonly words: (where: string) => string }[] = [
  { step: 'check', words: () => 'Checking the name is still free' },
  { step: 'folder', words: () => 'Making its folder' },
  { step: 'commit', words: () => 'Writing its first page' },
  { step: 'remote', words: (where) => `Putting it on ${where}` },
  { step: 'private', words: (where) => `Checking ${where} keeps it private` },
  { step: 'push', words: (where) => `Sending its first page to ${where}` },
  { step: 'config', words: () => "Adding it to GC's settings" },
  { step: 'manage', words: () => 'Handing the heists over' },
];

/** Why the repository was not created, in one line the owner reads. */
export class NewRepoError extends Error {
  constructor(
    readonly step: NewRepoStep,
    message: string,
    /** When GC made the repository on the host before it failed: that it
     * stays there, that Try again finishes it, and where the owner can
     * delete it. Null when nothing was made there. */
    readonly stays: string | null = null,
  ) {
    super(message);
    this.name = 'NewRepoError';
  }
}

export type RepoHostKind = 'github' | 'gitlab';

export interface RepoHostChoice {
  readonly host: string;
  readonly kind: RepoHostKind;
  /** The account the CLI is signed in as there; null when it is not. */
  readonly account: string | null;
  /** Why GC cannot create a repository there; null when it can. */
  readonly problem: string | null;
}

/** Where a repository can live on a host: the signed-in account itself,
 * or an organisation it belongs to (GitLab: a group, by its full path). */
export interface RepoOwnerChoice {
  readonly owner: string;
  readonly kind: 'account' | 'organisation';
}

/** What the page shows before the press. */
export interface NewRepoCheck {
  readonly name: string;
  /** The host the repository goes to; null when there is none to use. */
  readonly host: string | null;
  readonly kind: RepoHostKind | null;
  readonly account: string | null;
  /** Every host GC could use; more than one when the owner picks. */
  readonly hosts: readonly RepoHostChoice[];
  /** Where the repository goes; null when the host has no sign-in, or the
   * owner asked for is not one GC offers. */
  readonly owner: string | null;
  /** The choices on the chosen host: the signed-in account first, then its
   * organisations (GitLab: groups), sorted by name. One entry when there is
   * nothing to choose; empty when the host has no sign-in. */
  readonly owners: readonly RepoOwnerChoice[];
  /** Why the list may be short, with the way out; null when GC read it
   * whole. It never makes the check unready. */
  readonly ownersNote: string | null;
  /** True when the press can create it. */
  readonly ready: boolean;
  /** One line: what the press does, or why it can't. */
  readonly words: string;
}

export interface NewRepoInput {
  readonly planId: string;
  readonly planName: string;
  readonly approvalId: string;
  readonly name: string;
  readonly host: string;
  /** Where it goes: one of the owners the check offers. Absent: the
   * signed-in account. */
  readonly owner?: string | null;
}

export interface NewRepoCreated {
  readonly name: string;
  readonly path: string;
  readonly host: string;
  readonly kind: RepoHostKind;
  /** Who GC was signed in as. */
  readonly account: string;
  /** Where the repository lives: the account, or an organisation. */
  readonly owner: string;
  readonly url: string;
  readonly commit: string;
  /** The previous config.toml's name; null when the name was listed. */
  readonly backup: string | null;
  /** The host says CI can't run there: why and what to do, in the owner's
   * words; null when it doesn't say so. */
  readonly ci: string | null;
}

export interface GitResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  /** git ran past its time and was stopped. */
  readonly timedOut?: boolean;
}

/** Run git in `cwd`; never throws, a spawn failure is status -1. */
export type GitRunner = (cwd: string, args: readonly string[], options?: { readonly timeoutMs?: number; readonly identity?: boolean }) => Promise<GitResult>;

export interface NewRepoOptions {
  readonly workspaceRoot: string;
  /** The managed names now (src/repos/registry.ts). */
  readonly managedRepos: () => readonly string[];
  readonly gh: GhCommandRunner;
  readonly glab: GhCommandRunner;
  readonly git: GitRunner;
  /** Whether config.toml can take the name; null when it can. */
  readonly configProblem: (name: string) => ManagedRepoWriteError | null;
  /** Add the name to `managed_repos` in config.toml. */
  readonly addToConfig: (name: string) => { readonly status: 'listed' } | { readonly status: 'added'; readonly backup: string };
  /** Add the name to the running registry. */
  readonly manage: (name: string) => void;
  /** The origin of a managed repository's checkout (default: `git remote get-url origin`). */
  readonly originOf?: (path: string) => { readonly host: string; readonly url: string } | null;
}

export interface NewRepoCheckInput {
  readonly planId: string;
  readonly planName: string;
  readonly name: string;
  readonly host?: string | null;
  /** Absent: the owner the marker pins, else the signed-in account. */
  readonly owner?: string | null;
}

export interface NewRepoService {
  suggest(planName: string): string;
  check(input: NewRepoCheckInput): Promise<NewRepoCheck>;
  create(input: NewRepoInput, onStep: (step: NewRepoStep) => void): Promise<NewRepoCreated>;
}

/** GitHub and GitLab both take this; the folder and the remote share it. */
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u;

export function newRepoNameProblem(name: string): string | null {
  return NAME.test(name) ? null : 'A repository name is lowercase letters, digits and dashes, at most 64, starting and ending with a letter or digit: change the name to fit.';
}

/** The project names GitLab keeps for its own pages that fit GC's names
 * (docs.gitlab.com/user/reserved_names). GitHub documents none. */
export const GITLAB_RESERVED_NAMES: ReadonlySet<string> = new Set([
  'badges', 'blame', 'blob', 'builds', 'commits', 'create', 'edit', 'files', 'new', 'preview', 'raw', 'refs', 'tree', 'update', 'wikis',
]);

/** A reason a host's CI never started the job, from GitHub's annotation or
 * GitLab's `failure_reason`. */
export type SetUpCiReason = 'billing' | 'minutes' | 'identity' | 'no-runner';

/** How long after a pull request opens without any CI observation the
 * set-up card says CI hasn't run yet. */
export const SET_UP_CI_SILENT_MS = 10 * 60_000;

/** The host's reason a CI job never started, from GitHub's annotation text
 * or GitLab's `failure_reason` codes; null when it is none GC knows. */
export function setUpCiReason(kind: RepoHostKind, evidence: readonly string[]): SetUpCiReason | null {
  const texts = evidence.map((entry) => entry.trim()).filter((entry) => entry !== '');
  if (texts.length === 0) return null;
  if (kind === 'gitlab') {
    for (const text of texts) {
      const code = text.toLowerCase();
      if (code === 'ci_quota_exceeded' || code === 'minutes_quota_exceeded') return 'minutes';
      if (code === 'user_not_verified' || code === 'identity_verification_required') return 'identity';
      if (code === 'no_matching_runner' || code === 'runner_unsupported') return 'no-runner';
    }
    return null;
  }
  if (kind === 'github') {
    for (const text of texts) {
      // GitHub's own never-started wording, never a failed test's log words:
      // an ordinary failing run saying "billing" or "minutes" is not a host
      // refusal to start the job.
      if (!/job (?:was not|wasn't|never) started/i.test(text)) continue;
      if (/recent account payments have failed|spending limit|payments? (?:have )?failed|billing/i.test(text)) return 'billing';
      if (/actions minutes|minutes|quota/i.test(text)) return 'minutes';
      if (/identity verification|verify (?:your )?account/i.test(text)) return 'identity';
      if (/no (?:matching )?runner|runner (?:is )?(?:not available|unavailable)|no runner/i.test(text)) return 'no-runner';
    }
    return null;
  }
  return null;
}

/** The host's reason for a CI job that never started, in the owner's words,
 * with what to do about it. */
export function setUpCiWords(kind: RepoHostKind, host: string, full: string, reason: SetUpCiReason): string {
  const where = hostName(host, kind);
  const cannot = "so the set-up heist's CI can't run";
  const again = kind === 'github' ? 'workflow' : 'pipeline';
  switch (reason) {
    case 'billing':
      return `${where} didn't start the job for ${full}: the account's payments failed or its spending limit needs raising, ${cannot}. In ${where}, open Settings → Billing and plans and fix the payment or raise the spending limit, then run the ${again} again.`;
    case 'minutes':
      return kind === 'github'
        ? `GitHub didn't start the job for ${full}: the account has used its Actions minutes or reached its usage limit, ${cannot}. In GitHub, open Settings → Billing and plans to add minutes or raise the spending limit, then run the workflow again.`
        : `GitLab didn't start the job for ${full}: the account has used its CI/CD minutes for this month, ${cannot}. In GitLab, open Settings → Usage quotas to buy more minutes or wait for the quota to reset, then run the pipeline again.`;
    case 'identity':
      return `${where} didn't start the job for ${full}: the account still has to verify its identity (or add a payment method), ${cannot}. In ${where}, follow the verification banner or open Settings → Billing and plans and verify the account, then run the ${again} again.`;
    case 'no-runner':
      return kind === 'github'
        ? `GitHub didn't start the job for ${full}: no runner is available for it, ${cannot}. In GitHub, check the repository's runner settings (Settings → Actions → Runners), then run the workflow again.`
        : `GitLab didn't start the job for ${full}: no runner is available for it, ${cannot}. In GitLab, turn on instance runners or add your own in Settings → CI/CD → Runners, then run the pipeline again.`;
  }
}

/** What the set-up card says when the pull request has waited without any CI
 * observation: what the owner can check. */
export function setUpCiNotRunWords(kind: RepoHostKind, host: string, full: string): string {
  const where = hostName(host, kind);
  return `CI hasn't run on ${full}'s pull request yet: check the repository's CI settings in ${where}, then run the ${kind === 'github' ? 'workflow' : 'pipeline'} again.`;
}

/** Why a host won't take a name GC's own rule allows; null when it will. */
export function reservedNameProblem(name: string, kind: RepoHostKind): string | null {
  return kind === 'gitlab' && GITLAB_RESERVED_NAMES.has(name)
    ? `GitLab keeps ${name} for its own pages, so no project can be called that: change the name.`
    : null;
}

/** A name from the plan's: lowercase letters, digits and dashes, and one
 * either host takes. */
export function suggestRepoName(planName: string): string {
  const slug = planName.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-').replace(/^-+/u, '').slice(0, 64).replace(/-+$/u, '');
  if (slug === '') return 'new-project';
  return GITLAB_RESERVED_NAMES.has(slug) ? `${slug}-project` : slug;
}

/** The marker in a new folder's .git: what proves it GC's, for this plan. */
export const NEW_REPO_MARKER = 'gru-command-new-repo.json';

/** What the marker holds: the plan and name, the host and account the
 * repository goes to, and its owner there; `remote` once GC asked that host
 * to make it, from which point it is that host's, that account's and that
 * owner's. A marker written before #805 names no owner: its owner is the
 * account, so a half-made folder from before an update still finishes. */
interface Marker {
  readonly planId: string;
  readonly name: string;
  readonly host: string | null;
  readonly account: string | null;
  readonly owner: string | null;
  readonly remote: boolean;
}

/** The owner a marker pins: its own, or its account's when it names none. */
function markerOwner(marker: Marker): string | null {
  return marker.owner ?? marker.account;
}

/** A real folder, not a link to one. */
function isFolder(path: string): boolean {
  try { return lstatSync(path).isDirectory(); } catch { return false; }
}

/** The marker in `path`'s own .git; null when there is none, it doesn't
 * read, or the folder or its .git is a link. */
function readMarker(path: string): Marker | null {
  if (!isFolder(path) || !isFolder(join(path, '.git'))) return null;
  try {
    const raw = JSON.parse(readFileSync(join(path, '.git', NEW_REPO_MARKER), 'utf8')) as Record<string, unknown>;
    const text = (key: string): string | null => (typeof raw[key] === 'string' && raw[key] !== '' ? raw[key] as string : null);
    const planId = text('planId');
    const name = text('name');
    if (planId === null || name === null) return null;
    return { planId, name, host: text('host'), account: text('account'), owner: text('owner'), remote: raw['remote'] === true };
  } catch {
    return null;
  }
}

/** Written whole, through a file renamed over it. */
function writeMarker(path: string, marker: Marker): void {
  const file = join(path, '.git', NEW_REPO_MARKER);
  const temporary = `${file}.${String(process.pid)}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(marker)}\n`);
  renameSync(temporary, file);
}

/** Only what GC writes is there: its .git, and README.md as GC writes it. */
function onlyOurs(path: string, readme: string): boolean {
  if (!isFolder(path)) return false;
  const entries = readdirSync(path);
  if (entries.some((entry) => entry !== '.git' && entry !== 'README.md')) return false;
  if (entries.includes('.git') && !isFolder(join(path, '.git'))) return false;
  if (!entries.includes('README.md')) return true;
  try {
    return lstatSync(join(path, 'README.md')).isFile() && readFileSync(join(path, 'README.md'), 'utf8') === readme;
  } catch {
    return false;
  }
}

/** Whether GC created the repository at `path` for a plan: its marker. */
export function isPlanCreatedRepo(path: string): boolean {
  return existsSync(join(path, '.git', NEW_REPO_MARKER));
}

function stagingName(name: string, planId: string): string {
  return `.gc-new-${name}-${planId.replace(/[^a-z0-9]/gu, '').slice(-12)}`;
}

function readmeOf(planName: string): string {
  return `# ${planName}\n\nPlanned in Gru Command.\n`;
}

function descriptionOf(planName: string, planId: string): string {
  return `${planName} (Gru Command plan ${planId})`;
}

/** Where on each host a repository is deleted. */
const DELETE_SETTING: Readonly<Record<RepoHostKind, string>> = { github: 'Settings, under Danger Zone', gitlab: 'Settings, under General → Advanced' };

const HOST_NAMES: Readonly<Record<RepoHostKind, string>> = { github: 'GitHub', gitlab: 'GitLab' };

function hostName(host: string, kind: RepoHostKind): string {
  return host === 'github.com' || host === 'gitlab.com' ? HOST_NAMES[kind] : host;
}

function kindOf(host: string): RepoHostKind | null {
  if (isGitHubRemote(host)) return 'github';
  if (isGitLabRemote(host)) return 'gitlab';
  return null;
}

/** The first line of a CLI's or git's complaint, short enough for one
 * line, without its closing period (the sentence it goes in has one). */
function firstLine(text: string): string {
  const line = (text.split(/\r?\n/u).map((part) => part.trim()).find((part) => part !== '') ?? '').replace(/[.\s]+$/u, '');
  return line.length > 160 ? `${line.slice(0, 157)}…` : line;
}

/** git's complaint in one line, with no command line and no path in it:
 * where GC keeps its folders is GC's business. */
function gitLine(stderr: string): string {
  const kept = stderr.split(/\r?\n/u).filter((line) => !/^\s*Command failed:/u.test(line)).join('\n');
  return firstLine(kept.replace(/'[^'\n]*\/[^'\n]*'|"[^"\n]*\/[^"\n]*"|(?<![\w:])\/[^\s'"]+/gu, 'a file'));
}

interface CliReply {
  readonly status: number | null;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

/** Why a CLI call failed, in the owner's words, or null when the host
 * answered with an HTTP status (the caller reads that). */
function cliFailure(result: GhCommandResult, cli: 'gh' | 'glab', host: string, kind: RepoHostKind): string | null {
  const text = `${result.error ?? ''}\n${result.stderr}`;
  const where = hostName(host, kind);
  if (/ENOENT|not found|no such file/iu.test(result.error ?? '')) {
    return `GC needs the ${HOST_NAMES[kind]} CLI, ${cli}, to create the repository, and it isn't installed on the computer GC runs on: install it from ${CLI_HOMES[kind]}, then try again.`;
  }
  if (result.timedOut === true || /error connecting|could not resolve|no such host|dial tcp|network is unreachable|connection refused|timed? ?out|TLS handshake/iu.test(text)) {
    return `${where} couldn't be reached: check the connection, then try again.`;
  }
  if (/auth login|not logged|no token|authenticat|HTTP 401|401 Unauthorized/iu.test(text)) {
    return `${cli} is signed out of ${host}: run \`${cli} auth login --hostname ${host}\`, then try again.`;
  }
  return null;
}

/** The end of a failure GC can't name a way out of: what the owner can
 * still do. */
const UNKNOWN_WAY = 'Try again; if it fails the same way, ask Gru about it in the chat.';

/** Where each host's CLI is installed from. */
const CLI_HOMES: Readonly<Record<RepoHostKind, string>> = { github: 'cli.github.com', gitlab: 'gitlab.com/gitlab-org/cli' };

/** Where on each host a repository is made private. */
const PRIVATE_SETTING: Readonly<Record<RepoHostKind, string>> = { github: 'Settings, under Danger Zone', gitlab: 'Settings, under General → Visibility' };

/** Why config.toml can't take the name, and what works whatever the cause:
 * the owner adds it themselves, and the step finds it listed. The reason is
 * the editor's plain one, never a path. */
function configWords(name: string, error: unknown, then: 'check again' | 'try again'): string {
  const why = error instanceof ManagedRepoWriteError ? error.plain : "GC couldn't write it";
  return `can't add ${name} to its settings file, config.toml: ${why}. Add ${name} to managed_repos in that file yourself, then ${then}.`;
}

/** Why git could not read or push the new repository, in the owner's
 * words; `as` is the account the CLI is signed in as and how git reaches
 * the host, when known. */
export function gitFailure(stderr: string, doing: 'read' | 'push to', host: string, kind: RepoHostKind, as?: { readonly account: string; readonly ssh: boolean }): string {
  const where = hostName(host, kind);
  // The CLI sees it, git doesn't: git signs in as someone else.
  if (as !== undefined && /Repository not found|project you were looking for could not be found|repository '[^']*' not found/iu.test(stderr)) {
    if (as.ssh) {
      return `git reaches ${host} over ssh with a key of another account than ${as.account}, so it can't see the new repository: add the ssh key of the computer GC runs on to ${as.account}'s ${where} account (${kind === 'github' ? 'Settings, under SSH and GPG keys' : 'Preferences, under SSH Keys'}), then try again.`;
    }
    return kind === 'github'
      ? `git signs in to ${host} as another account than ${as.account}, so it can't see the new repository: run \`gh auth setup-git --hostname ${host}\` so git signs in as gh does, then try again.`
      : `git signs in to ${host} as another account than ${as.account}, so it can't see the new repository: sign git in as ${as.account} there (\`glab auth login --hostname ${host}\` offers it), then try again.`;
  }
  if (/Host key verification failed/iu.test(stderr)) {
    return `The computer GC runs on doesn't know ${host}'s ssh key yet, so git couldn't ${doing} the new repository: run \`ssh -T git@${host}\` and answer yes, then try again.`;
  }
  if (/Permission denied \(publickey/iu.test(stderr)) {
    return `git couldn't sign in to ${host} over ssh to ${doing} the new repository: add the ssh key of the computer GC runs on to your ${where} account (${kind === 'github' ? 'Settings, under SSH and GPG keys' : 'Preferences, under SSH Keys'}), then try again.`;
  }
  if (/could not read Username|terminal prompts disabled|Authentication failed|HTTP Basic: Access denied|403/iu.test(stderr)) {
    return kind === 'github'
      ? `git couldn't sign in to ${host} to ${doing} the new repository: run \`gh auth setup-git --hostname ${host}\`, then try again.`
      : `git couldn't sign in to ${host} to ${doing} the new repository: set up git's sign-in there (\`glab auth login --hostname ${host}\` offers it), then try again.`;
  }
  if (/could not resolve host|unable to access|Connection (refused|timed out|reset)|Could not resolve hostname|Network is unreachable/iu.test(stderr)) {
    return `${where} couldn't be reached: check the connection, then try again.`;
  }
  return `git couldn't ${doing} the new repository on ${where}: ${gitLine(stderr) || 'it gave no reason'}. ${UNKNOWN_WAY}`;
}

/** What went wrong with git in GC's own folder, in the owner's words. */
function localGitFailure(result: GitResult, doing: string): string {
  if (result.timedOut === true) return `git took too long to ${doing}: try again; if it is slow again, ask Gru about it in the chat.`;
  if (/index\.lock|\.lock'?: File exists/iu.test(result.stderr)) {
    return `git couldn't ${doing}: a git command that stopped halfway left a lock in GC's folder for it. Ask Gru in the chat to remove the lock, then try again.`;
  }
  return `git couldn't ${doing}: ${gitLine(result.stderr) || 'it gave no reason'}. ${UNKNOWN_WAY}`;
}

/** Why git couldn't read or push the repository on the host. */
function remoteGitFailure(result: GitResult, doing: 'read' | 'push to', host: string, kind: RepoHostKind, as: { readonly account: string; readonly ssh: boolean }): string {
  if (result.timedOut === true) {
    return `git took too long to ${doing} the new repository on ${hostName(host, kind)}: the connection may be slow, or the computer GC runs on was asleep. Try again.`;
  }
  return gitFailure(result.stderr, doing, host, kind, as);
}

/** Split `--include` output: a status line, headers, a blank line, the body. */
function included(stdout: string): CliReply {
  const split = /\r?\n\r?\n/u.exec(stdout);
  const head = split === null ? stdout : stdout.slice(0, split.index);
  const rest = split === null ? '' : stdout.slice(split.index + split[0].length);
  const lines = head.split(/\r?\n/u);
  const status = /^HTTP\/[\d.]+ (\d{3})/u.exec(lines[0] ?? '');
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  let body: unknown = null;
  try { body = rest.trim() === '' ? null : JSON.parse(rest); } catch { body = null; }
  return { status: status === null ? null : Number(status[1]), headers, body };
}

function field(body: unknown, key: string): unknown {
  return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>)[key] : undefined;
}

function textField(body: unknown, key: string): string | null {
  const value = field(body, key);
  return typeof value === 'string' && value !== '' ? value : null;
}

/** One host's view of the repository GC wants. */
interface HostRepo {
  readonly private: boolean;
  readonly description: string | null;
  readonly sshUrl: string | null;
  readonly httpsUrl: string | null;
}

/** The signed-in account on a host, what its sign-in may not do, and a
 * classic GitHub token's scopes (null when the token names none). */
interface SignedIn {
  readonly account: string;
  readonly problem: string | null;
  readonly scopes: ReadonlySet<string> | null;
}

/** An owner choice with what the create call needs: a GitLab group's id
 * (`namespace_id`); null for the account, and for a GitHub organisation. */
interface OwnerEntry extends RepoOwnerChoice {
  readonly namespaceId: number | null;
  /** A GitLab group's `project_creation_level` as the list gave it; null
   * when it said none, and for GitHub. */
  readonly creation: string | null;
}

/** An owner as each host spells one: a GitHub login, or a GitLab path with
 * its subgroups. It goes into API paths, so nothing else ever passes. */
const OWNER_SHAPE: Readonly<Record<RepoHostKind, RegExp>> = {
  github: /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/u,
  gitlab: /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}){0,20}$/u,
};

/** The scopes of a classic GitHub token that let it list the account's
 * organisations (`GET user/orgs` answers 403 without one). */
const ORGANISATION_SCOPES: readonly string[] = ['read:org', 'write:org', 'admin:org', 'user'];

/** How many owners GC reads from a host's list: one page. */
const LIST_PAGE = 100;

/** The lowest GitLab role that may ever create a project in a group
 * (Developer; a group may ask for more). */
const GITLAB_CREATE_LEVEL = 30;

/** By name, case aside, so the list reads the same on every check. */
function byOwnerName(a: RepoOwnerChoice, b: RepoOwnerChoice): number {
  const left = a.owner.toLowerCase();
  const right = b.owner.toLowerCase();
  if (left !== right) return left < right ? -1 : 1;
  return a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0;
}

/** "GitHub as mona", or "GitHub under octo-org, as mona": the account alone
 * reads as it always has. */
function placeWords(where: string, owner: string, account: string): string {
  return owner === account ? `${where} as ${account}` : `${where} under ${owner}, as ${account}`;
}

/** An owner GC does not offer on the host: refused before it reaches any
 * API path. */
function ownerRefusal(owner: string, host: string, kind: RepoHostKind): string {
  return `GC doesn't create repositories under ${owner} on ${hostName(host, kind)}: choose one of the owners it offers.`;
}

/** The press's 403 for an organisation: nothing was made, and the ways
 * out. */
function organisationRefusal(name: string, host: string, kind: RepoHostKind, owner: string): string {
  const where = hostName(host, kind);
  return kind === 'github'
    ? `${where} refused to create ${name} in ${owner}: gh's sign-in may not create repositories there. An owner of ${owner} can allow members to create private repositories, in ${owner}'s Settings under Member privileges. ${ghAccessWays(host, owner)} Then try again.`
    : `${where} refused to create ${name} in ${owner}: glab's sign-in may not create projects there. An owner of ${owner} can let your role create them, in its Settings under General → Permissions and group features, "Minimum role required to create projects". Then try again.`;
}

/** GitHub's two ways gh gets into an organisation that keeps it out: an
 * organisation that restricts OAuth apps approves GitHub CLI (Grant, or
 * Request for its owners); one that requires single sign-on needs a session
 * on its sign-on page, then gh authorised again ("About OAuth apps, GitHub
 * Apps, and SSO"). */
function ghAccessWays(host: string, org: string): string {
  const where = hostName(host, 'github');
  return `If ${org} restricts apps, open your ${where} Settings, under Applications → Authorized OAuth Apps → GitHub CLI, and grant it access to ${org} (or request it, for an owner of ${org} to approve). If ${org} requires single sign-on, sign in at https://${host}/orgs/${org}/sso, then run \`gh auth refresh -h ${host}\`.`;
}

/** A GitHub organisation create that answered without making it (422): the
 * name, or the organisation's rule on private repositories, and GitHub's
 * reply doesn't say which. */
function organisationUnmade(name: string, host: string, owner: string): string {
  const where = hostName(host, 'github');
  return `${where} wouldn't create ${name} in ${owner}: either ${where} doesn't take that name, or ${owner} doesn't let gh's sign-in create private repositories there. Choose another name; if it fails the same way, ask an owner of ${owner} to allow members to create private repositories (${owner}'s Settings, under Member privileges), then try again.`;
}

/** The notes on a short owners list (`ownersNote`), all GC's. */
function listNotes(host: string, kind: RepoHostKind, account: string): { readonly hidden: string; readonly unlisted: string; readonly sso: string; readonly cut: string } {
  const where = hostName(host, kind);
  const these = kind === 'github' ? 'organisations' : 'groups';
  return {
    hidden: `GC can't see your organisations on ${where}: gh's sign-in may not read them. To create the repository in one of them, run \`gh auth refresh -h ${host} -s read:org\`, then check again.`,
    unlisted: `${where} didn't list your ${these} just now, so GC offers only ${account}'s own account: check again to see them.`,
    sso: `${where} left out organisations that require single sign-on, since gh's sign-in isn't authorised for them yet: sign in to each through its single sign-on (on ${where}, open the organisation and follow its sign-on prompt), then run \`gh auth refresh -h ${host}\`, then check again.`,
    cut: `GC read only the first ${String(LIST_PAGE)} of your ${these} on ${where}, so one you belong to may be missing from the list.`,
  };
}

/** A checkout's origin: its host and URL, or null. */
function defaultOriginOf(path: string): { readonly host: string; readonly url: string } | null {
  const origin = spawnSync('git', ['-C', path, 'remote', 'get-url', 'origin'], { encoding: 'utf-8', timeout: 10_000, env: repositoryGitEnv(false) });
  if (origin.error !== undefined || origin.status !== 0) return null;
  const url = (origin.stdout ?? '').trim();
  const remote = parseRepoRemote(url);
  return remote === null ? null : { host: remote.host, url };
}

/** git with hooks and signing off, never prompting; `env` is the service's
 * own by default (tests give theirs). */
export function defaultGitRunner(env: NodeJS.ProcessEnv = repositoryGitEnv(false)): GitRunner {
  return (cwd, args, options = {}) => new Promise((resolve) => {
    execFile('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
      cwd,
      encoding: 'utf8',
      timeout: options.timeoutMs ?? 30_000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...env,
        GIT_TERMINAL_PROMPT: '0',
        ...(options.identity === true ? GC_GIT_IDENTITY : {}),
      },
    }, (error, stdout, stderr) => {
      const failed = error as { readonly code?: unknown; readonly killed?: boolean } | null;
      const code = failed === null ? 0 : typeof failed.code === 'number' ? failed.code : -1;
      // error.message holds git's whole command line: never passed on.
      const why = failed !== null && code === -1 && typeof failed.code === 'string' ? `\ngit could not run: ${failed.code}` : '';
      resolve({ status: code, stdout: stdout ?? '', stderr: `${stderr ?? ''}${why}`, ...(failed?.killed === true ? { timedOut: true } : {}) });
    });
  });
}

export function createNewRepoService(options: NewRepoOptions): NewRepoService {
  const originOf = options.originOf ?? defaultOriginOf;

  function workspace(): string {
    return realpathSync(options.workspaceRoot);
  }

  /** The hosts the managed repositories' origins are on. */
  function managedHosts(): readonly string[] {
    const hosts = new Set<string>();
    let root: string;
    try { root = workspace(); } catch { return []; }
    for (const name of options.managedRepos()) {
      const resolved = resolveManagedRepoPathSync(root, name);
      if (resolved.kind !== 'available') continue;
      const origin = originOf(resolved.path);
      if (origin !== null && kindOf(origin.host) !== null) hosts.add(origin.host.toLowerCase());
    }
    return [...hosts].sort();
  }

  /** Whether the managed repositories on a host are reached over ssh. */
  function managedOverSsh(host: string): boolean | null {
    let root: string;
    try { root = workspace(); } catch { return null; }
    for (const name of options.managedRepos()) {
      const resolved = resolveManagedRepoPathSync(root, name);
      if (resolved.kind !== 'available') continue;
      const origin = originOf(resolved.path);
      if (origin === null || origin.host.toLowerCase() !== host || origin.url === '') continue;
      return !origin.url.startsWith('https://');
    }
    return null;
  }

  function cli(kind: RepoHostKind): { readonly run: GhCommandRunner; readonly name: 'gh' | 'glab' } {
    return kind === 'github' ? { run: options.gh, name: 'gh' } : { run: options.glab, name: 'glab' };
  }

  /** `<cli> api --hostname <host> --include <path>`: the HTTP reply, or a
   * failure in the owner's words. */
  async function api(kind: RepoHostKind, host: string, path: string, write?: { readonly method: 'POST'; readonly fields: readonly string[] }): Promise<CliReply> {
    const { run, name } = cli(kind);
    const result = await run(['api', '--hostname', host, '--include', ...(write === undefined ? [] : ['--method', write.method, ...write.fields]), path]);
    const reply = included(result.stdout);
    if (reply.status !== null) return reply;
    const failure = cliFailure(result, name, host, kind);
    throw new NewRepoError('check', failure ?? `${hostName(host, kind)} refused: ${firstLine(`${result.stderr}\n${result.error ?? ''}`) || `${name} exited ${String(result.status)}`}. ${UNKNOWN_WAY}`);
  }

  /** The signed-in account on a host, what its sign-in may not do, and a
   * classic GitHub token's scopes (null when the token names none). */
  async function account(host: string, kind: RepoHostKind): Promise<SignedIn> {
    const { name } = cli(kind);
    const user = await api(kind, host, 'user');
    if (user.status === 401) throw new NewRepoError('check', `${name} is signed out of ${host}: run \`${name} auth login --hostname ${host}\`, then try again.`);
    const login = textField(user.body, kind === 'github' ? 'login' : 'username');
    if (user.status !== 200 || login === null) throw new NewRepoError('check', `${hostName(host, kind)} didn't say which account ${name} is signed in as (HTTP ${String(user.status)}): sign ${name} in again with \`${name} auth login --hostname ${host}\`, then try again.`);
    if (kind === 'github') {
      // A classic token says what it may do; one that says nothing (a
      // fine-grained token) is tried, and the step that fails says why.
      const scopes = user.headers['x-oauth-scopes'];
      if (scopes !== undefined) {
        const granted: ReadonlySet<string> = new Set(scopes.split(',').map((scope) => scope.trim()));
        if (!granted.has('repo')) return { account: login, problem: `${name}'s sign-in can't create private repositories: run \`gh auth refresh -h ${host} -s repo\`, then check again.`, scopes: granted };
        if (managedOverSsh(host) !== true && await gitProtocol(kind, host) !== 'ssh' && !granted.has('workflow')) {
          return { account: login, problem: `${name}'s sign-in can't push the CI file a new repository needs: run \`gh auth refresh -h ${host} -s workflow\`, then check again.`, scopes: granted };
        }
        return { account: login, problem: null, scopes: granted };
      }
      return { account: login, problem: null, scopes: null };
    }
    const token = await api(kind, host, 'personal_access_tokens/self');
    const scopes = field(token.body, 'scopes');
    if (token.status === 200 && Array.isArray(scopes) && !scopes.includes('api')) {
      return { account: login, problem: `${name}'s sign-in can't create projects: sign it in again with a token that has the api scope, with \`glab auth login --hostname ${host}\`, then check again.`, scopes: null };
    }
    return { account: login, problem: null, scopes: null };
  }

  async function gitProtocol(kind: RepoHostKind, host: string): Promise<'ssh' | 'https'> {
    const { run } = cli(kind);
    const result = await run(kind === 'github' ? ['config', 'get', 'git_protocol', '-h', host] : ['config', 'get', 'git_protocol', '--host', host]);
    return result.status === 0 && result.stdout.trim() === 'ssh' ? 'ssh' : 'https';
  }

  /** Every host GC could use; `scopes` gets each signed-in host's token
   * scopes, for the organisations read. */
  async function hostChoices(keep: string | null, scopes: Map<string, ReadonlySet<string> | null>): Promise<readonly RepoHostChoice[]> {
    const managed = managedHosts();
    const base = managed.length === 1 ? managed : managed.length > 1 ? managed : ['github.com', 'gitlab.com'];
    // A pinned host stays a choice even when the managed repositories are
    // elsewhere: the page offers only what this list holds.
    const candidates = keep !== null && kindOf(keep) !== null && !base.includes(keep) ? [...base, keep] : base;
    const choices: RepoHostChoice[] = [];
    for (const host of candidates) {
      const kind = kindOf(host)!;
      try {
        const signedIn = await account(host, kind);
        scopes.set(host, signedIn.scopes);
        choices.push({ host, kind, account: signedIn.account, problem: signedIn.problem });
      } catch (error) {
        if (!(error instanceof NewRepoError)) throw error;
        choices.push({ host, kind, account: null, problem: error.message });
      }
    }
    // With no managed repository to follow, a host whose CLI is not there
    // or signed out is no choice, while one is; a pinned host is always kept.
    if (managed.length === 0 && choices.some((choice) => choice.account !== null)) return choices.filter((choice) => choice.account !== null || choice.host === keep);
    return choices;
  }

  /** The repository on the host, or null when there is none by that name. */
  async function hostRepo(kind: RepoHostKind, host: string, owner: string, name: string): Promise<HostRepo | null> {
    const path = kind === 'github' ? `repos/${owner}/${name}` : `projects/${encodeURIComponent(`${owner}/${name}`)}`;
    const reply = await api(kind, host, path);
    if (reply.status === 404) return null;
    if (reply.status !== 200) throw new NewRepoError('remote', `${hostName(host, kind)} didn't say whether ${name} exists (HTTP ${String(reply.status)}). ${UNKNOWN_WAY}`);
    return kind === 'github'
      ? { private: field(reply.body, 'private') === true, description: textField(reply.body, 'description'), sshUrl: textField(reply.body, 'ssh_url'), httpsUrl: textField(reply.body, 'clone_url') }
      : { private: field(reply.body, 'visibility') === 'private', description: textField(reply.body, 'description'), sshUrl: textField(reply.body, 'ssh_url_to_repo'), httpsUrl: textField(reply.body, 'http_url_to_repo') };
  }

  /** The organisations (GitLab: groups) the account may create in, as the
   * host lists them, and why the list may be short. One page of 100. A
   * failure here never stops the account's own check. */
  async function organisationsOf(kind: RepoHostKind, host: string, account: string, scopes: ReadonlySet<string> | null): Promise<{ readonly entries: readonly OwnerEntry[]; readonly note: string | null }> {
    const notes = listNotes(host, kind, account);
    if (kind === 'github' && scopes !== null && !ORGANISATION_SCOPES.some((scope) => scopes.has(scope))) return { entries: [], note: notes.hidden };
    let reply: CliReply;
    try {
      reply = await api(kind, host, kind === 'github' ? `user/orgs?per_page=${String(LIST_PAGE)}` : `groups?min_access_level=${String(GITLAB_CREATE_LEVEL)}&per_page=${String(LIST_PAGE)}`);
    } catch (error) {
      if (error instanceof NewRepoError) return { entries: [], note: notes.unlisted };
      throw error;
    }
    if (kind === 'github' && reply.status === 403) return { entries: [], note: notes.hidden };
    if (reply.status !== 200 || !Array.isArray(reply.body)) return { entries: [], note: notes.unlisted };
    const items = reply.body as readonly unknown[];
    const entries: OwnerEntry[] = [];
    for (const item of items) {
      const owner = textField(item, kind === 'github' ? 'login' : 'full_path');
      const id = field(item, 'id');
      if (owner === null || !OWNER_SHAPE[kind].test(owner) || owner === account || entries.some((entry) => entry.owner === owner)) continue;
      if (kind === 'gitlab' && (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1)) continue;
      entries.push({ owner, kind: 'organisation', namespaceId: kind === 'gitlab' ? id as number : null, creation: kind === 'gitlab' ? textField(item, 'project_creation_level') : null });
    }
    // GitHub says when it left out organisations whose single sign-on the
    // token isn't authorised for (`X-GitHub-SSO: partial-results; …`); a
    // full page may have more behind it.
    const said: string[] = [];
    if (kind === 'github' && /^\s*partial-results\b/iu.test(reply.headers['x-github-sso'] ?? '')) said.push(notes.sso);
    if (items.length >= LIST_PAGE) said.push(notes.cut);
    return { entries, note: said.length === 0 ? null : said.join(' ') };
  }

  /** The owners on a host: the account first, then its organisations by
   * name. `keep` is an owner the marker pins: offered even when the host no
   * longer lists it, as a pinned host is. */
  async function ownersOf(kind: RepoHostKind, host: string, signedIn: Pick<SignedIn, 'account' | 'scopes'>, keep: string | null): Promise<{ readonly owners: readonly OwnerEntry[]; readonly note: string | null }> {
    const listed = await organisationsOf(kind, host, signedIn.account, signedIn.scopes);
    const organisations = [...listed.entries];
    if (keep !== null && keep !== signedIn.account && !organisations.some((entry) => entry.owner === keep) && OWNER_SHAPE[kind].test(keep)) {
      organisations.push({ owner: keep, kind: 'organisation', namespaceId: null, creation: null });
    }
    return { owners: [{ owner: signedIn.account, kind: 'account', namespaceId: null, creation: null }, ...organisations.sort(byOwnerName)], note: listed.note };
  }

  /** Whether the account may create a private repository in an
   * organisation, read before the press: words when the host says no for
   * certain, null when it says yes or GC can't tell (the press's refusal
   * stays the backstop). On GitHub, the membership (pending, or
   * `permissions.can_create_repository` false when GitHub shows it), then
   * for a member who is no owner the organisation's settings, when GitHub
   * shows them to that member. On GitLab, only what the groups list already
   * said: a group where no one may create projects. */
  async function organisationProblem(kind: RepoHostKind, host: string, org: OwnerEntry, account: string): Promise<string | null> {
    const where = hostName(host, kind);
    const name = org.owner;
    if (kind === 'gitlab') {
      return org.creation === 'noone'
        ? `${name} lets no one create projects in it on ${where}: ask an owner of ${name} to choose who may, in its Settings under General → Permissions and group features, "Minimum role required to create projects", or choose another owner, then check again.`
        : null;
    }
    const read = async (path: string): Promise<CliReply | null> => {
      try {
        const reply = await api('github', host, path);
        return reply.status === 200 ? reply : null;
      } catch (error) {
        if (error instanceof NewRepoError) return null;
        throw error;
      }
    };
    const membership = await read(`user/memberships/orgs/${name}`);
    if (membership === null) return null;
    if (field(membership.body, 'state') === 'pending') {
      return `${account} is invited to ${name} on ${where} but hasn't joined yet, so GC can't create repositories there: accept the invitation (https://${host}/orgs/${name}/invitation), then check again.`;
    }
    if (field(membership.body, 'state') !== 'active') return null;
    if (field(field(membership.body, 'permissions'), 'can_create_repository') === false) {
      return `${where} says ${account} may not create repositories in ${name}: ask an owner of ${name} to allow members to create private repositories (${name}'s Settings, under Member privileges), or choose another owner, then check again.`;
    }
    if (field(membership.body, 'role') === 'admin') return null;
    const organisation = await read(`orgs/${name}`);
    if (organisation === null) return null;
    const privately = field(organisation.body, 'members_can_create_private_repositories');
    if (privately === false || (privately === undefined && field(organisation.body, 'members_can_create_repositories') === false)) {
      return `${name} lets only its owners create private repositories on ${where}, and ${account} is a member: ask an owner of ${name} to allow members to create them (${name}'s Settings, under Member privileges), or choose another owner, then check again.`;
    }
    return null;
  }

  /** GC's marker for this plan and name: in its folder, or in the half-made
   * one before the rename; null when there is none GC can prove its own. */
  function markerOf(name: string, planId: string, readme: string): Marker | null {
    const folder = folderState(name, planId, readme);
    if (folder.kind === 'ours') return folder.marker;
    if (folder.kind === 'taken') return null;
    const staging = join(workspace(), stagingName(name, planId));
    const marker = readMarker(staging);
    return marker !== null && marker.planId === planId && marker.name === name && onlyOurs(staging, readme) ? marker : null;
  }

  /** The owner GC remembers for this plan and name on a host (#805, A2):
   * its marker's, whether or not the host was asked yet; null when there is
   * none, for the signed-in account. A marker naming no owner remembers its
   * account. An account's own name is remembered for another signed-in
   * account only once the host was asked: the pin then says to sign it in
   * again. The check and the press both default to it. */
  function rememberedOwner(marker: Marker | null, host: string, account: string): string | null {
    if (marker === null || marker.host !== host) return null;
    const owner = marker.owner ?? marker.account;
    if (owner === null || (owner === marker.account && marker.account !== account && !marker.remote)) return null;
    return owner;
  }

  /** The folder now: absent, GC's for this plan, or someone else's. The
   * marker alone proves nothing: every file there is GC's too. */
  function folderState(name: string, planId: string, readme: string): { readonly kind: 'absent' } | { readonly kind: 'ours'; readonly path: string; readonly marker: Marker } | { readonly kind: 'taken' } {
    const root = workspace();
    const entries = readdirSync(root);
    const clash = entries.find((entry) => entry.toLowerCase() === name);
    if (clash === undefined) return { kind: 'absent' };
    const path = join(root, clash);
    const marker = readMarker(path);
    if (clash !== name || marker === null || marker.planId !== planId || marker.name !== name || !onlyOurs(path, readme)) return { kind: 'taken' };
    return { kind: 'ours', path, marker };
  }

  /** Once GC asked a host for the repository, another host, account or
   * owner would make a second one. The reply may have been lost, or the
   * name may be someone else's there, so the words say asked, not made. */
  function pinnedProblem(name: string, marker: Marker | null, host: string, account: string | null, owner: string | null): string | null {
    if (marker === null || !marker.remote || marker.host === null || marker.account === null) return null;
    const pinnedOwner = marker.owner ?? marker.account;
    if (marker.host === host && (account === null || marker.account === account) && (owner === null || owner === pinnedOwner)) return null;
    const pinnedKind = kindOf(marker.host) ?? 'github';
    const where = hostName(marker.host, pinnedKind);
    const asked = pinnedOwner === marker.account
      ? `GC already asked ${where} for ${name} as ${marker.account}`
      : `GC already asked ${where} for ${name} under ${pinnedOwner}, as ${marker.account}`;
    if (marker.host !== host) return `${asked}: check it on ${where}, or use another name.`;
    if (account !== null && marker.account !== account) {
      return pinnedKind === 'github'
        ? `${asked}: sign gh in as ${marker.account} again (\`gh auth switch --hostname ${marker.host} --user ${marker.account}\`), then try again, or use another name.`
        : `${asked}: sign glab in as ${marker.account} again (\`glab auth login --hostname ${marker.host}\`), then try again, or use another name.`;
    }
    return `${asked}: put it under ${pinnedOwner} again, or use another name.`;
  }

  /** What stays on the host when a press fails after GC made it there. */
  function staysWords(name: string, host: string, kind: RepoHostKind, state: { readonly private: boolean; readonly pushed: boolean }): string {
    const where = hostName(host, kind);
    const held = state.pushed ? 'with only its first page' : 'empty';
    const finish = state.private ? 'Try again finishes it.' : 'make it private there, then Try again finishes it.';
    return `${name} is on ${where} now, ${state.private ? 'private' : 'public'} and ${held}: ${finish} With another name it stays there as it is, since GC never deletes a repository; you can delete it on ${where}, in its ${DELETE_SETTING[kind]}.`;
  }

  function takenWords(name: string, where: 'workspace' | 'managed'): string {
    return where === 'workspace'
      ? `${name} is taken in your workspace: a folder by that name is there already. Choose another name.`
      : `${name} is one of GC's repositories already. Choose another name.`;
  }

  async function check(input: NewRepoCheckInput): Promise<NewRepoCheck> {
    const { name } = input;
    const nameOk = newRepoNameProblem(name) === null;
    const readme = readmeOf(input.planName);
    const folder = nameOk ? folderState(name, input.planId, readme) : { kind: 'absent' as const };
    // GC's marker for this plan and name, its half-made folder's included.
    const known = nameOk && folder.kind !== 'taken' ? markerOf(name, input.planId, readme) : null;
    // A repository GC already asked a host for is offered on that host only.
    const marker = folder.kind === 'ours' && folder.marker.remote ? folder.marker : null;
    const pinnedHost = marker?.host ?? null;
    const scopes = new Map<string, ReadonlySet<string> | null>();
    const every = await hostChoices(pinnedHost, scopes);
    const hosts = every.some((choice) => choice.host === pinnedHost) ? every.filter((choice) => choice.host === pinnedHost) : every;
    const chosen = input.host === undefined || input.host === null
      ? hosts.find((choice) => choice.account !== null && choice.problem === null) ?? hosts.find((choice) => choice.account !== null) ?? hosts[0] ?? null
      : every.find((choice) => choice.host === input.host) ?? null;
    // ...and under that owner only, while the same account is signed in.
    const pinnedOwner = marker !== null && chosen !== null && marker.host === chosen.host && marker.account === chosen.account ? markerOwner(marker) : null;
    const listed = chosen === null || chosen.account === null
      ? { owners: [] as readonly OwnerEntry[], note: null }
      : await ownersOf(chosen.kind, chosen.host, { account: chosen.account, scopes: scopes.get(chosen.host) ?? null }, pinnedOwner);
    // Under a pin there is nothing to choose: the pinned owner alone, no note.
    const offered = pinnedOwner === null ? listed.owners : listed.owners.filter((entry) => entry.owner === pinnedOwner);
    // No owner asked: the one GC remembers, else the account. Only an exact
    // match with the list goes on: the owner goes into API paths.
    const asked = input.owner === undefined || input.owner === null
      ? (chosen?.account == null ? null : rememberedOwner(known, chosen.host, chosen.account) ?? chosen.account)
      : input.owner;
    const owner = listed.owners.find((entry) => entry.owner === asked) ?? null;
    // A refused owner comes back as null: `owner` is null or one of `owners`.
    const shown = owner !== null && offered.includes(owner) ? owner.owner : null;
    const base = {
      name, host: chosen?.host ?? null, kind: chosen?.kind ?? null, account: chosen?.account ?? null, hosts,
      owner: shown, owners: offered.map((entry): RepoOwnerChoice => ({ owner: entry.owner, kind: entry.kind })), ownersNote: pinnedOwner === null ? listed.note : null,
    };
    const no = (words: string): NewRepoCheck => ({ ...base, ready: false, words });
    const nameProblem = newRepoNameProblem(name);
    if (nameProblem !== null) return no(nameProblem);
    if (chosen === null) return no(`GC doesn't create repositories on ${String(input.host)}: choose one of the hosts it offers.`);
    const reserved = reservedNameProblem(name, chosen.kind);
    if (reserved !== null) return no(reserved);
    if (folder.kind === 'taken') return no(takenWords(name, 'workspace'));
    if (folder.kind === 'absent' && options.managedRepos().includes(name)) return no(takenWords(name, 'managed'));
    // The pin first: a sign-in switched to another account hears how to
    // switch back before it hears the owner isn't offered.
    const pinned = pinnedProblem(name, folder.kind === 'ours' ? folder.marker : null, chosen.host, chosen.account, owner?.owner ?? null);
    if (pinned !== null) return no(pinned);
    if (chosen.account !== null && owner === null) return no(ownerRefusal(String(asked), chosen.host, chosen.kind));
    const config = options.configProblem(name);
    if (config !== null) return no(`GC ${configWords(name, config, 'check again')}`);
    if (chosen.account === null || chosen.problem !== null || owner === null) return no(chosen.problem ?? `${hostName(chosen.host, chosen.kind)} can't be used.`);
    const where = placeWords(hostName(chosen.host, chosen.kind), owner.owner, chosen.account);
    let found: HostRepo | null;
    try {
      found = await hostRepo(chosen.kind, chosen.host, owner.owner, name);
    } catch (error) {
      if (error instanceof NewRepoError) return no(error.message);
      throw error;
    }
    const ours = found !== null && found.description === descriptionOf(input.planName, input.planId);
    if (found !== null && !ours) {
      return no(`${name} is taken on ${hostName(chosen.host, chosen.kind)} (${owner.owner}/${name}). Choose another name.`);
    }
    if (found !== null && !found.private) {
      const at = hostName(chosen.host, chosen.kind);
      return no(`GC made ${name} on ${at}, but ${at} shows it as public, so GC put nothing in it. Make it private in its ${PRIVATE_SETTING[chosen.kind]}, then check again.`);
    }
    // Rights before the press, for the chosen organisation alone: a certain
    // no waits here with the way out; anything else is left to the press.
    if (found === null && owner.kind === 'organisation') {
      const rights = await organisationProblem(chosen.kind, chosen.host, owner, chosen.account);
      if (rights !== null) return no(rights);
    }
    // Started means the host has it: a folder alone is GC's own business.
    const started = found !== null;
    return {
      ...base, ready: true,
      words: started
        ? `GC will finish the private repository ${name} it started on ${where}, when you approve.`
        : `GC will create a private repository, ${name}, on ${where}, when you approve.`,
    };
  }

  async function create(input: NewRepoInput, onStep: (step: NewRepoStep) => void): Promise<NewRepoCreated> {
    const { name, planId, planName, host } = input;
    onStep('check');
    const kind = kindOf(host);
    const nameProblem = newRepoNameProblem(name);
    if (nameProblem !== null) throw new NewRepoError('check', nameProblem);
    if (kind === null) throw new NewRepoError('check', `GC doesn't create repositories on ${host}: choose one of the hosts it offers.`);
    const reserved = reservedNameProblem(name, kind);
    if (reserved !== null) throw new NewRepoError('check', reserved);
    const signedIn = await account(host, kind).catch((error: unknown) => {
      throw error instanceof NewRepoError ? new NewRepoError('check', error.message) : error;
    });
    if (signedIn.problem !== null) throw new NewRepoError('check', signedIn.problem);
    // No owner asked: the one GC remembers for this plan and name, else the
    // account, as the check resolves it. Any other owner only when the host
    // lists it (or the marker pins it), matched exactly before it reaches
    // an API path.
    const marker = markerOf(name, planId, readmeOf(planName));
    const wanted = input.owner ?? rememberedOwner(marker, host, signedIn.account) ?? signedIn.account;
    let owner: OwnerEntry = { owner: signedIn.account, kind: 'account', namespaceId: null, creation: null };
    if (wanted !== signedIn.account) {
      const pinned = marker !== null && marker.remote && marker.host === host && marker.account === signedIn.account ? markerOwner(marker) : null;
      const listed = await ownersOf(kind, host, signedIn, pinned);
      const offered = listed.owners.find((entry) => entry.owner === wanted);
      if (offered === undefined) {
        // The pin first, as in the check: a sign-in switched to another
        // account hears how to switch back. Else a short list says why: the
        // organisation may only be hidden.
        const pinnedWords = pinnedProblem(name, marker, host, signedIn.account, null);
        throw new NewRepoError('check', pinnedWords ?? (listed.note === null ? ownerRefusal(wanted, host, kind) : `${ownerRefusal(wanted, host, kind)} ${listed.note}`));
      }
      owner = offered;
    }
    const where = hostName(host, kind);
    // Nothing is made on the host for a name config.toml can't take.
    const config = options.configProblem(name);
    if (config !== null) throw new NewRepoError('check', `GC ${configWords(name, config, 'try again')}`);
    // From the moment the host has it: what stays there if a later step fails.
    let made: { private: boolean; pushed: boolean } | null = null;
    try {
      return await createIn({ name, planId, planName, host, kind, account: signedIn.account, owner, where }, onStep, (state) => { made = state; });
    } catch (error) {
      const state = made as { private: boolean; pushed: boolean } | null;
      if (error instanceof NewRepoError && state !== null && error.stays === null) {
        throw new NewRepoError(error.step, error.message, staysWords(name, host, kind, state));
      }
      throw error;
    }
  }

  async function createIn(
    at: { readonly name: string; readonly planId: string; readonly planName: string; readonly host: string; readonly kind: RepoHostKind; readonly account: string; readonly owner: OwnerEntry; readonly where: string },
    onStep: (step: NewRepoStep) => void,
    onHost: (state: { private: boolean; pushed: boolean }) => void,
  ): Promise<NewRepoCreated> {
    const { name, planId, planName, host, kind, account, where } = at;
    const owner = at.owner.owner;
    // The folder, GC's by its name, its marker and every file in it.
    onStep('folder');
    const root = workspace();
    const target = join(root, name);
    const readme = readmeOf(planName);
    let folder = folderState(name, planId, readme);
    if (folder.kind === 'taken') throw new NewRepoError('folder', takenWords(name, 'workspace'));
    if (folder.kind === 'absent' && options.managedRepos().includes(name)) throw new NewRepoError('folder', takenWords(name, 'managed'));
    let path: string;
    if (folder.kind === 'ours') {
      path = folder.path;
    } else {
      path = join(root, stagingName(name, planId));
      const there = existsSync(path) || readdirSync(root).includes(stagingName(name, planId));
      if (there && !onlyOurs(path, readme)) {
        throw new NewRepoError('folder', `GC's half-made folder for ${name} holds files it did not write: choose another name.`);
      }
      if (!there) mkdirSync(path);
      if (!existsSync(join(path, '.git'))) {
        // No template: the owner's could name an origin or bring hooks.
        const init = await options.git(path, ['init', '-q', '--template=', '-b', 'main']);
        if (init.status !== 0) throw new NewRepoError('folder', localGitFailure(init, `start a git repository for ${name}`));
      }
      const marker = readMarker(path);
      if (marker !== null && (marker.planId !== planId || marker.name !== name)) {
        throw new NewRepoError('folder', `GC's half-made folder for ${name} belongs to another plan: choose another name.`);
      }
    }
    // One host, one account and one owner: once GC asked a host for it, it
    // stays there.
    const marker = readMarker(path);
    const pinned = pinnedProblem(name, marker, host, account, owner);
    if (pinned !== null) throw new NewRepoError('folder', pinned);
    const pin = (remote: boolean): void => writeMarker(path, { planId, name, host, account, owner, remote });
    if (marker?.remote !== true) pin(false);

    // The first commit: GC's README, nothing else.
    onStep('commit');
    const head = await options.git(path, ['rev-parse', '--verify', '-q', 'HEAD']);
    if (head.status !== 0) {
      if (!onlyOurs(path, readme)) throw new NewRepoError('commit', `${name}'s folder holds files GC didn't write: choose another name.`);
      writeFileSync(join(path, 'README.md'), readme);
      // -f: an ignore rule of the owner's never hides GC's one file.
      const add = await options.git(path, ['add', '-f', '--', 'README.md']);
      const commit = add.status === 0 ? await options.git(path, ['commit', '-q', '-m', `Start ${planName}`], { identity: true }) : add;
      if (commit.status !== 0) throw new NewRepoError('commit', localGitFailure(commit, `make ${name}'s first commit`));
    }
    // Every commit and file GC's own: one commit, holding README.md alone,
    // in GC's words.
    const files = await options.git(path, ['ls-tree', '-r', '--name-only', 'HEAD']);
    const shown = await options.git(path, ['show', 'HEAD:README.md']);
    const parents = await options.git(path, ['rev-list', '--count', 'HEAD']);
    if (files.stdout.trim() !== 'README.md' || shown.stdout !== readme || parents.stdout.trim() !== '1') {
      throw new NewRepoError('commit', `${name}'s folder holds commits GC didn't make: choose another name.`);
    }
    const commit = (await options.git(path, ['rev-parse', 'HEAD'])).stdout.trim();
    if (folder.kind !== 'ours') {
      if (existsSync(target) || readdirSync(root).some((entry) => entry.toLowerCase() === name)) throw new NewRepoError('folder', takenWords(name, 'workspace'));
      renameSync(path, target);
      path = target;
      folder = { kind: 'ours', path, marker: readMarker(path)! };
    }
    // An origin the folder has already is this repository on this host:
    // looked at before anything is made there. The URL as written: `remote
    // get-url` would apply the owner's insteadOf rules.
    const origin = await options.git(path, ['config', '--get', 'remote.origin.url']);
    if (origin.status === 0) {
      const was = parseRepoRemote(origin.stdout.trim());
      if (was === null || was.host.toLowerCase() !== host || was.owner !== owner || was.repo !== name) {
        throw new NewRepoError('folder', `${name}'s folder points at another repository: choose another name.`);
      }
    }

    // The repository on the host: created private, or found and proven GC's.
    onStep('remote');
    const description = descriptionOf(planName, planId);
    let found = await hostRepo(kind, host, owner, name);
    if (found === null) {
      // A GitLab group is named by its id; one the marker pins but the host
      // no longer lists is read by its path, which GC wrote there itself.
      const namespace = kind === 'gitlab' && at.owner.kind === 'organisation' ? at.owner.namespaceId ?? await groupId(host, owner) : null;
      // Asked from here on: a lost answer may still have made it.
      pin(true);
      const created = kind === 'github'
        ? await api(kind, host, at.owner.kind === 'account' ? 'user/repos' : `orgs/${owner}/repos`, { method: 'POST', fields: ['-f', `name=${name}`, '-F', 'private=true', '-f', `description=${description}`] })
        : await api(kind, host, 'projects', { method: 'POST', fields: ['-f', `name=${name}`, '-f', `path=${name}`, ...(namespace === null ? [] : ['-f', `namespace_id=${String(namespace)}`]), '-f', 'visibility=private', '-f', `description=${description}`] });
      // The host said no: nothing was made, so another host, account or owner
      // may still be chosen. GitLab refuses a group it won't let the sign-in
      // create in with 400, its namespace "is not valid" (Projects::CreateService).
      const namespaceRefused = kind === 'gitlab' && created.status === 400 && field(field(created.body, 'message'), 'namespace') !== undefined;
      if (created.status === 403 || (namespaceRefused && at.owner.kind === 'organisation')) {
        pin(false);
        if (at.owner.kind === 'organisation') throw new NewRepoError('remote', organisationRefusal(name, host, kind, owner));
        throw new NewRepoError('remote', `${where} refused to create ${name}: ${cli(kind).name}'s sign-in may not create repositories for ${owner}. Sign it in again with \`${cli(kind).name} auth login --hostname ${host}\`, or ask whoever manages ${owner} on ${where} to allow it, then try again.`);
      }
      if (created.status === 401) {
        pin(false);
        throw new NewRepoError('remote', `${cli(kind).name} is signed out of ${host}: run \`${cli(kind).name} auth login --hostname ${host}\`, then try again.`);
      }
      if (created.status !== 201 && created.status !== 200 && created.status !== 422 && created.status !== 400) {
        throw new NewRepoError('remote', `${where} refused to create ${name} (HTTP ${String(created.status)}). ${UNKNOWN_WAY}`);
      }
      // Made now, or made a moment ago by another hand: read it either way.
      found = await hostRepo(kind, host, owner, name);
      if (found === null) {
        pin(false);
        // In a GitHub organisation the same answer may be its rule on
        // private repositories: both causes are named.
        if (kind === 'github' && at.owner.kind === 'organisation') throw new NewRepoError('remote', organisationUnmade(name, host, owner));
        throw new NewRepoError('remote', `${where} wouldn't create ${name}, which usually means it doesn't take that name: choose another name.`);
      }
    }
    if (found.description !== description) throw new NewRepoError('remote', `${name} is taken on ${where} (${owner}/${name}). Choose another name.`);
    pin(true);
    onHost({ private: found.private, pushed: false });

    // Private, as the host itself says, before anything is pushed.
    onStep('private');
    if (!found.private) {
      throw new NewRepoError('private', `GC created ${name} on ${where}, but ${where} shows it as public, so GC put nothing in it. Make it private in its ${PRIVATE_SETTING[kind]}, then try again.`);
    }
    const ssh = managedOverSsh(host) ?? await gitProtocol(kind, host) === 'ssh';
    const as = { account, ssh };
    const url = ssh ? found.sshUrl : found.httpsUrl;
    if (url === null) throw new NewRepoError('remote', `${where} gave no address for ${name}. ${UNKNOWN_WAY}`);
    const listed = await options.git(workspace(), ['ls-remote', url], { timeoutMs: 60_000 });
    if (listed.status !== 0) throw new NewRepoError('remote', remoteGitFailure(listed, 'read', host, kind, as));
    const refs = listed.stdout.split('\n').filter((line) => line.trim() !== '').map((line) => line.split('\t'));
    if (!refs.every(([, ref]) => ref === 'refs/heads/main' || ref === 'HEAD')) throw new NewRepoError('remote', `${name} on ${where} holds branches GC didn't push: choose another name.`);

    // origin, then the push.
    onStep('push');
    if (origin.status !== 0) {
      const added = await options.git(path, ['remote', 'add', 'origin', url]);
      if (added.status !== 0) throw new NewRepoError('push', localGitFailure(added, `set ${name}'s remote`));
    }
    const remoteMain = await options.git(path, ['ls-remote', 'origin', 'refs/heads/main'], { timeoutMs: 60_000 });
    if (remoteMain.status !== 0) throw new NewRepoError('push', remoteGitFailure(remoteMain, 'read', host, kind, as));
    const pushed = remoteMain.stdout.split('\t')[0]?.trim() === commit;
    if (!pushed) {
      if (remoteMain.stdout.trim() !== '') throw new NewRepoError('push', `${name} on ${where} holds a main branch GC didn't push: choose another name.`);
      const push = await options.git(path, ['push', '-q', 'origin', 'main'], { timeoutMs: 120_000 });
      if (push.status !== 0) throw new NewRepoError('push', remoteGitFailure(push, 'push to', host, kind, as));
    }
    onHost({ private: true, pushed: true });

    // config.toml, then the running registry.
    onStep('config');
    let backup: string | null;
    try {
      const written = options.addToConfig(name);
      backup = written.status === 'added' ? written.backup : null;
    } catch (error) {
      throw new NewRepoError('config', `GC created ${name} on ${where}, but it ${configWords(name, error, 'try again')}`);
    }
    onStep('manage');
    options.manage(name);
    // Read last and never in the way: the set-up heist's review is what
    // proves CI runs there; this only says early when the host says it can't.
    const ci = await ciProblem(kind, host, owner, name).catch(() => null);
    return { name, path: realpathSync(path), host, kind, account, owner, url, commit, backup, ci };
  }

  /** A GitLab group's id, read by its full path. */
  async function groupId(host: string, path: string): Promise<number> {
    const reply = await api('gitlab', host, `groups/${encodeURIComponent(path)}`);
    const id = field(reply.body, 'id');
    if (reply.status !== 200 || typeof id !== 'number' || !Number.isSafeInteger(id)) {
      throw new NewRepoError('remote', `${hostName(host, 'gitlab')} didn't find the group ${path} (HTTP ${String(reply.status)}): check glab's sign-in is still a member there, then try again.`);
    }
    return id;
  }

  /** Whether the host says CI can't run in the new repository, with what to
   * do; null when it says CI can, or says nothing GC can read. */
  async function ciProblem(kind: RepoHostKind, host: string, owner: string, name: string): Promise<string | null> {
    const full = `${owner}/${name}`;
    const cannot = "so its CI can't run and the set-up heist can't pass";
    if (kind === 'github') {
      const reply = await api(kind, host, `repos/${full}/actions/permissions`);
      if (reply.status !== 200) return null;
      if (field(reply.body, 'enabled') === false) return `GitHub Actions is off for ${full}, ${cannot}: turn Actions on in ${full}'s Settings, under Actions → General.`;
      if (field(reply.body, 'allowed_actions') === 'local_only') return `${full} may use only its own actions, ${cannot}: allow GitHub's actions in ${full}'s Settings, under Actions → General.`;
      return null;
    }
    const project = `projects/${encodeURIComponent(full)}`;
    const reply = await api(kind, host, project);
    if (reply.status !== 200) return null;
    if (field(reply.body, 'builds_access_level') === 'disabled') return `CI/CD is off for ${full}, ${cannot}: turn CI/CD on in ${full}'s Settings, under General → Visibility, project features, permissions.`;
    if (field(reply.body, 'shared_runners_enabled') !== false) return null;
    const runners = await api(kind, host, `${project}/runners`);
    if (runners.status !== 200 || !Array.isArray(runners.body) || runners.body.length > 0) return null;
    return `${full} has no runner for its pipelines, ${cannot}: turn instance runners on in ${full}'s Settings, under CI/CD → Runners, or add a runner of your own.`;
  }

  return { suggest: suggestRepoName, check, create };
}
