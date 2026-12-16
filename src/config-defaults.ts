import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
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

/** One setting that must still hold an old default. */
export interface DefaultCondition {
  readonly key: string;
  /** The values that count as untouched; the file's must deep-equal one of
   * them. More than one when a generated file could hold either. */
  readonly oldDefaults: readonly DefaultValue[];
}

export interface DefaultUpgrade {
  /** 1, 2, …, strictly increasing: the stamp `defaults_version` compares to. */
  readonly version: number;
  /** One plain sentence the owner reads. */
  readonly description: string;
  /** Every one must still hold an old default, or the whole entry is skipped:
   * the owner configured that area. A key absent from the file holds it, so
   * `{}` accepts a table that is empty or absent. */
  readonly when: readonly DefaultCondition[];
  /** Written when the entry applies; a key absent from the file is not
   * written (the code default already applies). Keys are dotted paths, and
   * each must also be in `when`: an upgrade only overwrites an old default. */
  readonly set: readonly { readonly key: string; readonly newValue: boolean | number | string }[];
}

/** The shipped registry. A release that changes a default adds an entry here
 * with the next version; a shipped entry is never edited or renumbered. */
export const DEFAULT_UPGRADES: readonly DefaultUpgrade[] = [
  {
    // #653: the autopilot ships on and enforcing. A rule's built-in mode
    // (verification repair, off) needs no entry in the file.
    version: 1,
    description: "Silas's routine follow-through now runs in code by default",
    when: [
      { key: 'silas.autopilot.enabled', oldDefaults: [false] },
      { key: 'silas.autopilot.default_mode', oldDefaults: ['dry-run'] },
      // Every render writes the built-in verification-repair line, a wizard
      // re-run over an old file included: with only that line the owner has
      // configured no rule.
      { key: 'silas.autopilot.rules', oldDefaults: [{}, { 'verification-repair': 'off' }] },
    ],
    set: [
      { key: 'silas.autopilot.enabled', newValue: true },
      { key: 'silas.autopilot.default_mode', newValue: 'enforce' },
    ],
  },
];

export const STAMP_KEY = 'defaults_version';
const STAMP_COMMENT = 'checked for new default settings up to this version; leave this line as it is';

/** The version a freshly generated config is stamped with. */
export function latestDefaultsVersion(upgrades: readonly DefaultUpgrade[] = DEFAULT_UPGRADES): number {
  return upgrades.at(-1)?.version ?? 0;
}

export type ConfigDefaultsErrorCode = 'registry' | 'read' | 'edit' | 'proof' | 'refused' | 'write' | 'record';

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
  /** Empty when the owner configured the area. When the upgrade was due but
   * the file spells one of its settings in a form the editor cannot rewrite:
   * the values for the owner to set by hand, safe to show like a change. */
  readonly byHand: readonly { readonly key: string; readonly newValue: unknown }[];
}

export const UNWRITABLE_REASON = 'this setting is written in a form GC cannot change safely; change it by hand';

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

/** A setting whose values are never logged, recorded or shown. */
export function isSecretKey(key: string): boolean {
  return SECRET_NAME.test(key) || SECRET_TABLES.has(key.split('.')[0] ?? '');
}

function shownValue(key: string, value: unknown): unknown {
  return isSecretKey(key) ? HIDDEN_VALUE : value;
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
    const open = upgrade.when.find((condition) => condition.oldDefaults.length === 0);
    if (open !== undefined) {
      throw new ConfigDefaultsError(
        'registry',
        `default upgrade ${String(upgrade.version)} names ${open.key} in \`when\` with no old value: list at least one`,
      );
    }
    const unguarded = upgrade.set.find((entry) => !upgrade.when.some((condition) => condition.key === entry.key));
    if (unguarded !== undefined) {
      throw new ConfigDefaultsError(
        'registry',
        `default upgrade ${String(upgrade.version)} sets ${unguarded.key} without naming it in \`when\`: ` +
          'an upgrade may only overwrite a value that still holds its old default',
      );
    }
  }
}

// ---------------------------------------------------------------------------
// The line editor: replace one value in place, every other byte untouched.
// It only has to find a plain `key = value` line; the proof below refuses
// whatever it gets wrong.
// ---------------------------------------------------------------------------

export interface LexState {
  readonly multiline: '"""' | "'''" | null;
  readonly depth: number;
}

export const CLEAN: LexState = { multiline: null, depth: 0 };

/** Walk one line from `from`: where its comment starts, and what stays open. */
export function scanToml(line: string, from: number, state: LexState): LexState & { readonly commentAt: number | null } {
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

export interface ValueSpan {
  readonly line: number;
  readonly start: number;
  /** null when the value runs over several lines. */
  readonly end: number | null;
}

export interface TomlLayout {
  readonly values: ReadonlyMap<string, ValueSpan>;
  /** The last line of the last top-level `key = value`; -1 when none. */
  readonly lastRootLine: number;
}

export const pathId = (path: readonly string[]): string => JSON.stringify(path);

/** Where each plain `key = value` sits in a file split into lines (line
 * ends kept), keyed by {@link pathId}. Shared with the managed_repos writer
 * (src/config-managed-repos.ts). */
export function layoutOf(lines: readonly string[]): TomlLayout {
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

/** Run a piece of the line editor: whatever else it throws leaves as a named
 * error, without the source lines a parser message quotes. */
function inEditor<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof ConfigDefaultsError) throw error;
    throw new ConfigDefaultsError('edit', `the editor could not rewrite the file: ${tomlErrorSummary(error)}`);
  }
}

/** Whether the editor can replace each key's value in place: a plain
 * `key = value` line (dotted or not) holding the whole value. */
function rewritableIn(text: string): (key: string) => boolean {
  const { values } = inEditor(() => layoutOf(text.split(/(?<=\n)/u)));
  return (key) => (values.get(pathId(key.split('.')))?.end ?? null) !== null;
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
  const rewritable = rewritableIn(text);
  for (const upgrade of upgrades.filter((entry) => entry.version > stamp)) {
    const changedByOwner = upgrade.when.filter(({ key, oldDefaults }) => {
      const current = lookup(expected, key);
      return current !== ABSENT && !oldDefaults.some((old) => isDeepStrictEqual(current, old));
    });
    if (changedByOwner.length > 0) {
      skipped.push({
        version: upgrade.version,
        description: upgrade.description,
        reason: `left as it is because you had changed ${changedByOwner.map((entry) => entry.key).join(', ')}`,
        byHand: [],
      });
      continue;
    }
    const due = upgrade.set.flatMap(({ key, newValue }) => {
      const current = lookup(expected, key);
      return current === ABSENT || isDeepStrictEqual(current, newValue) ? [] : [{ key, newValue, current }];
    });
    // One setting the editor cannot rewrite holds back its own group (they
    // belong together) and nothing else: later upgrades still apply.
    if (due.some(({ key }) => !rewritable(key))) {
      skipped.push({
        version: upgrade.version,
        description: upgrade.description,
        reason: UNWRITABLE_REASON,
        byHand: due.map(({ key, newValue }) => ({ key, newValue: shownValue(key, newValue) })),
      });
      continue;
    }
    for (const { key, newValue, current } of due) {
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

  const next = inEditor(() => (options.edit ?? editTomlValues)(text, writes, latest));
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
// What was applied and not yet told: a record beside the config, on disk
// from just before the file is replaced until the owner has been told.
// ---------------------------------------------------------------------------

const BACKUP_PREFIX = 'config.toml.before-defaults-';
const PENDING_PREFIX = 'config.toml.defaults-pending-';
const PENDING_SUFFIX = '.json';

/** Named after its backup, which is what keys the event and the notice. */
function pendingRecordName(backup: string): string {
  return `${PENDING_PREFIX}${backup.slice(BACKUP_PREFIX.length)}${PENDING_SUFFIX}`;
}

function pendingRecordNames(directory: string): readonly string[] {
  return readdirSync(directory).filter((name) => name.startsWith(PENDING_PREFIX) && name.endsWith(PENDING_SUFFIX)).sort();
}

function isReport(value: unknown): value is DefaultsReport {
  const rows = (list: unknown, texts: readonly string[]): boolean =>
    Array.isArray(list) && list.every((row) => isTable(row) && texts.every((field) => typeof row[field] === 'string'));
  return (
    isTable(value) &&
    Number.isSafeInteger(value['version']) &&
    Number.isSafeInteger(value['fromVersion']) &&
    typeof value['backup'] === 'string' &&
    rows(value['changes'], ['description', 'key']) &&
    rows(value['skipped'], ['description', 'reason']) &&
    (value['skipped'] as readonly TomlTable[]).every((entry) => Array.isArray(entry['byHand']))
  );
}

function readPendingRecord(path: string): DefaultsReport {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (error) {
    throw new ConfigDefaultsError('record', `the pending record cannot be read: ${(error as NodeJS.ErrnoException).code ?? 'it is not JSON'}`);
  }
  if (!isReport(value)) throw new ConfigDefaultsError('record', 'the pending record is not in the expected shape');
  return value;
}

/** Drop the records of attempts that never replaced the config: their version
 * is above the file's stamp, so their upgrades are still due. A record that
 * cannot be read stays for the announcement to report. */
function dropUnappliedRecords(directory: string, stamp: number): void {
  for (const name of pendingRecordNames(directory)) {
    let record: DefaultsReport;
    try {
      record = readPendingRecord(join(directory, name));
    } catch {
      continue;
    }
    if (record.version > stamp) rmSync(join(directory, name), { force: true });
  }
}

// ---------------------------------------------------------------------------
// Writing: backup first, then an atomic replace.
// ---------------------------------------------------------------------------

export interface ConfigFileOps {
  /** Create a file that must not exist yet, with exactly `mode`, on disk. */
  readonly writeNewFile: (path: string, data: Buffer, mode: number) => void;
  readonly rename: (from: string, to: string) => void;
}

/** The real file operations; the managed_repos writer uses them too. */
export const FILE_OPS: ConfigFileOps = {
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

/** The guard's say on a process about to write in the instance. */
function permit(guard: DefaultsStepOptions['guard'], config: GruCommandConfig): void {
  try {
    guard?.(config);
  } catch (error) {
    throw new ConfigDefaultsError('refused', `this process may not rewrite the config: ${(error as Error).message}`);
  }
}

/** A process killed between writing a temporary file and renaming it leaves
 * it for good, and the config's copy holds the pairing token. Only these two
 * exact name patterns are removed; backups stay. */
function removeLeftTemporaries(configPath: string, target: string, options: DefaultsStepOptions): void {
  const matching = (directory: string, prefix: string): readonly string[] =>
    readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.startsWith(prefix) && /^\d+\.tmp$/u.test(entry.name.slice(prefix.length)))
      .map((entry) => join(directory, entry.name));
  const left = [
    ...matching(dirname(target), `.${basename(target)}.defaults-`),
    ...matching(dirname(configPath), `.${PENDING_PREFIX}`),
  ];
  if (left.length === 0) return;
  // Removing is writing too: the same say as for a rewrite.
  if (options.guard !== undefined) permit(options.guard, loadConfig(options.env ?? process.env, options.home ?? homedir()));
  for (const path of left) rmSync(path, { force: true });
}

function applyToFile(configPath: string, options: DefaultsStepOptions): DefaultsReport | null {
  // A symlinked config keeps its link: the file it points at is replaced.
  const target = realpathSync(configPath);
  removeLeftTemporaries(configPath, target, options);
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
  permit(options.guard, plan.config);
  const ops: ConfigFileOps = { ...FILE_OPS, ...options.ops };
  // Beside config.toml itself, never beside a symlink's target.
  const directory = dirname(configPath);
  const backup = join(directory, plan.report.backup);
  const temporary = join(dirname(target), `.${basename(target)}.defaults-${String(process.pid)}.tmp`);
  const record = join(directory, pendingRecordName(plan.report.backup));
  const recordTemporary = join(directory, `.${PENDING_PREFIX}${String(process.pid)}.tmp`);
  const created: string[] = [];
  try {
    dropUnappliedRecords(directory, plan.report.fromVersion);
    if (existsSync(backup)) throw new Error(`${plan.report.backup} already exists`);
    created.push(backup);
    ops.writeNewFile(backup, original, mode);
    created.push(temporary);
    ops.writeNewFile(temporary, Buffer.from(plan.text, 'utf-8'), mode);
    // What there is to tell is on disk before the file it describes: a start
    // that ends before telling leaves it for the next one.
    created.push(recordTemporary, record);
    ops.writeNewFile(recordTemporary, Buffer.from(JSON.stringify(plan.report), 'utf-8'), 0o600);
    ops.rename(recordTemporary, record);
    if (identity() !== read) throw new Error('config.toml changed while the update was being prepared');
    ops.rename(temporary, target);
  } catch (error) {
    // The last rename is the only step that touches the config, so it still
    // holds its old bytes; what this attempt made is removed with it.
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

/** A setting for the owner to change by hand, by its full dotted name: the
 * file spells it its own way, and a second table added beside an inline one
 * would stop the service from starting. */
function byHandLine({ key, newValue }: SkippedDefault['byHand'][number]): string {
  return `- ${key}: set it to ${newValue === HIDDEN_VALUE ? 'the new value, which is not shown here' : shownLiteral(newValue)}`;
}

/** Upgrades the owner has to apply by hand. */
const unwritten = (report: DefaultsReport): readonly SkippedDefault[] => report.skipped.filter((entry) => entry.byHand.length > 0);

/** The board notice for changed settings and for those the update could not
 * change itself: informational, never rings. */
export function configDefaultsNotice(report: DefaultsReport): {
  readonly id: string;
  readonly kind: typeof CONFIG_DEFAULTS_NOTICE_KIND;
  readonly routing: 'fyi';
  readonly severity: 'info';
  readonly title: string;
  readonly detail: string;
} {
  const changes = netChanges(report.changes);
  const changed = changes.length === 0 ? [] : [
    'You had never changed these settings, so the update switched them to the new recommended values. Nothing is needed from you.',
    '',
    ...[...new Set(report.changes.map((change) => change.description))].map((description) => `What changed: ${description}.`),
    ...changes.map((change) => `- ${change.key}: was ${shownLiteral(change.oldValue)}, now ${shownLiteral(change.newValue)}`),
    '',
    'To undo it, open config.toml in the Gru Command folder, change these lines back where they are, then run: gru restart',
    ...changes.map(undoLine),
    '',
  ];
  const leftForOwner = unwritten(report).flatMap((entry) => [
    `Not changed: ${entry.description}.`,
    `${entry.reason.charAt(0).toUpperCase()}${entry.reason.slice(1)}.`,
    'To use the new values, change these where config.toml already sets them, then run: gru restart',
    ...entry.byHand.map(byHandLine),
    '',
  ]);
  return {
    id: `${CONFIG_DEFAULTS_NOTICE_KIND}:${report.backup}`,
    kind: CONFIG_DEFAULTS_NOTICE_KIND,
    routing: 'fyi',
    severity: 'info',
    title: changes.length > 0
      ? 'This update changed some of your settings to the new recommended values'
      : 'A new recommended setting could not be applied to your settings file',
    detail: [
      ...changed,
      ...leftForOwner,
      `Your previous file was kept beside it as ${report.backup}.`,
      ...(changes.length === 0 ? [] : [
        `Change only the lines above and leave the ${STAMP_KEY} line as it is, so no later update changes them again. ` +
          'Copying the whole old file back would apply the new values again at the next start.',
      ]),
    ].join('\n'),
  };
}

type AnnouncementPorts = {
  readonly ledger: Pick<LedgerApi, 'appendCustomEvent' | 'latestEventByPayloadField'>;
  readonly notifications: Pick<NotificationCenter, 'post'>;
  readonly log: Log;
};

/** One event and, when there is something for the owner to read, one notice.
 * Both are keyed on the backup's name, so a repeat posts nothing. */
function tellOwner(report: DefaultsReport, ports: AnnouncementPorts): void {
  if (ports.ledger.latestEventByPayloadField(CONFIG_DEFAULTS_EVENT, 'backup', report.backup) === null) {
    ports.ledger.appendCustomEvent({ kind: CONFIG_DEFAULTS_EVENT, payload: recorded(report) });
  }
  if (report.changes.length > 0 || unwritten(report).length > 0) ports.notifications.post(configDefaultsNotice(report));
}

/**
 * Tell the owner whatever is waiting to be told: each pending record, left by
 * this start or by one that ended before getting here, is posted and then
 * removed. `stamp` is the loaded config's: a record above it belongs to a
 * rewrite that never replaced the file, and is removed unsaid. Never throws:
 * the service must start, and a record that fails waits for the next one.
 */
export function announceConfigDefaults(
  instance: { readonly instanceDir: string; readonly stamp: number },
  ports: AnnouncementPorts,
): void {
  const attempt = (record: string | null, work: () => void): void => {
    try {
      work();
    } catch (error) {
      ports.log('error', 'new default settings are not announced yet — the record is kept and retried at the next start', {
        record,
        error: String(error),
      });
    }
  };
  attempt(null, () => {
    if (!existsSync(instance.instanceDir)) return;
    for (const name of pendingRecordNames(instance.instanceDir)) {
      attempt(name, () => {
        const path = join(instance.instanceDir, name);
        const report = readPendingRecord(path);
        if (report.version <= instance.stamp) tellOwner(report, ports);
        else ports.log('warn', 'removed the record of a settings rewrite that never replaced config.toml', { record: name });
        rmSync(path, { force: true });
      });
    }
  });
}
