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
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { parse, stringify } from 'smol-toml';
import { afterAll, describe, expect, it } from 'vitest';
import {
  addSettings,
  announceConfigDefaults,
  assertDefaultUpgrades,
  CONFIG_DEFAULTS_EVENT,
  CONFIG_DEFAULTS_NOTICE_KIND,
  ConfigDefaultsError,
  configDefaultsNotice,
  DEFAULT_UPGRADES,
  editTomlValues,
  isSecretKey,
  latestDefaultsVersion,
  logConfigDefaultsOutcome,
  planDefaultUpgrades,
  runConfigDefaultsStep,
  type DefaultsStepOptions,
  type DefaultsStepOutcome,
  type DefaultUpgrade,
} from '../src/config-defaults.js';
import { renderReferenceConfig, type CompleteConfigValues } from '../src/config-reference.js';
import { autopilotRuleMode } from '../src/dispatch/silas-autopilot.js';
import { SILAS_AUTOPILOT_RULE_IDS } from '../src/dispatch/silas-rules.js';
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
/** The record that waits beside the config until the owner has been told. */
const PENDING = 'config.toml.defaults-pending-1-20261129T123456789Z.json';
const FAKE_TOKEN = 'fake-pairing-token';

const AUTOPILOT: DefaultUpgrade = {
  version: 1,
  description: "Silas's routine follow-through now runs in code by default",
  when: [
    { key: 'silas.autopilot.enabled', oldDefaults: [false] },
    { key: 'silas.autopilot.default_mode', oldDefaults: ['dry-run'] },
    // Empty, or holding only the line every generated file carries.
    { key: 'silas.autopilot.rules', oldDefaults: [{}, { 'verification-repair': 'off' }] },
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

const pendingRecords = (at: Instance): readonly string[] =>
  readdirSync(at.dir).filter((name) => name.startsWith('config.toml.defaults-pending-'));

/** The stamp the service would load from the file as it is now. */
const stampOf = (at: Instance): number => Number(parse(readFileSync(at.file, 'utf-8'))['defaults_version'] ?? 0);

/** The file is as it was, with no backup, record or temporary file beside it. */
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
  /** What a start that reaches the board does with whatever is waiting. */
  const announce = (at: Instance): void => {
    announceConfigDefaults({ instanceDir: at.dir, stamp: stampOf(at) }, { ledger, notifications, log });
  };
  const tell = (at: Instance, outcome: DefaultsStepOutcome): void => {
    logConfigDefaultsOutcome(outcome, log);
    announce(at);
  };
  return { ledger, notifications, rang, lines, log, events, notices, announce, tell };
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
      expect(report.skipped).toEqual([{
        version: 1, description: AUTOPILOT.description, reason: `left as it is because you had changed ${changed}`, byHand: [],
      }]);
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
    expect(readdirSync(at.dir).sort()).toEqual(['config.toml', BACKUP, PENDING]);
  });

  it('considers entries above the stamp in order, updates an existing stamp line, and leaves a newer stamp alone', () => {
    const second: DefaultUpgrade = {
      version: 2,
      description: 'A later default',
      when: [
        { key: 'silas.autopilot.default_mode', oldDefaults: ['enforce'] },
        { key: 'silas.sweep_interval_ms', oldDefaults: [300_000] },
      ],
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
      version: 2,
      description: 'The same mode again',
      when: [{ key: 'silas.autopilot.default_mode', oldDefaults: ['enforce'] }],
      set: [{ key: 'silas.autopilot.default_mode', newValue: 'off' }],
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

  it('rewrites exactly the right line in each other way TOML can spell these settings', () => {
    const root = 'workspace_root = "/srv/fixture/code"\n';
    const table = '[silas.autopilot]\nenabled = false\ndefault_mode = "dry-run"\n';
    const upgraded = '[silas.autopilot]\nenabled = true\ndefault_mode = "enforce"\n';
    const cases: readonly { readonly name: string; readonly before: string; readonly after: string }[] = [
      {
        name: 'dotted keys at the top of the file',
        before: `${root}silas.autopilot.enabled = false\nsilas.autopilot.default_mode = "dry-run"\n\n[server]\nport = 0\n`,
        after: `${root}silas.autopilot.enabled = true\nsilas.autopilot.default_mode = "enforce"\n${STAMP_LINE}\n\n[server]\nport = 0\n`,
      },
      {
        name: 'tables out of order',
        before: `${root}[silas.autopilot.rules]\n[provider_recovery]\nenabled = false\n${table}[silas]\nenabled = false\n`,
        after: `${root}${STAMP_LINE}\n[silas.autopilot.rules]\n[provider_recovery]\nenabled = false\n${upgraded}[silas]\nenabled = false\n`,
      },
      {
        name: 'a commented-out key line',
        before: `${root}[silas.autopilot]\n# enabled = false\ndefault_mode = "dry-run"\n`,
        after: `${root}${STAMP_LINE}\n[silas.autopilot]\n# enabled = false\ndefault_mode = "enforce"\n`,
      },
      {
        name: 'quoted leaf keys',
        before: `${root}[silas.autopilot]\n"enabled" = false\n'default_mode' = "dry-run"\n`,
        after: `${root}${STAMP_LINE}\n[silas.autopilot]\n"enabled" = true\n'default_mode' = "enforce"\n`,
      },
      // After the real table, where a lexer that lost the string would take
      // the look-alike for the setting.
      {
        name: 'a literal multi-line string holding a look-alike',
        before: `${root}${table}[env]\nNOTE = '''\n${table}'''\n`,
        after: `${root}${STAMP_LINE}\n${upgraded}[env]\nNOTE = '''\n${table}'''\n`,
      },
      {
        name: 'a basic multi-line string holding a look-alike',
        before: `${root}${table}[env]\nNOTE = """\n${table}"""\n`,
        after: `${root}${STAMP_LINE}\n${upgraded}[env]\nNOTE = """\n${table}"""\n`,
      },
      {
        name: 'a stamp line already there',
        before: `${root}defaults_version = 0 # mine\ndata_dir = "/srv/fixture/data"\n${table}`,
        after: `${root}defaults_version = 1 # mine\ndata_dir = "/srv/fixture/data"\n${upgraded}`,
      },
    ];
    for (const { name, before, after } of cases) {
      const at = instance(before);
      expect(step(at), name).toMatchObject({ status: 'applied' });
      expect(readFileSync(at.file, 'utf-8'), name).toBe(after);
    }

    // A key under an array of tables is another key: the editor ignores it.
    // (No such table loads, so this is the editor on its own.)
    const write = new Map([['silas.autopilot.enabled', 'true']]);
    expect(() => editTomlValues('[[silas.autopilot]]\nenabled = false\n', write, 1)).toThrow(/no `key = value` line found/u);
    expect(editTomlValues('[[notes]]\nenabled = false\n[silas.autopilot]\nenabled = false\n', write, 1))
      .toBe(`${STAMP_LINE}\n[[notes]]\nenabled = false\n[silas.autopilot]\nenabled = true\n`);
  });

  it('refuses a file that starts with a byte-order mark, by name, and leaves it as it is', () => {
    const marked = `\uFEFF${OLD_FILE}`;
    const at = instance(marked);
    expect(step(at)).toMatchObject({
      status: 'failed', error: 'ConfigDefaultsError', code: 'read', detail: expect.stringContaining('does not parse'),
    });
    expectUntouched(at, marked);
  });
});

describe('new defaults for an existing config: a registry that is safe to add to', () => {
  it('refuses, before anything is planned, an upgrade that sets a value its `when` does not name', () => {
    const blind: DefaultUpgrade = {
      ...AUTOPILOT,
      set: [...AUTOPILOT.set, { key: 'silas.sweep_interval_ms', newValue: 600_000 }],
    };
    const at = instance(OLD_FILE);
    expect(step(at, { upgrades: [blind] })).toMatchObject({
      status: 'failed', error: 'ConfigDefaultsError', code: 'registry',
      detail: expect.stringContaining('silas.sweep_interval_ms without naming it in `when`'),
    });
    expectUntouched(at, OLD_FILE);
    // Refused even where there would be nothing to plan.
    expect(() => planDefaultUpgrades('defaults_version = 9\n', { upgrades: [blind] })).toThrow(/without naming it in `when`/u);

    // A condition with no old value at all could never be held, or guard anything.
    const empty: DefaultUpgrade = {
      ...AUTOPILOT, when: [...AUTOPILOT.when, { key: 'silas.sweep_interval_ms', oldDefaults: [] }],
    };
    expect(step(at, { upgrades: [empty] })).toMatchObject({
      status: 'failed', code: 'registry',
      detail: expect.stringContaining('silas.sweep_interval_ms in `when` with no old value'),
    });
    expectUntouched(at, OLD_FILE);
  });

  it('holds a `when` with two old values for either of them, and not for a third', () => {
    const either: DefaultUpgrade = {
      version: 1,
      description: 'Sweeps run less often by default',
      when: [{ key: 'silas.sweep_interval_ms', oldDefaults: [300_000, 600_000] }],
      set: [{ key: 'silas.sweep_interval_ms', newValue: 900_000 }],
    };
    for (const [value, upgraded] of [[300_000, true], [600_000, true], [1_200_000, false]] as const) {
      const at = instance(`[silas]\nsweep_interval_ms = ${value}\n`);
      const report = applied(step(at, { upgrades: [either] }));
      expect(report.changes.map((change) => change.oldValue), String(value)).toEqual(upgraded ? [value] : []);
      expect(report.skipped, String(value)).toHaveLength(upgraded ? 0 : 1);
      expect(readFileSync(at.file, 'utf-8'), String(value)).toBe(`${STAMP_LINE}\n[silas]\nsweep_interval_ms = ${upgraded ? 900_000 : value}\n`);
    }
  });

  it('takes {} as the old default of a table that is empty or absent, and of nothing else', () => {
    const base = 'workspace_root = "/srv/fixture/code"\n[silas.autopilot]\nenabled = false\ndefault_mode = "dry-run"\n';
    const holds = {
      'an empty table': `${base}\n[silas.autopilot.rules]\n# only a comment\n`,
      'no table at all': base,
      'an empty inline table': `${base}rules = {}\n`,
    };
    for (const [name, text] of Object.entries(holds)) {
      expect(applied(step(instance(text))).changes, name).toHaveLength(2);
    }
    const changed = {
      'a table with an entry': `${base}\n[silas.autopilot.rules]\nsweep-ack = "off"\n`,
      'a dotted entry': `${base}rules.sweep-ack = "off"\n`,
      'an inline entry': `${base}rules = { sweep-ack = "off" }\n`,
    };
    for (const [name, text] of Object.entries(changed)) {
      const report = applied(step(instance(text)));
      expect(report.changes, name).toEqual([]);
      expect(report.skipped[0]?.reason, name).toContain('silas.autopilot.rules');
    }
  });

  it('holds back only the upgrade it cannot rewrite, applies the later ones, moves the stamp and says to change it by hand', () => {
    const sweep: DefaultUpgrade = {
      version: 2,
      description: 'Sweeps run less often by default',
      when: [{ key: 'silas.sweep_interval_ms', oldDefaults: [300_000] }],
      set: [{ key: 'silas.sweep_interval_ms', newValue: 600_000 }],
    };
    const byHandReason = 'this setting is written in a form GC cannot change safely; change it by hand';
    const forms = {
      'an inline table': '[silas]\nautopilot = { enabled = false, default_mode = "dry-run" }\nsweep_interval_ms = 300000\n',
      'a value over several lines': [
        '[silas]', 'sweep_interval_ms = 300000', '[silas.autopilot]', 'enabled = false', 'default_mode = """\\', '  dry-run"""', '',
      ].join('\n'),
    };
    const stamp2 = STAMP_LINE.replace('defaults_version = 1', 'defaults_version = 2');
    for (const [name, text] of Object.entries(forms)) {
      const at = instance(text);
      const rig = ledgerRig();
      const outcome = step(at, { upgrades: [AUTOPILOT, sweep] });
      const report = applied(outcome);
      expect(report.changes.map((change) => change.key), name).toEqual(['silas.sweep_interval_ms']);
      expect(report.skipped, name).toEqual([{
        version: 1, description: AUTOPILOT.description, reason: byHandReason,
        byHand: [
          { key: 'silas.autopilot.enabled', newValue: true },
          { key: 'silas.autopilot.default_mode', newValue: 'enforce' },
        ],
      }]);
      // The whole group is left as written, its rewritable half included.
      expect(readFileSync(at.file, 'utf-8'), name).toBe(
        `${stamp2}\n${text.replace('sweep_interval_ms = 300000', 'sweep_interval_ms = 600000')}`,
      );
      rig.tell(at, outcome);
      expect(rig.events()[0], name).toMatchObject({ skipped: [{ version: 1, reason: byHandReason }] });
      const detail = rig.notices()[0]?.detail ?? '';
      expect(detail, name).toContain(`Not changed: ${AUTOPILOT.description}.`);
      expect(detail, name).toContain('This setting is written in a form GC cannot change safely; change it by hand.');
      expect(detail, name).toContain('- silas.autopilot.enabled: set it to true\n- silas.autopilot.default_mode: set it to "enforce"');
      expect(detail, name).toContain('- Under [silas]: sweep_interval_ms = 300000');
      expect(step(at, { upgrades: [AUTOPILOT, sweep] }), name).toEqual({ status: 'nothing-to-do' });
    }

    // Nothing else to change: the notice is still posted, and claims no change.
    const alone = instance(forms['an inline table']);
    const rig = ledgerRig();
    rig.tell(alone, step(alone));
    const [notice] = rig.notices();
    expect(notice?.title).toBe('A new recommended setting could not be applied to your settings file');
    assertOwnerFacingText('title', notice?.title ?? '');
    expect(notice?.detail).toContain('- silas.autopilot.enabled: set it to true');
    expect(notice?.detail).not.toContain('To undo it');
    expect(stampOf(alone)).toBe(1);
  });

  it('removes the temporary files a killed attempt left behind, and nothing else', () => {
    const stale = ['.config.toml.defaults-4242.tmp', '.config.toml.defaults-pending-4242.tmp'];
    const kept = [
      '.config.toml.defaults-4242.tmp.bak', '.config.toml.defaults-mine.tmp', 'config.toml.defaults-4242.tmp',
      '.other.toml.defaults-4242.tmp', 'config.toml.before-defaults-1-20260101T000000000Z', 'config.toml.backup-20260101T000000000Z',
    ];
    // With nothing left to upgrade, and with an upgrade still due.
    for (const text of [`defaults_version = 1\n${OLD_FILE}`, OLD_FILE]) {
      const at = instance(text);
      for (const name of [...stale, ...kept]) writeFileSync(join(at.dir, name), `token = "${FAKE_TOKEN}"\n`);
      step(at);
      const left = readdirSync(at.dir);
      for (const name of stale) expect(left).not.toContain(name);
      expect(left).toEqual(expect.arrayContaining(kept));
    }

    // A symlinked config's temporary file lies beside the file it points at.
    const elsewhere = tempDir();
    writeFileSync(join(elsewhere, 'my-config.toml'), `defaults_version = 1\n${OLD_FILE}`, { mode: 0o600 });
    writeFileSync(join(elsewhere, '.my-config.toml.defaults-7.tmp'), 'stale');
    const dir = tempDir();
    symlinkSync(join(elsewhere, 'my-config.toml'), join(dir, 'config.toml'));
    step({ dir, file: join(dir, 'config.toml'), env: { GRU_COMMAND_HOME: dir } });
    expect(readdirSync(elsewhere)).toEqual(['my-config.toml']);

    // A process the guard refuses removes nothing either.
    const refused = instance(OLD_FILE);
    writeFileSync(join(refused.dir, stale[0] as string), 'stale');
    expect(step(refused, { guard: () => { throw new Error('a worktree checkout'); } })).toMatchObject({ status: 'failed', code: 'refused' });
    expect(readdirSync(refused.dir).sort()).toEqual([stale[0], 'config.toml']);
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
          writes.push(path === backup ? 'backup' : basename(path).startsWith('.config.toml.defaults-pending-') ? 'record' : 'new');
          writeFileSync(path, data, { mode, flag: 'wx' });
          chmodSync(path, mode);
        },
      },
    }));
    expect(writes).toEqual(['backup', 'new', 'record']);

    // The shipped writer keeps the permissions on both files too.
    const real = instance(OLD_FILE, 0o640);
    applied(step(real));
    expect(readdirSync(real.dir).sort()).toEqual(['config.toml', BACKUP, PENDING]);
    expect(readFileSync(join(real.dir, BACKUP), 'utf-8')).toBe(OLD_FILE);
    expect(statSync(join(real.dir, BACKUP)).mode & 0o777).toBe(0o640);
    expect(statSync(real.file).mode & 0o777).toBe(0o640);
  });

  it('leaves the config untouched when a write fails, and reports it by name', () => {
    const failures: DefaultsStepOptions['ops'][] = [
      // The first rename (the record's), then the config's own.
      { rename: () => { throw new Error('injected: no space left'); } },
      {
        rename: (from, to) => {
          if (basename(to) === 'config.toml') throw new Error('injected: no space left');
          renameSync(from, to);
        },
      },
      {
        writeNewFile: (path, data, mode) => {
          if (basename(path).startsWith('.config.toml.defaults-pending-')) throw new Error('injected: no space left');
          writeFileSync(path, data, { mode, flag: 'wx' });
        },
      },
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

  it('never removes the backup of a start that picked the same name a moment earlier', () => {
    const at = instance(OLD_FILE);
    const theirs = 'the other start made this backup\n';
    const outcome = step(at, {
      ops: {
        writeNewFile: (path, data, mode) => {
          // The other start's create lands between this one's check and its own.
          if (path === join(at.dir, BACKUP)) writeFileSync(path, theirs, { flag: 'wx' });
          writeFileSync(path, data, { mode, flag: 'wx' });
        },
      },
    });
    expect(outcome).toMatchObject({ status: 'failed', code: 'write', detail: expect.stringContaining('EEXIST') });
    expect(readFileSync(at.file, 'utf-8')).toBe(OLD_FILE);
    expect(readdirSync(at.dir).sort()).toEqual(['config.toml', BACKUP]);
    expect(readFileSync(join(at.dir, BACKUP), 'utf-8')).toBe(theirs);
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
    rig.tell(at, step(at));
    expect(pendingRecords(at)).toEqual([]);
    // The next boot has nothing to do, so nothing is said again.
    rig.tell(at, step(at));

    expect(rig.events()).toEqual([{
      version: 1,
      from_version: 0,
      changes: [
        { version: 1, key: 'silas.autopilot.enabled', old: false, new: true },
        { version: 1, key: 'silas.autopilot.default_mode', old: 'dry-run', new: 'enforce' },
      ],
      skipped: [],
      added: [],
      removed: [],
      unremoved: [],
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
    const owners = instance(OLD_FILE.replace('"dry-run"', '"off"'));
    rig.tell(owners, step(owners));
    expect(rig.events()).toHaveLength(1);
    expect(rig.events()[0]).toMatchObject({ changes: [], skipped: [{ version: 1, reason: expect.stringContaining('default_mode') }] });
    expect(rig.notices()).toEqual([]);

    const failed = instance(OLD_FILE);
    rig.tell(failed, step(failed, { edit: (text) => text }));
    expect(rig.events()).toHaveLength(1);
    expect(rig.notices()).toEqual([]);
    expect(rig.lines.at(-1)).toContain('"level":"error"');
    expect(rig.lines.at(-1)).toContain('ConfigDefaultsError');
  });

  it('never lets a failed ledger or board write stop the boot, and retries at the next start without saying it twice', () => {
    const at = instance(OLD_FILE);
    applied(step(at));
    const rig = ledgerRig();
    const instanceAt = { instanceDir: at.dir, stamp: 1 };
    expect(() => announceConfigDefaults(instanceAt, {
      ledger: {
        appendCustomEvent: () => { throw new Error('ledger is read-only'); },
        latestEventByPayloadField: () => null,
      },
      notifications: rig.notifications,
      log: rig.log,
    })).not.toThrow();
    expect(pendingRecords(at)).toEqual([PENDING]);
    expect(rig.lines.join('\n')).toContain('ledger is read-only');

    // The event is written, then the board refuses: the record waits.
    announceConfigDefaults(instanceAt, {
      ledger: rig.ledger,
      notifications: { post: () => { throw new Error('board is read-only'); } },
      log: rig.log,
    });
    expect(rig.events()).toHaveLength(1);
    expect(rig.notices()).toEqual([]);
    expect(pendingRecords(at)).toEqual([PENDING]);

    rig.announce(at);
    expect(rig.events()).toHaveLength(1);
    expect(rig.notices()).toHaveLength(1);
    expect(pendingRecords(at)).toEqual([]);
  });

  it('still tells the owner at the next start when a start died after the rewrite and before telling, exactly once', () => {
    const at = instance(OLD_FILE, 0o640);
    // This start rewrites the config and ends before it can say anything.
    applied(step(at));
    expect(pendingRecords(at)).toEqual([PENDING]);
    expect(statSync(join(at.dir, PENDING)).mode & 0o777).toBe(0o600);

    const rig = ledgerRig();
    const next = step(at);
    expect(next).toEqual({ status: 'nothing-to-do' });
    rig.tell(at, next);
    rig.tell(at, step(at));
    expect(rig.events()).toMatchObject([{ version: 1, backup: BACKUP, changes: [{ key: 'silas.autopilot.enabled' }, { key: 'silas.autopilot.default_mode' }] }]);
    expect(rig.notices()).toHaveLength(1);
    expect(rig.notices()[0]?.detail).toContain(`Your previous file was kept beside it as ${BACKUP}.`);
    expect(pendingRecords(at)).toEqual([]);
  });

  it('removes a record with nothing left to post, and one whose rewrite never replaced the config', () => {
    const at = instance(OLD_FILE);
    applied(step(at));
    const record = readFileSync(join(at.dir, PENDING), 'utf-8');
    const rig = ledgerRig();
    rig.announce(at);
    // Died after posting and before removing the record.
    writeFileSync(join(at.dir, PENDING), record);
    rig.announce(at);
    expect(rig.events()).toHaveLength(1);
    expect(rig.notices()).toHaveLength(1);
    expect(pendingRecords(at)).toEqual([]);

    // Died before the config was replaced: the record's version is above the
    // file's stamp, so nothing changed and nothing is said.
    const never = instance(OLD_FILE);
    writeFileSync(join(never.dir, PENDING), record);
    const quiet = ledgerRig();
    quiet.announce(never);
    expect(quiet.events()).toEqual([]);
    expect(quiet.notices()).toEqual([]);
    expect(pendingRecords(never)).toEqual([]);

    // And the attempt that follows records only itself.
    const retried = instance(OLD_FILE);
    writeFileSync(join(retried.dir, PENDING), record);
    applied(step(retried, { now: () => new Date('2026-11-30T00:00:00.000Z') }));
    expect(pendingRecords(retried)).toEqual(['config.toml.defaults-pending-1-20261130T000000000Z.json']);
    const told = ledgerRig();
    told.announce(retried);
    expect(told.events()).toHaveLength(1);
    expect(told.notices()).toHaveLength(1);
  });

  it('has the record complete beside the config before the config is replaced, and none when it is not', () => {
    const at = instance(OLD_FILE);
    let seen: unknown = null;
    applied(step(at, {
      ops: {
        rename: (from, to) => {
          if (basename(to) === 'config.toml') {
            expect(readFileSync(at.file, 'utf-8')).toBe(OLD_FILE);
            seen = JSON.parse(readFileSync(join(at.dir, PENDING), 'utf-8'));
          }
          renameSync(from, to);
        },
      },
    }));
    expect(seen).toMatchObject({ version: 1, fromVersion: 0, backup: BACKUP, skipped: [], changes: [{ oldValue: false, newValue: true }, {}] });

    // A record that cannot be read is left where it is, and said loud.
    const broken = instance(`defaults_version = 1\n${OLD_FILE}`);
    writeFileSync(join(broken.dir, PENDING), '{"version": 1');
    const rig = ledgerRig();
    expect(() => rig.announce(broken)).not.toThrow();
    expect(pendingRecords(broken)).toEqual([PENDING]);
    expect(rig.events()).toEqual([]);
    expect(rig.lines.at(-1)).toContain('"level":"error"');
    // No instance folder, nothing waiting, nothing said.
    announceConfigDefaults({ instanceDir: join(broken.dir, 'absent'), stamp: 0 }, { ledger: rig.ledger, notifications: rig.notifications, log: () => { throw new Error('nothing to say'); } });
  });

  it('never puts a value of a secret-looking key in the event, the log or the notice', () => {
    const secrets = ['old-fake-secret-1', 'new-fake-secret-1', 'old-fake-secret-2', 'new-fake-secret-2'];
    const rotate: DefaultUpgrade = {
      version: 1,
      description: 'Two guarded settings changed',
      when: [
        { key: 'auth.token', oldDefaults: [secrets[0] as string] },
        { key: 'env.API_KEY', oldDefaults: [secrets[2] as string] },
        { key: 'silas.sweep_interval_ms', oldDefaults: [300_000] },
      ],
      set: [
        { key: 'auth.token', newValue: secrets[1] as string },
        { key: 'env.API_KEY', newValue: secrets[3] as string },
        { key: 'silas.sweep_interval_ms', newValue: 600_000 },
      ],
    };
    const at = instance(`[auth]\ntoken = "${secrets[0]}"\n[env]\nAPI_KEY = "${secrets[2]}"\n[silas]\nsweep_interval_ms = 300000\n`);
    const rig = ledgerRig();
    const outcome = step(at, { upgrades: [rotate] });
    // The record that waits on disk holds them hidden already.
    const waiting = readFileSync(join(at.dir, PENDING), 'utf-8');
    rig.tell(at, outcome);
    expect(readFileSync(at.file, 'utf-8')).toContain(`token = "${secrets[1]}"`);
    const said = JSON.stringify([outcome, waiting, rig.events(), rig.lines, rig.notices()]);
    for (const secret of secrets) expect(said).not.toContain(secret);
    expect(rig.events()[0]?.['changes']).toMatchObject([
      { key: 'auth.token', old: '[hidden]', new: '[hidden]' },
      { key: 'env.API_KEY', old: '[hidden]', new: '[hidden]' },
      { key: 'silas.sweep_interval_ms', old: 300_000, new: 600_000 },
    ]);
    expect(rig.notices()[0]?.detail).toContain('token = its previous value (in the kept copy)');
  });
});

describe('the first default upgrade: the autopilot is on by default', () => {
  const values: CompleteConfigValues = {
    instanceDir: '/srv/fixture/instance', workspaceRoot: '/srv/fixture/code', managedRepos: [], host: '127.0.0.1',
    port: 7665, token: FAKE_TOKEN, runtime: 'claude-code', model: 'default', thinkingLevel: 'default', roles: {},
  };

  /** The autopilot block as it was generated before it shipped on. */
  const OLD_BLOCK = [
    '[silas.autopilot]',
    '# Issue #243: the unambiguous rule families executed in code, BEFORE any',
    '# LLM wake. `enabled` is the global kill switch (default off). Issue #443:',
    '# `default_mode` applies to EVERY family without an explicit entry below —',
    '# including families added by later releases — and defaults to `dry-run`,',
    '# so enabling the autopilot never enforces a family by itself.',
    'enabled = false',
    'default_mode = "dry-run"',
    '',
    '[silas.autopilot.rules]',
    '# Per-family mode: "off" (records nothing, calls nothing), "dry-run"',
    '# (records the would-call), or "enforce" (performs exactly one call).',
    '# A family listed here always overrides `default_mode`.',
    '',
    '',
  ].join('\n');

  /** A whole generated file of that time: no stamp, and the old block. */
  function oldGeneratedFile(): string {
    const fresh = renderReferenceConfig(values);
    const from = fresh.indexOf('[silas.autopilot]\n');
    const to = fresh.indexOf('[provider_recovery]\n');
    const unstamped = fresh.slice(0, from).replace(/# New default settings this file[^\n]*\ndefaults_version = \d+\n/u, '');
    return `${unstamped}${OLD_BLOCK}${fresh.slice(to)}`;
  }

  /** `text` with the stamp line added after the last top-level key. */
  const stamped = (text: string): string => text.replace(/^data_dir = [^\n]*\n/mu, (line) => `${line}${STAMP_LINE}\n`);

  it('ships it as the first entry, unchanged', () => {
    expect(DEFAULT_UPGRADES[0]).toEqual(AUTOPILOT);
  });

  it('rewrites the old generated block to the two new values, every comment byte for byte, and enforces seven rules', () => {
    const before = oldGeneratedFile();
    expect(before).not.toContain('defaults_version');
    expect(before).toContain(OLD_BLOCK);
    const at = instance(before);
    const outcome = runConfigDefaultsStep({ upgrades: [AUTOPILOT], env: at.env, home: '/home/tester', now: NOW });
    expect(applied(outcome).changes.map(({ key, oldValue, newValue }) => [key, oldValue, newValue])).toEqual([
      ['silas.autopilot.enabled', false, true],
      ['silas.autopilot.default_mode', 'dry-run', 'enforce'],
    ]);
    expect(readFileSync(at.file, 'utf-8')).toBe(
      stamped(before).replace('\nenabled = false\ndefault_mode = "dry-run"\n', '\nenabled = true\ndefault_mode = "enforce"\n'),
    );
    const autopilot = loadConfig(at.env, '/home/tester').silas.autopilot;
    expect(autopilot).toEqual({ enabled: true, defaultMode: 'enforce', rules: {} });
    expect(SILAS_AUTOPILOT_RULE_IDS.filter((rule) => autopilotRuleMode(autopilot, rule) === 'enforce')).toHaveLength(7);
    expect(autopilotRuleMode(autopilot, 'verification-repair')).toBe('off');

    const rig = ledgerRig();
    rig.tell(at, outcome);
    expect(rig.events()).toHaveLength(1);
    expect(rig.notices()[0]?.detail).toContain("What changed: Silas's routine follow-through now runs in code by default.");
    expect(rig.notices()[0]?.detail).toContain('- Under [silas.autopilot]: enabled = false\n- Under [silas.autopilot]: default_mode = "dry-run"');
  });

  it('upgrades an old file the wizard re-rendered, and leaves it alone once the owner adds a rule of their own', () => {
    const old = instance(oldGeneratedFile());
    // What the wizard writes over an old file: the owner's values, the
    // file's own stamp, and the built-in rule line every render carries.
    const rerendered = renderReferenceConfig(values, loadConfig(old.env, '/home/tester'));
    expect(rerendered).toContain('\ndefaults_version = 0\n');
    expect(rerendered).toContain('\nverification-repair = "off"\n');
    // The same line in a file of the old shape.
    const oldShape = oldGeneratedFile().replace('overrides `default_mode`.\n', 'overrides `default_mode`.\nverification-repair = "off"\n');
    const upgrade = (text: string): string => {
      const from = text.indexOf('[silas.autopilot]\n');
      return text.slice(0, from) + text.slice(from)
        .replace('\nenabled = false\n', '\nenabled = true\n')
        .replace('\ndefault_mode = "dry-run"\n', '\ndefault_mode = "enforce"\n');
    };
    const forms = {
      'a file the wizard re-rendered': { before: rerendered, after: upgrade(rerendered).replace('\ndefaults_version = 0\n', '\ndefaults_version = 1\n') },
      'the old shape with that line': { before: oldShape, after: stamped(upgrade(oldShape)) },
    };
    for (const [name, { before, after }] of Object.entries(forms)) {
      const at = instance(before);
      const report = applied(runConfigDefaultsStep({ upgrades: [AUTOPILOT], env: at.env, home: '/home/tester', now: NOW }));
      expect(report.changes.map((change) => change.key), name).toEqual(['silas.autopilot.enabled', 'silas.autopilot.default_mode']);
      expect(report.skipped, name).toEqual([]);
      // The line itself stays, byte for byte.
      expect(readFileSync(at.file, 'utf-8'), name).toBe(after);
      const autopilot = loadConfig(at.env, '/home/tester').silas.autopilot;
      expect(autopilot, name).toEqual({ enabled: true, defaultMode: 'enforce', rules: { 'verification-repair': 'off' } });
      expect(SILAS_AUTOPILOT_RULE_IDS.filter((ruleId) => autopilotRuleMode(autopilot, ruleId) === 'enforce'), name).toHaveLength(7);
    }

    // The same re-rendered file with one more rule the owner added.
    const theirs = rerendered.replace('\nverification-repair = "off"\n', '\nsweep-ack = "off"\nverification-repair = "off"\n');
    expect(theirs).not.toBe(rerendered);
    const at = instance(theirs);
    const report = applied(runConfigDefaultsStep({ upgrades: [AUTOPILOT], env: at.env, home: '/home/tester', now: NOW }));
    expect(report.changes).toEqual([]);
    expect(report.skipped).toMatchObject([{ reason: 'left as it is because you had changed silas.autopilot.rules' }]);
    expect(readFileSync(at.file, 'utf-8')).toBe(theirs.replace('\ndefaults_version = 0\n', '\ndefaults_version = 1\n'));
  });

  it('changes nothing after a wizard re-run on a config that is already at the latest stamp', () => {
    // At the latest stamp the owner went back to exactly the old values: the hardest
    // case, since every `when` condition would hold if it were looked at.
    const fresh = renderReferenceConfig(values);
    const from = fresh.indexOf('[silas.autopilot]\n');
    const optedOut = fresh.slice(0, from) + fresh.slice(from)
      .replace('\nenabled = true\n', '\nenabled = false\n')
      .replace('\ndefault_mode = "enforce"\n', '\ndefault_mode = "dry-run"\n');
    for (const text of [fresh, optedOut]) {
      const rerendered = renderReferenceConfig(values, loadConfig(instance(text).env, '/home/tester'));
      expect(rerendered).toContain(`\ndefaults_version = ${String(latestDefaultsVersion())}\n`);
      const at = instance(rerendered);
      expect(runConfigDefaultsStep({ env: at.env, home: '/home/tester', now: NOW })).toEqual({ status: 'nothing-to-do' });
      expectUntouched(at, rerendered);
    }
    expect(loadConfig(instance(optedOut).env, '/home/tester').silas.autopilot).toMatchObject({ enabled: false, defaultMode: 'dry-run' });
  });

  it('leaves alone a file whose owner turned it on, changed the default mode or set a rule, and still moves the stamp', () => {
    const rule = (line: string) => (text: string): string => text.replace('overrides `default_mode`.\n', `overrides \`default_mode\`.\n${line}\n`);
    const owners: Record<string, (text: string) => string> = {
      'turned it on': (text) => text.replace('\nenabled = false\ndefault_mode', '\nenabled = true\ndefault_mode'),
      'turned every rule off': (text) => text.replace('default_mode = "dry-run"', 'default_mode = "off"'),
      'enforced every rule while off': (text) => text.replace('default_mode = "dry-run"', 'default_mode = "enforce"'),
      'set one rule': rule('sweep-ack = "enforce"'),
      'turned verification repair on': rule('verification-repair = "enforce"'),
      'set verification repair to record only': rule('verification-repair = "dry-run"'),
      'set a rule of their own beside the generated line': rule('sweep-ack = "off"\nverification-repair = "off"'),
    };
    for (const [name, change] of Object.entries(owners)) {
      const before = change(oldGeneratedFile());
      expect(before, name).not.toBe(oldGeneratedFile());
      const at = instance(before);
      const chosen = loadConfig(at.env, '/home/tester').silas.autopilot;
      const report = applied(runConfigDefaultsStep({ upgrades: [AUTOPILOT], env: at.env, home: '/home/tester', now: NOW }));
      expect(report.changes, name).toEqual([]);
      expect(report.skipped, name).toMatchObject([{ version: 1, byHand: [] }]);
      expect(readFileSync(at.file, 'utf-8'), name).toBe(stamped(before));
      expect(loadConfig(at.env, '/home/tester').silas.autopilot, name).toEqual(chosen);
    }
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
    // A new install is stamped past every upgrade, so it is never "upgraded".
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

describe('the shipped registry', () => {
  const values: CompleteConfigValues = {
    instanceDir: '/srv/fixture/instance', workspaceRoot: '/srv/fixture/code', managedRepos: [], host: '127.0.0.1',
    port: 7665, token: FAKE_TOKEN, runtime: 'claude-code', model: 'default', thinkingLevel: 'default', roles: {},
  };

  /** What is wrong with a registry, rule by rule, against a freshly generated config. */
  function registryProblems(upgrades: readonly DefaultUpgrade[]): readonly string[] {
    const reference = renderReferenceConfig(values);
    const at = instance(reference);
    const exists = (key: string): boolean => {
      let node: unknown = parse(reference);
      for (const segment of key.split('.')) {
        if (typeof node !== 'object' || node === null || !Object.hasOwn(node, segment)) return false;
        node = (node as Record<string, unknown>)[segment];
      }
      return true;
    };
    // The type the loader accepts for a key is whatever it loads there.
    const loadsWith = (key: string, value: unknown): boolean => {
      const config = parse(reference) as Record<string, unknown>;
      const segments = key.split('.');
      const leaf = segments.pop() as string;
      let node = config;
      for (const segment of segments) node = node[segment] as Record<string, unknown>;
      node[leaf] = value;
      try {
        loadConfig(at.env, '/home/tester', stringify(config));
        return true;
      } catch {
        return false;
      }
    };
    const problems: string[] = [];
    let previous = 0;
    for (const upgrade of upgrades) {
      if (!Number.isSafeInteger(upgrade.version) || upgrade.version <= previous) problems.push(`version ${upgrade.version} does not increase`);
      previous = upgrade.version;
      for (const { key, oldDefaults } of upgrade.when) {
        if (oldDefaults.length === 0) problems.push(`old default of ${key}: none listed`);
      }
      const named = [
        ...upgrade.when.flatMap(({ key, oldDefaults }) => oldDefaults.map((value) => ({ side: 'old default', key, value: value as unknown }))),
        ...upgrade.set.map(({ key, newValue }) => ({ side: 'new value', key, value: newValue as unknown })),
      ];
      for (const { side, key, value } of named) {
        if (isSecretKey(key)) problems.push(`${side} of ${key}: a secret-looking key`);
        if (!exists(key)) problems.push(`${side} of ${key}: not a key of the reference config`);
        else if (!loadsWith(key, value)) problems.push(`${side} of ${key}: the loader refuses it`);
      }
    }
    return problems;
  }

  it('names only keys the reference config has, with values the loader accepts, in increasing versions, none secret', () => {
    expect(registryProblems(DEFAULT_UPGRADES)).toEqual([]);
    expect(() => assertDefaultUpgrades(DEFAULT_UPGRADES)).not.toThrow();
    // The first real entry passes every rule.
    expect(registryProblems([AUTOPILOT])).toEqual([]);
  });

  it('catches a bad entry under each of those rules', () => {
    const entry = (key: string, oldDefault: boolean | string, newValue: boolean | string, version = 1): DefaultUpgrade => ({
      version, description: 'A fixture entry', when: [{ key, oldDefaults: [oldDefault] }], set: [{ key, newValue }],
    });
    expect(registryProblems([entry('silas.autopilot.enabeld', false, true)])).toEqual([
      'old default of silas.autopilot.enabeld: not a key of the reference config',
      'new value of silas.autopilot.enabeld: not a key of the reference config',
    ]);
    expect(registryProblems([entry('silas.autopilot.enabled', 'no', true)])).toEqual([
      'old default of silas.autopilot.enabled: the loader refuses it',
    ]);
    // Each alternative is checked, not only the first.
    const mixed = (oldDefaults: readonly (boolean | string)[]): DefaultUpgrade => ({
      ...entry('silas.autopilot.enabled', false, true), when: [{ key: 'silas.autopilot.enabled', oldDefaults }],
    });
    expect(registryProblems([mixed([false, 'no'])])).toEqual(['old default of silas.autopilot.enabled: the loader refuses it']);
    expect(registryProblems([mixed([])])).toEqual(['old default of silas.autopilot.enabled: none listed']);
    expect(() => assertDefaultUpgrades([mixed([])])).toThrow(/with no old value/u);
    expect(registryProblems([entry('silas.autopilot.enabled', false, 'yes')])).toEqual([
      'new value of silas.autopilot.enabled: the loader refuses it',
    ]);
    expect(registryProblems([entry('silas.autopilot.enabled', false, true, 2), entry('silas.autopilot.enabled', true, false, 2)])).toEqual([
      'version 2 does not increase',
    ]);
    expect(registryProblems([entry('auth.token', 'a-fake-token', 'another-fake-token')])).toEqual([
      'old default of auth.token: a secret-looking key',
      'new value of auth.token: a secret-looking key',
    ]);
  });
});

describe('the second default upgrade: new settings, added as comments', () => {
  const FIXTURES = join(import.meta.dirname, 'fixtures', 'config-defaults');
  /** The oldest generated file: v1.0.0's reference block in docs/CONFIG.md. */
  const OLDEST = readFileSync(join(FIXTURES, 'generated-v1.0.0.toml'), 'utf-8');
  const values: CompleteConfigValues = {
    instanceDir: '/srv/fixture/instance', workspaceRoot: '/srv/fixture/code', managedRepos: [], host: '127.0.0.1',
    port: 7665, token: FAKE_TOKEN, runtime: 'claude-code', model: 'default', thinkingLevel: 'default', roles: {},
  };
  const generated = renderReferenceConfig(values);
  const SECOND = DEFAULT_UPGRADES[1] as DefaultUpgrade;

  /** A registry entry that only adds these settings. */
  const adding = (...keys: readonly string[]): DefaultUpgrade => ({
    version: 1,
    description: 'Settings added for this case',
    when: [],
    set: [],
    add: keys.map((key) => ({ key, name: `the ${key.replaceAll('.', ' ')} setting` })),
  });
  const STAMP = `${STAMP_LINE}\n`;

  /** The generator's lines from the one starting with `from` through the one
   * starting with `through`, as the step adds them: commented out. */
  function generatedLines(from: string, through: string, text = generated): string {
    const lines = text.split('\n');
    const start = lines.findIndex((line) => line.startsWith(from));
    const end = lines.findIndex((line, at) => at >= start && line.startsWith(through));
    expect(start, from).toBeGreaterThanOrEqual(0);
    expect(end, through).toBeGreaterThanOrEqual(start);
    return lines.slice(start, end + 1).map((line) => (line === '' || line.startsWith('#') ? line : `# ${line}`)).join('\n');
  }

  /** Every table and key a text names, active or commented out, dotted. */
  function settingsIn(text: string): readonly string[] {
    const found = new Set<string>();
    const walk = (node: Record<string, unknown>, prefix: readonly string[]): void => {
      for (const [key, value] of Object.entries(node)) {
        const path = [...prefix, key];
        found.add(path.join('.'));
        if (typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)) {
          walk(value as Record<string, unknown>, path);
        }
      }
    };
    let table: readonly string[] = [];
    for (const raw of text.split(/\r?\n/u)) {
      const line = raw.replace(/^(?:\s*#)+\s*/u, '').trim();
      let parsed: Record<string, unknown>;
      try {
        parsed = parse(line);
      } catch {
        continue;
      }
      if (!line.startsWith('[')) {
        walk(parsed, table);
        continue;
      }
      const path: string[] = [];
      for (let node: unknown = parsed; typeof node === 'object' && node !== null && Object.keys(node).length === 1;) {
        const [key] = Object.keys(node) as [string];
        path.push(key);
        node = (node as Record<string, unknown>)[key];
      }
      table = path;
      path.forEach((_, at) => found.add(path.slice(0, at + 1).join('.')));
    }
    return [...found].sort();
  }

  /** The lines of a list file that are not comments. */
  const entries = (text: string): readonly string[] => text.split('\n').filter((line) => line !== '' && !line.startsWith('#'));

  /** Each upgrade's own list of the settings it adds: upgrade-<version>.txt. */
  function upgradeLists(): ReadonlyMap<number, readonly string[]> {
    return new Map(readdirSync(FIXTURES).flatMap((name) => {
      const version = /^upgrade-(\d+)\.txt$/u.exec(name)?.[1];
      return version === undefined ? [] : [[Number(version), entries(readFileSync(join(FIXTURES, name), 'utf-8'))] as const];
    }));
  }

  /** never-added.txt: settings no upgrade adds, each with its reason. */
  const NEVER = new Map(entries(readFileSync(join(FIXTURES, 'never-added.txt'), 'utf-8')).map((line) => {
    const [path, reason] = line.split(' - ') as [string, string];
    return [path, reason] as const;
  }));

  /** A shipped upgrade's list never changes: a file stamped with it never runs
   * it again. The digest of each list's lines; refresh one only for an upgrade
   * that is in no release yet. */
  const FROZEN_LISTS: ReadonlyMap<number, string> = new Map([
    [2, '776f2121407536f87b591138d27f8667dc544d2828ab08e82ce5d62311327112'],
    [3, '81c7665cb626cbb17141ede8dbbc0c20fb3df114ee042826c8a8cf4cb6092be3'],
    [4, '9151ed871bd6d2f811b306062293c28ee97a1a85ec92d726639bf5ee989faa38'],
    [5, '82a34545320838c2165e2e0cfa9624a1a87e3e591c887c8201b53b25ad1b209d'],
  ]);
  const digest = (list: readonly string[]): string => createHash('sha256').update(list.join('\n')).digest('hex');

  /** What is wrong between the generated file, the lists and the registry. */
  function settingsProblems(
    text: string,
    upgrades: readonly DefaultUpgrade[],
    lists = upgradeLists(),
    frozen = FROZEN_LISTS,
    never: ReadonlyMap<string, string> = NEVER,
  ): readonly string[] {
    const written = settingsIn(text);
    const oldest = new Set(settingsIn(OLDEST));
    const covers = (upgrade: DefaultUpgrade, path: string): boolean =>
      (upgrade.add ?? []).some(({ key }) => path === key || path.startsWith(`${key}.`));
    const listedIn = (path: string): boolean => [...lists.values()].some((list) => list.includes(path));
    const problems: string[] = [];
    for (const path of written.filter((setting) => !oldest.has(setting) && !listedIn(setting) && !never.has(setting))) {
      problems.push(
        `the generated config.toml writes ${path}, which no default upgrade adds to an existing file: name it in the ` +
          '`add` list of a new DEFAULT_UPGRADES entry with the next version in src/config-defaults.ts (its table when its ' +
          'whole section is new, else the key), with plain words for the owner, and list it in that upgrade\'s own ' +
          'test/fixtures/config-defaults/upgrade-<version>.txt (docs/CONFIG.md, "New settings for existing installs")',
      );
    }
    const adding = upgrades.filter((upgrade) => (upgrade.add ?? []).length > 0);
    for (const [version, list] of lists) {
      const upgrade = adding.find((candidate) => candidate.version === version);
      if (upgrade === undefined) {
        problems.push(`upgrade-${String(version)}.txt is the list of upgrade ${String(version)}, which adds no settings`);
        continue;
      }
      for (const path of list.filter((setting) => written.includes(setting) && !covers(upgrade, setting))) {
        problems.push(`upgrade-${String(version)}.txt lists ${path}, but upgrade ${String(version)} adds neither the setting nor its section`);
      }
      const pinned = frozen.get(version);
      if (pinned === undefined) {
        problems.push(`upgrade-${String(version)}.txt has no digest in FROZEN_LISTS in test/config-defaults.test.ts: pin '${digest(list)}'`);
      } else if (pinned !== digest(list)) {
        problems.push(
          `upgrade-${String(version)}.txt changed, but a file stamped ${String(version)} never runs upgrade ${String(version)} ` +
            'again, so a setting listed there now never reaches it: name the setting in a new DEFAULT_UPGRADES entry with ' +
            `the next version and its own list instead. Only if upgrade ${String(version)} is in no release yet, refresh its ` +
            `digest in FROZEN_LISTS in test/config-defaults.test.ts to '${digest(list)}'`,
        );
      }
    }
    for (const version of frozen.keys()) {
      if (!lists.has(version)) problems.push(`FROZEN_LISTS pins upgrade ${String(version)}, which has no upgrade-${String(version)}.txt`);
    }
    for (const upgrade of adding) {
      const list = lists.get(upgrade.version) ?? [];
      for (const { key } of upgrade.add ?? []) {
        if (!list.includes(key)) problems.push(`upgrade ${String(upgrade.version)} adds ${key}, which upgrade-${String(upgrade.version)}.txt does not list`);
      }
    }
    for (const path of never.keys()) {
      for (const upgrade of adding.filter((candidate) => covers(candidate, path))) {
        problems.push(`never-added.txt says ${path} is never added, but upgrade ${String(upgrade.version)} adds it`);
      }
    }
    for (const upgrade of upgrades) {
      for (const { key } of upgrade.remove ?? []) {
        if (written.includes(key)) {
          problems.push(`the generated config.toml writes ${key}, which upgrade ${String(upgrade.version)} takes out of existing files: ` +
            'stop writing it in src/config-reference.ts');
        }
      }
    }
    return problems;
  }

  /** Whether `inner` is `outer` with lines taken out, the order kept. */
  function keepsEveryLine(outer: string, inner: string): boolean {
    const lines = outer.split('\n');
    let at = 0;
    for (const line of inner.split('\n')) {
      while (at < lines.length && lines[at] !== line) at += 1;
      if (at === lines.length) return false;
      at += 1;
    }
    return true;
  }

  it('adds what the oldest generated file lacks once, as comments, and the file reads exactly as before', () => {
    const at = instance(OLDEST);
    const report = applied(runConfigDefaultsStep({ env: at.env, home: '/home/tester', now: NOW }));
    const after = readFileSync(at.file, 'utf-8');
    // Stamped past every upgrade, so a later one does not break this case.
    const latest = latestDefaultsVersion();
    expect(parse(after)).toEqual({ ...parse(OLDEST), defaults_version: latest });
    expect(loadConfig(at.env, '/home/tester')).toEqual({ ...loadConfig(at.env, '/home/tester', OLDEST), defaultsVersion: latest });
    // Every old line is still there, in order; every new one but the stamp is a comment or blank.
    expect(keepsEveryLine(after, OLDEST)).toBe(true);
    const fresh = after.split('\n').filter((line) => !OLDEST.split('\n').includes(line) && !line.startsWith('defaults_version = '));
    expect(fresh.filter((line) => line !== '' && !line.startsWith('#'))).toEqual([]);
    // The file now names every setting a new install has, but those never added.
    const never = [...NEVER.keys()];
    expect(settingsIn(generated).filter((path) => !settingsIn(after).includes(path))).toEqual(never.filter((path) => path !== 'defaults_version'));
    // A key of a section the file has goes to the end of that section, in the generator's words.
    expect(after).toContain(`frame_log_keep = 3\n${generatedLines('# Gru awareness wake policy', 'morning_digest_gap_ms')}\n\n[worktrees]\n`);
    // A whole section goes to the end of the file.
    expect(after).toContain(`\n\n${generatedLines('# [merge]', '# my-app = ["payments"')}\n`);
    expect(after).toContain(`\n\n${generatedLines('# [game_dev]', '# thinking_level = "default"')}\n`);
    expect(after).not.toMatch(/^#?\s*\[profiles\./mu);
    // Upgrade 6 retired Jev's section: upgrade 2 no longer adds it, and there is none to take out.
    expect(after).not.toMatch(/decisions|\bJev\b/u);
    const bySecond = report.added.filter((setting) => setting.version === SECOND.version);
    expect(bySecond.map((setting) => setting.key)).toEqual(SECOND.add?.map((setting) => setting.key).filter((key) =>
      !['silas.unchanged_rewake_ms', 'silas.poll_interval_ms', 'silas.autopilot', 'silas.autopilot.default_mode',
        'silas.autopilot.rules.verification-repair', 'provider_recovery.claude_native', 'roll.restart_on_freeze',
        'merge.wait', 'verify.long_scopes', 'decisions'].includes(key)));
    expect(report.changes).toEqual([]);
    expect(report.removed).toEqual([]);
    expect(report.unremoved).toEqual([]);

    // Once: the next start has nothing to do, and the same entry over the new text adds nothing.
    expect(runConfigDefaultsStep({ env: at.env, home: '/home/tester', now: NOW })).toEqual({ status: 'nothing-to-do' });
    const again = planDefaultUpgrades(after.replace(`defaults_version = ${String(latest)}`, 'defaults_version = 1'), { env: at.env, home: '/home/tester', now: NOW });
    expect(again).toMatchObject({ status: 'rewrite', report: { added: [] } });
  });

  it('adds the nested task-profile comments to a file that already has [game_dev]', () => {
    const before = 'workspace_root = "/srv/fixture/code"\nmanaged_repos = ["my-game"]\n[game_dev]\nrepos = ["my-game"]\n';
    const at = instance(before);
    const report = applied(runConfigDefaultsStep({ env: at.env, home: '/home/tester', now: NOW }));
    expect(report.added.filter((setting) => setting.version === 3).map((setting) => setting.key)).toEqual(['game_dev.profiles']);
    const after = readFileSync(at.file, 'utf-8');
    expect(after).toContain('workspace_root = "/srv/fixture/code"\nmanaged_repos = ["my-game"]\n');
    expect(after).toContain('[game_dev]\nrepos = ["my-game"]\n');
    expect(after).toContain('# [game_dev.profiles.designer]');
    expect(after).not.toMatch(/^#?\s*\[profiles\./mu);
  });

  it('never adds a deleted block or line again', () => {
    const at = instance(OLDEST);
    applied(runConfigDefaultsStep({ env: at.env, home: '/home/tester', now: NOW }));
    const added = readFileSync(at.file, 'utf-8');
    const merge = generatedLines('# [merge]', '# my-app = ["payments"');
    // v1.0.0's file runs on pi, and the role line names its own runtime.
    const roles = '# margo = "pi"\n';
    expect(added).toContain(merge);
    expect(added).toContain(roles);
    const trimmed = added.replace(`\n${merge}\n`, '\n').replace(roles, '');
    writeFileSync(at.file, trimmed);
    expect(runConfigDefaultsStep({ env: at.env, home: '/home/tester', now: NOW })).toEqual({ status: 'nothing-to-do' });
    expect(readFileSync(at.file, 'utf-8')).toBe(trimmed);
  });

  it("adds a key at the end of the owner's own section, in the generator's words, and leaves the owner's lines as they are", () => {
    const before = '[roll]\ndrain_timeout_ms = 0 # mine\n\n# about the next one\n[merge]\nauto = "off"\n';
    const at = instance(before);
    const report = applied(step(at, { upgrades: [adding('roll.restart_on_freeze', 'merge', 'merge.wait')] }));
    expect(readFileSync(at.file, 'utf-8')).toBe(
      `${STAMP}[roll]\ndrain_timeout_ms = 0 # mine\n${generatedLines('# Restart the service by itself', 'restart_on_freeze')}\n` +
        `\n# about the next one\n[merge]\nauto = "off"\n\n${generatedLines('# [merge.wait]', '# my-app = ["payments"')}\n`,
    );
    // [merge] is the owner's: only its new sub-table is added.
    expect(report.added.map((setting) => setting.key)).toEqual(['roll.restart_on_freeze', 'merge.wait']);
  });

  it('leaves alone a setting the file has commented out, or spells another way, and one whose place is in doubt', () => {
    const forms: Record<string, string> = {
      'a commented section': '# [merge]\n# auto = "off"\n[roll]\n# restart_on_freeze = false\n',
      'commented with no space': '#[merge]\n[roll]\n#restart_on_freeze=false\n',
      'dotted keys at the top': 'merge.auto = "off"\nroll.restart_on_freeze = false\n',
      'inline tables': 'merge = { auto = "off" }\nroll = { restart_on_freeze = false }\n',
      'quoted names': '["merge"]\nauto = "off"\n["roll"]\n"restart_on_freeze" = false\n',
      'a commented inline table': '# merge = { auto = "off" }\n[roll]\n# restart_on_freeze = { }\n',
      'a section spelled only inline, so the key has no place': 'merge = { auto = "off" }\nroll = { drain_timeout_ms = 0 }\n',
      'a commented section written twice, so its place is in doubt': '# [merge]\n# [roll]\n# drain_timeout_ms = 0\n# [roll]\n',
      'a commented key whose value TOML refuses': '# [merge]\n[roll]\n# restart_on_freeze = only when I say\n',
    };
    for (const [name, before] of Object.entries(forms)) {
      const at = instance(before);
      const report = applied(step(at, { upgrades: [adding('merge', 'roll.restart_on_freeze')] }));
      expect(report.added, name).toEqual([]);
      const after = readFileSync(at.file, 'utf-8');
      expect(after.replace(STAMP, ''), name).toBe(before);
    }
    // A sentence that mentions a section is not the section.
    const mention = instance('# [merge] is explained in the docs\n[roll]\n# see restart_on_freeze in the docs\n');
    expect(applied(step(mention, { upgrades: [adding('merge', 'roll.restart_on_freeze')] })).added.map((setting) => setting.key))
      .toEqual(['roll.restart_on_freeze', 'merge']);
  });

  it('keeps CRLF line endings, and ends a file that had no final newline', () => {
    const crlf = instance('[roll]\r\ndrain_timeout_ms = 0\r\n');
    applied(step(crlf, { upgrades: [adding('roll.restart_on_freeze', 'ledger')] }));
    const expected = `${STAMP}[roll]\ndrain_timeout_ms = 0\n${generatedLines('# Restart the service by itself', 'restart_on_freeze')}\n\n` +
      `${generatedLines('[ledger]', 'copy_before_migration')}\n`;
    expect(readFileSync(crlf.file, 'utf-8')).toBe(expected.replaceAll('\n', '\r\n'));

    const open = instance('[roll]\ndrain_timeout_ms = 0');
    applied(step(open, { upgrades: [adding('roll.restart_on_freeze', 'ledger')] }));
    expect(readFileSync(open.file, 'utf-8')).toBe(expected);
  });

  it("reads a commented-out runtime block's lines one level shallower under an active header, and names the file's own runtime", () => {
    const before = '[runtimes]\ndefault = "pi"\n\n[runtimes.roles]\n# gru = "pi"\n\n[runtimes.claude-code]\nmodel = "opus"\n\n# [runtimes.pi]\n# # model = "default"\n';
    const at = instance(before);
    applied(step(at, { upgrades: [adding('runtimes.roles.margo', 'runtimes.claude-code.mcp', 'runtimes.pi.model_refresh')] }));
    const after = readFileSync(at.file, 'utf-8');
    const mcp = generatedLines('# # MCP servers', '# # mcp =');
    expect(after).toBe(
      `${STAMP}[runtimes]\ndefault = "pi"\n\n[runtimes.roles]\n# gru = "pi"\n# margo = "pi"\n\n` +
        `[runtimes.claude-code]\nmodel = "opus"\n${mcp.replaceAll('# # ', '# ')}\n\n` +
        `# [runtimes.pi]\n# # model = "default"\n${generatedLines('# # On an unknown model', '# # model_refresh =')}\n`,
    );
  });

  it('adds nothing that would mislead with its # removed: no secret, no path of this machine, no chosen value', () => {
    const at = instance(OLDEST);
    applied(runConfigDefaultsStep({ env: at.env, home: '/home/tester', now: NOW }));
    const after = readFileSync(at.file, 'utf-8');
    // Left out: [env], whose only line is a secret, and the list of
    // repositories the owner chose. Every other setting the file lacked is added.
    const oldest = settingsIn(OLDEST);
    expect(settingsIn(generated).filter((path) => !oldest.includes(path) && !settingsIn(after).includes(path)))
      .toEqual(['env', 'env.GITLAB_TOKEN', 'managed_repos']);
    const fresh = after.split('\n').filter((line) => !OLDEST.split('\n').includes(line)).join('\n');
    for (const local of [at.dir, '/home/tester', 'replace-locally', '# [env]']) expect(fresh).not.toContain(local);
    // An example says it is one, right above it, and a suggestion says so in its explanation.
    const lines = after.split('\n');
    for (const example of ['# my-site = "off"', '# my-app = ["payments", "*.sql"]', '# [pacing.providers."<provider-id>"]']) {
      expect(lines[lines.indexOf(example) - 1], example).toMatch(/for example|^# example:$/iu);
    }
    expect(fresh).toContain('# Enabled by default with unlimited admission caps. Suggested starting\n# point: cap minion and review turns at 3;');
    for (const key of ['auth.token', 'env.GITLAB_TOKEN', 'defaults_version']) {
      expect(() => assertDefaultUpgrades([adding(key)]), key).toThrow(/never the stamp or a secret-looking key/u);
    }
    expect(() => assertDefaultUpgrades([adding('vector', 'vector')])).toThrow(/once/u);
  });

  it('changes nothing and says so by name when the file cannot be written', () => {
    const at = instance(OLDEST);
    const rig = ledgerRig();
    const outcome = runConfigDefaultsStep({
      env: at.env, home: '/home/tester', now: NOW, ops: { rename: () => { throw new Error('injected: read-only disk'); } },
    });
    expect(outcome).toMatchObject({ status: 'failed', error: 'ConfigDefaultsError', code: 'write', detail: expect.stringContaining('read-only disk') });
    expectUntouched(at, OLDEST);
    rig.tell(at, outcome);
    expect(rig.lines).toEqual([expect.stringContaining('new default settings not applied — config.toml left unchanged; retried at the next start')]);
    expect(rig.events()).toEqual([]);
    expect(rig.notices()).toEqual([]);
  });

  it('names the added settings in plain words in one feed line, also when the same start changed a value', () => {
    const rig = ledgerRig();
    const at = instance(OLDEST);
    rig.tell(at, runConfigDefaultsStep({ env: at.env, home: '/home/tester', now: NOW }));
    const [notice, ...others] = rig.notices();
    expect(others).toEqual([]);
    const title = notice?.title ?? '';
    expect(title.startsWith('GC wrote these settings into your config file as comments: ')).toBe(true);
    expect(title.endsWith('. The comments change nothing: GC goes on using the same values for them.')).toBe(true);
    // Upgrade 2's names, each once and in the generator's order; a later upgrade may add more.
    const added = rig.events()[0]?.['added'] as readonly { readonly version: number; readonly key: string }[];
    const bySecond = added.filter((setting) => setting.version === SECOND.version);
    const names = [...new Set(bySecond.map(({ key }) => SECOND.add?.find((setting) => setting.key === key)?.name ?? key))];
    // Jev decisions is no longer added (upgrade 6 retired it).
    expect(names).toHaveLength(22);
    expect(names).not.toContain('Jev decisions');
    const places = names.map((name) => title.indexOf(`${name}`));
    expect(places.every((place, index) => place > 0 && place > (places[index - 1] ?? 0))).toBe(true);
    expect(title).toContain("Margo's settings, Pi's model list refresh, ");
    // No count: a name can cover several keys, and the event lists each key.
    expect(title).not.toMatch(/\d/u);
    expect(title).not.toMatch(/switched off|turned off/u);
    expect(title).toContain("Silas's follow-up on reviews and pull requests, ");
    assertOwnerFacingText('title', title);
    expect(notice?.detail).toContain("Each setting line shows GC's default, a suggestion or an example, and its explanation says which.");
    expect(notice?.detail).toContain('To change one, remove the # in front of its setting line');
    expect(notice?.detail).toContain('Lines you delete are not added again');
    expect(bySecond).toHaveLength(33);
    expect(bySecond).toContainEqual({ version: 2, key: 'merge' });
    expect(rig.rang).toEqual([]);

    // One setting, and a start that also changed a value: the line stays true.
    const both = instance('[silas.autopilot]\nenabled = false\ndefault_mode = "dry-run"\n');
    const report = applied(step(both, { upgrades: [AUTOPILOT, { ...adding('ledger'), version: 2, add: [{ key: 'ledger', name: 'the ledger copy before an update' }] }] }));
    const mixed = configDefaultsNotice(report);
    expect(mixed.title).toBe('This update changed some of your settings to the new recommended values');
    expect(mixed.detail).toContain('GC wrote these settings into your config file as comments: the ledger copy before an update. The comments change nothing: GC goes on using the same values for them.');
  });

  it('fails while the generated file writes a section an upgrade takes out of existing files', () => {
    expect(settingsProblems(generated, DEFAULT_UPGRADES)).toEqual([]);
    // The generator as it was before Jev was removed.
    const withJev = readFileSync(join(FIXTURES, 'generated-with-jev.toml'), 'utf-8');
    expect(settingsProblems(withJev, DEFAULT_UPGRADES)).toEqual([
      'the generated config.toml writes decisions, which upgrade 6 takes out of existing files: stop writing it in src/config-reference.ts',
    ]);
  });

  it('fails while the generated file writes a setting no entry adds, and says what to do', () => {
    expect(settingsProblems(generated, DEFAULT_UPGRADES)).toEqual([]);
    // The generator learns a setting, a section and a key of a section an entry adds whole.
    const learned = `${generated}\n[newer]\nlimit = 1\n`.replace('\nmax_raids_per_day = ', '\nmax_raids_per_week = 1\nmax_raids_per_day = ');
    expect(settingsProblems(learned, DEFAULT_UPGRADES)).toEqual([
      'the generated config.toml writes newer, which no default upgrade adds to an existing file: name it in the ' +
        '`add` list of a new DEFAULT_UPGRADES entry with the next version in src/config-defaults.ts (its table when its ' +
        'whole section is new, else the key), with plain words for the owner, and list it in that upgrade\'s own ' +
        'test/fixtures/config-defaults/upgrade-<version>.txt (docs/CONFIG.md, "New settings for existing installs")',
      expect.stringMatching(/^the generated config\.toml writes newer\.limit,/u),
      expect.stringMatching(/^the generated config\.toml writes vector\.max_raids_per_week,/u),
    ]);
    // A list or a registry that disagrees is caught too.
    const lists = new Map(upgradeLists());
    lists.set(2, [...(lists.get(2) ?? []).filter((path) => path !== 'roll.restart_on_freeze'), 'auth.token']);
    lists.set(6, ['lessons']);
    const never = new Map([...NEVER, ['merge', 'a case']]);
    expect(settingsProblems(generated, DEFAULT_UPGRADES, lists, new Map([...FROZEN_LISTS, [7, 'a digest']]), never)).toEqual([
      expect.stringMatching(/^the generated config\.toml writes roll\.restart_on_freeze, which no default upgrade adds/u),
      'upgrade-2.txt lists auth.token, but upgrade 2 adds neither the setting nor its section',
      expect.stringMatching(/^upgrade-2\.txt changed, but a file stamped 2 never runs upgrade 2 again/u),
      'upgrade-6.txt is the list of upgrade 6, which adds no settings',
      'FROZEN_LISTS pins upgrade 7, which has no upgrade-7.txt',
      'upgrade 2 adds roll.restart_on_freeze, which upgrade-2.txt does not list',
      'never-added.txt says merge is never added, but upgrade 2 adds it',
    ]);
  });

  it('fails when a setting is listed with an upgrade that already shipped, which a file stamped with it never runs again', () => {
    // The generator learns a key under [merge], a section upgrade 2 adds whole.
    const made = 'made_up_for_this_case';
    const learned = generated.replace('\n# auto = "low-risk"\n', `\n# auto = "low-risk"\n# ${made} = false\n`);
    expect(learned).not.toBe(generated);
    const lists = new Map(upgradeLists());
    const second = [...(lists.get(2) ?? []), `merge.${made}`];
    expect(settingsProblems(learned, DEFAULT_UPGRADES, new Map([...lists, [2, second]]))).toEqual([
      'upgrade-2.txt changed, but a file stamped 2 never runs upgrade 2 again, so a setting listed there now never ' +
        'reaches it: name the setting in a new DEFAULT_UPGRADES entry with the next version and its own list instead. ' +
        'Only if upgrade 2 is in no release yet, refresh its digest in FROZEN_LISTS in test/config-defaults.test.ts to ' +
        `'${digest(second)}'`,
    ]);
    // The right way: the next upgrade, its own list and its pin.
    const next = latestDefaultsVersion() + 1;
    const setting = { key: `merge.${made}`, name: 'a setting made up for this case' };
    const upgrade: DefaultUpgrade = { version: next, description: 'Settings added for this case', when: [], set: [], add: [setting] };
    const withNext = new Map([...lists, [next, [setting.key]]]);
    expect(settingsProblems(learned, [...DEFAULT_UPGRADES, upgrade], withNext)).toEqual([
      `upgrade-${String(next)}.txt has no digest in FROZEN_LISTS in test/config-defaults.test.ts: pin '${digest([setting.key])}'`,
    ]);
    const pins = new Map([...FROZEN_LISTS, [next, digest([setting.key])]]);
    expect(settingsProblems(learned, [...DEFAULT_UPGRADES, upgrade], withNext, pins)).toEqual([]);
    // And a file stamped 2 gets the key from that upgrade, under its commented-out [merge].
    const stamped = addSettings('# [merge]\n# auto = "low-risk"\n', [{ ...setting, version: next }], learned);
    expect(stamped.text).toContain(`# auto = "low-risk"\n# ${made} = false\n`);
  });
});

describe("the sixth default upgrade: Jev's section taken out (owner ruling 2026-12-19)", () => {
  const FIXTURES = join(import.meta.dirname, 'fixtures', 'config-defaults');
  /** What the generator wrote just before Jev was removed (stamped 5), with
   * the values of the second upgrade's cases. */
  const WITH_JEV = readFileSync(join(FIXTURES, 'generated-with-jev.toml'), 'utf-8');
  const SIXTH = DEFAULT_UPGRADES.find((upgrade) => upgrade.version === 6) as DefaultUpgrade;
  /** The registry up to this upgrade, so a later one does not change these cases. */
  const THROUGH_SIXTH = DEFAULT_UPGRADES.filter((upgrade) => upgrade.version <= 6);
  const run = (at: Instance): DefaultsStepOutcome =>
    runConfigDefaultsStep({ upgrades: THROUGH_SIXTH, env: at.env, home: '/home/tester', now: NOW });
  const BACKUP_6 = 'config.toml.before-defaults-6-20261129T123456789Z';
  /** The generated block, from its banner to the end of the file. */
  const JEV_BLOCK = WITH_JEV.slice(WITH_JEV.indexOf('# ── Jev decisions'));
  /** The block as upgrade 2 added it to an older file: commented out. */
  const commentedOut = (text: string): string =>
    text.split('\n').map((line) => (line === '' || line.startsWith('#') ? line : `# ${line}`)).join('\n');
  const NOTE = 'Keys you saved for Jev stay in the credentials folder of the Gru Command folder; delete them if you no longer use them.';

  it('is an entry that only takes the section out', () => {
    expect(SIXTH).toEqual({
      version: 6,
      description: "Jev's settings are removed from your config file",
      when: [],
      set: [],
      remove: [{ key: 'decisions', name: 'Jev decisions', note: NOTE }],
    });
    expect(JEV_BLOCK.startsWith('# ── Jev decisions (optional) ──')).toBe(true);
    expect(JEV_BLOCK.endsWith('# Must stay true; config validation rejects false.\n\n')).toBe(true);
  });

  it('takes the generated block out of a file written before the removal, every other byte kept, the old file beside it', () => {
    const at = instance(WITH_JEV);
    const report = applied(run(at));
    const after = readFileSync(at.file, 'utf-8');
    expect(after).toBe(WITH_JEV.slice(0, WITH_JEV.indexOf('\n\n# ── Jev decisions') + 1).replace('\ndefaults_version = 5\n', '\ndefaults_version = 6\n'));
    // Only a comment of another section still names it: the step takes out
    // the section and nothing of the owner's around it.
    expect(after.split('\n').filter((line) => /decisions|\bJev\b/u.test(line))).toEqual([
      '# Decision provider profiles are unrelated: decisions.providers.<name> and decisions.surfaces (see below).',
    ]);
    expect(readFileSync(join(at.dir, BACKUP_6), 'utf-8')).toBe(WITH_JEV);
    expect(report).toMatchObject({ fromVersion: 5, version: 6, changes: [], skipped: [], added: [], unremoved: [], backup: BACKUP_6 });
    expect(report.removed.map(({ version, key }) => ({ version, key }))).toEqual([{ version: 6, key: 'decisions' }]);
    // The service reads the same settings as before, less the ignored section.
    const before = loadConfig(at.env, '/home/tester', WITH_JEV);
    expect(before.retiredSections).toEqual(['decisions']);
    expect(loadConfig(at.env, '/home/tester')).toEqual({ ...before, retiredSections: [], defaultsVersion: 6 });
    // Once: the next start has nothing to do.
    expect(run(at)).toEqual({ status: 'nothing-to-do' });
  });

  it('takes out the commented-out block upgrade 2 added, and keeps the lines around it byte for byte', () => {
    const head = [
      '# My own note at the top.',
      'workspace_root = "/srv/fixture/code"',
      'defaults_version = 5',
      '',
      '[chat]',
      '# My note about chat.',
      'frame_log_keep = 3',
      '',
    ].join('\n');
    const tail = [
      '# My note about provider recovery, right above it.',
      '[provider_recovery]',
      'enabled = false # kept with its comment',
      '',
    ].join('\n');
    const text = `${head}\n${commentedOut(JEV_BLOCK)}\n${tail}`;
    const at = instance(text);
    const report = applied(run(at));
    expect(readFileSync(at.file, 'utf-8')).toBe(`${head.replace('defaults_version = 5', 'defaults_version = 6')}\n${tail}`);
    expect(report.removed.map(({ key }) => key)).toEqual(['decisions']);
    expect(readFileSync(join(at.dir, BACKUP_6), 'utf-8')).toBe(text);
  });

  it('takes out a section in the middle, its own comments with it, and leaves the next section its comment', () => {
    const text = [
      'workspace_root = "/srv/fixture/code"',
      'defaults_version = 5',
      '',
      '[decisions.jev]',
      'enabled = true # I tried Jev once',
      '# A note inside the section.',
      'model = "typesafe/jev-1.13-20260917"',
      '',
      '# [decisions.providers.local]',
      '# protocol = "systemone"',
      '',
      '[decisions.thresholds.destructive]',
      'require_confirm_on_act = false',
      '',
      '# Owner note about provider recovery.',
      '[provider_recovery]',
      'enabled = false',
      '',
    ].join('\n');
    const at = instance(text);
    applied(run(at));
    expect(readFileSync(at.file, 'utf-8')).toBe([
      'workspace_root = "/srv/fixture/code"',
      'defaults_version = 6',
      '',
      '# Owner note about provider recovery.',
      '[provider_recovery]',
      'enabled = false',
      '',
    ].join('\n'));
  });

  it('keeps Windows line ends', () => {
    const text = 'workspace_root = "/srv/fixture/code"\r\ndefaults_version = 5\r\n\r\n[provider_recovery]\r\nenabled = false\r\n\r\n[decisions.jev]\r\nenabled = false\r\n';
    const at = instance(text);
    applied(run(at));
    expect(readFileSync(at.file, 'utf-8')).toBe('workspace_root = "/srv/fixture/code"\r\ndefaults_version = 6\r\n\r\n[provider_recovery]\r\nenabled = false\r\n');
  });

  it('leaves a section written as dotted keys or an inline table, says so, and the file still loads', () => {
    for (const form of ['decisions.jev.enabled = true', 'decisions = { jev = { enabled = true } }']) {
      const text = `workspace_root = "/srv/fixture/code"\ndefaults_version = 5\n${form}\n\n[provider_recovery]\nenabled = false\n`;
      const at = instance(text);
      const rig = ledgerRig();
      const outcome = run(at);
      const report = applied(outcome);
      // Only the stamp moved: the section is still there, still ignored.
      expect(readFileSync(at.file, 'utf-8'), form).toBe(text.replace('defaults_version = 5', 'defaults_version = 6'));
      expect(report.removed, form).toEqual([]);
      expect(report.unremoved.map(({ version, key }) => ({ version, key })), form).toEqual([{ version: 6, key: 'decisions' }]);
      expect(loadConfig(at.env, '/home/tester').retiredSections, form).toEqual(['decisions']);
      rig.tell(at, outcome);
      const [notice, ...others] = rig.notices();
      expect(others).toEqual([]);
      expect(notice?.title).toBe('Settings GC no longer has are still in your settings file');
      expect(notice?.detail).toContain('Not taken out: Jev decisions, the [decisions] section. config.toml writes it in a form GC cannot take out safely. ' +
        'GC ignores it; delete it by hand when you like.');
      expect(notice?.detail).toContain(NOTE);
      expect(rig.rang).toEqual([]);
    }
  });

  it('a file that never had the section is only stamped, and nothing is said on the board', () => {
    const text = 'workspace_root = "/srv/fixture/code"\ndefaults_version = 5\n# decisions.jev.enabled = true was here once\n';
    const at = instance(text);
    const rig = ledgerRig();
    const outcome = run(at);
    expect(applied(outcome)).toMatchObject({ removed: [], unremoved: [] });
    expect(readFileSync(at.file, 'utf-8')).toBe(text.replace('defaults_version = 5', 'defaults_version = 6'));
    rig.tell(at, outcome);
    expect(rig.notices()).toEqual([]);
  });

  it('names what it took out on the board once, with where the saved keys are, and never rings', () => {
    const at = instance(WITH_JEV);
    const rig = ledgerRig();
    rig.tell(at, run(at));
    rig.tell(at, run(at));
    expect(rig.events()).toEqual([{
      version: 6,
      from_version: 5,
      changes: [],
      skipped: [],
      added: [],
      removed: [{ version: 6, key: 'decisions' }],
      unremoved: [],
      backup: BACKUP_6,
    }]);
    const [notice, ...others] = rig.notices();
    expect(others).toEqual([]);
    expect(notice).toMatchObject({ routing: 'fyi', severity: 'info' });
    expect(notice?.title).toBe('GC took these settings out of your config file: Jev decisions. GC no longer has them, so they did nothing.');
    assertOwnerFacingText('title', notice?.title ?? '');
    for (const term of OWNER_BANNED_TERMS) {
      expect(`${notice?.title} ${notice?.detail}`).not.toMatch(new RegExp(`\\b${term}(?:s|es)?\\b`, 'iu'));
    }
    expect(notice?.detail).toContain(NOTE);
    expect(notice?.detail).toContain(`Your previous file was kept beside it as ${BACKUP_6}.`);
    expect(rig.rang).toEqual([]);
  });

  it('a section put back by hand after it was taken out stays, ignored, and is not taken out again', () => {
    const stripped = WITH_JEV.slice(0, WITH_JEV.indexOf('\n\n# ── Jev decisions') + 1).replace('\ndefaults_version = 5\n', '\ndefaults_version = 6\n');
    const text = `${stripped}\n[decisions.jev]\nenabled = true\n`;
    const at = instance(text);
    expect(run(at)).toEqual({ status: 'nothing-to-do' });
    expectUntouched(at, text);
    expect(loadConfig(at.env, '/home/tester').retiredSections).toEqual(['decisions']);
  });

  it('never adds a section a later upgrade removed, and the registry refuses one added again or removed unsafely', () => {
    // A file stamped before upgrade 2 does not get Jev's section from it.
    const at = instance('workspace_root = "/srv/fixture/code"\ndefaults_version = 1\n');
    const report = applied(run(at));
    expect(report.added.map(({ key }) => key)).not.toContain('decisions');
    expect(readFileSync(at.file, 'utf-8')).not.toMatch(/decisions|\bJev\b/u);
    // A remove-only entry is a valid one.
    const removing = (key: string, name = 'an old section', note?: string): DefaultUpgrade => ({
      version: 1, description: 'A section taken out for this case', when: [], set: [],
      remove: [{ key, name, ...(note === undefined ? {} : { note }) }],
    });
    expect(() => assertDefaultUpgrades([removing('old')])).not.toThrow();
    for (const bad of [removing('auth'), removing('defaults_version'), removing('old', ' '), removing('old..table'), removing('old', 'an old section', '')]) {
      expect(() => assertDefaultUpgrades([bad]), JSON.stringify(bad.remove)).toThrow(/needs a table path and plain words, once, and never the stamp or a secret-looking table/u);
    }
    expect(() => assertDefaultUpgrades([{ ...removing('old'), remove: [{ key: 'old', name: 'a' }, { key: 'old', name: 'b' }] }])).toThrow(/once/u);
    expect(() => assertDefaultUpgrades([
      removing('old'),
      { version: 2, description: 'Settings added for this case', when: [], set: [], add: [{ key: 'old.limit', name: 'a limit' }] },
    ])).toThrow('default upgrade 2 adds old.limit, which an earlier upgrade removed');
    expect(() => assertDefaultUpgrades([{ version: 1, description: 'Nothing', when: [], set: [], remove: [] }]))
      .toThrow(/at least one value to set, setting to add or section to remove/u);
  });

  it('a record written before removals were recorded still announces', () => {
    const at = instance(OLD_FILE);
    const rig = ledgerRig();
    const outcome = step(at);
    const name = readdirSync(at.dir).find((entry) => entry.startsWith('config.toml.defaults-pending-'));
    expect(name).toBeDefined();
    const path = join(at.dir, name as string);
    const record = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    delete record['removed'];
    delete record['unremoved'];
    writeFileSync(path, JSON.stringify(record));
    rig.tell(at, outcome);
    expect(rig.notices()).toHaveLength(1);
    expect(rig.events()[0]).toMatchObject({ removed: [], unremoved: [] });
    expect(pendingRecords(at)).toEqual([]);
  });
});
