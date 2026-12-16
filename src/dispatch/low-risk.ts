import { compileCaptureGlob } from '../media/capture-paths.js';
import {
  carryAncestor,
  carryCommit,
  carryDeadline,
  carryDiff,
  carryStore,
  CoverageDeadlineError,
  COVERAGE_CARRY_DEADLINE_MS,
  COVERAGE_PATH_MAX_BYTES,
  isDocumentation,
  isGruCommandPath,
  isHiddenPath,
  isInstructionFile,
  isPlainFile,
  REVIEW_DELTA_MAX_PATHS,
  reviewRulesAt,
  type CarryDeadline,
  type CarryRead,
  type CoverageDiffRecord,
} from './review-source.js';

/**
 * Low-risk changes (issue #702): the service decides, in code, from two
 * commits, whether a pull request only changes documentation, wording or
 * tests. Nothing a model says enters the judgement, and every doubt answers
 * "not low-risk": a wrong automatic merge is far worse than a missed one.
 *
 * The change is the two trees `base..head`, where `base` is the merge base
 * of the pull request's head with its base branch: exactly what a merge
 * brings in, with base merges netted out. It is read with the review
 * coverage carry's reader (docs/REVIEW-INPUTS.md §9): commits as they are,
 * nothing fetched, one deadline for every git call, output and path count
 * bounded. Every changed file must fall in a class; one file outside makes
 * the whole change wait for the owner. A deleted file never counts, in any
 * class (a rename reads as a deletion and an addition): deleting a test is
 * the easiest way to turn a red suite green.
 *
 * GC works on repositories in any language, so no rule assumes one: each
 * rule is a fixed list across many languages, and anything it does not
 * know is not low-risk.
 */

export const LOW_RISK_CLASSES = ['documentation', 'test', 'wording'] as const;
export type LowRiskClass = (typeof LOW_RISK_CLASSES)[number];

/** Why a change is not low-risk. The first group is about the two commits
 * and the repository; the rest names the first file that is outside every
 * class, in git's path order. */
export type LowRiskRefusal =
  | 'repository_unavailable'
  | 'shallow_repository'
  | 'deadline_exceeded'
  | 'base_unknown'
  | 'head_unknown'
  | 'not_ancestor'
  | 'no_change'
  | 'delta_unreadable'
  | 'delta_record_unreadable'
  | 'delta_too_large'
  | 'path_too_long'
  | 'gru_command_changed'
  | 'rules_unknown'
  | 'manifest_unreadable'
  | 'file_deleted'
  | 'hidden_path'
  | 'instruction_file'
  | 'not_a_plain_file'
  | 'build_or_config_file'
  | 'outside_classes'
  | 'wording_unreadable'
  | 'wording_lines_added_or_removed'
  | 'wording_code_changed'
  | 'wording_not_text'
  | 'wording_text_elsewhere';

export interface LowRiskFile {
  readonly path: string;
  readonly class: LowRiskClass;
}

export type LowRiskJudgement =
  | {
    readonly lowRisk: true;
    readonly base: string;
    readonly head: string;
    readonly files: readonly LowRiskFile[];
    /** The manifest blob whose `[review] docs` was read; null when none. */
    readonly manifestBlob: string | null;
  }
  | { readonly lowRisk: false; readonly reason: LowRiskRefusal; readonly path: string | null };

export interface LowRiskInput {
  /** A repository holding both commits (the lane's repository). */
  readonly repoPath: string;
  /** The merge base of the head with the pull request's base branch. */
  readonly base: string;
  readonly head: string;
  /** The commit whose manifest gives the documentation globs: the base the
   * lane was cut from, never the change itself. */
  readonly rulesAt: string;
  readonly deadlineMs?: number;
  readonly now?: () => number;
}

/** A modified file larger than this is never read for wording. */
export const WORDING_FILE_MAX_BYTES = 256 * 1024;

// ------------------------------------------------------------------
// File-name rules, across languages
// ------------------------------------------------------------------

/** Source files of programming languages a test may be written in. Shell,
 * markup, data and configuration formats are not on it: a test folder's
 * `run.sh` or `tsconfig.json` is how the suite runs, not a test. */
export const TEST_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'hxx', 'm', 'mm', 'cs', 'fs', 'fsx', 'vb',
  'java', 'kt', 'scala', 'groovy', 'swift', 'go', 'rs', 'py', 'pyi', 'rb', 'php',
  'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'dart', 'ex', 'exs', 'erl', 'hrl',
  'gleam', 'hs', 'ml', 'mli', 'clj', 'cljs', 'cljc', 'lua', 'r', 'jl', 'zig', 'nim', 'cr', 'elm',
]);

/** Source files whose quoted strings the wording rule can lex: `"…"` and
 * `'…'` are strings there. Left out on purpose: languages where `'` is an
 * operator or a symbol (Lisp family, MATLAB/Objective-C `.m`, Visual Basic
 * comments) or a quoted atom (Erlang), and build-script languages (Groovy,
 * Kotlin script). */
export const WORDING_EXTENSIONS: ReadonlySet<string> = new Set([
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'hxx', 'cs', 'fs', 'java', 'kt', 'scala', 'swift',
  'go', 'rs', 'py', 'pyi', 'rb', 'php', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts',
  'dart', 'ex', 'exs', 'gleam', 'hs', 'ml', 'mli', 'lua', 'r', 'jl', 'zig', 'nim', 'cr', 'elm',
]);

/** File names (the part before the first dot, case folded) that build,
 * configure or run a project or its tests, in any language. */
const BUILD_STEMS: ReadonlySet<string> = new Set([
  'setup', 'conftest', 'noxfile', 'fabfile', 'build', 'gulpfile', 'gruntfile', 'jakefile', 'mix', 'package',
  'settings', 'manage', 'tasks', 'dodo', 'rakefile', 'gemfile', 'makefile', 'justfile', 'dangerfile', 'podfile',
  'fastfile', 'vagrantfile', 'brewfile', 'cmakelists', 'workspace',
]);
/** A middle name part that marks configuration: `vitest.config.ts`,
 * `karma.conf.js`, `jest.setup.ts`, `vitest.workspace.ts`. */
const CONFIG_PARTS: ReadonlySet<string> = new Set(['config', 'conf', 'setup', 'workspace', 'rc']);

/** Folders whose files are tests, compared case folded: `test`, `tests`,
 * `__tests__`, `spec`, `specs`, or a name ending in one after `.`, `_` or `-`
 * (`MyApp.Tests`, `unit_tests`, `integration-test`). */
const TEST_FOLDERS: ReadonlySet<string> = new Set(['test', 'tests', '__tests__', 'spec', 'specs']);
const TEST_FOLDER_SUFFIX = /[._-](?:test|tests|spec|specs)$/u;
/** Fixture folders: anywhere (Go's `testdata`, Jest's `__snapshots__`), or
 * only inside a test folder. */
const FIXTURE_FOLDERS_ANYWHERE: ReadonlySet<string> = new Set(['testdata', '__snapshots__']);
const FIXTURE_FOLDERS_IN_TESTS: ReadonlySet<string> = new Set(['fixtures', '__fixtures__']);

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** The extension after the last dot, case folded; '' when there is none. */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
}

/** A file that builds, configures or runs the project or its tests. */
export function isBuildOrConfigName(path: string): boolean {
  const parts = baseName(path).toLowerCase().split('.');
  const stem = parts[0]!;
  if (BUILD_STEMS.has(stem) || stem.startsWith('setup')) return true;
  return parts.slice(1, -1).some((part) => CONFIG_PARTS.has(part));
}

function isTestFolder(segment: string): boolean {
  const folded = segment.toLowerCase();
  return TEST_FOLDERS.has(folded) || TEST_FOLDER_SUFFIX.test(folded);
}

/** A name only a test has, whatever folder it is in: `*.test.*` and
 * `*.spec.*`, Go's `*_test.go` (the compiler leaves it out of the build),
 * pytest's `test_*.py` and `*_test.py`, RSpec's `*_spec.rb`. Other
 * conventions (`FooTest.java`, `foo_test.exs`) live in a test folder, which
 * the folder rule reads: a name alone like `SplitTest.java` can be a
 * product class. */
function hasTestName(name: string): boolean {
  const extension = extensionOf(name);
  const stem = name.slice(0, name.length - extension.length - 1);
  if (/\.(?:test|spec)$/u.test(stem)) return true;
  if (extension === 'go') return stem.endsWith('_test');
  if (extension === 'py') return stem.startsWith('test_') || stem.endsWith('_test');
  if (extension === 'rb') return stem.endsWith('_spec');
  return false;
}

/** Whether a changed path is a test by its name and folders alone (the
 * hidden-path, instruction-file and plain-file backstops are applied before
 * this). Test configuration and build files never are. */
export function isTestPath(path: string): boolean {
  const segments = path.split('/');
  const name = segments.pop()!;
  if (isBuildOrConfigName(name)) return false;
  const folded = segments.map((segment) => segment.toLowerCase());
  const testFolder = segments.findIndex(isTestFolder);
  if (folded.some((segment) => FIXTURE_FOLDERS_ANYWHERE.has(segment))) return true;
  if (testFolder >= 0 && folded.slice(testFolder + 1).some((segment) => FIXTURE_FOLDERS_IN_TESTS.has(segment))) return true;
  if (!TEST_SOURCE_EXTENSIONS.has(extensionOf(name))) return false;
  return testFolder >= 0 || hasTestName(name);
}

// ------------------------------------------------------------------
// Wording: only text people read moved
// ------------------------------------------------------------------

interface LexedString {
  readonly quote: '"' | "'";
  readonly text: string;
  /** The opening quote follows a letter, a digit or a sigil (`f"`, `b"`,
   * `r"`, `@"`, `$"`, `:"`): a prefix that can make it a format, a byte
   * string, a pattern or a symbol. Such a string never counts as wording. */
  readonly prefixed: boolean;
}

interface LexedLine {
  /** The text outside strings, split at each string. */
  readonly outside: readonly string[];
  readonly strings: readonly LexedString[];
}

const WORD_CHAR = /[\p{L}\p{N}_]/u;
/** What may stand right before an opening quote of a string that can be
 * wording: the line's start, a space, an opening bracket, `,`, `=` or `+`. */
const PLAIN_BEFORE_QUOTE = /[\s([{,=+]/u;

/**
 * One line lexed on its own, from its start, with one generic lexer:
 * `"…"` and `'…'` with backslash escapes. A `'` after a letter or digit is
 * not a quote (an apostrophe, a prime, a lifetime). Null when a quote does
 * not close on the line, or a `'` string touches a letter or digit outside:
 * the line cannot be read, so it is not wording.
 */
export function lexLine(line: string): LexedLine | null {
  const outside: string[] = [];
  const strings: LexedString[] = [];
  let segment = '';
  let index = 0;
  while (index < line.length) {
    const char = line[index]!;
    const before = index === 0 ? '' : line[index - 1]!;
    if (char !== '"' && char !== "'") {
      segment += char;
      index += 1;
      continue;
    }
    if (char === "'" && before !== '' && WORD_CHAR.test(before)) {
      segment += char;
      index += 1;
      continue;
    }
    let close = index + 1;
    while (close < line.length && line[close] !== char) close += line[close] === '\\' ? 2 : 1;
    if (close >= line.length) return null;
    const after = line[close + 1] ?? '';
    if (char === "'" && after !== '' && WORD_CHAR.test(after)) return null;
    outside.push(segment);
    segment = '';
    strings.push({
      quote: char,
      text: line.slice(index + 1, close),
      prefixed: (before !== '' && !PLAIN_BEFORE_QUOTE.test(before)) || (after !== '' && WORD_CHAR.test(after)),
    });
    index = close + 1;
  }
  outside.push(segment);
  return { outside, strings };
}

/** Letters, marks, digits, spaces and plain sentence punctuation; nothing a
 * format, a path, a URL, a query, a pattern or a command needs. */
const TEXT_CHARS = /^[\p{L}\p{M}\p{Nd} .,!?'"’‘“”\-–—…:]+$/u;
const SENTENCE_START = /^[\p{Lu}\p{Lt}\p{Lo}]/u;
const SENTENCE_END = /[.!?…]$/u;

/**
 * Whether a string's contents read as a sentence a person reads: only the
 * characters above, a `:` only before a space, no space at either end, at
 * least two words, starting with a capital letter (or a letter of a script
 * without case) and ending with `.`, `!`, `?` or `…`. Every language's
 * interpolation marker (`$`, `{}`, `%`, `#{`, `@`, `\(`) and every escape
 * falls outside, and so do keys (`save_button`), commands (`vitest run`),
 * queries without end punctuation and URLs.
 */
export function readsAsText(text: string): boolean {
  if (!TEXT_CHARS.test(text) || text !== text.trim() || /:(?! )/u.test(text)) return false;
  if (!SENTENCE_START.test(text) || !SENTENCE_END.test(text)) return false;
  return text.split(/\s+/u).filter((word) => /\p{L}/u.test(word)).length >= 2;
}

/** The string pairs one changed line pair moved, or null when anything
 * outside a string moved, or a moved string does not read as text on both
 * sides. */
function movedText(oldLine: string, newLine: string): readonly { readonly before: string; readonly after: string }[] | 'code' | 'not_text' {
  const before = lexLine(oldLine);
  const after = lexLine(newLine);
  if (before === null || after === null) return 'code';
  if (before.strings.length !== after.strings.length || before.outside.some((text, index) => text !== after.outside[index])) return 'code';
  const moved: { before: string; after: string }[] = [];
  for (const [index, old] of before.strings.entries()) {
    const now = after.strings[index]!;
    if (old.quote !== now.quote || old.prefixed !== now.prefixed) return 'code';
    if (old.text === now.text) continue;
    if (old.prefixed || !readsAsText(old.text) || !readsAsText(now.text)) return 'not_text';
    moved.push({ before: old.text, after: now.text });
  }
  return moved.length === 0 ? 'code' : moved;
}

function decodeText(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** One side of a modified file, read whole, when it is small enough to
 * judge and is UTF-8 text. */
function readSide(read: CarryRead, commit: string, path: string): string | null {
  const size = read(['cat-file', '-s', `${commit}:${path}`]);
  if (size.status !== 0 || !(Number(size.stdout.toString('utf-8')) <= WORDING_FILE_MAX_BYTES)) return null;
  const blob = read(['cat-file', 'blob', `${commit}:${path}`]);
  return blob.status === 0 && !blob.overflow ? decodeText(blob.stdout) : null;
}

/** The texts a modified source file's wording change replaced, or why it is
 * not a wording change. */
function wordingChange(read: CarryRead, base: string, head: string, path: string, check: () => void): readonly string[] | LowRiskRefusal {
  const before = readSide(read, base, path);
  const after = readSide(read, head, path);
  if (before === null || after === null) return 'wording_unreadable';
  const oldLines = before.split('\n');
  const newLines = after.split('\n');
  if (oldLines.length !== newLines.length) return 'wording_lines_added_or_removed';
  const replaced: string[] = [];
  for (const [index, oldLine] of oldLines.entries()) {
    check();
    const newLine = newLines[index]!;
    if (oldLine === newLine) continue;
    const moved = movedText(oldLine, newLine);
    if (moved === 'code') return 'wording_code_changed';
    if (moved === 'not_text') return 'wording_not_text';
    replaced.push(...moved.map((pair) => pair.before));
  }
  return replaced.length === 0 ? 'wording_code_changed' : replaced;
}

/** Whether any of `texts` still occurs anywhere in `head`'s tree: a text
 * also matched or used as a key elsewhere waits for the owner. Null when
 * git cannot say. */
function occursAt(read: CarryRead, head: string, texts: readonly string[]): { readonly found: boolean; readonly path: string | null } | null {
  const unique = [...new Set(texts)];
  const result = read(['grep', '-F', '-I', '-l', '-z', '--no-color', '--no-textconv', ...unique.flatMap((text) => ['-e', text]), head, '--']);
  if (result.status === 1 && !result.overflow) return { found: false, path: null };
  if (result.status !== 0) return null;
  const [first] = result.stdout.toString('utf-8').split('\0');
  return { found: true, path: first === undefined || first === '' ? null : first.slice(head.length + 1) };
}

// ------------------------------------------------------------------
// The judgement
// ------------------------------------------------------------------

function fileClass(
  record: CoverageDiffRecord,
  isDocs: (path: string) => boolean,
): LowRiskClass | 'wording-candidate' | LowRiskRefusal {
  if (record.status === 'D') return 'file_deleted';
  if (isHiddenPath(record.path)) return 'hidden_path';
  if (isInstructionFile(record.path)) return 'instruction_file';
  if (!isPlainFile(record)) return 'not_a_plain_file';
  if (isDocs(record.path)) return 'documentation';
  if (isBuildOrConfigName(record.path)) return 'build_or_config_file';
  if (isTestPath(record.path)) return 'test';
  if (record.status === 'M' && WORDING_EXTENSIONS.has(extensionOf(baseName(record.path)))) return 'wording-candidate';
  return 'outside_classes';
}

function judge(read: CarryRead, input: LowRiskInput, deadline: CarryDeadline): LowRiskJudgement {
  const refuse = (reason: LowRiskRefusal, path: string | null = null): LowRiskJudgement => ({ lowRisk: false, reason, path });
  const base = carryCommit(read, input.base.trim().toLowerCase());
  if (base === null) return refuse('base_unknown');
  const head = carryCommit(read, input.head.trim().toLowerCase());
  if (head === null) return refuse('head_unknown');
  const descends = carryAncestor(read, base, head);
  if (descends !== true) return refuse(descends === false ? 'not_ancestor' : 'delta_unreadable');
  const delta = carryDiff(read, base, head, deadline.check);
  if (typeof delta === 'string') return refuse(delta);
  if (delta.length === 0) return refuse('no_change');
  if (delta.length > REVIEW_DELTA_MAX_PATHS) return refuse('delta_too_large');
  const long = delta.find((record) => Buffer.byteLength(record.path, 'utf-8') > COVERAGE_PATH_MAX_BYTES);
  if (long !== undefined) return refuse('path_too_long');
  const manifestPath = delta.find((record) => isGruCommandPath(record.path));
  if (manifestPath !== undefined) return refuse('gru_command_changed', manifestPath.path);
  const rulesAt = carryCommit(read, input.rulesAt.trim().toLowerCase());
  if (rulesAt === null) return refuse('rules_unknown');
  const rules = reviewRulesAt(read, rulesAt);
  if (rules === null) return refuse('manifest_unreadable');
  const globs = rules.review.docs.map(compileCaptureGlob);
  const isDocs = (path: string): boolean => globs.length > 0 && isDocumentation(globs, path, deadline.check);
  const files: LowRiskFile[] = [];
  const replaced: string[] = [];
  for (const record of delta) {
    deadline.check();
    const judged = fileClass(record, isDocs);
    if (judged === 'wording-candidate') {
      const texts = wordingChange(read, base, head, record.path, deadline.check);
      if (typeof texts === 'string') return refuse(texts, record.path);
      replaced.push(...texts);
      files.push({ path: record.path, class: 'wording' });
    } else if ((LOW_RISK_CLASSES as readonly string[]).includes(judged)) {
      files.push({ path: record.path, class: judged as LowRiskClass });
    } else {
      return refuse(judged as LowRiskRefusal, record.path);
    }
  }
  if (replaced.length > 0) {
    const elsewhere = occursAt(read, head, replaced);
    if (elsewhere === null) return refuse('wording_unreadable');
    if (elsewhere.found) return refuse('wording_text_elsewhere', elsewhere.path);
  }
  return { lowRisk: true, base, head, files, manifestBlob: rules.manifestBlob };
}

/**
 * Judge whether `base..head` is a low-risk change. Every git call shares one
 * deadline (default {@link COVERAGE_CARRY_DEADLINE_MS}); a question past it
 * answers `deadline_exceeded`. It runs synchronously.
 */
export function classifyLowRiskChange(input: LowRiskInput): LowRiskJudgement {
  const deadline = carryDeadline(input.deadlineMs ?? COVERAGE_CARRY_DEADLINE_MS, input.now ?? Date.now);
  try {
    const store = carryStore(input.repoPath, deadline);
    if (typeof store === 'string') return { lowRisk: false, reason: store, path: null };
    return judge(store.read, input, deadline);
  } catch (error) {
    if (error instanceof CoverageDeadlineError) return { lowRisk: false, reason: 'deadline_exceeded', path: null };
    throw error;
  }
}

/** Counts of a low-risk change's files per class, for records and notices. */
export function classCounts(files: readonly LowRiskFile[]): Readonly<Record<LowRiskClass, number>> {
  const counts = { documentation: 0, test: 0, wording: 0 };
  for (const file of files) counts[file.class] += 1;
  return counts;
}
