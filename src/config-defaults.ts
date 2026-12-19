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
  MODEL_DEFAULT_SENTINEL,
  tomlErrorSummary,
  tomlString,
  type GruCommandConfig,
} from './config.js';
// The generator imports the stamp from here; each module uses the other only
// inside functions, so either may load first.
import { renderReferenceConfig } from './config-reference.js';
import type { LedgerApi } from './ledger/api.js';
import type { LogLevel } from './logger.js';
import type { NotificationCenter } from './notifications/center.js';

/**
 * New shipped defaults for an existing instance (owner ruling 2026-11-29).
 * A generated config.toml writes every key out and an update never
 * regenerates it, so a changed default would reach new installs only. At
 * service start, before the config is loaded, each registry entry the file
 * has not been checked against is applied once, and only where the settings
 * it names still hold their old defaults. An entry can also add settings the
 * file does not have (#724), as comments in the generator's own words, so
 * the file reads as before, or take out a section GC no longer has (Jev's,
 * owner ruling 2026-12-19), every other line kept as it is. The previous
 * file is kept beside the new one. See docs/CONFIG.md.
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
  /** Settings the generated file writes, added where the file has none,
   * whatever `when` says: always as comments, so nothing changes. */
  readonly add?: readonly SettingToAdd[];
  /** Sections GC no longer has, taken out of the file whatever `when` says:
   * the loader ignores them, so taking them out changes nothing either. */
  readonly remove?: readonly SettingToRemove[];
}

/** One setting an entry adds, by its dotted path in the generated file: a
 * table (its whole section, sub-tables included) or one key. */
export interface SettingToAdd {
  readonly key: string;
  /** Plain words for the owner; settings that belong together share one. */
  readonly name: string;
}

/** One section an entry takes out of the file, by its dotted table path,
 * sub-tables included. The generated file no longer writes it, and no entry
 * adds it again. */
export interface SettingToRemove {
  readonly key: string;
  /** Plain words for the owner; sections that belong together share one. */
  readonly name: string;
  /** One more plain sentence for the owner, when the section leaves
   * something of theirs behind. */
  readonly note?: string;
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
  {
    // #724: what the generator writes today that a file it generated since
    // the first release can lack, read from its history (a section by its
    // table, a later key of an older section by its key). Left out: the
    // stamp, the repository list the owner chose, and [env], whose only
    // line is a secret.
    version: 2,
    description: 'New settings are written into your config file as comments',
    when: [],
    set: [],
    add: [
      { key: 'runtimes.roles.margo', name: "Margo's settings" },
      { key: 'models.roles.margo', name: "Margo's settings" },
      { key: 'thinking.roles.margo', name: "Margo's settings" },
      { key: 'runtimes.pi.model_refresh', name: "Pi's model list refresh" },
      { key: 'runtimes.pi.model_refresh_timeout_ms', name: "Pi's model list refresh" },
      { key: 'runtimes.pi.roles.margo', name: "Margo's settings" },
      { key: 'runtimes.claude-code.mcp', name: "Claude Code's MCP servers" },
      { key: 'runtimes.claude-code.background_wait_ms', name: "Claude Code's wait for background work" },
      { key: 'runtimes.claude-code.roles.margo', name: "Margo's settings" },
      { key: 'pacing', name: 'provider pacing' },
      { key: 'chat.notify_wake', name: 'when Gru is woken' },
      { key: 'chat.wake_min_interval_ms', name: 'when Gru is woken' },
      { key: 'chat.wake_min_severity', name: 'when Gru is woken' },
      { key: 'chat.wake_quiet_hours', name: 'when Gru is woken' },
      { key: 'chat.wake_defer_covered', name: 'when Gru is woken' },
      { key: 'chat.mailbox_reconcile_interval_ms', name: "the recheck of Gru's mailbox" },
      { key: 'chat.morning_digest_gap_ms', name: 'the while-you-were-away digest' },
      { key: 'worktrees.disk_budget_gb', name: 'disk space limits' },
      { key: 'worktrees.min_free_disk_gb', name: 'disk space limits' },
      { key: 'worktrees.reclaim_mode', name: 'disk space limits' },
      { key: 'lessons', name: 'the Book of Lessons' },
      { key: 'silas', name: "Silas's follow-up on reviews and pull requests" },
      { key: 'silas.unchanged_rewake_ms', name: "Silas's second look when nothing changed" },
      { key: 'silas.poll_interval_ms', name: 'the GitHub and GitLab check' },
      { key: 'silas.autopilot', name: "Silas's autopilot" },
      { key: 'silas.autopilot.default_mode', name: "the autopilot's default mode" },
      { key: 'silas.autopilot.rules.verification-repair', name: "the autopilot's test repair rule" },
      { key: 'provider_recovery', name: 'provider recovery' },
      { key: 'provider_recovery.claude_native', name: 'waiting out Claude usage limits' },
      { key: 'vector', name: "Vector's raids" },
      { key: 'pr_media', name: 'screenshots and clips in pull requests' },
      { key: 'onboarding', name: 'setting up new repositories' },
      { key: 'roll', name: 'the wait before an update restarts' },
      { key: 'roll.restart_on_freeze', name: 'restarting by itself when stuck' },
      { key: 'ledger', name: 'the ledger copy before an update' },
      { key: 'concurrency', name: 'how many workers run at once' },
      { key: 'review.max_concurrent_children', name: 'review lenses at once' },
      { key: 'merge', name: 'automatic merging' },
      { key: 'merge.wait', name: 'paths that always wait for you' },
      { key: 'verify', name: 'the test scheduler' },
      { key: 'verify.long_scopes', name: 'long test runs' },
      { key: 'briefing_review', name: "Nefario's briefing review" },
      { key: 'decisions', name: 'Jev decisions' },
    ],
  },
  {
    // Game-dev mode and config-driven task profiles: commented out for an
    // existing file until the owner opts a repository or profile in.
    version: 3,
    description: 'Game-dev mode and task profiles are written into your config file as comments',
    when: [],
    set: [],
    add: [
      { key: 'game_dev', name: 'game-dev repositories and task profiles' },
      { key: 'game_dev.profiles', name: 'task profiles' },
    ],
  },
  {
    // The Break Room card's daily line (owner rulings 2026-12-19): on by
    // default in code; an existing file gets the setting as a comment.
    version: 4,
    description: 'The Break Room card\'s daily line is written into your config file as a comment',
    when: [],
    set: [],
    add: [{ key: 'lessons.daily_card_writer', name: 'the Break Room card\'s daily line' }],
  },
  {
    // #161: child workers for Pi minions, on by default in code; an existing
    // file gets the setting as a comment.
    version: 5,
    description: 'The child workers setting is written into your config file as a comment',
    when: [],
    set: [],
    add: [{ key: 'dispatch.child_workers', name: 'child workers for Pi minions' }],
  },
  {
    // Jev, the outside decision provider, is removed (owner ruling
    // 2026-12-19): its section leaves existing files too, ignored by the
    // loader until it goes. Its keys are files the owner asked GC to save.
    version: 6,
    description: "Jev's settings are removed from your config file",
    when: [],
    set: [],
    remove: [{
      key: 'decisions',
      name: 'Jev decisions',
      note: 'Keys you saved for Jev stay in the credentials folder of the Gru Command folder; delete them if you no longer use them.',
    }],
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

/** One setting added as comments. */
export interface AddedSetting extends SettingToAdd {
  readonly version: number;
}

/** One section taken out of the file, or left in it. */
export interface RemovedSetting extends SettingToRemove {
  readonly version: number;
}

export interface DefaultsReport {
  readonly fromVersion: number;
  readonly version: number;
  readonly changes: readonly AppliedDefault[];
  readonly skipped: readonly SkippedDefault[];
  /** In the order the generated file writes them. */
  readonly added: readonly AddedSetting[];
  /** Sections taken out of the file. */
  readonly removed: readonly RemovedSetting[];
  /** Sections the file writes in a form GC cannot take out safely: left as
   * they are, still ignored. */
  readonly unremoved: readonly RemovedSetting[];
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
    const adds = upgrade.add ?? [];
    const removes = upgrade.remove ?? [];
    if (upgrade.description.trim() === '' || (upgrade.set.length === 0 && adds.length === 0 && removes.length === 0)) {
      throw new ConfigDefaultsError(
        'registry',
        `default upgrade ${String(upgrade.version)} needs a description and at least one value to set, setting to add or section to remove`,
      );
    }
    const badRemove = removes.find(({ key, name, note }, at) =>
      key === STAMP_KEY || isSecretKey(key) || key.split('.').some((segment) => segment === '') || name.trim() === '' ||
      note?.trim() === '' || removes.findIndex((other) => other.key === key) !== at);
    if (badRemove !== undefined) {
      throw new ConfigDefaultsError(
        'registry',
        `default upgrade ${String(upgrade.version)} removes ${badRemove.key}: each section it removes needs a table path ` +
          'and plain words, once, and never the stamp or a secret-looking table',
      );
    }
    const readded = adds.find(({ key }) => upgrades.some((other) =>
      other.version < upgrade.version && (other.remove ?? []).some((removed) => key === removed.key || key.startsWith(`${removed.key}.`))));
    if (readded !== undefined) {
      throw new ConfigDefaultsError(
        'registry',
        `default upgrade ${String(upgrade.version)} adds ${readded.key}, which an earlier upgrade removed`,
      );
    }
    const badAdd = adds.find(({ key, name }, at) =>
      key === STAMP_KEY || isSecretKey(key) || name.trim() === '' || adds.findIndex((other) => other.key === key) !== at);
    if (badAdd !== undefined) {
      throw new ConfigDefaultsError(
        'registry',
        `default upgrade ${String(upgrade.version)} adds ${badAdd.key}: each setting it adds needs plain words, ` +
          `once, and never the stamp or a secret-looking key`,
      );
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
// Adding settings: the generator's own lines for a setting the file does not
// have, as comments. A whole section goes to the end of the file; a key of a
// section the file has, to the end of that section. A setting the file has in
// any spelling, active or commented out, is left alone, and so is one whose
// place is in doubt. The proof below refuses anything that is not a comment.
// ---------------------------------------------------------------------------

interface TomlLine {
  /** `value`: inside a value that runs over several lines. */
  readonly kind: 'blank' | 'prose' | 'key' | 'header' | 'value';
  readonly commented: boolean;
  /** A header's table, or a key's whole path. */
  readonly path: readonly string[];
  /** The table a key line sits in: for a commented one, the last header of
   * either kind. */
  readonly table: readonly string[];
}

interface ScannedToml {
  /** Each line with its line break. */
  readonly raw: readonly string[];
  readonly lines: readonly TomlLine[];
  /** Every path a comment names, with its parents (path ids). */
  readonly mentioned: ReadonlySet<string>;
}

const COMMENT_MARKS = /^(?:\s*#)+\s*/u;

const pathsWithParents = (path: readonly string[]): readonly string[] =>
  path.map((_, at) => pathId(path.slice(0, at + 1)));

const isUnder = (path: readonly string[], table: readonly string[]): boolean =>
  path.length >= table.length && table.every((segment, at) => path[at] === segment);

/** The table a line that is a whole `[header]` names, or null. */
function headerIn(source: string): readonly string[] | null {
  if (!source.startsWith('[')) return null;
  try {
    return keyPath(source);
  } catch {
    return null;
  }
}

/** The key a `key = value` line names, or null. `strict` also wants a value
 * the parser accepts: the generator's prose never counts as a setting, while
 * a file's own comment counts by its key alone. */
function keyIn(source: string, strict: boolean): readonly string[] | null {
  const equals = equalsAt(source);
  if (equals <= 0) return null;
  try {
    if (strict) parse(source);
    const path = keyPath(`${source.slice(0, equals)}= 0`);
    return path.length > 0 ? path : null;
  } catch {
    return null;
  }
}

/** Every table and key path a parsed value holds, parents first. */
function pathsIn(node: TomlTable, prefix: readonly string[] = []): readonly (readonly string[])[] {
  return Object.entries(node).flatMap(([key, value]) => {
    const path = [...prefix, key];
    return [path, ...(isTable(value) ? pathsIn(value, path) : [])];
  });
}

function scanLines(text: string, strict: boolean): ScannedToml {
  const raw = text.split(/(?<=\n)/u);
  const lines: TomlLine[] = [];
  const mentioned = new Set<string>();
  let state: LexState = CLEAN;
  let table: readonly string[] = [];
  let activeTable: readonly string[] = [];
  for (const rawLine of raw) {
    const line = rawLine.replace(/\r?\n$/u, '');
    if (state.multiline !== null || state.depth > 0) {
      state = scanToml(line, 0, state);
      lines.push({ kind: 'value', commented: false, path: [], table: activeTable });
      continue;
    }
    const trimmed = line.trim();
    const commented = trimmed.startsWith('#');
    const source = commented ? trimmed.replace(COMMENT_MARKS, '') : trimmed;
    const header = headerIn(source);
    const key = header === null ? keyIn(source, strict) : null;
    if (trimmed === '') {
      lines.push({ kind: 'blank', commented: false, path: [], table });
    } else if (header !== null) {
      table = header;
      if (!commented) activeTable = header;
      if (commented) for (const id of pathsWithParents(header)) mentioned.add(id);
      lines.push({ kind: 'header', commented, path: header, table: header });
    } else if (key !== null) {
      const home = commented ? table : activeTable;
      if (commented) {
        // Under the last header of either kind and under the last active one,
        // and an inline table's keys too: in doubt, it counts as had.
        let inline: readonly (readonly string[])[] = [key];
        try {
          inline = pathsIn(parse(source));
        } catch {
          // A key with no valid value still names that key.
        }
        for (const under of [table, activeTable]) {
          for (const path of inline) for (const id of pathsWithParents([...under, ...path])) mentioned.add(id);
        }
      } else {
        const scanned = scanToml(line, equalsAt(line) + 1, CLEAN);
        state = { multiline: scanned.multiline, depth: scanned.depth };
      }
      lines.push({ kind: 'key', commented, path: [...home, ...key], table: home });
    } else {
      lines.push({ kind: commented ? 'prose' : 'value', commented, path: [], table });
    }
  }
  return { raw, lines, mentioned };
}

/** The first line of the comments right above line `at`, which belong to it. */
function attachedFrom(lines: readonly TomlLine[], at: number): number {
  let start = at;
  while (start > 0 && lines[start - 1]?.kind === 'prose') start -= 1;
  return start;
}

interface ReferenceSetting {
  readonly kind: 'table' | 'key';
  /** Where the generator writes it, for the order. */
  readonly at: number;
  /** Its lines as the generator writes them, line breaks removed. */
  readonly lines: readonly string[];
  /** The paths those lines name (path ids). */
  readonly paths: readonly string[];
  /** A key's table, and whether the generator writes that table commented out. */
  readonly table: readonly string[];
  readonly tableCommented: boolean;
}

function referenceSetting(reference: ScannedToml, key: string): ReferenceSetting {
  const path = key.split('.');
  const { lines, raw } = reference;
  const text = (from: number, to: number): readonly string[] => raw.slice(from, to).map((line) => line.replace(/\r?\n$/u, ''));
  const named = (from: number, to: number): readonly string[] =>
    lines.slice(from, to).flatMap((line) => (line.kind === 'header' || line.kind === 'key' ? pathsWithParents(line.path) : []));
  const first = lines.findIndex((line) => line.kind === 'header' && isUnder(line.path, path));
  if (first !== -1) {
    let end = lines.findIndex((line, at) => at > first && line.kind === 'header' && !isUnder(line.path, path));
    if (end === -1) end = lines.length;
    if (lines.slice(end).some((line) => line.kind === 'header' && isUnder(line.path, path))) {
      throw new ConfigDefaultsError('registry', `${key} is written in more than one place in the generated config`);
    }
    let stop = end === lines.length ? end : attachedFrom(lines, end);
    while (stop > first && lines[stop - 1]?.kind === 'blank') stop -= 1;
    const start = attachedFrom(lines, first);
    return { kind: 'table', at: start, lines: text(start, stop), paths: named(start, stop), table: path, tableCommented: false };
  }
  const at = lines.findIndex((line) => line.kind === 'key' && pathId(line.path) === pathId(path));
  const line = lines[at];
  if (line === undefined) {
    throw new ConfigDefaultsError('registry', `${key} is not a setting the generated config writes`);
  }
  const header = lines.find((candidate) => candidate.kind === 'header' && pathId(candidate.path) === pathId(line.table));
  const start = attachedFrom(lines, at);
  return {
    kind: 'key',
    at: start,
    lines: text(start, at + 1),
    paths: pathsWithParents(path),
    table: line.table,
    tableCommented: header?.commented ?? false,
  };
}

/** The line after which a key of section `header` goes (-1: before the
 * first line): after its last line, before the comments that open the next
 * section and the blank lines before them. */
function sectionEnd(lines: readonly TomlLine[], header: number): number {
  let next = header + 1;
  while (next < lines.length && lines[next]?.kind !== 'header') next += 1;
  let last = next === lines.length ? next - 1 : attachedFrom(lines, next) - 1;
  while (last > header && lines[last]?.kind === 'blank') last -= 1;
  return Math.max(last, header);
}

const commentedOut = (line: string): string => (line.trim() === '' || line.trimStart().startsWith('#') ? line : `# ${line}`);

/**
 * Add each setting the text does not have, in the generator's words from
 * `reference` and as comments, and say which were added. A key goes into the
 * one header the file gives its table: the active one when the table holds
 * values, otherwise the commented one; with none, or more than one, its
 * place is in doubt and it is left out.
 */
export function addSettings(
  text: string,
  wanted: readonly AddedSetting[],
  reference: string,
): { readonly text: string; readonly added: readonly AddedSetting[] } {
  const generated = scanLines(reference, true);
  const file = scanLines(text, false);
  const active = new Set(pathsIn(parse(text) as TomlTable).map(pathId));
  const had = new Set([...file.mentioned, ...active]);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const after = new Map<number, string[]>();
  const sections: (readonly string[])[] = [];
  const added: AddedSetting[] = [];
  const ordered = wanted
    .map((setting) => ({ setting, found: referenceSetting(generated, setting.key) }))
    .sort((left, right) => left.found.at - right.found.at);
  for (const { setting, found } of ordered) {
    if (had.has(pathId(setting.key.split('.')))) continue;
    if (found.kind === 'table') {
      sections.push(found.lines.map(commentedOut));
    } else {
      const tableActive = found.table.length === 0 || active.has(pathId(found.table));
      const headers = found.table.length === 0
        ? [-1]
        : file.lines.flatMap((line, at) =>
            line.kind === 'header' && line.commented !== tableActive && pathId(line.path) === pathId(found.table) ? [at] : []);
      const header = headers.length === 1 ? (headers[0] as number) : null;
      if (header === null) continue;
      // The generator writes a commented-out table's own comments one level
      // deeper; under an active header they read as it writes them there.
      const shallower = header !== -1 && !(file.lines[header]?.commented ?? true) && found.tableCommented;
      const where = sectionEnd(file.lines, header);
      after.set(where, [
        ...(after.get(where) ?? []),
        ...found.lines.map((line) => commentedOut(shallower && line.startsWith('# #') ? line.slice(2) : line)),
      ]);
    }
    for (const id of found.paths) had.add(id);
    added.push(setting);
  }
  if (added.length === 0) return { text, added };
  const withBreak = (line: string): string => (line.endsWith('\n') ? line : `${line}${eol}`);
  const out: string[] = (after.get(-1) ?? []).map(withBreak);
  for (const [at, line] of file.raw.entries()) {
    const extra = after.get(at);
    out.push(extra === undefined ? line : withBreak(line), ...(extra ?? []).map(withBreak));
  }
  for (const section of sections) {
    const last = out.at(-1);
    if (last !== undefined) {
      out[out.length - 1] = withBreak(last);
      if (last.trim() !== '') out.push(eol);
    }
    out.push(...section.map(withBreak));
  }
  return { text: out.join(''), added };
}

/** Take a parsed key out, if it is there. */
function unset(table: TomlTable, key: string): void {
  const segments = key.split('.');
  const leaf = segments.pop() as string;
  let node: unknown = table;
  for (const segment of segments) {
    if (!isTable(node) || !Object.hasOwn(node, segment)) return;
    node = node[segment];
  }
  if (isTable(node)) delete node[leaf];
}

/**
 * Take each section out of the text: every header of its table or a table
 * under it, active or commented out, with the comments right above that
 * header and every line down to the next header of another table; at the
 * end of the file, the blank lines before it too. Every other line stays as
 * it is. A section the file also writes outside its own headers (a dotted
 * key, an inline table) or in lines the scan cannot tell apart is left
 * whole: the text must parse as before less that section, or it is not
 * taken out. A section the file does not name is neither.
 */
export function removeSettings(
  text: string,
  wanted: readonly RemovedSetting[],
): { readonly text: string; readonly removed: readonly RemovedSetting[]; readonly unremoved: readonly RemovedSetting[] } {
  let current = text;
  const removed: RemovedSetting[] = [];
  const unremoved: RemovedSetting[] = [];
  for (const setting of wanted) {
    const path = setting.key.split('.');
    const before = parse(current) as TomlTable;
    const { raw, lines } = scanLines(current, false);
    const drop = new Set<number>();
    const headers = lines.flatMap((line, at) => (line.kind === 'header' ? [at] : []));
    for (const [index, header] of headers.entries()) {
      if (!isUnder(lines[header]?.path ?? [], path)) continue;
      const next = headers[index + 1];
      const end = next === undefined ? lines.length : attachedFrom(lines, next);
      for (let at = attachedFrom(lines, header); at < end; at += 1) drop.add(at);
    }
    if (drop.size === 0) {
      if (lookup(before, setting.key) !== ABSENT) unremoved.push(setting);
      continue;
    }
    // A run that ends the file takes the blank lines before it along.
    let first = lines.length;
    while (first > 0 && drop.has(first - 1)) first -= 1;
    if (first < lines.length) {
      for (let at = first - 1; at >= 0 && lines[at]?.kind === 'blank'; at -= 1) drop.add(at);
    }
    const next = raw.filter((_, at) => !drop.has(at)).join('');
    const expected = parse(current) as TomlTable;
    unset(expected, setting.key);
    let after: TomlTable | null = null;
    try {
      after = parse(next) as TomlTable;
    } catch {
      after = null;
    }
    if (after === null || !isDeepStrictEqual(after, expected)) {
      unremoved.push(setting);
      continue;
    }
    current = next;
    removed.push(setting);
  }
  return { text: current, removed, unremoved };
}

/** The generated file the added lines are taken from: this file's own
 * runtime (the role lines name it), and nothing else of this machine, which
 * no added line carries. */
function referenceFor(text: string, options: PlanOptions): string {
  let config: GruCommandConfig;
  try {
    config = loadConfig(options.env ?? process.env, options.home ?? homedir(), text);
  } catch (error) {
    throw new ConfigDefaultsError('read', `config.toml does not load: ${(error as Error).message}`);
  }
  return renderReferenceConfig({
    instanceDir: config.instanceDir,
    workspaceRoot: config.workspaceRoot,
    managedRepos: [],
    host: config.server.host,
    port: config.server.port,
    token: '',
    runtime: config.runtimes.default,
    model: MODEL_DEFAULT_SENTINEL,
    thinkingLevel: MODEL_DEFAULT_SENTINEL,
    roles: {},
    ...(options.home === undefined ? {} : { home: options.home }),
  });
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
 * changed, what was skipped and what was added. The text is returned only
 * after the proof: it parses to the old values but for the intended ones and
 * the stamp (an added line is a comment, so it changes no value), and the
 * service's own loader accepts it. The file at the instance's config path is
 * read only for its permissions (`[env]` requires a private file).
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

  // A section a later entry removed is never added: the generated file no
  // longer writes it.
  const retired = upgrades.flatMap((entry) => (entry.remove ?? []).map((setting) => setting.key.split('.')));
  const additions = upgrades
    .filter((entry) => entry.version > stamp)
    .flatMap((entry) => (entry.add ?? []).map((setting) => ({ ...setting, version: entry.version })))
    .filter((setting) => !retired.some((path) => isUnder(setting.key.split('.'), path)));
  const removals = upgrades
    .filter((entry) => entry.version > stamp)
    .flatMap((entry) => (entry.remove ?? []).map((setting) => ({ ...setting, version: entry.version })));
  const reference = additions.length === 0 ? null : referenceFor(text, options);
  const edited = inEditor(() => (options.edit ?? editTomlValues)(text, writes, latest));
  const { text: withAdded, added } = reference === null
    ? { text: edited, added: [] }
    : inEditor(() => addSettings(edited, additions, reference));
  const { text: next, removed, unremoved } = inEditor(() => removeSettings(withAdded, removals));
  for (const setting of removed) unset(expected, setting.key);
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
      added,
      removed,
      unremoved,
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
    (value['skipped'] as readonly TomlTable[]).every((entry) => Array.isArray(entry['byHand'])) &&
    // A record from a build that added or removed nothing has no list.
    (value['added'] === undefined || rows(value['added'], ['key', 'name'])) &&
    (value['removed'] === undefined || rows(value['removed'], ['key', 'name'])) &&
    (value['unremoved'] === undefined || rows(value['unremoved'], ['key', 'name']))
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
  const lists = value as { readonly added?: readonly AddedSetting[]; readonly removed?: readonly RemovedSetting[]; readonly unremoved?: readonly RemovedSetting[] };
  return { ...value, added: lists.added ?? [], removed: lists.removed ?? [], unremoved: lists.unremoved ?? [] };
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
  // A file is this start's only once its own write made it. Two starts in the
  // same millisecond pick the same backup name: the one whose create finds the
  // other's file there (EEXIST) must not remove it on the way out.
  const writeNew = (path: string, data: Buffer, fileMode: number): void => {
    try {
      ops.writeNewFile(path, data, fileMode);
    } catch (error) {
      // Any other failure may have left part of a file this start made.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') created.push(path);
      throw error;
    }
    created.push(path);
  };
  try {
    dropUnappliedRecords(directory, plan.report.fromVersion);
    if (existsSync(backup)) throw new Error(`${plan.report.backup} already exists`);
    writeNew(backup, original, mode);
    writeNew(temporary, Buffer.from(plan.text, 'utf-8'), mode);
    // What there is to tell is on disk before the file it describes: a start
    // that ends before telling leaves it for the next one.
    writeNew(recordTemporary, Buffer.from(JSON.stringify(plan.report), 'utf-8'), 0o600);
    ops.rename(recordTemporary, record);
    created.push(record);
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
    added: report.added.map(({ version, key }) => ({ version, key })),
    removed: report.removed.map(({ version, key }) => ({ version, key })),
    unremoved: report.unremoved.map(({ version, key }) => ({ version, key })),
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

/** The feed's line for settings added as comments, or null. It names them
 * without a count (one name can cover several keys), and it stays true when
 * the same start changed a value: writing a comment changes none. */
export function addedSettingsLine(added: readonly AddedSetting[]): string | null {
  const names = [...new Set(added.map((setting) => setting.name))];
  const lastName = names.at(-1);
  if (lastName === undefined) return null;
  const list = names.length === 1 ? lastName : `${names.slice(0, -1).join(', ')} and ${lastName}`;
  return `GC wrote these settings into your config file as comments: ${list}. ` +
    'The comments change nothing: GC goes on using the same values for them.';
}

/** The feed's line for sections taken out, or null. */
export function removedSettingsLine(removed: readonly RemovedSetting[]): string | null {
  const names = [...new Set(removed.map((setting) => setting.name))];
  const lastName = names.at(-1);
  if (lastName === undefined) return null;
  const list = names.length === 1 ? lastName : `${names.slice(0, -1).join(', ')} and ${lastName}`;
  return `GC took these settings out of your config file: ${list}. GC no longer has them, so they did nothing.`;
}

/** The board notice for changed settings, for settings added as comments or
 * taken out, and for those the update could not change itself:
 * informational, never rings. */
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
  const removedLine = removedSettingsLine(report.removed);
  // The removed line is the title unless a value changed too.
  const removed = removedLine === null ? [] : [
    ...(changes.length > 0 ? [removedLine] : []),
    ...[...new Set(report.removed.flatMap((setting) => (setting.note === undefined ? [] : [setting.note])))],
    '',
  ];
  const leftIn = report.unremoved.flatMap((setting) => [
    `Not taken out: ${setting.name}, the [${setting.key}] section. config.toml writes it in a form GC cannot take out safely. ` +
      'GC ignores it; delete it by hand when you like.',
    ...(setting.note === undefined ? [] : [setting.note]),
    '',
  ]);
  const addedLine = addedSettingsLine(report.added);
  // The added line is the title unless a value changed or a section went too.
  const added = addedLine === null ? [] : [
    ...(changes.length > 0 || removedLine !== null ? [addedLine] : []),
    'Each setting line shows GC\'s default, a suggestion or an example, and its explanation says which. ' +
      'A new section is at the end of config.toml, and a new setting of a section you have is at the end of that section.',
    'To change one, remove the # in front of its setting line, and in front of its section line when the section is new, ' +
      'edit the value, then run: gru restart. The explanation lines stay comments.',
    'Lines you delete are not added again, unless the whole old file is copied back.',
    '',
  ];
  return {
    id: `${CONFIG_DEFAULTS_NOTICE_KIND}:${report.backup}`,
    kind: CONFIG_DEFAULTS_NOTICE_KIND,
    routing: 'fyi',
    severity: 'info',
    title: changes.length > 0
      ? 'This update changed some of your settings to the new recommended values'
      : removedLine ?? addedLine ?? (report.unremoved.length > 0 && unwritten(report).length === 0
        ? 'Settings GC no longer has are still in your settings file'
        : 'A new recommended setting could not be applied to your settings file'),
    detail: [
      ...changed,
      ...removed,
      ...added,
      ...leftForOwner,
      ...leftIn,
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
  if (report.changes.length > 0 || report.added.length > 0 || report.removed.length > 0 || report.unremoved.length > 0 || unwritten(report).length > 0) {
    ports.notifications.post(configDefaultsNotice(report));
  }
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
