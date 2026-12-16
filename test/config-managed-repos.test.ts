/**
 * GC adds a repository it created for a plan to managed_repos (#693 phase
 * 3): one name, every other byte kept, the previous file beside it, one
 * rename. Fixture files in temporary directories, fake tokens.
 */
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  addManagedRepo,
  managedRepoAddProblem,
  ManagedRepoWriteError,
  planManagedRepoAdd,
} from '../src/config-managed-repos.js';

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

const NOW = (): Date => new Date('2026-12-16T12:34:56.789Z');
const BACKUP = 'config.toml.before-repo-pantry-pal-20261216T123456789Z';
const HOME = '/srv/fixture/home';

function file(lines: readonly string[]): string {
  return [
    '# Gru Command configuration.',
    'workspace_root = "/srv/fixture/code"',
    ...lines,
    '',
    '[auth]',
    'token = "fake-pairing-token"',
    '',
  ].join('\n');
}

function instance(text: string, mode = 0o600): { readonly dir: string; readonly path: string; readonly env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), 'gru-config-repos-'));
  cleanupDirs.push(dir);
  const path = join(dir, 'config.toml');
  writeFileSync(path, text, 'utf-8');
  chmodSync(path, mode);
  return { dir, path, env: { GRU_COMMAND_HOME: dir } };
}

function added(lines: readonly string[]): string {
  const at = instance(file(lines));
  const outcome = addManagedRepo(at.path, 'pantry-pal', { env: at.env, home: HOME, now: NOW });
  expect(outcome).toEqual({ status: 'added', backup: BACKUP });
  expect(readFileSync(join(at.dir, BACKUP), 'utf-8')).toBe(file(lines));
  return readFileSync(at.path, 'utf-8');
}

describe('adding a created repository to managed_repos', () => {
  it('adds the name in the list\'s own layout, one line or many, and changes nothing else', () => {
    expect(added(['managed_repos = ["alpha", "beta"]'])).toBe(file(['managed_repos = ["alpha", "beta", "pantry-pal"]']));
    expect(added(['managed_repos = []'])).toBe(file(['managed_repos = ["pantry-pal"]']));
    expect(added(['managed_repos = [ ] # none yet'])).toBe(file(['managed_repos = [ "pantry-pal"] # none yet']));
    expect(added(['managed_repos = ["alpha",]'])).toBe(file(['managed_repos = ["alpha", "pantry-pal"]']));
    // Many lines, a comment inside, a trailing comma: a line of its own, as
    // indented as the one above it, with a comma like it.
    expect(added(['managed_repos = [', '    "alpha", # the first', '    "beta",', ']'])).toBe(
      file(['managed_repos = [', '    "alpha", # the first', '    "beta",', '    "pantry-pal",', ']']));
    // No trailing comma: the element before gets one, the new line has none.
    expect(added(['managed_repos = [', '  "alpha" # the only one', ']'])).toBe(
      file(['managed_repos = [', '  "alpha", # the only one', '  "pantry-pal"', ']']));
    expect(added(['managed_repos = [', '  "alpha",', '  "beta"]'])).toBe(file(['managed_repos = [', '  "alpha",', '  "beta", "pantry-pal"]']));
    expect(added(['managed_repos = [', ']'])).toBe(file(['managed_repos = [', '  "pantry-pal"', ']']));
    // No line at all: one after the top-level keys.
    expect(added([])).toBe([
      '# Gru Command configuration.', 'workspace_root = "/srv/fixture/code"', 'managed_repos = ["pantry-pal"]', '', '[auth]', 'token = "fake-pairing-token"', '',
    ].join('\n'));
    const crlf = file(['managed_repos = [', '  "alpha",', ']']).replace(/\n/gu, '\r\n');
    const at = instance(crlf);
    addManagedRepo(at.path, 'pantry-pal', { env: at.env, home: HOME, now: NOW });
    expect(readFileSync(at.path, 'utf-8')).toBe(crlf.replace('  "alpha",\r\n', '  "alpha",\r\n  "pantry-pal",\r\n'));
  });

  it('a name already listed writes nothing, so a second run after a crash is safe; the file keeps its mode', () => {
    const at = instance(file(['managed_repos = ["alpha"]']), 0o640);
    expect(addManagedRepo(at.path, 'pantry-pal', { env: at.env, home: HOME, now: NOW })).toEqual({ status: 'added', backup: BACKUP });
    expect(statSync(at.path).mode & 0o777).toBe(0o640);
    expect(statSync(join(at.dir, BACKUP)).mode & 0o777).toBe(0o640);
    const after = readFileSync(at.path, 'utf-8');
    expect(addManagedRepo(at.path, 'pantry-pal', { env: at.env, home: HOME, now: () => new Date('2026-12-16T13:00:00.000Z') })).toEqual({ status: 'listed' });
    expect(readFileSync(at.path, 'utf-8')).toBe(after);
    expect(readdirSync(at.dir).sort()).toEqual([BACKUP, 'config.toml'].sort());
    expect(managedRepoAddProblem(at.path, 'pantry-pal', { env: at.env, home: HOME })).toBeNull();
  });

  it('refuses, writing nothing, what it cannot add safely, and says why before the press', () => {
    const notList = instance(file(['managed_repos = "alpha"']));
    expect(managedRepoAddProblem(notList.path, 'pantry-pal', { env: notList.env, home: HOME })).toMatchObject({ code: 'read' });
    expect(() => addManagedRepo(notList.path, 'pantry-pal', { env: notList.env, home: HOME })).toThrow(ManagedRepoWriteError);
    expect(readdirSync(notList.dir)).toEqual(['config.toml']);
    // A list the service would refuse after the edit (a name twice) fails the proof.
    expect(() => planManagedRepoAdd(file(['managed_repos = ["pantry-pal"]']).replace('"pantry-pal"', '"alpha", "alpha"'), 'pantry-pal', { env: notList.env, home: HOME }))
      .toThrow(/does not load/u);
    const missing = join(notList.dir, 'nowhere', 'config.toml');
    expect(managedRepoAddProblem(missing, 'pantry-pal')?.message).toBe('there is no config.toml to add it to');

    const guarded = instance(file(['managed_repos = ["alpha"]']));
    expect(() => addManagedRepo(guarded.path, 'pantry-pal', { env: guarded.env, home: HOME, guard: () => { throw new Error('this checkout may not write the live instance'); } }))
      .toThrow(/may not rewrite the config: this checkout may not write the live instance/u);
    expect(readdirSync(guarded.dir)).toEqual(['config.toml']);

    // Changed by someone else while it was being prepared: the old bytes stay, nothing is left.
    const raced = instance(file(['managed_repos = ["alpha"]']));
    let calls = 0;
    expect(() => addManagedRepo(raced.path, 'pantry-pal', {
      env: raced.env, home: HOME, now: NOW,
      ops: { writeNewFile: (path, data, mode) => {
        calls += 1;
        writeFileSync(path, data, { mode });
        if (calls === 2) writeFileSync(raced.path, `${file(['managed_repos = ["alpha"]'])}# edited\n`);
      } },
    })).toThrow(/config.toml changed while the change was being prepared/u);
    expect(readFileSync(raced.path, 'utf-8')).toContain('# edited');
    expect(readdirSync(raced.dir)).toEqual(['config.toml']);
  });

  it('removes a temporary copy a killed write left (it holds the pairing token), and only that', () => {
    const at = instance(file(['managed_repos = ["alpha"]']));
    writeFileSync(join(at.dir, '.config.toml.repo-4242.tmp'), 'token = "fake-pairing-token"\n');
    writeFileSync(join(at.dir, '.config.toml.repo-notes.tmp'), 'kept\n');
    addManagedRepo(at.path, 'pantry-pal', { env: at.env, home: HOME, now: NOW });
    expect(existsSync(join(at.dir, '.config.toml.repo-4242.tmp'))).toBe(false);
    expect(readdirSync(at.dir).sort()).toEqual(['.config.toml.repo-notes.tmp', BACKUP, 'config.toml'].sort());
  });
});
