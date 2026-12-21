#!/usr/bin/env node
// A stand-in for `gh` and `glab` (#693 phase 3): a code host kept in a JSON
// file, its repositories bare git repositories on disk. Tests never reach a
// real host: see test/helpers/fake-code-host.ts.
//
//   fake-code-host.mjs <gh|glab> api --hostname H --include [--method M] [-f k=v | -F k=v]… PATH
//   fake-code-host.mjs <gh|glab> config get git_protocol (-h|--host) H
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { URLSearchParams } from 'node:url';

const statePath = process.env.FAKE_HOST_STATE;
if (statePath === undefined) {
  process.stderr.write('fake-code-host: FAKE_HOST_STATE is not set\n');
  process.exit(2);
}
const state = JSON.parse(readFileSync(statePath, 'utf8'));
const [cli, ...args] = process.argv.slice(2);
state.calls.push([cli, ...args]);
const save = () => writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);

function reply(status, body, headers = {}) {
  const reason = { 200: 'OK', 201: 'Created', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 422: 'Unprocessable Entity' }[status] ?? 'Status';
  const lines = [`HTTP/2.0 ${status} ${reason}`, 'Content-Type: application/json; charset=utf-8', ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`)];
  process.stdout.write(`${lines.join('\r\n')}\r\n\r\n${JSON.stringify(body)}`);
  save();
  if (status >= 400) process.stderr.write(`${cli}: ${typeof body.message === 'string' ? body.message : reason} (HTTP ${status})\n`);
  process.exit(status < 400 ? 0 : 1);
}

function fail(code, text) {
  save();
  process.stderr.write(`${text}\n`);
  process.exit(code);
}

if (args[0] === 'config' && args[1] === 'get' && args[2] === 'git_protocol') {
  const host = args[4];
  save();
  process.stdout.write(`${state.hosts[host]?.protocol ?? ''}\n`);
  process.exit(0);
}
if (args[0] !== 'api') fail(2, `fake-code-host: ${cli} ${args.join(' ')} is not something GC runs`);

let host = null;
let method = 'GET';
let path = null;
const fields = {};
for (let at = 1; at < args.length; at += 1) {
  const arg = args[at];
  if (arg === '--hostname') host = args[++at];
  else if (arg === '--include') continue;
  else if (arg === '--method') method = args[++at];
  else if (arg === '-f' || arg === '-F') {
    const [key, ...value] = args[++at].split('=');
    const text = value.join('=');
    fields[key] = arg === '-F' && (text === 'true' || text === 'false') ? text === 'true' : text;
  } else if (path === null) path = arg;
  else fail(2, `fake-code-host: unexpected argument ${arg}`);
}
// A query rides on the path, as gh and glab take it.
const [route, search] = (path ?? '').split('?');
const query = new URLSearchParams(search ?? '');
const site = state.hosts[host];
if (site === undefined || site.cli !== cli) fail(1, `error connecting to ${host}`);
if (site.down) fail(1, `error connecting to api.${host}: dial tcp: lookup api.${host}: no such host`);
if (!site.signedIn) {
  fail(4, cli === 'gh' ? 'To get started with GitHub CLI, please run:  gh auth login' : `could not find token for ${host}; run glab auth login`);
}

const remoteDir = (owner, name) => join(state.remotes, host, owner, `${name}.git`);
const describe = (key) => {
  const repo = state.repos[key];
  // A GitLab group's path may hold subgroups: the name is the last part.
  const parts = key.split('/').slice(1);
  const name = parts.at(-1);
  const owner = parts.slice(0, -1).join('/');
  if (cli === 'gh') {
    return {
      name, full_name: `${owner}/${name}`, private: repo.private, description: repo.description,
      clone_url: `https://${host}/${owner}/${name}.git`, ssh_url: `git@${host}:${owner}/${name}.git`,
    };
  }
  return {
    path: name, path_with_namespace: `${owner}/${name}`, visibility: repo.private ? 'private' : 'public', description: repo.description,
    builds_access_level: site.ci === 'off' ? 'disabled' : 'enabled', shared_runners_enabled: site.ci !== 'no-runner',
    http_url_to_repo: `https://${host}/${owner}/${name}.git`, ssh_url_to_repo: `git@${host}:${owner}/${name}.git`,
  };
};

if (method === 'GET' && path === 'user') {
  reply(200, cli === 'gh' ? { login: site.login } : { username: site.login }, cli === 'gh' && site.scopes !== null ? { 'X-Oauth-Scopes': site.scopes } : {});
}
if (method === 'GET' && path === 'personal_access_tokens/self') {
  if (site.scopes === null) reply(401, { message: '401 Unauthorized' });
  reply(200, { scopes: site.scopes.split(',').map((scope) => scope.trim()) });
}
// Whether CI can run in a repository: GitHub's Actions switch, GitLab's
// runners (its CI/CD switch is in the project itself).
const actions = /^repos\/([^/]+)\/([^/]+)\/actions\/permissions$/u.exec(path ?? '');
const runners = /^projects\/([^/]+)\/runners$/u.exec(path ?? '');
if (method === 'GET' && (actions !== null || runners !== null)) {
  const full = actions !== null ? `${actions[1]}/${actions[2]}` : decodeURIComponent(runners[1]);
  if (state.repos[`${host}/${full}`] === undefined) reply(404, { message: 'Not Found' });
  if (site.ci === 'unreadable') reply(403, { message: 'Must have admin rights to Repository.' });
  if (actions !== null) reply(200, { enabled: site.ci !== 'off', allowed_actions: site.ci === 'local-only' ? 'local_only' : 'all' });
  reply(200, []);
}
// The account's organisations (GitLab: groups), each one's membership and
// settings (#805).
const orgs = site.orgs ?? [];
const orgNamed = (name) => orgs.find((org) => org.name === name);
if (method === 'GET' && cli === 'gh' && route === 'user/orgs') {
  if (query.get('per_page') !== '100') fail(2, `fake-code-host: user/orgs asked without per_page=100 (${search})`);
  if (site.orgsStatus !== null && site.orgsStatus !== undefined) reply(site.orgsStatus, { message: site.orgsStatus === 403 ? 'You need at least read:org scope or user scope to list your organizations.' : 'Server Error' });
  reply(200, orgs.filter((org) => org.listed).map((org) => ({ login: org.name, id: org.id, description: null })), site.orgsSso === true ? { 'X-GitHub-SSO': `partial-results; organizations=${orgs.filter((org) => !org.listed).map((org) => org.id).join(',')}` } : {});
}
if (method === 'GET' && cli === 'glab' && route === 'groups') {
  if (query.get('min_access_level') !== '30' || query.get('per_page') !== '100') fail(2, `fake-code-host: groups asked as ${search}`);
  if (site.orgsStatus !== null && site.orgsStatus !== undefined) reply(site.orgsStatus, { message: 'Server Error' });
  reply(200, orgs.filter((org) => org.listed).map((org) => ({ id: org.id, name: org.name.split('/').at(-1), path: org.name.split('/').at(-1), full_path: org.name, project_creation_level: org.projectCreationLevel ?? 'developer' })));
}
const membership = /^user\/memberships\/orgs\/([^/]+)$/u.exec(route);
if (method === 'GET' && cli === 'gh' && membership !== null) {
  const org = orgNamed(membership[1]);
  if (org === undefined) reply(404, { message: 'Not Found' });
  reply(200, {
    state: org.state, role: org.role, organization: { login: org.name, id: org.id },
    ...(org.canCreateRepository === null || org.canCreateRepository === undefined ? {} : { permissions: { can_create_repository: org.canCreateRepository } }),
  });
}
const organisation = /^orgs\/([^/]+)$/u.exec(route);
if (method === 'GET' && cli === 'gh' && organisation !== null) {
  const org = orgNamed(organisation[1]);
  if (org === undefined) reply(404, { message: 'Not Found' });
  reply(200, {
    login: org.name, id: org.id, members_can_create_repositories: org.membersCanCreate,
    ...(org.membersCanCreatePrivate === null ? {} : { members_can_create_private_repositories: org.membersCanCreatePrivate }),
  });
}
const group = /^groups\/([^/]+)$/u.exec(route);
if (method === 'GET' && cli === 'glab' && group !== null) {
  const org = orgNamed(decodeURIComponent(group[1]));
  if (org === undefined) reply(404, { message: '404 Group Not Found' });
  reply(200, { id: org.id, full_path: org.name });
}

const github = /^repos\/([^/]+)\/([^/]+)$/u.exec(path ?? '');
const gitlab = /^projects\/([^/]+)$/u.exec(path ?? '');
if (method === 'GET' && (github !== null || gitlab !== null)) {
  const full = github !== null ? `${github[1]}/${github[2]}` : decodeURIComponent(gitlab[1]);
  const key = `${host}/${full}`;
  if (state.repos[key] === undefined) reply(404, { message: 'Not Found' });
  reply(200, describe(key));
}
const inOrg = /^orgs\/([^/]+)\/repos$/u.exec(path ?? '');
if (method === 'POST' && (path === 'user/repos' || path === 'projects' || (cli === 'gh' && inOrg !== null))) {
  if (site.forbidCreate) reply(403, { message: 'Resource not accessible by personal access token' });
  if (site.createStatus !== null) reply(site.createStatus, { message: 'Server Error' });
  // Where it goes: the account, a GitHub organisation, or a GitLab group by id.
  let owner = site.login;
  if (inOrg !== null || fields.namespace_id !== undefined) {
    const org = inOrg !== null ? orgNamed(inOrg[1]) : orgs.find((entry) => String(entry.id) === String(fields.namespace_id));
    if (org === undefined) reply(404, { message: 'Not Found' });
    // GitLab answers a namespace the sign-in may not create in with 400.
    if (org.forbidCreate || org.state !== 'active') {
      if (cli === 'gh') reply(403, { message: 'You need admin access to the organization before adding a repository to it.' });
      reply(400, { message: { namespace: ['is not valid'] } });
    }
    if (org.createStatus !== null && org.createStatus !== undefined) reply(org.createStatus, { message: 'Repository creation failed.', errors: [{ resource: 'Repository', code: 'custom', message: 'visibility is not allowed' }] });
    owner = org.name;
  }
  const name = fields.name;
  const key = `${host}/${owner}/${name}`;
  if (state.repos[key] !== undefined) reply(cli === 'gh' ? 422 : 400, { message: cli === 'gh' ? 'Repository creation failed. name already exists on this account' : 'has already been taken' });
  const asked = cli === 'gh' ? fields.private === true : fields.visibility === 'private';
  state.repos[key] = { private: asked && !site.createPublic, description: fields.description ?? null };
  const dir = remoteDir(owner, name);
  mkdirSync(dirname(dir), { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', dir]);
  reply(201, describe(key));
}
fail(2, `fake-code-host: ${method} ${path} is not something GC calls`);
