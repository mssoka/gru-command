/**
 * GC adds a repository it created for a plan to managed_repos (#693 phase
 * 3): one name, every other byte kept, the previous file beside it, one
 * rename. Fixture files in temporary directories, fake tokens.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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
    // The first element on the `[` line: the new line is indented under it.
    expect(added(['managed_repos = ["alpha",', ']'])).toBe(file(['managed_repos = ["alpha",', '  "pantry-pal",', ']']));
    // Escaped quotes and multi-line strings are read as TOML reads them.
    expect(added(['managed_repos = ["a\\"b", "beta"]'])).toBe(file(['managed_repos = ["a\\"b", "beta", "pantry-pal"]']));
    expect(added(['managed_repos = ["""', 'alpha"""]'])).toBe(file(['managed_repos = ["""', 'alpha""", "pantry-pal"]']));
    // No line at all: one after the top-level keys.
    expect(added([])).toBe([
      '# Gru Command configuration.', 'workspace_root = "/srv/fixture/code"', 'managed_repos = ["pantry-pal"]', '', '[auth]', 'token = "fake-pairing-token"', '',
    ].join('\n'));
    const crlf = file(['managed_repos = [', '  "alpha",', ']']).replace(/\n/gu, '\r\n');
    const at = instance(crlf);
    addManagedRepo(at.path, 'pantry-pal', { env: at.env, home: HOME, now: NOW });
    expect(readFileSync(at.path, 'utf-8')).toBe(crlf.replace('  "alpha",\r\n', '  "alpha",\r\n  "pantry-pal",\r\n'));
    // A list in LF lines gets an LF line, whatever ends a line elsewhere.
    const mixed = file(['managed_repos = [', '  "alpha",', ']']).replace('configuration.\n', 'configuration.\r\n');
    const mixedAt = instance(mixed);
    addManagedRepo(mixedAt.path, 'pantry-pal', { env: mixedAt.env, home: HOME, now: NOW });
    expect(readFileSync(mixedAt.path, 'utf-8')).toBe(mixed.replace('  "alpha",\n', '  "alpha",\n  "pantry-pal",\n'));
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

    // A write that fails with a temporary path in its error: plain keeps the path out.
    const unsaved = instance(file(['managed_repos = ["alpha"]']));
    const unwritable = (() => {
      try {
        addManagedRepo(unsaved.path, 'pantry-pal', { env: unsaved.env, home: HOME, now: NOW,
          ops: { writeNewFile: () => { throw Object.assign(new Error("EACCES: permission denied, open '/srv/fixture/instance/.config.toml.repo-1.tmp'"), { code: 'EACCES' }); } } });
      } catch (error) { return error as ManagedRepoWriteError; }
      return null;
    })();
    expect(unwritable?.plain).toBe("GC couldn't write it");
    expect(unwritable?.plain).not.toContain('/srv/fixture');
    expect(unwritable?.message).toContain('/srv/fixture');
    expect(readFileSync(unsaved.path, 'utf-8')).toBe(file(['managed_repos = ["alpha"]']));
    expect(readdirSync(unsaved.dir)).toEqual(['config.toml']);

    // Bytes that aren't UTF-8 can't be kept byte for byte: refused before the press too.
    const latin = instance('');
    writeFileSync(latin.path, Buffer.concat([Buffer.from(file(['managed_repos = ["alpha"]']), 'utf-8'), Buffer.from([0x23, 0x20, 0x63, 0x61, 0x66, 0xe9, 0x0a])]));
    const latinBytes = readFileSync(latin.path);
    expect(managedRepoAddProblem(latin.path, 'pantry-pal', { env: latin.env, home: HOME })).toMatchObject({ code: 'read', plain: 'it isn\'t valid UTF-8, so GC can\'t rewrite it byte for byte' });
    expect(() => addManagedRepo(latin.path, 'pantry-pal', { env: latin.env, home: HOME, now: NOW })).toThrow(/not valid UTF-8/u);
    expect(readFileSync(latin.path).equals(latinBytes)).toBe(true);
  });

  it('refuses before the press a file or folder it may not write, in words with no path; a read-only file is the owner\'s and is never rewritten', () => {
    const plain = (path: string, env: NodeJS.ProcessEnv): string | undefined => managedRepoAddProblem(path, 'pantry-pal', { env, home: HOME })?.plain;
    const readOnly = instance(file(['managed_repos = ["alpha"]']), 0o400);
    expect(plain(readOnly.path, readOnly.env)).toBe('the file is read-only');
    expect(() => addManagedRepo(readOnly.path, 'pantry-pal', { env: readOnly.env, home: HOME, now: NOW })).toThrow(ManagedRepoWriteError);
    expect(readFileSync(readOnly.path, 'utf-8')).toBe(file(['managed_repos = ["alpha"]']));
    expect(readdirSync(readOnly.dir)).toEqual(['config.toml']);
    // Listed already, it needs no write: nothing to refuse.
    const listed = instance(file(['managed_repos = ["pantry-pal"]']), 0o400);
    expect(plain(listed.path, listed.env)).toBeUndefined();
    expect(addManagedRepo(listed.path, 'pantry-pal', { env: listed.env, home: HOME })).toEqual({ status: 'listed' });

    const lockedFolder = instance(file(['managed_repos = ["alpha"]']));
    chmodSync(lockedFolder.dir, 0o500);
    try {
      expect(plain(lockedFolder.path, lockedFolder.env)).toBe('GC may not write the folder it is in');
      const thrown = (() => { try { addManagedRepo(lockedFolder.path, 'pantry-pal', { env: lockedFolder.env, home: HOME, now: NOW }); } catch (error) { return error as ManagedRepoWriteError; } return null; })();
      expect(thrown?.plain).toBe('GC may not write the folder it is in');
    } finally {
      chmodSync(lockedFolder.dir, 0o700);
    }
    expect(readdirSync(lockedFolder.dir)).toEqual(['config.toml']);

    // A link into a folder GC may not write: the folder the file is in counts.
    const shared = instance(file(['managed_repos = ["alpha"]']));
    const linked = mkdtempSync(join(tmpdir(), 'gru-config-link-'));
    cleanupDirs.push(linked);
    symlinkSync(shared.path, join(linked, 'config.toml'));
    chmodSync(shared.dir, 0o500);
    try {
      expect(plain(join(linked, 'config.toml'), { GRU_COMMAND_HOME: linked })).toBe('GC may not write the folder it is in');
    } finally {
      chmodSync(shared.dir, 0o700);
    }
    // The link's own folder counts too: the previous file is kept beside the link.
    chmodSync(linked, 0o500);
    try {
      expect(plain(join(linked, 'config.toml'), { GRU_COMMAND_HOME: linked })).toBe('GC may not write the folder it is in');
    } finally {
      chmodSync(linked, 0o700);
    }
  });

  it('a linked config.toml keeps its link: the file it leads to gets the name, the previous file stays beside the link', () => {
    const shared = instance(file(['managed_repos = ["alpha"]']));
    const home = mkdtempSync(join(tmpdir(), 'gru-config-link-'));
    cleanupDirs.push(home);
    mkdirSync(join(home, 'instance'));
    const link = join(home, 'instance', 'config.toml');
    symlinkSync(shared.path, link);
    const env = { GRU_COMMAND_HOME: join(home, 'instance') };
    expect(addManagedRepo(link, 'pantry-pal', { env, home: HOME, now: NOW })).toEqual({ status: 'added', backup: BACKUP });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(shared.path, 'utf-8')).toBe(file(['managed_repos = ["alpha", "pantry-pal"]']));
    expect(readdirSync(join(home, 'instance')).sort()).toEqual([BACKUP, 'config.toml'].sort());
    expect(readdirSync(shared.dir)).toEqual(['config.toml']);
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
