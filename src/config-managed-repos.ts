import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'smol-toml';
import { FILE_OPS, layoutOf, pathId, type ConfigFileOps } from './config-defaults.js';
import { loadConfig, tomlErrorSummary, tomlString, type GruCommandConfig } from './config.js';

/**
 * GC adds a repository it created for a plan to `managed_repos` in
 * config.toml (#693 phase 3, docs/CONFIG.md, "Settings GC writes"). Only
 * that list changes, by one name; every other byte of the file stays. The
 * edit is proven before anything is written: the new file must parse to the
 * old one with the name added to the list, and the service's own loader must
 * accept it. The previous file is kept beside it, and the new one replaces
 * it in one rename, as the new-defaults step does (src/config-defaults.ts).
 */

export type ManagedRepoWriteCode = 'read' | 'edit' | 'proof' | 'refused' | 'write';

/** Why the name was not added; the message never quotes a config value.
 * `plain` is the reason in the owner's words, with no path in it: what the
 * page, FOR YOU and the plan's record show. */
export class ManagedRepoWriteError extends Error {
  readonly plain: string;
  constructor(
    readonly code: ManagedRepoWriteCode,
    message: string,
    plain?: string,
  ) {
    super(message);
    this.name = 'ManagedRepoWriteError';
    this.plain = plain ?? message;
  }
}

const KEY = 'managed_repos';

export type ManagedRepoPlan =
  | { readonly status: 'listed' }
  | { readonly status: 'add'; readonly text: string; readonly config: GruCommandConfig };

export interface ManagedRepoPlanOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
}

type TomlTable = Record<string, unknown>;

function parsed(text: string, code: ManagedRepoWriteCode, what: string): TomlTable {
  try {
    return parse(text) as TomlTable;
  } catch (error) {
    // The summary only: the parser quotes source lines, which can hold secrets.
    throw new ManagedRepoWriteError(code, `${what} does not parse: ${tomlErrorSummary(error)}`, `${what} doesn't read as TOML`);
  }
}

/** A position in a file split into lines. */
interface At {
  readonly line: number;
  readonly col: number;
}

interface ArrayShape {
  /** The closing `]`. */
  readonly close: At;
  /** Just after the last element's last character; null when it has none. */
  readonly lastValue: At | null;
  /** Just after a comma that follows the last element, if one does. */
  readonly trailingComma: At | null;
}

/** The index after the single-line string opening at `col`. */
function afterString(line: string, col: number): number {
  const quote = line[col] as string;
  let next = col + 1;
  while (next < line.length && line[next] !== quote) next += quote === '"' && line[next] === '\\' ? 2 : 1;
  if (next >= line.length) throw new ManagedRepoWriteError('edit', `a string in ${KEY} does not end on its line`);
  return next + 1;
}

/** Walk the array value opening at `from` (its `[`), over as many lines as
 * it takes: where it closes, its last element, and whether a comma follows
 * that element. */
function arrayShape(lines: readonly string[], from: At): ArrayShape {
  let depth = 0;
  let lastValue: At | null = null;
  let trailingComma: At | null = null;
  let multiline: { readonly quote: string } | null = null;
  for (let line = from.line; line < lines.length; line += 1) {
    const text = (lines[line] as string).replace(/\r?\n$/u, '');
    let col = line === from.line ? from.col : 0;
    while (col < text.length) {
      const char = text[col] as string;
      if (multiline !== null) {
        if (multiline.quote === '"""' && char === '\\') {
          col += 2;
        } else if (text.startsWith(multiline.quote, col)) {
          col += 3;
          while (text[col] === multiline.quote[0]) col += 1;
          multiline = null;
          lastValue = { line, col };
          trailingComma = null;
        } else {
          col += 1;
        }
        continue;
      }
      if (char === '#') break;
      if (char === ' ' || char === '\t') {
        col += 1;
      } else if (text.startsWith('"""', col) || text.startsWith("'''", col)) {
        multiline = { quote: text.slice(col, col + 3) };
        col += 3;
      } else if (char === '"' || char === "'") {
        col = afterString(text, col);
        lastValue = { line, col };
        trailingComma = null;
      } else if (char === '[' || char === '{') {
        depth += 1;
        col += 1;
      } else if (char === ']' || char === '}') {
        depth -= 1;
        if (depth === 0) {
          if (char !== ']') throw new ManagedRepoWriteError('edit', `${KEY} is not written as a list`);
          return { close: { line, col }, lastValue, trailingComma };
        }
        col += 1;
        lastValue = { line, col };
        trailingComma = null;
      } else if (char === ',') {
        col += 1;
        if (depth === 1) trailingComma = { line, col };
      } else {
        col += 1;
        lastValue = { line, col };
        trailingComma = null;
      }
    }
  }
  throw new ManagedRepoWriteError('edit', `${KEY}'s list does not close`);
}

const indentOf = (line: string): string => /^[ \t]*/u.exec(line)?.[0] ?? '';

/** The text with `name` added as the last element of `managed_repos`, in the
 * list's own layout: on one line, or a line of its own before the `]`. */
function withName(text: string, name: string): string {
  const lines = text.split(/(?<=\n)/u);
  // A new line ends as the line it follows does; the file's first ending
  // when that one has none.
  const fileEol = /\r?\n/u.exec(text)?.[0] ?? '\n';
  const eolOf = (line: string | undefined): string => (line?.endsWith('\r\n') === true ? '\r\n' : line?.endsWith('\n') === true ? '\n' : fileEol);
  const literal = tomlString(name);
  const { values, lastRootLine } = layoutOf(lines);
  const span = values.get(pathId([KEY]));
  if (span === undefined) {
    // No such line: add one after the top-level keys, as the defaults stamp is.
    const previous = lines[lastRootLine];
    const eol = eolOf(previous);
    if (previous !== undefined && !previous.endsWith('\n')) lines[lastRootLine] = `${previous}${eol}`;
    lines.splice(lastRootLine + 1, 0, `${KEY} = [${literal}]${eol}`);
    return lines.join('');
  }
  if ((lines[span.line] as string)[span.start] !== '[') throw new ManagedRepoWriteError('edit', `${KEY} is not written as a list`);
  const shape = arrayShape(lines, { line: span.line, col: span.start });
  const closeLine = lines[shape.close.line] as string;
  const ownLine = shape.close.line > span.line && closeLine.slice(0, shape.close.col).trim() === '';
  const insert = (at: At, piece: string): void => {
    const line = lines[at.line] as string;
    lines[at.line] = `${line.slice(0, at.col)}${piece}${line.slice(at.col)}`;
  };
  if (!ownLine) {
    if (shape.trailingComma !== null) insert(shape.trailingComma, ` ${literal}`);
    else if (shape.lastValue !== null) insert(shape.lastValue, `, ${literal}`);
    else insert(shape.close, literal);
    return lines.join('');
  }
  // `]` on a line of its own: the name goes on a line of its own above it,
  // indented as the element before it, and with a comma when they have one.
  const before = shape.trailingComma ?? shape.lastValue;
  const indent = before !== null && before.line > span.line ? indentOf(lines[before.line] as string) : `${indentOf(closeLine)}  `;
  const eol = eolOf(lines[shape.close.line - 1]);
  lines.splice(shape.close.line, 0, `${indent}${literal}${shape.trailingComma !== null ? ',' : ''}${eol}`);
  if (shape.trailingComma === null && shape.lastValue !== null) insert(shape.lastValue, ',');
  return lines.join('');
}

/** Plan adding `name`: nothing when the list has it, else the new text,
 * proven. Nothing is written. */
export function planManagedRepoAdd(text: string, name: string, options: ManagedRepoPlanOptions = {}): ManagedRepoPlan {
  const before = parsed(text, 'read', 'config.toml');
  const current = before[KEY];
  if (current !== undefined && (!Array.isArray(current) || current.some((entry) => typeof entry !== 'string'))) {
    throw new ManagedRepoWriteError('read', `${KEY} is not a list of names`);
  }
  const names = (current ?? []) as readonly string[];
  if (names.includes(name)) return { status: 'listed' };
  let next: string;
  try {
    next = withName(text, name);
  } catch (error) {
    if (error instanceof ManagedRepoWriteError) throw error;
    throw new ManagedRepoWriteError('edit', `the editor could not rewrite the file: ${tomlErrorSummary(error)}`, "GC's editor can't add a name to the list as it is written");
  }
  const after = parsed(next, 'proof', 'the edited file');
  if (!isDeepStrictEqual(after, { ...before, [KEY]: [...names, name] })) {
    throw new ManagedRepoWriteError('proof', `the edited file would change more than ${KEY}`);
  }
  let config: GruCommandConfig;
  try {
    config = loadConfig(options.env ?? process.env, options.home ?? homedir(), next);
  } catch (error) {
    throw new ManagedRepoWriteError('proof', `the edited file does not load: ${(error as Error).message}`, 'the edited file would not load');
  }
  if (!config.managedRepos.includes(name)) throw new ManagedRepoWriteError('proof', `the edited file does not list the name in ${KEY}`);
  return { status: 'add', text: next, config };
}

export interface ManagedRepoWriteOptions extends ManagedRepoPlanOptions {
  readonly now?: () => Date;
  readonly ops?: Partial<ConfigFileOps>;
  /** Called with the new config before anything is written; a throw refuses. */
  readonly guard?: (config: GruCommandConfig) => void;
}

export type ManagedRepoWrite =
  | { readonly status: 'listed' }
  /** `backup`: the previous file's name, beside config.toml. */
  | { readonly status: 'added'; readonly backup: string };

const TEMPORARY = (target: string): RegExp => new RegExp(`^\\.${basename(target).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\.repo-\\d+\\.tmp$`, 'u');

/** The file's text, refused unless every byte is UTF-8: it is rewritten
 * byte for byte. */
function utf8(original: Buffer): string {
  const text = original.toString('utf-8');
  if (!Buffer.from(text, 'utf-8').equals(original)) {
    throw new ManagedRepoWriteError('read', 'config.toml is not valid UTF-8, so it cannot be rewritten byte for byte', "it isn't valid UTF-8, so GC can't rewrite it byte for byte");
  }
  return text;
}

/** Whether GC may write the config at `configPath`: the file the link
 * leads to, the folder it is in (the new file is renamed over it there),
 * and the folder of config.toml itself (the previous file is kept there).
 * A file whose owner took away its own write permission is theirs to keep
 * as it is: refused, never rewritten. */
function writeProblem(configPath: string): ManagedRepoWriteError | null {
  const target = realpathSync(configPath);
  if ((statSync(target).mode & 0o200) === 0) return new ManagedRepoWriteError('refused', 'config.toml is read-only', 'the file is read-only');
  try {
    accessSync(target, constants.W_OK);
  } catch {
    return new ManagedRepoWriteError('refused', 'this process may not write config.toml', 'GC may not write the file');
  }
  for (const folder of new Set([dirname(target), dirname(configPath)])) {
    try {
      accessSync(folder, constants.W_OK | constants.X_OK);
    } catch {
      return new ManagedRepoWriteError('refused', "this process may not write config.toml's folder", 'GC may not write the folder it is in');
    }
  }
  return null;
}

/** Whether `name` can be added to the file as it is now: null when it can
 * (or is listed already), else why not. Writes nothing. */
export function managedRepoAddProblem(configPath: string, name: string, options: ManagedRepoPlanOptions = {}): ManagedRepoWriteError | null {
  try {
    if (!existsSync(configPath)) throw new ManagedRepoWriteError('read', 'there is no config.toml to add it to', 'there is no settings file');
    const plan = planManagedRepoAdd(utf8(readFileSync(realpathSync(configPath))), name, options);
    return plan.status === 'listed' ? null : writeProblem(configPath);
  } catch (error) {
    if (error instanceof ManagedRepoWriteError) return error;
    return new ManagedRepoWriteError('read', `config.toml cannot be read: ${(error as NodeJS.ErrnoException).code ?? 'unknown error'}`, "GC can't read it");
  }
}

/**
 * Add `name` to `managed_repos` in the config at `configPath`: the previous
 * file first, as `config.toml.before-repo-<name>-<time>` beside it, then the
 * new one through a temporary file renamed over it. A name already listed
 * writes nothing (`listed`), so a second run after a crash is safe.
 */
export function addManagedRepo(configPath: string, name: string, options: ManagedRepoWriteOptions = {}): ManagedRepoWrite {
  if (!existsSync(configPath)) throw new ManagedRepoWriteError('read', 'there is no config.toml to add it to', 'there is no settings file');
  // A symlinked config keeps its link: the file it points at is replaced.
  const target = realpathSync(configPath);
  const identity = (): string => {
    const info = statSync(target);
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  };
  const read = identity();
  const original = readFileSync(target);
  const mode = statSync(target).mode & 0o7777;
  const text = utf8(original);
  const plan = planManagedRepoAdd(text, name, options);
  if (plan.status === 'listed') return { status: 'listed' };
  const refused = writeProblem(configPath);
  if (refused !== null) throw refused;
  try {
    options.guard?.(plan.config);
  } catch (error) {
    throw new ManagedRepoWriteError('refused', `this process may not rewrite the config: ${(error as Error).message}`, 'this GC may not rewrite it');
  }
  // A process killed between writing its temporary file and renaming it
  // leaves a copy that holds the pairing token: only that exact name is removed.
  const temporaries = TEMPORARY(target);
  for (const entry of readdirSync(dirname(target), { withFileTypes: true })) {
    if (entry.isFile() && temporaries.test(entry.name)) rmSync(join(dirname(target), entry.name), { force: true });
  }
  const ops: ConfigFileOps = { ...FILE_OPS, ...options.ops };
  const at = (options.now ?? (() => new Date()))().toISOString().replace(/[-:]/gu, '').replace('.', '');
  const backupName = `config.toml.before-repo-${name}-${at}`;
  // Beside config.toml itself, never beside a symlink's target.
  const backup = join(dirname(configPath), backupName);
  const temporary = join(dirname(target), `.${basename(target)}.repo-${String(process.pid)}.tmp`);
  const created: string[] = [];
  try {
    if (existsSync(backup)) throw new Error(`${backupName} already exists`);
    created.push(backup);
    ops.writeNewFile(backup, original, mode);
    created.push(temporary);
    ops.writeNewFile(temporary, Buffer.from(plan.text, 'utf-8'), mode);
    if (identity() !== read) throw new Error('config.toml changed while the change was being prepared');
    ops.rename(temporary, target);
  } catch (error) {
    // The rename is the only step that touches the config, so it still
    // holds its old bytes; what this attempt made is removed with it.
    for (const path of created) rmSync(path, { force: true });
    throw new ManagedRepoWriteError('write', `could not write the new config: ${(error as Error).message}`, "GC couldn't write it");
  }
  return { status: 'added', backup: backupName };
}
