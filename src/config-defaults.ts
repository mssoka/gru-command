import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'smol-toml';
import {
  configPathFor,
  instanceDirFromEnv,
  loadConfig,
  tomlErrorSummary,
  tomlString,
  type GruCommandConfig,
} from './config.js';
import type { LedgerApi } from './ledger/api.js';
import type { LogLevel } from './logger.js';
import type { NotificationCenter } from './notifications/center.js';

/**
 * New shipped defaults for an existing instance (owner ruling 2026-11-29).
 * A generated config.toml writes every key out and an update never
 * regenerates it, so a changed default would reach new installs only. At
 * service start, before the config is loaded, each registry entry the file
 * has not been checked against is applied once, and only where the settings
 * it names still hold their old defaults. The previous file is kept beside
 * the new one. See docs/CONFIG.md.
 */

/** A value as the TOML parser yields it (tables included). */
export type DefaultValue =
  | boolean
  | number
  | string
  | readonly DefaultValue[]
  | { readonly [key: string]: DefaultValue };

export interface DefaultUpgrade {
  /** 1, 2, …, strictly increasing: the stamp `defaults_version` compares to. */
  readonly version: number;
  /** One plain sentence the owner reads. */
  readonly description: string;
  /** Every one must still hold its old default, or the whole entry is skipped:
   * the owner configured that area. A key absent from the file holds it. */
  readonly when: readonly { readonly key: string; readonly oldDefault: DefaultValue }[];
  /** Written when the entry applies; a key absent from the file is not
   * written (the code default already applies). Keys are dotted paths. */
  readonly set: readonly { readonly key: string; readonly newValue: boolean | number | string }[];
}

/** The shipped registry. A release that changes a default adds an entry here
 * with the next version; a shipped entry is never edited or renumbered. */
export const DEFAULT_UPGRADES: readonly DefaultUpgrade[] = [];

export const STAMP_KEY = 'defaults_version';
const STAMP_COMMENT = 'checked for new default settings up to this version; leave this line as it is';

/** The version a freshly generated config is stamped with. */
export function latestDefaultsVersion(upgrades: readonly DefaultUpgrade[] = DEFAULT_UPGRADES): number {
  return upgrades.at(-1)?.version ?? 0;
}

export type ConfigDefaultsErrorCode = 'registry' | 'read' | 'edit' | 'proof' | 'refused' | 'write';

/** Why the step changed nothing. The message never quotes a config value. */
export class ConfigDefaultsError extends Error {
  constructor(
    readonly code: ConfigDefaultsErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ConfigDefaultsError';
  }
}

/** One written value, already safe to log, record and show: a key whose name
 * looks secret carries {@link HIDDEN_VALUE} instead of its values. */
export interface AppliedDefault {
  readonly version: number;
  readonly description: string;
  readonly key: string;
  readonly oldValue: unknown;
  readonly newValue: unknown;
}

export interface SkippedDefault {
  readonly version: number;
  readonly description: string;
  readonly reason: string;
}

export interface DefaultsReport {
  readonly fromVersion: number;
  readonly version: number;
  readonly changes: readonly AppliedDefault[];
  readonly skipped: readonly SkippedDefault[];
  /** File name of the copy of the previous config, beside config.toml. */
  readonly backup: string;
}

export type DefaultsPlan =
  | { readonly status: 'nothing-to-do' }
  | {
      readonly status: 'rewrite';
      readonly text: string;
      readonly report: DefaultsReport;
      /** The new text as the service would load it. */
      readonly config: GruCommandConfig;
    };

export const HIDDEN_VALUE = '[hidden]';
/** Names that look secret, plus the two tables that hold nothing else safely. */
const SECRET_NAME = /token|secret|password|key/iu;
const SECRET_TABLES: ReadonlySet<string> = new Set(['auth', 'env']);

function shownValue(key: string, value: unknown): unknown {
  return SECRET_NAME.test(key) || SECRET_TABLES.has(key.split('.')[0] ?? '') ? HIDDEN_VALUE : value;
}

type TomlTable = Record<string, unknown>;

function isTable(value: unknown): value is TomlTable {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

const ABSENT = Symbol('absent');

function lookup(table: TomlTable, key: string): unknown {
  let node: unknown = table;
  for (const segment of key.split('.')) {
    if (!isTable(node) || !Object.hasOwn(node, segment)) return ABSENT;
    node = node[segment];
  }
  return node;
}

/** Set a key that `lookup` found. */
function assign(table: TomlTable, key: string, value: unknown): void {
  const segments = key.split('.');
  const leaf = segments.pop() as string;
  let node = table;
  for (const segment of segments) node = node[segment] as TomlTable;
  node[leaf] = value;
}

export function assertDefaultUpgrades(upgrades: readonly DefaultUpgrade[]): void {
  let previous = 0;
  for (const upgrade of upgrades) {
    if (!Number.isSafeInteger(upgrade.version) || upgrade.version <= previous) {
      throw new ConfigDefaultsError(
        'registry',
        `default upgrade versions must be positive integers, strictly increasing: got ${String(upgrade.version)} after ${String(previous)}`,
      );
    }
    previous = upgrade.version;
    if (upgrade.description.trim() === '' || upgrade.set.length === 0) {
      throw new ConfigDefaultsError('registry', `default upgrade ${String(upgrade.version)} needs a description and at least one value to set`);
    }
    if (upgrade.set.some((entry) => entry.key === STAMP_KEY)) {
      throw new ConfigDefaultsError('registry', `default upgrade ${String(upgrade.version)} must not set ${STAMP_KEY}: the step owns it`);
    }
  }
}

// ---------------------------------------------------------------------------
// The line editor: replace one value in place, every other byte untouched.
// It only has to find a plain `key = value` line; the proof below refuses
// whatever it gets wrong.
// ---------------------------------------------------------------------------

interface LexState {
  readonly multiline: '"""' | "'''" | null;
  readonly depth: number;
}

const CLEAN: LexState = { multiline: null, depth: 0 };

/** Walk one line from `from`: where its comment starts, and what stays open. */
function scanToml(line: string, from: number, state: LexState): LexState & { readonly commentAt: number | null } {
  let { multiline, depth } = state;
  let at = from;
  while (at < line.length) {
    const char = line[at] as string;
    if (multiline !== null) {
      if (multiline === '"""' && char === '\\') {
        at += 2;
      } else if (line.startsWith(multiline, at)) {
        // Up to two quotes may sit right before the closing three.
        at += 3;
        while (line[at] === multiline[0]) at += 1;
        multiline = null;
      } else {
        at += 1;
      }
    } else if (char === '#') {
      return { multiline, depth, commentAt: at };
    } else if (line.startsWith('"""', at) || line.startsWith("'''", at)) {
      multiline = line.slice(at, at + 3) as '"""' | "'''";
      at += 3;
    } else if (char === '"' || char === "'") {
      at = skipString(line, at);
    } else {
      if (char === '[' || char === '{') depth += 1;
      if (char === ']' || char === '}') depth -= 1;
      at += 1;
    }
  }
  return { multiline, depth, commentAt: null };
}

/** The index after the single-line string opening at `at`. */
function skipString(line: string, at: number): number {
  const quote = line[at] as string;
  let next = at + 1;
  while (next < line.length && line[next] !== quote) next += quote === '"' && line[next] === '\\' ? 2 : 1;
  return next + 1;
}

/** The `=` of a `key = value` line (a quoted key may hold one of its own). */
function equalsAt(line: string): number {
  let at = 0;
  while (at < line.length) {
    const char = line[at];
    if (char === '=') return at;
    at = char === '"' || char === "'" ? skipString(line, at) : at + 1;
  }
  return -1;
}

/** The key path a header or `key = 0` line spells, as the parser reads it. */
function keyPath(source: string): readonly string[] {
  const path: string[] = [];
  let node: unknown = parse(source);
  while (isTable(node)) {
    const [segment, ...rest] = Object.keys(node);
    if (segment === undefined || rest.length > 0) break;
    path.push(segment);
    node = node[segment];
  }
  return path;
}

interface ValueSpan {
  readonly line: number;
  readonly start: number;
  /** null when the value runs over several lines. */
  readonly end: number | null;
}

interface TomlLayout {
  readonly values: ReadonlyMap<string, ValueSpan>;
  /** The last line of the last top-level `key = value`; -1 when none. */
  readonly lastRootLine: number;
}

const pathId = (path: readonly string[]): string => JSON.stringify(path);

function layoutOf(lines: readonly string[]): TomlLayout {
  const values = new Map<string, ValueSpan>();
  let table: readonly string[] | null = []; // null: inside an [[array]] table
  let state: LexState = CLEAN;
  let lastRootLine = -1;
  let inRootValue = false;
  for (const [index, raw] of lines.entries()) {
    const line = raw.replace(/\r?\n$/u, '');
    if (state.multiline !== null || state.depth > 0) {
      state = scanToml(line, 0, state);
      if (inRootValue) lastRootLine = index;
      continue;
    }
    inRootValue = false;
    const trimmed = line.trimStart();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) {
      table = trimmed.startsWith('[[') ? null : keyPath(line);
      continue;
    }
    const equals = equalsAt(line);
    if (equals === -1) continue;
    const start = equals + 1 + (line.slice(equals + 1).length - line.slice(equals + 1).trimStart().length);
    const scanned = scanToml(line, start, CLEAN);
    state = { multiline: scanned.multiline, depth: scanned.depth };
    const open = state.multiline !== null || state.depth > 0;
    if (table !== null) {
      const end = open ? null : start + line.slice(start, scanned.commentAt ?? line.length).trimEnd().length;
      values.set(pathId([...table, ...keyPath(`${line.slice(0, equals)}= 0`)]), { line: index, start, end });
      if (table.length === 0) {
        lastRootLine = index;
        inRootValue = true;
      }
    }
  }
  return { values, lastRootLine };
}

/** Rewrite the named values (dotted key to TOML literal) and set the stamp,
 * adding its line after the top-level keys when the file has none. */
export function editTomlValues(text: string, writes: ReadonlyMap<string, string>, stamp: number): string {
  const lines = text.split(/(?<=\n)/u);
  const { values, lastRootLine } = layoutOf(lines);
  const replace = (key: string, span: ValueSpan, literal: string): void => {
    if (span.end === null) {
      throw new ConfigDefaultsError('edit', `${key} is written over several lines, which the editor does not rewrite`);
    }
    const line = lines[span.line] as string;
    lines[span.line] = `${line.slice(0, span.start)}${literal}${line.slice(span.end)}`;
  };
  for (const [key, literal] of writes) {
    const span = values.get(pathId(key.split('.')));
    if (span === undefined) {
      throw new ConfigDefaultsError('edit', `no \`key = value\` line found for ${key} (it may be written inside an inline table)`);
    }
    replace(key, span, literal);
  }
  const stampSpan = values.get(pathId([STAMP_KEY]));
  if (stampSpan !== undefined) {
    replace(STAMP_KEY, stampSpan, String(stamp));
  } else {
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const previous = lines[lastRootLine];
    if (previous !== undefined && !previous.endsWith('\n')) lines[lastRootLine] = `${previous}${eol}`;
    lines.splice(lastRootLine + 1, 0, `${STAMP_KEY} = ${String(stamp)} # ${STAMP_COMMENT}${eol}`);
  }
  return lines.join('');
}

function tomlLiteral(value: boolean | number | string): string {
  return typeof value === 'string' ? tomlString(value) : String(value);
}

// ---------------------------------------------------------------------------
// Planning: text in, new text out, nothing written.
// ---------------------------------------------------------------------------

function parseConfigText(text: string, code: ConfigDefaultsErrorCode, what: string): TomlTable {
  try {
    return parse(text) as TomlTable;
  } catch (error) {
    // The summary only: the parser quotes source lines, which can hold secrets.
    throw new ConfigDefaultsError(code, `${what} does not parse: ${tomlErrorSummary(error)}`);
  }
}

/** The keys whose values differ between two parsed files (names only). */
function differingKeys(left: unknown, right: unknown, prefix = ''): readonly string[] {
  if (isDeepStrictEqual(left, right)) return [];
  if (!isTable(left) || !isTable(right)) return [prefix];
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].flatMap((key) =>
    differingKeys(left[key], right[key], prefix === '' ? key : `${prefix}.${key}`),
  );
}

export interface PlanOptions {
  readonly upgrades?: readonly DefaultUpgrade[];
  readonly now?: () => Date;
  /** The environment and home the new text must load under. */
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  /** Test seam for the proof: how the text is edited. */
  readonly edit?: typeof editTomlValues;
}

/**
 * Decide what the file becomes: nothing to do, or the new text with what
 * changed and what was skipped. The text is returned only after the proof:
 * it differs from the old one in exactly the intended values and the stamp,
 * and the service's own loader accepts it. The file at the instance's config
 * path is read only for its permissions (`[env]` requires a private file).
 */
export function planDefaultUpgrades(text: string, options: PlanOptions = {}): DefaultsPlan {
  const upgrades = options.upgrades ?? DEFAULT_UPGRADES;
  assertDefaultUpgrades(upgrades);
  const before = parseConfigText(text, 'read', 'config.toml');
  const stamp = before[STAMP_KEY] ?? 0;
  if (typeof stamp !== 'number' || !Number.isInteger(stamp) || stamp < 0) {
    throw new ConfigDefaultsError('read', `${STAMP_KEY} must be a non-negative integer`);
  }
  const latest = latestDefaultsVersion(upgrades);
  if (stamp >= latest) return { status: 'nothing-to-do' };

  // A second parse, changed entry by entry: what the new file must read as.
  const expected = parseConfigText(text, 'read', 'config.toml');
  const writes = new Map<string, string>();
  const changes: AppliedDefault[] = [];
  const skipped: SkippedDefault[] = [];
  for (const upgrade of upgrades.filter((entry) => entry.version > stamp)) {
    const changedByOwner = upgrade.when.filter(({ key, oldDefault }) => {
      const current = lookup(expected, key);
      return current !== ABSENT && !isDeepStrictEqual(current, oldDefault);
    });
    if (changedByOwner.length > 0) {
      skipped.push({
        version: upgrade.version,
        description: upgrade.description,
        reason: `left as it is because you had changed ${changedByOwner.map((entry) => entry.key).join(', ')}`,
      });
      continue;
    }
    for (const { key, newValue } of upgrade.set) {
      const current = lookup(expected, key);
      if (current === ABSENT || isDeepStrictEqual(current, newValue)) continue;
      changes.push({
        version: upgrade.version,
        description: upgrade.description,
        key,
        oldValue: shownValue(key, current),
        newValue: shownValue(key, newValue),
      });
      assign(expected, key, newValue);
      writes.set(key, tomlLiteral(newValue));
    }
  }
  expected[STAMP_KEY] = latest;

  let next: string;
  try {
    next = (options.edit ?? editTomlValues)(text, writes, latest);
  } catch (error) {
    if (error instanceof ConfigDefaultsError) throw error;
    throw new ConfigDefaultsError('edit', `the editor could not rewrite the file: ${tomlErrorSummary(error)}`);
  }
  const after = parseConfigText(next, 'proof', 'the edited file');
  if (!isDeepStrictEqual(after, expected)) {
    throw new ConfigDefaultsError(
      'proof',
      `the edited file would not be the intended change; these keys differ: ${differingKeys(expected, after).join(', ')}`,
    );
  }
  let config: GruCommandConfig;
  try {
    config = loadConfig(options.env ?? process.env, options.home ?? homedir(), next);
  } catch (error) {
    throw new ConfigDefaultsError('proof', `the edited file does not load: ${(error as Error).message}`);
  }
  const at = (options.now ?? (() => new Date()))().toISOString().replace(/[-:]/gu, '').replace('.', '');
  return {
    status: 'rewrite',
    text: next,
    config,
    report: {
      fromVersion: stamp,
      version: latest,
      changes,
      skipped,
      backup: `config.toml.before-defaults-${String(latest)}-${at}`,
    },
  };
}

// ---------------------------------------------------------------------------
// Writing: backup first, then an atomic replace.
// ---------------------------------------------------------------------------

export interface ConfigFileOps {
  /** Create a file that must not exist yet, with exactly `mode`, on disk. */
  readonly writeNewFile: (path: string, data: Buffer, mode: number) => void;
  readonly rename: (from: string, to: string) => void;
}

const FILE_OPS: ConfigFileOps = {
  writeNewFile: (path, data, mode) => {
    // Created owner-only, so a secret is never readable by others for a moment.
    writeFileSync(path, data, { mode: 0o600, flag: 'wx' });
    chmodSync(path, mode);
    const handle = openSync(path, 'r');
    try {
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
  },
  rename: renameSync,
};

export interface DefaultsStepOptions extends PlanOptions {
  readonly ops?: Partial<ConfigFileOps>;
  /** Called with the new config before anything is written; a throw refuses. */
  readonly guard?: (config: GruCommandConfig) => void;
}

function applyToFile(configPath: string, options: DefaultsStepOptions): DefaultsReport | null {
  // A symlinked config keeps its link: the file it points at is replaced.
  const target = realpathSync(configPath);
  const identity = (): string => {
    const info = statSync(target);
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  };
  const read = identity();
  const original = readFileSync(target);
  const mode = statSync(target).mode & 0o7777;
  const text = original.toString('utf-8');
  if (!Buffer.from(text, 'utf-8').equals(original)) {
    throw new ConfigDefaultsError('read', 'config.toml is not valid UTF-8, so it cannot be rewritten byte for byte');
  }
  const plan = planDefaultUpgrades(text, options);
  if (plan.status === 'nothing-to-do') return null;
  try {
    options.guard?.(plan.config);
  } catch (error) {
    throw new ConfigDefaultsError('refused', `this process may not rewrite the config: ${(error as Error).message}`);
  }
  const ops: ConfigFileOps = { ...FILE_OPS, ...options.ops };
  // Beside config.toml itself, never beside a symlink's target.
  const backup = join(dirname(configPath), plan.report.backup);
  const temporary = join(dirname(target), `.${basename(target)}.defaults-${String(process.pid)}.tmp`);
  const created: string[] = [];
  try {
    if (existsSync(backup)) throw new Error(`${plan.report.backup} already exists`);
    created.push(backup);
    ops.writeNewFile(backup, original, mode);
    rmSync(temporary, { force: true });
    created.push(temporary);
    ops.writeNewFile(temporary, Buffer.from(plan.text, 'utf-8'), mode);
    if (identity() !== read) throw new Error('config.toml changed while the update was being prepared');
    ops.rename(temporary, target);
  } catch (error) {
    // The rename is the only step that touches the config, so it still holds
    // its old bytes; the copies this attempt made are removed with it.
    for (const path of created) rmSync(path, { force: true });
    throw new ConfigDefaultsError('write', `could not write the new config: ${(error as Error).message}`);
  }
  return plan.report;
}

export type DefaultsStepOutcome =
  | { readonly status: 'nothing-to-do' }
  | { readonly status: 'applied'; readonly report: DefaultsReport }
  | { readonly status: 'failed'; readonly error: string; readonly code: ConfigDefaultsErrorCode | null; readonly detail: string };

/**
 * The service-start step, run before the first config load. It never throws:
 * a failure leaves the file as it was and the boot goes on with it. A
 * missing config file has nothing to upgrade.
 */
export function runConfigDefaultsStep(options: DefaultsStepOptions = {}): DefaultsStepOutcome {
  try {
    const configPath = configPathFor(instanceDirFromEnv(options.env ?? process.env));
    if (!existsSync(configPath)) return { status: 'nothing-to-do' };
    const report = applyToFile(configPath, options);
    return report === null ? { status: 'nothing-to-do' } : { status: 'applied', report };
  } catch (error) {
    return {
      status: 'failed',
      error: error instanceof Error ? error.name : 'Error',
      code: error instanceof ConfigDefaultsError ? error.code : null,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

// ---------------------------------------------------------------------------
// Telling the owner.
// ---------------------------------------------------------------------------

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

export const CONFIG_DEFAULTS_EVENT = 'config.defaults-applied';
export const CONFIG_DEFAULTS_NOTICE_KIND = 'config-defaults-applied';

function recorded(report: DefaultsReport): Record<string, unknown> {
  return {
    version: report.version,
    from_version: report.fromVersion,
    changes: report.changes.map(({ version, key, oldValue, newValue }) => ({ version, key, old: oldValue, new: newValue })),
    skipped: report.skipped.map(({ version, description, reason }) => ({ version, description, reason })),
    backup: report.backup,
  };
}

export function logConfigDefaultsOutcome(outcome: DefaultsStepOutcome, log: Log): void {
  if (outcome.status === 'applied') log('info', 'new default settings checked against config.toml', recorded(outcome.report));
  if (outcome.status === 'failed') {
    log('error', 'new default settings not applied — config.toml left unchanged; retried at the next start', {
      error: outcome.error,
      code: outcome.code,
      detail: outcome.detail,
    });
  }
}

const shownLiteral = (value: unknown): string =>
  value === HIDDEN_VALUE ? HIDDEN_VALUE : typeof value === 'string' ? tomlString(value) : JSON.stringify(value);

/** One row per key, however many upgrades wrote it: its value before this
 * start and after it. */
function netChanges(changes: readonly AppliedDefault[]): readonly AppliedDefault[] {
  const byKey = new Map<string, AppliedDefault>();
  for (const change of changes) {
    const first = byKey.get(change.key);
    byKey.set(change.key, first === undefined ? change : { ...change, oldValue: first.oldValue });
  }
  return [...byKey.values()];
}

/** The line the owner puts back, under the table it belongs to. */
function undoLine({ key, oldValue }: AppliedDefault): string {
  const segments = key.split('.');
  const leaf = segments.pop() as string;
  const where = segments.length === 0 ? 'At the top of the file' : `Under [${segments.join('.')}]`;
  const line = oldValue === HIDDEN_VALUE ? `${leaf} = its previous value (in the kept copy)` : `${leaf} = ${shownLiteral(oldValue)}`;
  return `- ${where}: ${line}`;
}

/** The board notice for changed settings: informational, never rings. */
export function configDefaultsNotice(report: DefaultsReport): {
  readonly id: string;
  readonly kind: typeof CONFIG_DEFAULTS_NOTICE_KIND;
  readonly routing: 'fyi';
  readonly severity: 'info';
  readonly title: string;
  readonly detail: string;
} {
  const changes = netChanges(report.changes);
  return {
    id: `${CONFIG_DEFAULTS_NOTICE_KIND}:${report.backup}`,
    kind: CONFIG_DEFAULTS_NOTICE_KIND,
    routing: 'fyi',
    severity: 'info',
    title: 'This update changed some of your settings to the new recommended values',
    detail: [
      'You had never changed these settings, so the update switched them to the new recommended values. Nothing is needed from you.',
      '',
      ...[...new Set(report.changes.map((change) => change.description))].map((description) => `What changed: ${description}.`),
      ...changes.map((change) => `- ${change.key}: was ${shownLiteral(change.oldValue)}, now ${shownLiteral(change.newValue)}`),
      '',
      'To undo it, open config.toml in the Gru Command folder, put these lines back, then run: gru restart',
      ...changes.map(undoLine),
      '',
      `Your previous file was kept beside it as ${report.backup}.`,
      `Change only the lines above and leave the ${STAMP_KEY} line as it is, so no later update changes them again. ` +
        'Copying the whole old file back would apply the new values again at the next start.',
    ].join('\n'),
  };
}

/** Record the rewrite and, when a value changed, tell the owner on the board.
 * Never throws: the config is already written, and the service must start. */
export function announceConfigDefaults(
  outcome: DefaultsStepOutcome,
  ports: {
    readonly ledger: Pick<LedgerApi, 'appendCustomEvent'>;
    readonly notifications: Pick<NotificationCenter, 'post'>;
    readonly log: Log;
  },
): void {
  if (outcome.status !== 'applied') return;
  const attempt = (what: string, write: () => void): void => {
    try {
      write();
    } catch (error) {
      ports.log('error', `new default settings were applied, but the ${what} could not be written`, {
        error: String(error),
        ...recorded(outcome.report),
      });
    }
  };
  attempt('ledger event', () => {
    ports.ledger.appendCustomEvent({ kind: CONFIG_DEFAULTS_EVENT, payload: recorded(outcome.report) });
  });
  if (outcome.report.changes.length === 0) return;
  attempt('board notice', () => {
    ports.notifications.post(configDefaultsNotice(outcome.report));
  });
}
