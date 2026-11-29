/**
 * New shipped defaults for an existing config (owner ruling 2026-11-29):
 * the one-time, backed-up step the service runs before it loads the config.
 * Every case injects its own registry and works on fixture files in
 * temporary directories, with fake tokens.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { afterAll, describe, expect, it } from 'vitest';
import {
  announceConfigDefaults,
  CONFIG_DEFAULTS_EVENT,
  CONFIG_DEFAULTS_NOTICE_KIND,
  ConfigDefaultsError,
  configDefaultsNotice,
  DEFAULT_UPGRADES,
  editTomlValues,
  latestDefaultsVersion,
  logConfigDefaultsOutcome,
  planDefaultUpgrades,
  runConfigDefaultsStep,
  type DefaultsStepOptions,
  type DefaultsStepOutcome,
  type DefaultUpgrade,
} from '../src/config-defaults.js';
import { renderReferenceConfig, type CompleteConfigValues } from '../src/config-reference.js';
import { loadConfig } from '../src/config.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { assertOwnerFacingText, OWNER_BANNED_TERMS } from '../src/notifications/owner-language.js';

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gru-config-defaults-'));
  cleanupDirs.push(dir);
  return dir;
}

const NOW = (): Date => new Date('2026-11-29T12:34:56.789Z');
const BACKUP = 'config.toml.before-defaults-1-20261129T123456789Z';
const FAKE_TOKEN = 'fake-pairing-token';

const AUTOPILOT: DefaultUpgrade = {
  version: 1,
  description: 'Silas’s routine follow-through now runs in code by default',
  when: [
    { key: 'silas.autopilot.enabled', oldDefault: false },
    { key: 'silas.autopilot.default_mode', oldDefault: 'dry-run' },
    { key: 'silas.autopilot.rules', oldDefault: {} },
  ],
  set: [
    { key: 'silas.autopilot.enabled', newValue: true },
    { key: 'silas.autopilot.default_mode', newValue: 'enforce' },
  ],
};

/** The old generated block, with the same key names in the tables around it. */
const OLD_FILE = [
  '# Gru Command configuration.',
  '# Shared project directory.',
  'workspace_root = "/srv/fixture/code"',
  'managed_repos = [',
  '  "project-a", # a comment inside an array',
  ']',
  '',
  '[auth]',
  '# Pairing token. Keep this file private.',
  `token = "${FAKE_TOKEN}"`,
  '',
  '[silas]',
  'enabled = false',
  'sweep_interval_ms = 300000',
  '',
  '[silas.autopilot]',
  '# Issue #243: the unambiguous rule families executed in code, BEFORE any',
  '# LLM wake. `enabled` is the global kill switch (default off).',
  'enabled = false',
  'default_mode = "dry-run"',
  '',
  '[silas.autopilot.rules]',
  '# Per-family mode: "off", "dry-run" or "enforce".',
  '',
  '[provider_recovery]',
  'enabled = false',
  '',
].join('\n');

const STAMP_LINE = 'defaults_version = 1 # checked for new default settings up to this version; leave this line as it is';

/** OLD_FILE with exactly the two set values and the stamp line changed. */
const NEW_FILE = OLD_FILE
  .replace('  "project-a", # a comment inside an array\n]\n', `  "project-a", # a comment inside an array\n]\n${STAMP_LINE}\n`)
  .replace('(default off).\nenabled = false\ndefault_mode = "dry-run"\n', '(default off).\nenabled = true\ndefault_mode = "enforce"\n');

interface Instance {
  readonly dir: string;
  readonly file: string;
  readonly env: NodeJS.ProcessEnv;
}

function instance(text: string, mode = 0o600): Instance {
  const dir = tempDir();
  const file = join(dir, 'config.toml');
  writeFileSync(file, text, 'utf-8');
  chmodSync(file, mode);
  return { dir, file, env: { GRU_COMMAND_HOME: dir } };
}

function step(at: Instance, options: DefaultsStepOptions = {}): DefaultsStepOutcome {
  return runConfigDefaultsStep({ upgrades: [AUTOPILOT], env: at.env, home: '/home/tester', now: NOW, ...options });
}

function applied(outcome: DefaultsStepOutcome): Extract<DefaultsStepOutcome, { status: 'applied' }>['report'] {
  expect(outcome).toMatchObject({ status: 'applied' });
  return (outcome as Extract<DefaultsStepOutcome, { status: 'applied' }>).report;
}

/** The file is as it was, with no backup and no temporary file beside it. */
function expectUntouched(at: Instance, text: string): void {
  expect(readFileSync(at.file, 'utf-8')).toBe(text);
  expect(readdirSync(at.dir)).toEqual(['config.toml']);
}

function ledgerRig() {
  const db = new LedgerDb(tempDir());
  const bus = new EventBus();
  const ledger = new LedgerApi(db.handle, { bus });
  const rang: string[] = [];
  const notifications = new NotificationCenter({
    ledger,
    bus,
    onNeedsOwner: (row) => rang.push(row.id),
    onActionRequired: (row) => rang.push(row.id),
  });
  const lines: string[] = [];
  const log = (level: string, msg: string, fields?: Record<string, unknown>): void => {
    lines.push(JSON.stringify({ level, msg, ...fields }));
  };
  const events = () =>
    db.handle.prepare('SELECT payload FROM events WHERE kind = ? ORDER BY seq').all(CONFIG_DEFAULTS_EVENT)
      .map((row) => JSON.parse(String((row as { payload: unknown }).payload)) as Record<string, unknown>);
  const notices = () => ledger.listNotifications({ limit: 50 }).filter((row) => row.kind === CONFIG_DEFAULTS_NOTICE_KIND);
  return { ledger, notifications, rang, lines, log, events, notices, tell: (outcome: DefaultsStepOutcome) => {
    logConfigDefaultsOutcome(outcome, log);
    announceConfigDefaults(outcome, { ledger, notifications, log });
  } };
}

describe('new defaults for an existing config: what is rewritten', () => {
  it('rewrites a group that still holds its old defaults, changing only the set values and the stamp, and the result loads', () => {
    const at = instance(OLD_FILE);
    const report = applied(step(at));
    expect(readFileSync(at.file, 'utf-8')).toBe(NEW_FILE);
    expect(report).toMatchObject({ fromVersion: 0, version: 1, skipped: [], backup: BACKUP });
    expect(report.changes.map(({ key, oldValue, newValue }) => [key, oldValue, newValue])).toEqual([
      ['silas.autopilot.enabled', false, true],
      ['silas.autopilot.default_mode', 'dry-run', 'enforce'],
    ]);
    const config = loadConfig(at.env, '/home/tester');
    expect(config.silas.autopilot).toEqual({ enabled: true, defaultMode: 'enforce', rules: {} });
    expect(config.silas.enabled).toBe(false);
    expect(config.providerRecovery.enabled).toBe(false);
    expect(config.defaultsVersion).toBe(1);
  });

  it('skips a whole group when the owner changed one of its keys, names it, and still moves the stamp', () => {
    const cases = [
      { text: OLD_FILE.replace('default_mode = "dry-run"', 'default_mode = "off"'), changed: 'silas.autopilot.default_mode' },
      { text: OLD_FILE.replace('[silas.autopilot.rules]\n', '[silas.autopilot.rules]\nsweep-ack = "enforce"\n'), changed: 'silas.autopilot.rules' },
    ];
    for (const { text, changed } of cases) {
      const at = instance(text);
      const report = applied(step(at));
      expect(report.changes).toEqual([]);
      expect(report.skipped).toEqual([{ version: 1, description: AUTOPILOT.description, reason: `left as it is because you had changed ${changed}` }]);
      expect(readFileSync(at.file, 'utf-8')).toBe(text.replace('# a comment inside an array\n]\n', `# a comment inside an array\n]\n${STAMP_LINE}\n`));
    }
  });

  it('does not write a key the file does not have: the code default already applies', () => {
    const noMode = OLD_FILE.replace('default_mode = "dry-run"\n', '');
    const at = instance(noMode);
    expect(applied(step(at)).changes.map((change) => change.key)).toEqual(['silas.autopilot.enabled']);
    expect(readFileSync(at.file, 'utf-8')).not.toContain('default_mode =');
    expect(readFileSync(at.file, 'utf-8')).toContain('(default off).\nenabled = true\n');

    const bare = instance('[server]\nport = 0\n');
    expect(applied(step(bare)).changes).toEqual([]);
    expect(readFileSync(bare.file, 'utf-8')).toBe(`${STAMP_LINE}\n[server]\nport = 0\n`);
  });

  it('changes nothing on a second run, and never undoes an owner who opts out afterwards', () => {
    const at = instance(OLD_FILE);
    applied(step(at));
    const upgraded = readFileSync(at.file, 'utf-8');
    expect(step(at)).toEqual({ status: 'nothing-to-do' });
    expect(readFileSync(at.file, 'utf-8')).toBe(upgraded);

    const optedOut = upgraded.replace('(default off).\nenabled = true\ndefault_mode = "enforce"', '(default off).\nenabled = false\ndefault_mode = "dry-run"');
    writeFileSync(at.file, optedOut, 'utf-8');
    expect(step(at)).toEqual({ status: 'nothing-to-do' });
    expect(readFileSync(at.file, 'utf-8')).toBe(optedOut);
    expect(readdirSync(at.dir).sort()).toEqual(['config.toml', BACKUP]);
  });

  it('considers entries above the stamp in order, updates an existing stamp line, and leaves a newer stamp alone', () => {
    const second: DefaultUpgrade = {
      version: 2,
      description: 'A later default',
      when: [{ key: 'silas.autopilot.default_mode', oldDefault: 'enforce' }],
      set: [{ key: 'silas.sweep_interval_ms', newValue: 600_000 }],
    };
    const both = planDefaultUpgrades(OLD_FILE, { upgrades: [AUTOPILOT, second], env: instance(OLD_FILE).env, home: '/home/tester', now: NOW });
    expect(both).toMatchObject({ status: 'rewrite' });
    if (both.status !== 'rewrite') return;
    // Entry 2 sees the value entry 1 wrote.
    expect(both.text).toContain('sweep_interval_ms = 600000\n');
    expect(both.report.version).toBe(2);

    // A key two entries write in one start is told as one change, with the
    // line that restores what the owner had before.
    const again: DefaultUpgrade = {
      version: 2, description: 'The same mode again', when: [], set: [{ key: 'silas.autopilot.default_mode', newValue: 'off' }],
    };
    const twice = planDefaultUpgrades(OLD_FILE, { upgrades: [AUTOPILOT, again], env: instance(OLD_FILE).env, home: '/home/tester', now: NOW });
    expect(twice).toMatchObject({ status: 'rewrite' });
    if (twice.status !== 'rewrite') return;
    const told = configDefaultsNotice(twice.report).detail;
    expect(told).toContain('- silas.autopilot.default_mode: was "dry-run", now "off"');
    expect(told.match(/default_mode = /gu)).toEqual(['default_mode = ']);
    expect(told).toContain('default_mode = "dry-run"');

    const stamped = `defaults_version = 1 # mine\n${OLD_FILE}`;
    const at = instance(stamped);
    expect(applied(step(at, { upgrades: [AUTOPILOT, second] })).changes).toEqual([]);
    expect(readFileSync(at.file, 'utf-8')).toBe(stamped.replace('defaults_version = 1 # mine', 'defaults_version = 2 # mine'));

    const newer = instance(`defaults_version = 9\n${OLD_FILE}`);
    expect(step(newer)).toEqual({ status: 'nothing-to-do' });
    expectUntouched(newer, `defaults_version = 9\n${OLD_FILE}`);
  });

  it('keeps an inline comment on an edited line and never touches the same key in another table or inside a string', () => {
    const tricky = [
      'workspace_root = "/srv/fixture/code"',
      '[env]',
      'NOTES = """',
      '[silas.autopilot]',
      'enabled = false',
      '"""',
      '[provider_recovery]',
      'enabled = false # not the autopilot',
      '[ silas . "autopilot" ] # spaced and quoted header',
      '  enabled   =   false   # turned on later? "maybe" # twice',
      "  default_mode='dry-run'# tight",
      '',
    ].join('\r\n');
    const at = instance(tricky);
    applied(step(at));
    expect(readFileSync(at.file, 'utf-8')).toBe(tricky
      .replace('workspace_root = "/srv/fixture/code"\r\n', `workspace_root = "/srv/fixture/code"\r\n${STAMP_LINE}\r\n`)
      .replace('  enabled   =   false   # turned', '  enabled   =   true   # turned')
      .replace("default_mode='dry-run'# tight", 'default_mode="enforce"# tight'));
  });

  it('rewrites a dotted key under the parent table, and a file that ends without a newline', () => {
    const dotted = 'workspace_root = "/srv/fixture/code"\n[silas]\nautopilot.enabled = false\nautopilot.default_mode = "dry-run"';
    expect(editTomlValues(dotted, new Map([['silas.autopilot.enabled', 'true']]), 1)).toBe(
      dotted.replace('/code"\n', `/code"\n${STAMP_LINE}\n`).replace('autopilot.enabled = false', 'autopilot.enabled = true'),
    );
    const only = instance('workspace_root = "/srv/fixture/code"');
    applied(step(only));
    expect(readFileSync(only.file, 'utf-8')).toBe(`workspace_root = "/srv/fixture/code"\n${STAMP_LINE}\n`);
  });
});

describe('new defaults for an existing config: writing and proof', () => {
  it('has the backup, with the original bytes and permissions, on disk before the new file is written', () => {
    const at = instance(OLD_FILE, 0o640);
    const writes: string[] = [];
    applied(step(at, {
      ops: {
        writeNewFile: (path, data, mode) => {
          const backup = join(at.dir, BACKUP);
          if (path !== backup) {
            expect(readFileSync(backup, 'utf-8')).toBe(OLD_FILE);
            expect(statSync(backup).mode & 0o777).toBe(0o640);
            expect(readFileSync(at.file, 'utf-8')).toBe(OLD_FILE);
          }
          writes.push(path === backup ? 'backup' : 'new');
          writeFileSync(path, data, { mode, flag: 'wx' });
          chmodSync(path, mode);
        },
      },
    }));
    expect(writes).toEqual(['backup', 'new']);

    // The shipped writer keeps the permissions on both files too.
    const real = instance(OLD_FILE, 0o640);
    applied(step(real));
    expect(readdirSync(real.dir).sort()).toEqual(['config.toml', BACKUP]);
    expect(readFileSync(join(real.dir, BACKUP), 'utf-8')).toBe(OLD_FILE);
    expect(statSync(join(real.dir, BACKUP)).mode & 0o777).toBe(0o640);
    expect(statSync(real.file).mode & 0o777).toBe(0o640);
  });

  it('leaves the config untouched when a write fails, and reports it by name', () => {
    const failures: DefaultsStepOptions['ops'][] = [
      { rename: () => { throw new Error('injected: no space left'); } },
      {
        writeNewFile: (path, data) => {
          // Half a file, then the failure.
          writeFileSync(path, data.subarray(0, 10), { flag: 'wx' });
          throw new Error('injected: no space left');
        },
      },
    ];
    for (const ops of failures) {
      const at = instance(OLD_FILE);
      expect(step(at, { ops })).toMatchObject({
        status: 'failed', error: 'ConfigDefaultsError', code: 'write', detail: expect.stringContaining('injected: no space left'),
      });
      expectUntouched(at, OLD_FILE);
    }
  });

  it('refuses to overwrite a config that changed while the new one was being prepared', () => {
    const at = instance(OLD_FILE);
    const mine = `${OLD_FILE}# saved by the owner just now\n`;
    const outcome = step(at, {
      ops: {
        writeNewFile: (path, data, mode) => {
          writeFileSync(path, data, { mode, flag: 'wx' });
          writeFileSync(at.file, mine, 'utf-8');
        },
      },
    });
    expect(outcome).toMatchObject({ status: 'failed', code: 'write', detail: expect.stringContaining('changed while') });
    expectUntouched(at, mine);
  });

  it('leaves the file unchanged with a named error when the edited text fails the proof', () => {
    const cases: readonly { readonly name: string; readonly text: string; readonly code: string; readonly says: string; readonly options?: DefaultsStepOptions }[] = [
      {
        name: 'an edit that changes one line too many', text: OLD_FILE, code: 'proof', says: 'silas.sweep_interval_ms',
        options: { edit: (text, writes, stamp) => editTomlValues(text, writes, stamp).replace('300000', '1') },
      },
      {
        name: 'an edit that corrupts the text', text: OLD_FILE, code: 'proof', says: 'does not parse',
        options: { edit: (text, writes, stamp) => `${editTomlValues(text, writes, stamp)}[broken` },
      },
      {
        name: 'an edit that does nothing', text: OLD_FILE, code: 'proof', says: 'silas.autopilot.enabled',
        options: { edit: (text) => text },
      },
      {
        name: 'a new value the loader refuses', text: OLD_FILE, code: 'proof', says: 'does not load',
        options: { upgrades: [{ ...AUTOPILOT, set: [{ key: 'silas.autopilot.default_mode', newValue: 'always' }] }] },
      },
      {
        name: 'an inline table', code: 'edit', says: 'inline table',
        text: '[silas]\nautopilot = { enabled = false, default_mode = "dry-run" }\n',
      },
      {
        name: 'a value over several lines', code: 'edit', says: 'several lines',
        text: '[silas.autopilot]\nenabled = false\ndefault_mode = """\\\n  dry-run"""\n',
      },
    ];
    for (const { name, text, code, says, options } of cases) {
      const at = instance(text);
      const outcome = step(at, options);
      expect(outcome, name).toMatchObject({ status: 'failed', error: 'ConfigDefaultsError', code, detail: expect.stringContaining(says) });
      expectUntouched(at, text);
    }
  });

  it('writes nothing when the guard refuses this process, and keeps a symlinked config a link', () => {
    const refused = instance(OLD_FILE);
    const seen: number[] = [];
    expect(step(refused, {
      guard: (config) => { seen.push(config.server.port); throw new Error('a worktree checkout'); },
    })).toMatchObject({ status: 'failed', code: 'refused', detail: expect.stringContaining('a worktree checkout') });
    expect(seen).toEqual([7665]);
    expectUntouched(refused, OLD_FILE);

    const elsewhere = join(tempDir(), 'my-config.toml');
    writeFileSync(elsewhere, OLD_FILE, { mode: 0o600 });
    const dir = tempDir();
    symlinkSync(elsewhere, join(dir, 'config.toml'));
    applied(step({ dir, file: join(dir, 'config.toml'), env: { GRU_COMMAND_HOME: dir } }));
    expect(lstatSync(join(dir, 'config.toml')).isSymbolicLink()).toBe(true);
    expect(readFileSync(elsewhere, 'utf-8')).toBe(NEW_FILE);
    // The copy holds the pairing token: it stays in the instance folder.
    expect(readFileSync(join(dir, BACKUP), 'utf-8')).toBe(OLD_FILE);
    expect(readdirSync(join(elsewhere, '..'))).toEqual(['my-config.toml']);
  });

  it('never throws: a missing config is nothing to do, and a broken one fails by name without quoting it', () => {
    const dir = tempDir();
    expect(runConfigDefaultsStep({ upgrades: [AUTOPILOT], env: { GRU_COMMAND_HOME: dir } })).toEqual({ status: 'nothing-to-do' });
    expect(existsSync(join(dir, 'config.toml'))).toBe(false);

    const broken = instance(`[auth]\ntoken = "${FAKE_TOKEN}" trailing\n`);
    const outcome = step(broken);
    expect(outcome).toMatchObject({ status: 'failed', error: 'ConfigDefaultsError', code: 'read' });
    expect(JSON.stringify(outcome)).not.toContain(FAKE_TOKEN);
    expectUntouched(broken, `[auth]\ntoken = "${FAKE_TOKEN}" trailing\n`);

    // The parser's own message quotes source lines, so an editor that threw
    // one must not carry it into the log.
    const quoting = instance(OLD_FILE);
    const quoted = step(quoting, { edit: () => { parse(`token = "${FAKE_TOKEN}" trailing`); return ''; } });
    expect(quoted).toMatchObject({ status: 'failed', error: 'ConfigDefaultsError', code: 'edit' });
    expect(JSON.stringify(quoted)).not.toContain(FAKE_TOKEN);
    expectUntouched(quoting, OLD_FILE);

    expect(runConfigDefaultsStep({ env: { GRU_COMMAND_HOME: 'relative' } })).toMatchObject({ status: 'failed', error: 'ConfigError' });
    const unordered = instance(OLD_FILE);
    expect(step(unordered, { upgrades: [AUTOPILOT, AUTOPILOT] })).toMatchObject({
      status: 'failed', code: 'registry', detail: expect.stringContaining('strictly increasing'),
    });
    expectUntouched(unordered, OLD_FILE);
    expect(new ConfigDefaultsError('proof', 'x').name).toBe('ConfigDefaultsError');
  });
});

describe('new defaults for an existing config: telling the owner', () => {
  it('records one event and one plain board notice for a rewrite, once, without ringing', () => {
    const at = instance(OLD_FILE);
    const rig = ledgerRig();
    rig.tell(step(at));
    // The next boot has nothing to do, so nothing is said again.
    rig.tell(step(at));

    expect(rig.events()).toEqual([{
      version: 1,
      from_version: 0,
      changes: [
        { version: 1, key: 'silas.autopilot.enabled', old: false, new: true },
        { version: 1, key: 'silas.autopilot.default_mode', old: 'dry-run', new: 'enforce' },
      ],
      skipped: [],
      backup: BACKUP,
    }]);
    expect(rig.lines).toHaveLength(1);
    expect(rig.lines[0]).toContain(BACKUP);

    const [notice, ...others] = rig.notices();
    expect(others).toEqual([]);
    expect(notice).toMatchObject({ routing: 'fyi', severity: 'info' });
    expect(rig.rang).toEqual([]);
    assertOwnerFacingText('title', notice?.title ?? '');
    for (const term of OWNER_BANNED_TERMS) {
      expect(`${notice?.title} ${notice?.detail}`).not.toMatch(new RegExp(`\\b${term}(?:s|es)?\\b`, 'iu'));
    }
    expect(notice?.detail).toContain(AUTOPILOT.description);
    expect(notice?.detail).toContain('- Under [silas.autopilot]: enabled = false\n- Under [silas.autopilot]: default_mode = "dry-run"');
    expect(notice?.detail).toContain(`Your previous file was kept beside it as ${BACKUP}.`);
    expect(notice?.detail).toContain('leave the defaults_version line as it is');
  });

  it('records a skipped upgrade without a notice, and a failed step only in the log', () => {
    const rig = ledgerRig();
    rig.tell(step(instance(OLD_FILE.replace('"dry-run"', '"off"'))));
    expect(rig.events()).toHaveLength(1);
    expect(rig.events()[0]).toMatchObject({ changes: [], skipped: [{ version: 1, reason: expect.stringContaining('default_mode') }] });
    expect(rig.notices()).toEqual([]);

    rig.tell(step(instance('[silas]\nautopilot = { enabled = false }\n')));
    expect(rig.events()).toHaveLength(1);
    expect(rig.notices()).toEqual([]);
    expect(rig.lines.at(-1)).toContain('"level":"error"');
    expect(rig.lines.at(-1)).toContain('ConfigDefaultsError');
  });

  it('never lets a failed ledger or board write stop the boot', () => {
    const rig = ledgerRig();
    const outcome = step(instance(OLD_FILE));
    expect(() => announceConfigDefaults(outcome, {
      ledger: { appendCustomEvent: () => { throw new Error('ledger is read-only'); } },
      notifications: { post: () => { throw new Error('board is read-only'); } },
      log: rig.log,
    })).not.toThrow();
    expect(rig.lines).toHaveLength(2);
    expect(rig.lines.join('\n')).toContain(BACKUP);
  });

  it('never puts a value of a secret-looking key in the event, the log or the notice', () => {
    const secrets = ['old-fake-secret-1', 'new-fake-secret-1', 'old-fake-secret-2', 'new-fake-secret-2'];
    const rotate: DefaultUpgrade = {
      version: 1,
      description: 'Two guarded settings changed',
      when: [{ key: 'auth.token', oldDefault: secrets[0] as string }],
      set: [
        { key: 'auth.token', newValue: secrets[1] as string },
        { key: 'env.API_KEY', newValue: secrets[3] as string },
        { key: 'silas.sweep_interval_ms', newValue: 600_000 },
      ],
    };
    const at = instance(`[auth]\ntoken = "${secrets[0]}"\n[env]\nAPI_KEY = "${secrets[2]}"\n[silas]\nsweep_interval_ms = 300000\n`);
    const rig = ledgerRig();
    const outcome = step(at, { upgrades: [rotate] });
    rig.tell(outcome);
    expect(readFileSync(at.file, 'utf-8')).toContain(`token = "${secrets[1]}"`);
    const said = JSON.stringify([outcome, rig.events(), rig.lines, rig.notices()]);
    for (const secret of secrets) expect(said).not.toContain(secret);
    expect(rig.events()[0]?.['changes']).toMatchObject([
      { key: 'auth.token', old: '[hidden]', new: '[hidden]' },
      { key: 'env.API_KEY', old: '[hidden]', new: '[hidden]' },
      { key: 'silas.sweep_interval_ms', old: 300_000, new: 600_000 },
    ]);
    expect(rig.notices()[0]?.detail).toContain('token = its previous value (in the kept copy)');
  });
});

describe('the defaults_version stamp', () => {
  const values: CompleteConfigValues = {
    instanceDir: '/srv/fixture/instance', workspaceRoot: '/srv/fixture/code', managedRepos: [], host: '127.0.0.1',
    port: 7665, token: FAKE_TOKEN, runtime: 'claude-code', model: 'default', thinkingLevel: 'default', roles: {},
  };

  it('generates a fresh config at the latest version, which the shipped step leaves alone', () => {
    const text = renderReferenceConfig(values);
    expect(parse(text)['defaults_version']).toBe(latestDefaultsVersion());
    const at = instance(text);
    expect(runConfigDefaultsStep({ upgrades: DEFAULT_UPGRADES, env: at.env, home: '/home/tester' })).toEqual({ status: 'nothing-to-do' });
    expectUntouched(at, text);
  });

  it('keeps a file’s own stamp when the wizard re-renders it, so preserved values are still checked', () => {
    const at = instance('defaults_version = 7\n');
    expect(parse(renderReferenceConfig(values, loadConfig(at.env, '/home/tester')))['defaults_version']).toBe(7);
    const unstamped = instance('[server]\nport = 0\n');
    expect(parse(renderReferenceConfig(values, loadConfig(unstamped.env, '/home/tester')))['defaults_version']).toBe(0);
  });

  it('is optional, 0 when absent, and refused by name unless it is a non-negative integer', () => {
    expect(loadConfig(instance('[server]\nport = 0\n').env, '/home/tester').defaultsVersion).toBe(0);
    expect(loadConfig(instance('defaults_version = 3\n').env, '/home/tester').defaultsVersion).toBe(3);
    for (const bad of ['-1', '1.5', '"1"', 'true', '[1]']) {
      expect(() => loadConfig(instance(`defaults_version = ${bad}\n`).env, '/home/tester'), bad).toThrow(
        /defaults_version must be a non-negative integer/u,
      );
    }
  });
});
