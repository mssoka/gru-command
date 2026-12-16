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
 * host GC already uses, under the account its CLI is signed in as.
 *
 * Before the press, `check` only reads: is the name free in the workspace
 * and on the host, may the signed-in CLI create it and push its CI file,
 * can config.toml take it. `create` runs the steps in order, each first
 * asking whether it is done already, by GC, for this plan, so a press after
 * a crash or a failure finishes the job and never uses a folder or a
 * repository that is not provably GC's:
 *
 *   folder  workspace_root/.gc-new-<name>-<plan>, `git init -b main`, and a
 *           marker in its .git naming the plan; then renamed to <name>
 *   commit  README.md, committed as GC (`Gru Command <gru-command@localhost>`)
 *   remote  created private through `gh api` or `glab api`, its description
 *           naming the plan; one found is GC's only when private, so
 *           described, and empty or holding only GC's commit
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

/** What the page shows before the press. */
export interface NewRepoCheck {
  readonly name: string;
  /** The host the repository goes to; null when there is none to use. */
  readonly host: string | null;
  readonly kind: RepoHostKind | null;
  readonly account: string | null;
  /** Every host GC could use; more than one when the owner picks. */
  readonly hosts: readonly RepoHostChoice[];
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
}

export interface NewRepoCreated {
  readonly name: string;
  readonly path: string;
  readonly host: string;
  readonly kind: RepoHostKind;
  readonly account: string;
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

export interface NewRepoService {
  suggest(planName: string): string;
  check(input: { readonly planId: string; readonly planName: string; readonly name: string; readonly host?: string | null }): Promise<NewRepoCheck>;
  create(input: NewRepoInput, onStep: (step: NewRepoStep) => void): Promise<NewRepoCreated>;
}

/** GitHub and GitLab both take this; the folder and the remote share it. */
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u;

export function newRepoNameProblem(name: string): string | null {
  return NAME.test(name) ? null : 'A repository name is lowercase letters, digits and dashes, at most 64, starting and ending with a letter or digit: change the name to fit.';
}

/** A name from the plan's: lowercase letters, digits and dashes. */
export function suggestRepoName(planName: string): string {
  const slug = planName.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-').replace(/^-+/u, '').slice(0, 64).replace(/-+$/u, '');
  return slug === '' ? 'new-project' : slug;
}

/** The marker in a new folder's .git: what proves it GC's, for this plan. */
export const NEW_REPO_MARKER = 'gru-command-new-repo.json';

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

const HOST_NAMES: Readonly<Record<RepoHostKind, string>> = { github: 'GitHub', gitlab: 'GitLab' };

function hostName(host: string, kind: RepoHostKind): string {
  return host === 'github.com' || host === 'gitlab.com' ? HOST_NAMES[kind] : host;
}

function kindOf(host: string): RepoHostKind | null {
  if (isGitHubRemote(host)) return 'github';
  if (isGitLabRemote(host)) return 'gitlab';
  return null;
}

/** The first line of a CLI's or git's complaint, short enough for one line. */
function firstLine(text: string): string {
  const line = text.split(/\r?\n/u).map((part) => part.trim()).find((part) => part !== '') ?? '';
  return line.length > 160 ? `${line.slice(0, 157)}…` : line;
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

/** Why git could not read or push the new repository, in the owner's words. */
export function gitFailure(stderr: string, doing: 'read' | 'push to', host: string, kind: RepoHostKind): string {
  const where = hostName(host, kind);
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
  return `git couldn't ${doing} the new repository on ${where}: ${firstLine(stderr) || 'it gave no reason'}. ${UNKNOWN_WAY}`;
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
      const exit = (error as { readonly code?: unknown } | null)?.code;
      const code = error === null ? 0 : typeof exit === 'number' ? exit : -1;
      resolve({ status: code, stdout: stdout ?? '', stderr: `${stderr ?? ''}${error !== null && code === -1 ? `\n${error.message}` : ''}` });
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

  /** The signed-in account on a host, and what its sign-in may not do. */
  async function account(host: string, kind: RepoHostKind): Promise<{ readonly account: string; readonly problem: string | null }> {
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
        const granted = new Set(scopes.split(',').map((scope) => scope.trim()));
        if (!granted.has('repo')) return { account: login, problem: `${name}'s sign-in can't create private repositories: run \`gh auth refresh -h ${host} -s repo\`, then check again.` };
        if (managedOverSsh(host) !== true && await gitProtocol(kind, host) !== 'ssh' && !granted.has('workflow')) {
          return { account: login, problem: `${name}'s sign-in can't push the CI file a new repository needs: run \`gh auth refresh -h ${host} -s workflow\`, then check again.` };
        }
      }
      return { account: login, problem: null };
    }
    const token = await api(kind, host, 'personal_access_tokens/self');
    const scopes = field(token.body, 'scopes');
    if (token.status === 200 && Array.isArray(scopes) && !scopes.includes('api')) {
      return { account: login, problem: `${name}'s sign-in can't create projects: sign it in again with a token that has the api scope, with \`glab auth login --hostname ${host}\`, then check again.` };
    }
    return { account: login, problem: null };
  }

  async function gitProtocol(kind: RepoHostKind, host: string): Promise<'ssh' | 'https'> {
    const { run } = cli(kind);
    const result = await run(kind === 'github' ? ['config', 'get', 'git_protocol', '-h', host] : ['config', 'get', 'git_protocol', '--host', host]);
    return result.status === 0 && result.stdout.trim() === 'ssh' ? 'ssh' : 'https';
  }

  async function hostChoices(): Promise<readonly RepoHostChoice[]> {
    const managed = managedHosts();
    const candidates = managed.length === 1 ? managed : managed.length > 1 ? managed : ['github.com', 'gitlab.com'];
    const choices: RepoHostChoice[] = [];
    for (const host of candidates) {
      const kind = kindOf(host)!;
      try {
        const signedIn = await account(host, kind);
        choices.push({ host, kind, account: signedIn.account, problem: signedIn.problem });
      } catch (error) {
        if (!(error instanceof NewRepoError)) throw error;
        choices.push({ host, kind, account: null, problem: error.message });
      }
    }
    // With no managed repository to follow, a host whose CLI is not there
    // or signed out is no choice, while one is.
    if (managed.length === 0 && choices.some((choice) => choice.account !== null)) return choices.filter((choice) => choice.account !== null);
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

  /** What a remote's branches are: none, or only `main` at `commit`. */
  async function remoteHolds(url: string, host: string, kind: RepoHostKind): Promise<'empty' | 'ours' | 'other'> {
    const listed = await options.git(workspace(), ['ls-remote', url], { timeoutMs: 60_000 });
    if (listed.status !== 0) throw new NewRepoError('remote', gitFailure(listed.stderr, 'read', host, kind));
    const refs = listed.stdout.split('\n').filter((line) => line.trim() !== '').map((line) => line.split('\t'));
    return refs.length === 0 ? 'empty' : refs.every(([, ref]) => ref === 'refs/heads/main' || ref === 'HEAD') ? 'ours' : 'other';
  }

  /** The folder now: absent, GC's for this plan, or someone else's. */
  function folderState(name: string, planId: string): { readonly kind: 'absent' } | { readonly kind: 'ours'; readonly path: string } | { readonly kind: 'taken' } {
    const root = workspace();
    const entries = readdirSync(root);
    const clash = entries.find((entry) => entry.toLowerCase() === name);
    if (clash === undefined) return { kind: 'absent' };
    const path = join(root, clash);
    if (clash !== name || !markerNames(path, planId, name)) return { kind: 'taken' };
    return { kind: 'ours', path };
  }

  function markerNames(path: string, planId: string, name: string): boolean {
    try {
      if (!lstatSync(path).isDirectory()) return false;
      const marker = JSON.parse(readFileSync(join(path, '.git', NEW_REPO_MARKER), 'utf8')) as { planId?: unknown; name?: unknown };
      return marker.planId === planId && marker.name === name;
    } catch {
      return false;
    }
  }

  function takenWords(name: string, where: 'workspace' | 'managed'): string {
    return where === 'workspace'
      ? `${name} is taken in your workspace: a folder by that name is there already. Choose another name.`
      : `${name} is one of GC's repositories already. Choose another name.`;
  }

  async function check(input: { readonly planId: string; readonly planName: string; readonly name: string; readonly host?: string | null }): Promise<NewRepoCheck> {
    const { name } = input;
    const hosts = await hostChoices();
    const chosen = input.host === undefined || input.host === null
      ? hosts.find((choice) => choice.account !== null && choice.problem === null) ?? hosts.find((choice) => choice.account !== null) ?? hosts[0] ?? null
      : hosts.find((choice) => choice.host === input.host) ?? null;
    const base = { name, host: chosen?.host ?? null, kind: chosen?.kind ?? null, account: chosen?.account ?? null, hosts };
    const no = (words: string): NewRepoCheck => ({ ...base, ready: false, words });
    const nameProblem = newRepoNameProblem(name);
    if (nameProblem !== null) return no(nameProblem);
    if (chosen === null) return no(`GC doesn't create repositories on ${String(input.host)}: choose one of the hosts it offers.`);
    const folder = folderState(name, input.planId);
    if (folder.kind === 'taken') return no(takenWords(name, 'workspace'));
    if (folder.kind === 'absent' && options.managedRepos().includes(name)) return no(takenWords(name, 'managed'));
    const config = options.configProblem(name);
    if (config !== null) return no(`GC ${configWords(name, config, 'check again')}`);
    if (chosen.account === null || chosen.problem !== null) return no(chosen.problem ?? `${hostName(chosen.host, chosen.kind)} can't be used.`);
    const where = `${hostName(chosen.host, chosen.kind)} as ${chosen.account}`;
    let found: HostRepo | null;
    try {
      found = await hostRepo(chosen.kind, chosen.host, chosen.account, name);
    } catch (error) {
      if (error instanceof NewRepoError) return no(error.message);
      throw error;
    }
    if (found !== null && !(found.private && found.description === descriptionOf(input.planName, input.planId))) {
      return no(`${name} is taken on ${hostName(chosen.host, chosen.kind)} (${chosen.account}/${name}). Choose another name.`);
    }
    const started = found !== null || folder.kind === 'ours';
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
    const signedIn = await account(host, kind).catch((error: unknown) => {
      throw error instanceof NewRepoError ? new NewRepoError('check', error.message) : error;
    });
    if (signedIn.problem !== null) throw new NewRepoError('check', signedIn.problem);
    const owner = signedIn.account;
    const where = hostName(host, kind);
    // Nothing is made on the host for a name config.toml can't take.
    const config = options.configProblem(name);
    if (config !== null) throw new NewRepoError('check', `GC ${configWords(name, config, 'try again')}`);

    // The folder, GC's by its name and its marker.
    onStep('folder');
    const root = workspace();
    const target = join(root, name);
    let folder = folderState(name, planId);
    if (folder.kind === 'taken') throw new NewRepoError('folder', takenWords(name, 'workspace'));
    if (folder.kind === 'absent' && options.managedRepos().includes(name)) throw new NewRepoError('folder', takenWords(name, 'managed'));
    let path: string;
    if (folder.kind === 'ours') {
      path = folder.path;
    } else {
      path = join(root, stagingName(name, planId));
      if (existsSync(path)) {
        const extra = readdirSync(path).filter((entry) => entry !== '.git' && entry !== 'README.md');
        if (!lstatSync(path).isDirectory() || extra.length > 0) {
          throw new NewRepoError('folder', `GC's half-made folder for ${name} holds files it did not write: choose another name.`);
        }
      } else {
        mkdirSync(path);
      }
      if (!existsSync(join(path, '.git'))) {
        const init = await options.git(path, ['init', '-q', '-b', 'main']);
        if (init.status !== 0) throw new NewRepoError('folder', `GC couldn't start a git repository for ${name}: ${firstLine(init.stderr)}. ${UNKNOWN_WAY}`);
      }
      const marker = join(path, '.git', NEW_REPO_MARKER);
      if (!existsSync(marker)) writeFileSync(marker, `${JSON.stringify({ planId, name })}\n`, { flag: 'wx' });
      else if (!markerNames(path, planId, name)) throw new NewRepoError('folder', `GC's half-made folder for ${name} belongs to another plan: choose another name.`);
    }

    // The first commit: GC's README, nothing else.
    onStep('commit');
    const readme = readmeOf(planName);
    const head = await options.git(path, ['rev-parse', '--verify', '-q', 'HEAD']);
    if (head.status !== 0) {
      writeFileSync(join(path, 'README.md'), readme);
      const add = await options.git(path, ['add', 'README.md']);
      const commit = add.status === 0 ? await options.git(path, ['commit', '-q', '-m', `Start ${planName}`], { identity: true }) : add;
      if (commit.status !== 0) throw new NewRepoError('commit', `GC couldn't make ${name}'s first commit: ${firstLine(commit.stderr)}. ${UNKNOWN_WAY}`);
    } else {
      const files = await options.git(path, ['ls-tree', '-r', '--name-only', 'HEAD']);
      const shown = await options.git(path, ['show', 'HEAD:README.md']);
      const parents = await options.git(path, ['rev-list', '--count', 'HEAD']);
      if (files.stdout.trim() !== 'README.md' || shown.stdout !== readme || parents.stdout.trim() !== '1') {
        throw new NewRepoError('commit', `${name}'s folder holds commits GC didn't make: choose another name.`);
      }
    }
    const commit = (await options.git(path, ['rev-parse', 'HEAD'])).stdout.trim();
    if (folder.kind !== 'ours') {
      if (existsSync(target)) throw new NewRepoError('folder', takenWords(name, 'workspace'));
      renameSync(path, target);
      path = target;
      folder = { kind: 'ours', path };
    }

    // The repository on the host: created private, or found and proven GC's.
    onStep('remote');
    const description = descriptionOf(planName, planId);
    let found = await hostRepo(kind, host, owner, name);
    if (found === null) {
      const created = kind === 'github'
        ? await api(kind, host, 'user/repos', { method: 'POST', fields: ['-f', `name=${name}`, '-F', 'private=true', '-f', `description=${description}`] })
        : await api(kind, host, 'projects', { method: 'POST', fields: ['-f', `name=${name}`, '-f', `path=${name}`, '-f', 'visibility=private', '-f', `description=${description}`] });
      if (created.status === 403) {
        throw new NewRepoError('remote', `${where} refused to create ${name}: ${cli(kind).name}'s sign-in may not create repositories for ${owner}. Sign it in again with \`${cli(kind).name} auth login --hostname ${host}\`, or ask whoever manages ${owner} on ${where} to allow it, then try again.`);
      }
      if (created.status === 401) throw new NewRepoError('remote', `${cli(kind).name} is signed out of ${host}: run \`${cli(kind).name} auth login --hostname ${host}\`, then try again.`);
      if (created.status !== 201 && created.status !== 200 && created.status !== 422 && created.status !== 400) {
        throw new NewRepoError('remote', `${where} refused to create ${name} (HTTP ${String(created.status)}). ${UNKNOWN_WAY}`);
      }
      // Made now, or made a moment ago by another hand: read it either way.
      found = await hostRepo(kind, host, owner, name);
      if (found === null) throw new NewRepoError('remote', `${where} didn't create ${name}: try again.`);
    }
    if (found.description !== description) throw new NewRepoError('remote', `${name} is taken on ${where} (${owner}/${name}). Choose another name.`);

    // Private, as the host itself says, before anything is pushed.
    onStep('private');
    if (!found.private) {
      throw new NewRepoError('private', `GC created ${name} on ${where}, but ${where} shows it as public, so GC put nothing in it. Make it private in its ${PRIVATE_SETTING[kind]}, then try again.`);
    }
    const ssh = managedOverSsh(host) ?? await gitProtocol(kind, host) === 'ssh';
    const url = ssh ? found.sshUrl : found.httpsUrl;
    if (url === null) throw new NewRepoError('remote', `${where} gave no address for ${name}. ${UNKNOWN_WAY}`);
    const holds = await remoteHolds(url, host, kind);
    if (holds === 'other') throw new NewRepoError('remote', `${name} on ${where} holds branches GC didn't push: choose another name.`);

    // origin, then the push.
    onStep('push');
    // The URL as written: `remote get-url` would apply the owner's insteadOf rules.
    const origin = await options.git(path, ['config', '--get', 'remote.origin.url']);
    if (origin.status !== 0) {
      const added = await options.git(path, ['remote', 'add', 'origin', url]);
      if (added.status !== 0) throw new NewRepoError('push', `GC couldn't set ${name}'s remote: ${firstLine(added.stderr)}. ${UNKNOWN_WAY}`);
    } else {
      const was = parseRepoRemote(origin.stdout.trim());
      if (was === null || was.host.toLowerCase() !== host || was.owner !== owner || was.repo !== name) {
        throw new NewRepoError('push', `${name}'s folder points at another repository: choose another name.`);
      }
    }
    const remoteMain = await options.git(path, ['ls-remote', 'origin', 'refs/heads/main'], { timeoutMs: 60_000 });
    if (remoteMain.status !== 0) throw new NewRepoError('push', gitFailure(remoteMain.stderr, 'read', host, kind));
    const pushed = remoteMain.status === 0 && remoteMain.stdout.split('\t')[0]?.trim() === commit;
    if (!pushed) {
      if (remoteMain.status === 0 && remoteMain.stdout.trim() !== '') throw new NewRepoError('push', `${name} on ${where} holds a main branch GC didn't push: choose another name.`);
      const push = await options.git(path, ['push', '-q', 'origin', 'main'], { timeoutMs: 120_000 });
      if (push.status !== 0) throw new NewRepoError('push', gitFailure(push.stderr, 'push to', host, kind));
    }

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
    return { name, path: realpathSync(path), host, kind, account: owner, url, commit, backup, ci };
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
