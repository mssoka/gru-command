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
  soleMergeBase,
  type CarryDeadline,
  type CarryRead,
  type CoverageDiffRecord,
} from './review-source.js';

/**
 * Low-risk changes (issue #702): the service decides, in code, from two
 * commits, whether a pull request only changes documentation or tests.
 * Nothing a model says enters the judgement, and every doubt answers "not
 * low-risk": a wrong automatic merge is far worse than a missed one.
 *
 * The change is the two trees `base..head`, where `base` is the one merge
 * base of the pull request's head with its target branch: exactly what a
 * merge brings in. It is read with the review coverage carry's reader
 * (docs/REVIEW-INPUTS.md §9): commits as they are, nothing fetched, one
 * deadline for every git call, output and path count bounded. Every changed
 * file must fall in a class; one file outside makes the whole change wait
 * for the owner. A deleted file never counts, in any class (a rename reads
 * as a deletion and an addition): deleting a test is the easiest way to turn
 * a red suite green.
 *
 * GC works on repositories in any language, so no rule assumes one: each
 * rule is a fixed list across many languages, and anything it does not
 * know is not low-risk. Text inside code is not a class: a
 * character test cannot tell text shown to people from a query, a
 * comparison, a key or an instruction to a model.
 */

export const LOW_RISK_CLASSES = ['documentation', 'test'] as const;
export type LowRiskClass = (typeof LOW_RISK_CLASSES)[number];

/** Why a change is not low-risk. The first group is about the commits and
 * the repository; the rest names the first file that is outside every
 * class, in git's path order. */
export type LowRiskRefusal =
  | 'repository_unavailable'
  | 'shallow_repository'
  | 'deadline_exceeded'
  | 'base_unknown'
  | 'head_unknown'
  | 'not_ancestor'
  | 'target_unknown'
  | 'several_merge_bases'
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
  | 'test_setup_file'
  | 'code_changed'
  | 'documentation_format'
  | 'documentation_unreadable'
  | 'documentation_active_content'
  | 'outside_classes';

/** Each refusal in the words the owner and Gru read. */
export const LOW_RISK_REFUSAL_TEXT: Readonly<Record<LowRiskRefusal, string>> = {
  repository_unavailable: 'GC could not read the repository',
  shallow_repository: 'the repository is a shallow clone, so GC cannot see the whole change',
  deadline_exceeded: 'reading the change took too long',
  base_unknown: 'the commit the change starts from is not in the repository',
  head_unknown: 'the commit Perkins passed is not in the repository',
  not_ancestor: 'the change does not start from its target branch',
  target_unknown: 'the target branch\'s newest commit is not in the repository, so GC cannot check the change\'s merge base',
  several_merge_bases: 'the change and its target branch share more than one merge base',
  no_change: 'it changes nothing',
  delta_unreadable: 'GC could not read the change',
  delta_record_unreadable: 'GC could not read the change',
  delta_too_large: 'it changes too many files',
  path_too_long: 'a file name is too long',
  gru_command_changed: 'it changes GC\'s settings for the repository',
  rules_unknown: 'GC could not read which folders hold documentation',
  manifest_unreadable: 'GC could not read which folders hold documentation',
  file_deleted: 'it deletes or renames a file',
  hidden_path: 'it changes a hidden file or folder',
  instruction_file: 'it changes a file agents read as instructions',
  not_a_plain_file: 'it changes a file\'s type or makes it executable',
  build_or_config_file: 'it changes how the project is built, configured or tested',
  test_setup_file: 'it changes test setup that steers how the tests run',
  code_changed: 'it changes code',
  documentation_format: 'it changes a document in a format that can run code (only plain documents and pictures count)',
  documentation_unreadable: 'GC could not read a changed document',
  documentation_active_content: 'a changed document holds a script or an import',
  outside_classes: 'it changes more than documentation or tests',
};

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
  /** The merge base of the head with the pull request's target branch. */
  readonly base: string;
  readonly head: string;
  /** The newest commit of the target branch, as GitHub reported it with the
   * merge base; null when unknown. Needed only when the change holds a merge
   * commit, to prove `base` is the only merge base. */
  readonly target: string | null;
  /** The commit whose manifest gives the documentation globs: the base the
   * lane was cut from, never the change itself. */
  readonly rulesAt: string;
  readonly deadlineMs?: number;
  readonly now?: () => number;
}

/** A changed text document larger than this is never read, and waits. */
export const DOCUMENT_READ_MAX_BYTES = 256 * 1024;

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

/** Code of any kind: the test languages above plus scripts, build
 * languages, queries and components. Outside a test such a file is code,
 * whatever folder holds it and whatever the documentation globs say. */
export const CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  ...TEST_SOURCE_EXTENSIONS,
  'sh', 'bash', 'zsh', 'fish', 'ksh', 'csh', 'tcsh', 'ps1', 'psm1', 'psd1', 'bat', 'cmd', 'vbs', 'applescript',
  'pl', 'pm', 'tcl', 'awk', 'sql', 'kts', 'gradle', 'bzl', 'cmake', 'mk', 'nix', 'vue', 'svelte', 'astro', 'wasm',
]);

/** The documents and pictures that can count as documentation: plain text
 * formats and raster pictures. MDX, HTML and SVG can run code, and wait. */
export const DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  'md', 'markdown', 'txt', 'rst', 'adoc', 'png', 'jpg', 'jpeg', 'gif', 'webp',
]);
const TEXT_DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set(['md', 'markdown', 'txt', 'rst', 'adoc']);
const MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set(['md', 'markdown']);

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

/** Test folders at the top of the repository only: deeper, a folder named
 * `test` or `spec` can be shipped code (`django/test/client.py`). */
const TOP_TEST_FOLDERS: ReadonlySet<string> = new Set(['test', 'tests', 'spec']);
/** Fixture folders inside a test folder: their files count whatever their
 * format. */
const FIXTURE_FOLDERS: ReadonlySet<string> = new Set(['fixtures', '__fixtures__', '__snapshots__', 'testdata']);
/** Words in a file name that mark test setup, which steers how every test
 * runs (`globalSetup.ts`, `env-setup.ts`, `hooks.ts`). */
const TEST_STEERING_WORDS: readonly string[] = ['setup', 'teardown', 'global', 'hooks'];

/** Agent instruction names this classifier adds to the review carry's
 * family (some agents read `AGENT.md`, singular). */
const CLASSIFIER_INSTRUCTION_PREFIXES: readonly string[] = ['agent.'];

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

/** Whether a file is an agent instruction file for this classifier: the
 * review carry's family, plus `AGENT.md`. */
export function isAgentInstructionFile(path: string): boolean {
  if (isInstructionFile(path)) return true;
  const name = baseName(path).normalize('NFKC').toLowerCase();
  return CLASSIFIER_INSTRUCTION_PREFIXES.some((prefix) => name === prefix.slice(0, -1) || name.startsWith(prefix));
}

/** How many leading folders make the path's test folder: 1 for `test/`,
 * `tests/` or `spec/` at the top, 2 for Maven's and Gradle's `src/test/`,
 * up to and including `__tests__/` anywhere; -1 when there is none. */
function testFolderDepth(folders: readonly string[]): number {
  if (folders.length >= 1 && TOP_TEST_FOLDERS.has(folders[0]!)) return 1;
  if (folders.length >= 2 && folders[0] === 'src' && folders[1] === 'test') return 2;
  const jest = folders.indexOf('__tests__');
  return jest >= 0 ? jest + 1 : -1;
}

/** A name only a test has, whatever folder it is in: `*.test.*` and
 * `*.spec.*` in a test language, and Go's `*_test.go` (the compiler leaves
 * it out of the build). A `.go` file counts by this name only: any other Go
 * file is compiled into its package, test folder or not. */
function hasTestName(name: string): boolean {
  const extension = extensionOf(name);
  if (!TEST_SOURCE_EXTENSIONS.has(extension)) return false;
  const stem = name.slice(0, name.length - extension.length - 1);
  if (extension === 'go') return stem.endsWith('_test');
  return /\.(?:test|spec)$/u.test(stem);
}

/**
 * Whether a changed path is a test by its name and folders alone (the
 * hidden-path, instruction-file, plain-file and build-name backstops are
 * applied before this): `test`, a test file that steers how the tests run
 * (`test_setup_file`), or null when it is no test.
 */
export function testStanding(path: string): 'test' | 'test_setup_file' | null {
  const folders = path.split('/');
  const name = folders.pop()!;
  const extension = extensionOf(name);
  const depth = testFolderDepth(folders);
  const inFolder = depth >= 0 && extension !== 'go' &&
    (TEST_SOURCE_EXTENSIONS.has(extension) || folders.slice(depth).some((folder) => FIXTURE_FOLDERS.has(folder)));
  if (!inFolder && !hasTestName(name)) return null;
  const folded = name.toLowerCase();
  if (TEST_STEERING_WORDS.some((word) => folded.includes(word)) || folders.some((folder) => folder.toLowerCase() === 'support')) {
    return 'test_setup_file';
  }
  return 'test';
}

/** Whether a path is a test (and not test setup). */
export function isTestPath(path: string): boolean {
  return !isBuildOrConfigName(path) && testStanding(path) === 'test';
}

// ------------------------------------------------------------------
// Documentation content
// ------------------------------------------------------------------

const FENCE = /^ {0,3}(`{3,}|~{3,})/u;
const MODULE_LINE = /^\s*(?:import|export)\b/u;

/**
 * Whether a text document holds something a site generator may run: a
 * `<script` anywhere, or, in Markdown, a line starting with `import` or
 * `export` outside a fenced code block (MDX's module syntax, which
 * Docusaurus applies to plain `.md` too).
 */
export function hasActiveContent(text: string, markdown: boolean): boolean {
  if (/<script/iu.test(text)) return true;
  if (!markdown) return false;
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const marker = FENCE.exec(line)?.[1] ?? null;
    if (fence !== null) {
      if (marker !== null && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (marker !== null) {
      fence = marker;
      continue;
    }
    if (MODULE_LINE.test(line)) return true;
  }
  return false;
}

/** A text document at `head`, read whole when it is small enough and is
 * UTF-8; null otherwise (a missing blob in a partial clone included). */
function readDocument(read: CarryRead, head: string, path: string): string | null {
  const size = read(['cat-file', '-s', `${head}:${path}`]);
  if (size.status !== 0 || !(Number(size.stdout.toString('utf-8')) <= DOCUMENT_READ_MAX_BYTES)) return null;
  const blob = read(['cat-file', 'blob', `${head}:${path}`]);
  if (blob.status !== 0 || blob.overflow || blob.stdout.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(blob.stdout);
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------
// The judgement
// ------------------------------------------------------------------

/**
 * Whether `base` is the only merge base of the change. With no merge
 * commit from `base` to `head` there can be only one; otherwise git must
 * name exactly `base` as the merge bases of `head` and the target's tip,
 * which must be present (a criss-cross history can hide a code change
 * behind a merge base that only carries documentation).
 */
function oneMergeBase(read: CarryRead, base: string, head: string, target: string | null): true | LowRiskRefusal {
  const merges = read(['rev-list', '--count', '--min-parents=2', `${base}..${head}`, '--']);
  const count = merges.status === 0 && !merges.overflow ? Number(merges.stdout.toString('utf-8').trim()) : Number.NaN;
  if (!Number.isInteger(count) || count < 0) return 'delta_unreadable';
  if (count === 0) return true;
  const tip = target === null ? null : carryCommit(read, target.trim().toLowerCase());
  if (tip === null) return 'target_unknown';
  return soleMergeBase(read, tip, head) === base ? true : 'several_merge_bases';
}

function fileClass(record: CoverageDiffRecord, isDocs: (path: string) => boolean): LowRiskClass | LowRiskRefusal {
  if (record.status === 'D') return 'file_deleted';
  if (isHiddenPath(record.path)) return 'hidden_path';
  if (isAgentInstructionFile(record.path)) return 'instruction_file';
  if (!isPlainFile(record)) return 'not_a_plain_file';
  if (isBuildOrConfigName(record.path)) return 'build_or_config_file';
  const test = testStanding(record.path);
  if (test !== null) return test;
  const extension = extensionOf(baseName(record.path));
  if (CODE_EXTENSIONS.has(extension)) return 'code_changed';
  if (!isDocs(record.path)) return 'outside_classes';
  return DOCUMENT_EXTENSIONS.has(extension) ? 'documentation' : 'documentation_format';
}

function judge(read: CarryRead, input: LowRiskInput, deadline: CarryDeadline): LowRiskJudgement {
  const refuse = (reason: LowRiskRefusal, path: string | null = null): LowRiskJudgement => ({ lowRisk: false, reason, path });
  const base = carryCommit(read, input.base.trim().toLowerCase());
  if (base === null) return refuse('base_unknown');
  const head = carryCommit(read, input.head.trim().toLowerCase());
  if (head === null) return refuse('head_unknown');
  const descends = carryAncestor(read, base, head);
  if (descends !== true) return refuse(descends === false ? 'not_ancestor' : 'delta_unreadable');
  const single = oneMergeBase(read, base, head, input.target);
  if (single !== true) return refuse(single);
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
  for (const record of delta) {
    deadline.check();
    const judged = fileClass(record, isDocs);
    if (judged !== 'documentation' && judged !== 'test') return refuse(judged, record.path);
    const extension = extensionOf(baseName(record.path));
    if (judged === 'documentation' && TEXT_DOCUMENT_EXTENSIONS.has(extension)) {
      const text = readDocument(read, head, record.path);
      if (text === null) return refuse('documentation_unreadable', record.path);
      if (hasActiveContent(text, MARKDOWN_EXTENSIONS.has(extension))) return refuse('documentation_active_content', record.path);
    }
    files.push({ path: record.path, class: judged });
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
  const counts = { documentation: 0, test: 0 };
  for (const file of files) counts[file.class] += 1;
  return counts;
}
