import { execFileSync } from 'node:child_process';
import { accessSync, chmodSync, constants, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { defaultGhRunner, type GhCommandRunner } from '../../src/dispatch/github-poll.js';
import { defaultGitRunner, type GitRunner } from '../../src/plans/new-repo.js';

/**
 * A code host for tests (#693 phase 3): `gh` and `glab` stand-ins
 * (test/helpers/fake-code-host.mjs) on a PATH of their own, and every
 * repository they create a bare repository on disk. Git is pointed at those
 * folders by URL rewriting and allowed the local transport only, and every
 * CLI call goes to the stand-in by its full path: nothing is ever created,
 * changed or read on a real host. `assertNoRealHost` proves it per test.
 */

export interface FakeSite {
  readonly cli: 'gh' | 'glab';
  login: string;
  /** What the sign-in may do: `repo, workflow` (gh's header) or `api, …`
   * (glab's token); null when the token says nothing. */
  scopes: string | null;
  signedIn: boolean;
  down: boolean;
  forbidCreate: boolean;
  /** The host makes it public whatever GC asks. */
  createPublic: boolean;
  /** The host answers a create with this HTTP status, e.g. 500. */
  createStatus: number | null;
  protocol: 'https' | 'ssh' | '';
  /** Whether CI can run in its repositories: GitHub's Actions on, off or
   * own actions only; GitLab's CI/CD off or no runner; or a reply GC can't
   * read. */
  ci: 'on' | 'off' | 'local-only' | 'no-runner' | 'unreadable';
  /** The account's organisations (GitLab: groups) (#805). */
  orgs: FakeOrg[];
  /** The host answers the organisations list with this HTTP status, e.g.
   * 403 for a token without read:org. */
  orgsStatus: number | null;
  /** GitHub left organisations out of the list for single sign-on: the
   * reply carries `X-GitHub-SSO: partial-results; organizations=…`. */
  orgsSso: boolean;
}

/** An organisation the account belongs to (GitLab: a group). */
export interface FakeOrg {
  /** A GitHub organisation's login, or a GitLab group's full path. */
  readonly name: string;
  readonly id: number;
  /** The account's membership, as GitHub's `user/memberships/orgs` says it. */
  state: 'active' | 'pending';
  role: 'admin' | 'member';
  /** GitHub's `members_can_create_private_repositories`; null when the
   * reply leaves it out, as it does for a member without admin:org. */
  membersCanCreatePrivate: boolean | null;
  /** GitHub's `members_can_create_repositories`. */
  membersCanCreate: boolean;
  /** The host refuses a create there: GitHub with 403, GitLab with 400 and
   * its namespace "is not valid", as Projects::CreateService answers. */
  forbidCreate: boolean;
  /** GitHub answers a create there with this status and makes nothing,
   * e.g. 422. */
  createStatus: number | null;
  /** GitHub's `permissions.can_create_repository` on the membership; null
   * when the reply leaves it out. */
  canCreateRepository: boolean | null;
  /** GitLab's `project_creation_level` in the groups list. */
  projectCreationLevel: 'noone' | 'owner' | 'maintainer' | 'developer';
  /** In the host's list: false for one hidden from the token (an
   * organisation that restricts apps or requires single sign-on). */
  listed: boolean;
}

export function fakeOrg(name: string, id: number, change: Partial<FakeOrg> = {}): FakeOrg {
  return { name, id, state: 'active', role: 'member', membersCanCreatePrivate: null, membersCanCreate: true, forbidCreate: false, createStatus: null, canCreateRepository: null, projectCreationLevel: 'developer', listed: true, ...change };
}

export interface FakeState {
  readonly remotes: string;
  readonly hosts: Record<string, FakeSite>;
  readonly repos: Record<string, { private: boolean; description: string | null }>;
  readonly calls: string[][];
}

export interface FakeCodeHost {
  readonly bin: string;
  /** The environment git and the CLIs run in. */
  readonly env: NodeJS.ProcessEnv;
  readonly gh: GhCommandRunner;
  readonly glab: GhCommandRunner;
  readonly git: GitRunner;
  /** The host as it is now; change it with `update`. */
  state(): FakeState;
  update(change: (state: FakeState) => void): void;
  /** The bare repository behind a created one. */
  remote(host: string, owner: string, name: string): string;
}

const NODE = process.execPath;
const PROGRAM = join(import.meta.dirname, 'fake-code-host.mjs');

export function defaultSite(cli: 'gh' | 'glab', login: string): FakeSite {
  return { cli, login, scopes: cli === 'gh' ? 'repo, workflow, read:org' : 'api, write_repository', signedIn: true, down: false, forbidCreate: false, createPublic: false, createStatus: null, protocol: 'https', ci: 'on', orgs: [], orgsStatus: null, orgsSso: false };
}

export function fakeCodeHost(root: string, hosts: Record<string, FakeSite> = { 'github.com': defaultSite('gh', 'mona') }): FakeCodeHost {
  const bin = join(root, 'fake-bin');
  const remotes = join(root, 'fake-remotes');
  const home = join(root, 'fake-home');
  for (const dir of [bin, remotes, home, join(home, 'gh'), join(home, 'glab')]) mkdirSync(dir, { recursive: true });
  const statePath = join(root, 'fake-host.json');
  writeFileSync(statePath, JSON.stringify({ remotes, hosts, repos: {}, calls: [] } satisfies FakeState));
  for (const cli of ['gh', 'glab']) {
    const wrapper = join(bin, cli);
    writeFileSync(wrapper, `#!/bin/sh\nFAKE_HOST_STATE='${statePath}' exec '${NODE}' '${PROGRAM}' ${cli} "$@"\n`);
    chmodSync(wrapper, 0o755);
  }
  const globalConfig = join(home, 'gitconfig');
  writeFileSync(globalConfig, '');
  // Each host's https and ssh addresses lead to its folder on disk.
  const rewrites = Object.keys(hosts).flatMap((host) => [
    [`url.${join(remotes, host)}/.insteadOf`, `https://${host}/`],
    [`url.${join(remotes, host)}/.insteadOf`, `git@${host}:`],
  ]);
  const env: NodeJS.ProcessEnv = {
    PATH: [bin, '/usr/bin', '/bin'].join(delimiter),
    HOME: home,
    GH_CONFIG_DIR: join(home, 'gh'),
    GLAB_CONFIG_DIR: join(home, 'glab'),
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    // Only the local transport: a URL the rewriting missed fails, never leaves.
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: String(rewrites.length),
    ...Object.fromEntries(rewrites.flatMap(([key, value], at) => [[`GIT_CONFIG_KEY_${at}`, key], [`GIT_CONFIG_VALUE_${at}`, value]])),
  };
  const read = (): FakeState => JSON.parse(readFileSync(statePath, 'utf8')) as FakeState;
  return {
    bin,
    env,
    gh: defaultGhRunner(join(bin, 'gh')),
    glab: defaultGhRunner(join(bin, 'glab')),
    git: defaultGitRunner(env),
    state: read,
    update: (change) => {
      const state = read();
      change(state);
      writeFileSync(statePath, JSON.stringify(state));
    },
    remote: (host, owner, name) => join(remotes, host, owner, `${name}.git`),
  };
}

/** The guard: on this host's PATH, `gh` and `glab` are the stand-ins first,
 * no entry before them can shadow them, and git may use the local transport
 * only. Real CLIs in later system dirs are allowed: they never win. */
export function assertNoRealHost(host: FakeCodeHost): void {
  const entries = (host.env['PATH'] ?? '').split(delimiter);
  const binIndex = entries.indexOf(host.bin);
  if (binIndex === -1) throw new Error(`the stand-ins folder ${host.bin} is not on the test PATH`);
  for (const cli of ['gh', 'glab']) {
    const found = execFileSync('/bin/sh', ['-c', `command -v ${cli}`], { env: host.env, encoding: 'utf8' }).trim();
    if (found !== join(host.bin, cli)) {
      throw new Error(`the ${cli} stand-in must win on the test PATH: a real ${cli} or another file is first (${found || 'nothing'})`);
    }
    for (const dir of entries.slice(0, binIndex)) {
      if (dir === '') continue;
      let present = true;
      try { accessSync(join(dir, cli), constants.X_OK); } catch { present = false; }
      if (present) throw new Error(`a real ${cli} is on the test PATH before the stand-ins, in ${dir}`);
    }
  }
  if (host.env['GIT_ALLOW_PROTOCOL'] !== 'file') throw new Error('git may leave the machine in this test environment');
}
