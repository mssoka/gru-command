import { compileCaptureGlob } from '../media/capture-paths.js';
import { safeFixPath } from './perkins-review/types.js';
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
 * Low-risk changes (issues #702 and #711): the service decides, in code,
 * from two commits, whether a pull request changes only documentation,
 * tests, or wording (changed sentences inside quoted code strings). The
 * wording check is only a mechanical FIRST FILTER; a wording change merges
 * only when Perkins's verdict lists the same changed strings and confirms
 * each is only shown to people (see auto-merge.ts). Every doubt answers
 * "not low-risk" or waits for the owner: a wrong automatic merge is far
 * worse than a missed one.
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
 * know is not low-risk. A character test cannot tell text shown to people
 * from a query, a comparison, a key or an instruction to a model, which is
 * why wording is never accepted on the mechanical check alone.
 */

export const LOW_RISK_CLASSES = ['documentation', 'test', 'wording'] as const;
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
  | 'merge_base_differs'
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
  | 'test_directive'
  | 'test_unreadable'
  | 'instruction_imports_unreadable'
  | 'code_changed'
  | 'wording_unreadable'
  | 'wording_lines_added_or_removed'
  | 'wording_code_changed'
  | 'wording_code_context'
  | 'wording_not_text'
  | 'wording_text_elsewhere'
  | 'wording_too_many'
  | 'wording_too_large'
  | 'wording_path'
  | 'documentation_format'
  | 'documentation_unreadable'
  | 'documentation_html'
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
  merge_base_differs: 'git and GitHub name different merge bases for the change',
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
  instruction_file: 'it changes a file agents read as instructions, or one such a file imports',
  not_a_plain_file: 'it changes a file\'s type or makes it executable',
  build_or_config_file: 'it changes how the project is built, configured or tested',
  test_setup_file: 'it changes a test helper or setup file, which can steer how every test runs',
  test_directive: 'it changes a Go test file holding a //go: directive or cgo, which can change the build',
  test_unreadable: 'GC could not read a changed test file',
  instruction_imports_unreadable: 'GC could not read which files the agent instruction files import',
  code_changed: 'it changes code',
  wording_unreadable: 'GC could not read a changed source file for wording',
  wording_lines_added_or_removed: 'it adds or removes lines in a source file',
  wording_code_changed: 'it changes code outside the quoted text',
  wording_code_context: 'a changed sentence sits inside a comment, template string, docstring or pattern, not a plain string',
  wording_not_text: 'a changed string is not a plain sentence people read',
  wording_text_elsewhere: 'the old text still appears elsewhere in the repository',
  wording_too_many: 'it rewords too many strings for one confirmation',
  wording_too_large: 'a changed string is too long for the confirmation',
  wording_path: 'a changed source file path cannot be listed in Perkins\'s wording confirmation',
  documentation_format: 'it changes a document in a format GC does not check (only Markdown, plain text and pictures count)',
  documentation_unreadable: 'GC could not read a changed document',
  documentation_html: 'it changes a page with HTML in it',
  documentation_active_content: 'a changed document gains front matter, an expression, a directive, an include, a script link or an import, or is a page whose code blocks may run',
  outside_classes: 'it changes more than documentation, tests or wording',
};

export interface LowRiskFile {
  readonly path: string;
  readonly class: LowRiskClass;
}

/** One changed quoted string the mechanical first filter found. The same
 * exact entries must appear in Perkins's `human_text` confirmation before
 * GC merges a wording change (#711). */
export interface WordingChange {
  readonly path: string;
  /** 1-based line in both sides (wording requires the same line count). */
  readonly line: number;
  readonly before: string;
  readonly after: string;
}

export type LowRiskJudgement =
  | {
    readonly lowRisk: true;
    readonly base: string;
    readonly head: string;
    readonly files: readonly LowRiskFile[];
    /** Changed quoted strings the first filter found; always present (empty
     * for a change with no wording files), required so callers never default
     * an unconfirmed wording list silently. */
    readonly wording: readonly WordingChange[];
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

/** How many changed strings one wording change may carry across ALL files,
 * so the verdict list and its git search stay bounded. */
export const WORDING_MAX_CHANGES = 100;
/** Longest changed string accepted for wording confirmation. */
export const WORDING_MAX_STRING_BYTES = 4_000;
/** Longest source path the wording confirmation schema can carry. */
export const WORDING_MAX_PATH_BYTES = 500;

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

/** Source files whose quoted strings the wording first filter can lex:
 * `"…"` and `'…'` are strings there. Left out on purpose: languages where
 * `'` is an operator or a symbol (Lisp family, MATLAB/Objective-C `.m`,
 * Visual Basic comments) or a quoted atom (Erlang), and build-script
 * languages (Groovy, Kotlin script). */
export const WORDING_EXTENSIONS: ReadonlySet<string> = new Set([
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'hxx', 'cs', 'fs', 'java', 'kt', 'scala', 'swift',
  'go', 'rs', 'py', 'pyi', 'rb', 'php', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts',
  'dart', 'ex', 'exs', 'gleam', 'hs', 'ml', 'mli', 'lua', 'r', 'jl', 'zig', 'nim', 'cr', 'elm',
]);

/** The documents and pictures that can count as documentation: Markdown,
 * plain text and raster pictures. MDX, HTML, SVG, reStructuredText and
 * AsciiDoc can carry markup or directives that run, and wait. */
export const DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  'md', 'markdown', 'txt', 'png', 'jpg', 'jpeg', 'gif', 'webp',
]);
/** The document extensions GC reads as text (the rest are pictures). */
export const TEXT_DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set(['md', 'markdown', 'txt']);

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
/** Fixture folders inside a test folder: the data files under them count. */
const FIXTURE_FOLDERS: ReadonlySet<string> = new Set(['fixtures', '__fixtures__', '__snapshots__', 'testdata']);
/** Folders whose files a framework serves as pages or endpoints (Next.js,
 * Nuxt and Astro `pages`, SvelteKit and Remix `routes`): a file there is
 * never a test, whatever its name. */
const SERVED_FOLDERS: ReadonlySet<string> = new Set(['pages', 'routes']);
/** Words in a test's name that mark setup rather than a test
 * (`test_helper.py`, `global-setup.test.ts`): a file named like a test can
 * still be the one every other test loads. */
const TEST_STEERING_WORDS: readonly string[] = ['setup', 'teardown', 'global', 'hooks', 'helper'];
/** Languages whose tests are named after their class: `FooTest.java`,
 * `FooTests.cs`, `FooSpec.scala`, `FooIT.java`. */
const CLASS_TEST_EXTENSIONS: ReadonlySet<string> = new Set(['java', 'kt', 'scala', 'groovy', 'cs', 'fs', 'vb', 'swift', 'php', 'hs', 'm', 'mm']);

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

/**
 * A name only a test has. Anywhere: `*.test.*` and `*.spec.*` in a test
 * language, and Go's `*_test.go` (the compiler leaves it out of the build;
 * any other Go file is compiled into its package, so `.go` counts by this
 * name only). Inside a test folder also each language's own test names:
 * `*_test.*`, `test_*.py`, `*_spec.rb` and `*_spec.lua`, and class-named
 * tests (`FooTest.java`, `FooTests.cs`, `FooSpec.scala`, `FooIT.java`).
 */
function hasTestName(name: string, inTestFolder: boolean): boolean {
  const extension = extensionOf(name);
  if (!TEST_SOURCE_EXTENSIONS.has(extension)) return false;
  const stem = name.slice(0, name.length - extension.length - 1);
  if (extension === 'go') return stem.endsWith('_test');
  if (/\.(?:test|spec)$/u.test(stem)) return true;
  if (!inTestFolder) return false;
  if (stem.endsWith('_test')) return true;
  if (extension === 'py' && stem.startsWith('test_')) return true;
  if ((extension === 'rb' || extension === 'lua') && stem.endsWith('_spec')) return true;
  return CLASS_TEST_EXTENSIONS.has(extension) && /[\p{L}\p{N}](?:Test|Tests|Spec|IT)$/u.test(stem);
}

/**
 * Whether a changed path is a test by its name and place alone (the
 * hidden-path, instruction-file, plain-file and build-name backstops are
 * applied before this): `test`; `test_setup_file` for a source file in a
 * test folder without a test's name (a helper, a bootstrap, `spec_helper`,
 * `__init__.py`) or a test-named file whose name marks setup; or null when
 * it is no test. A test is a file with a test's name in a place for tests:
 * nothing under a served `pages` or `routes` folder is one.
 */
export function testStanding(path: string): 'test' | 'test_setup_file' | null {
  const folders = path.split('/');
  const name = folders.pop()!;
  if (folders.some((folder) => SERVED_FOLDERS.has(folder.toLowerCase()))) return null;
  const extension = extensionOf(name);
  const depth = testFolderDepth(folders);
  const inTestFolder = depth >= 0;
  if (inTestFolder && !CODE_EXTENSIONS.has(extension) && folders.slice(depth).some((folder) => FIXTURE_FOLDERS.has(folder))) return 'test';
  const named = hasTestName(name, inTestFolder);
  if (!named) return inTestFolder && TEST_SOURCE_EXTENSIONS.has(extension) && extension !== 'go' ? 'test_setup_file' : null;
  const folded = name.toLowerCase();
  return TEST_STEERING_WORDS.some((word) => folded.includes(word)) ? 'test_setup_file' : 'test';
}

/** Whether a path is a test (and not test setup). */
export function isTestPath(path: string): boolean {
  return !isBuildOrConfigName(path) && testStanding(path) === 'test';
}

/** Whether Go source imports cgo: `import "C"`, or an import group that
 * names `"C"` before its closing parenthesis. One pass over the text: the
 * next `)` and the next `"C"` are each searched for once and reused while
 * they lie ahead, so a file of unclosed `import (` lines costs no more than
 * reading it. */
export function importsCgo(text: string): boolean {
  let close = -1;
  let quote = -1;
  for (let at = text.indexOf('import'); at >= 0; at = text.indexOf('import', at + 6)) {
    if (at > 0 && /[A-Za-z0-9_]/u.test(text[at - 1]!)) continue;
    let next = at + 6;
    while (next < text.length && /\s/u.test(text[next]!)) next += 1;
    if (text.startsWith('"C"', next)) return true;
    if (text[next] !== '(') continue;
    if (close < next) {
      close = text.indexOf(')', next);
      if (close < 0) close = text.length;
    }
    if (quote < next) {
      quote = text.indexOf('"C"', next);
      if (quote < 0) quote = text.length;
    }
    if (quote < close) return true;
  }
  return false;
}

/** What a Go test file's text makes of it: `test_directive` when it
 * holds a `//go:` directive (`go:generate`, `go:embed`, `go:linkname`) or
 * imports cgo, wherever in the file, since either can change what
 * `go generate` or the build produces; `test_setup_file` when it defines
 * `TestMain`, which decides whether the package's tests run at all; null
 * for a plain test. */
export function goTestRefusal(text: string): 'test_directive' | 'test_setup_file' | null {
  if (text.includes('//go:') || importsCgo(text)) return 'test_directive';
  return /\bfunc\s+TestMain\s*\(/u.test(text) ? 'test_setup_file' : null;
}

// ------------------------------------------------------------------
// Documentation content
// ------------------------------------------------------------------

/** A fence in its plain form: three or more of one mark at the start of a
 * line, then at most one word. Any other line holding three marks is
 * active, since a renderer may read it as a fence where GC does not. */
const PLAIN_FENCE = /^(`{3,}|~{3,})([A-Za-z0-9+_.#-]*)$/u;
const THREE_MARKS = /`{3}|~{3}/u;
/** The marks a Markdown line can sit behind: blanks, quote marks (`>`)
 * and list marks (`-`, `*`, `+`, `1.`, `1)`), any number of each. */
const CONTAINER_PREFIX = '^(?:\\s*(?:>|(?:[-*+]|\\d{1,9}[.)])(?=\\s)))*\\s*';
/** What a site generator runs or pulls in, line by line: an expression
 * (`{`, MDX and templates), a numeric character reference (`&#`, which a
 * browser decodes in a link), the pymdownx include `--8<--`, and, behind
 * any quote or list marks, a module line (`import`, `export`, MDX), a
 * directive (`:::note`, `::name`) or VitePress's include (`<<< @/path`). */
const ACTIVE_TEXT = new RegExp(`\\{|&#|--8<--|${CONTAINER_PREFIX}(?:(?:import|export)\\b|::|<<<)`, 'u');
/** A fence line anywhere, behind any quote or list marks, and its info
 * string. */
const ANY_FENCE = new RegExp(`${CONTAINER_PREFIX}(?:\`{3,}|~{3,})(.*)$`, 'u');
/** An info string that names at most a language. */
const PLAIN_INFO = /^[A-Za-z0-9+_.#-]*$/u;
/** Raw HTML: `<` before a letter (a tag), `/` (a closing tag), `!` (a
 * comment or declaration) or `?` (an instruction). */
const RAW_HTML = /<[A-Za-z/!?]/u;
/** CommonMark autolinks, which are links and never HTML: a scheme of two or
 * more letters and a colon (`<https://…>`), or an email address. A tag name
 * holds neither `:` nor `@`, so no tag reads as one. */
const AUTOLINK = /<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*>|<[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*>/gu;

/** One line of a document as GC reads it. */
interface DocumentLine {
  readonly text: string;
  /** Inside a fenced code block (its fence lines included). */
  readonly code: boolean;
  /** In the front matter at the top (`---` or `+++` to the same line). */
  readonly frontMatter: boolean;
}

/**
 * A document's lines, each marked as fenced code or front matter, and the
 * opening line of a fence that never closes. Front matter starts at a first
 * line of `---` or `+++`, read without a byte order mark or trailing blanks. Only a plain fence opens or
 * closes a code block. A page that holds three marks in any other form
 * anywhere (an indented fence, a closer with trailing blanks, a fence with
 * a longer info string) has no code lines at all: a renderer may open or
 * close a fence there where GC does not, so no fence excuses anything in
 * it. Front matter with no closing line runs to the end.
 */
function documentLines(text: string): { readonly lines: readonly DocumentLine[]; readonly unclosed: string | null } {
  const texts = text.split('\n').map((raw) => (raw.endsWith('\r') ? raw.slice(0, -1) : raw));
  // Renderers drop a byte order mark and trailing blanks before they look
  // for the front matter's `---` or `+++`; so does GC, for both lines.
  // Some (Hugo) also skip blank lines before it.
  const delimiter = (line: string): string => line.replace(/^\uFEFF+/u, '').replace(/[ \t]+$/u, '');
  let matterStart = 0;
  while (matterStart < texts.length && delimiter(texts[matterStart]!).trim() === '') matterStart += 1;
  const opening = delimiter(texts[matterStart] ?? '');
  let matterEnd = -1;
  if (opening === '---' || opening === '+++') {
    const close = texts.findIndex((line, index) => index > matterStart && delimiter(line) === opening);
    matterEnd = close < 0 ? texts.length - 1 : close;
  }
  const lines: DocumentLine[] = [];
  let open: { readonly mark: string; readonly length: number; readonly line: string } | null = null;
  let trusted = true;
  for (const [index, line] of texts.entries()) {
    if (index >= matterStart && index <= matterEnd) {
      lines.push({ text: line, code: false, frontMatter: true });
      continue;
    }
    const fence = PLAIN_FENCE.exec(line);
    if (fence === null && THREE_MARKS.test(line)) trusted = false;
    if (open !== null) {
      if (fence !== null && fence[2] === '' && fence[1]![0] === open.mark && fence[1]!.length >= open.length) open = null;
      lines.push({ text: line, code: true, frontMatter: false });
      continue;
    }
    if (fence !== null) open = { mark: fence[1]![0]!, length: fence[1]!.length, line };
    lines.push({ text: line, code: fence !== null, frontMatter: false });
  }
  return { lines: trusted ? lines : lines.map((line) => ({ ...line, code: false })), unclosed: open?.line ?? null };
}

/**
 * Whether a document has a fence that says more than a language: a fence
 * line anywhere (indented, quoted, in a list, inside other code) whose info
 * string is not empty or one plain word. Generators run such blocks, at
 * build time (`python exec="on"`, `{python}`) or in readers' browsers
 * (`jsx live`), so a change to any code on the page waits.
 */
export function hasRunnableFence(text: string): boolean {
  return text.split('\n').some((raw) => {
    const fence = ANY_FENCE.exec(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
    return fence !== null && !PLAIN_INFO.test(fence[1]!.trim());
  });
}

/**
 * Whether a document holds raw HTML outside fenced code: a tag, closing
 * tag, comment or instruction anywhere in a line (inline code does not
 * excuse it), autolinks aside. Such a page waits whatever the change: an
 * HTML block can swallow the lines after it, a fence among them included,
 * and a tag can run over several lines, so no line-by-line reading of it is
 * safe. A tag inside a fence counts only when raw HTML comes before that
 * fence, and then the page already holds raw HTML.
 */
export function hasRawHtml(text: string): boolean {
  return documentLines(text).lines.some((line) => !line.code && RAW_HTML.test(line.text.replace(AUTOLINK, '')));
}

/** A line with the named character references decoded that spell a URL
 * scheme's separator or hide a character in it. A numeric reference makes
 * its line active by itself ({@link ACTIVE_TEXT}), so none is decoded. */
function decodedForSchemes(line: string): string {
  return line
    .replace(/&colon;/giu, ':')
    .replace(/&(?:tab|newline);/giu, '');
}

/** A character a browser drops from a URL scheme, or one that hides
 * between its letters: blanks, controls and the invisible format marks. */
function isIgnoredInScheme(character: string): boolean {
  const code = character.codePointAt(0)!;
  return /\s/u.test(character) || code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0xad ||
    (code >= 0x200b && code <= 0x200f) || code === 0x2060 || code === 0xfeff;
}

/** Whether one line outside a fence is active: an expression, a module
 * line, a directive, an include, or a `javascript:` or `vbscript:` link in
 * any case, with character references or blanks inside it. */
function isActiveLine(line: string): boolean {
  if (ACTIVE_TEXT.test(line)) return true;
  const compact = [...decodedForSchemes(line)].filter((character) => !isIgnoredInScheme(character)).join('').toLowerCase();
  return compact.includes('javascript:') || compact.includes('vbscript:');
}

/**
 * The active lines of a document, repeats kept, in order: every line of
 * its front matter; every line outside fenced code that holds an
 * expression, a module line, a directive, an include or a script link;
 * every line that holds three fence marks other than as a plain fence; and
 * the opening line of a fence that never closes. Inline code does not
 * excuse a line. Raw HTML is judged for the whole page ({@link hasRawHtml}).
 */
export function activeLines(text: string): readonly string[] {
  const { lines, unclosed } = documentLines(text);
  const active = lines
    .filter((line) => line.frontMatter || (THREE_MARKS.test(line.text) && !PLAIN_FENCE.test(line.text)) || (!line.code && isActiveLine(line.text)))
    .map((line) => line.text);
  return unclosed === null ? active : [...active, unclosed];
}

/** The first active line `after` has that `before` did not (repeats
 * counted), or null: an old page that always held an expression can have
 * its words fixed; a change that adds one, or unbalances a fence, waits. */
export function newActiveLine(before: string, after: string): string | null {
  const left = new Map<string, number>();
  for (const line of activeLines(before)) left.set(line, (left.get(line) ?? 0) + 1);
  for (const line of activeLines(after)) {
    const count = left.get(line) ?? 0;
    if (count === 0) return line;
    left.set(line, count - 1);
  }
  return null;
}

/** A text file at `commit`, read whole when it is small enough and is
 * UTF-8 without a NUL; null otherwise (a missing blob in a partial clone
 * included). */
export function readText(read: CarryRead, commit: string, path: string): string | null {
  return readBlobText(read, `${commit}:${path}`);
}

function readBlobText(read: CarryRead, object: string): string | null {
  const size = read(['cat-file', '-s', object]);
  if (size.status !== 0 || !(Number(size.stdout.toString('utf-8')) <= DOCUMENT_READ_MAX_BYTES)) return null;
  const blob = read(['cat-file', 'blob', object]);
  if (blob.status !== 0 || blob.overflow || blob.stdout.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(blob.stdout);
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------
// Instructions by import
// ------------------------------------------------------------------

/** How many hops of `@path` imports are followed (Claude Code follows
 * five), and how many files at most are read for them. */
export const INSTRUCTION_IMPORT_MAX_DEPTH = 8;
export const INSTRUCTION_IMPORT_MAX_FILES = 200;

/** A repository path as a case-folding filesystem may match it. */
export function foldedPath(path: string): string {
  return path.normalize('NFKC').toLowerCase();
}

/** `path` with `.` and `..` resolved; null when it leaves the repository
 * or names nothing. */
function normalRepoPath(path: string): string | null {
  const segments: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.length === 0 ? null : segments.join('/');
}

/**
 * The repository paths the `@path` imports in one instruction file can
 * name (Claude Code's memory imports, Gemini CLI's `GEMINI.md` imports):
 * each `@` at a line's start or after a blank, bracket, quote or emphasis
 * mark, read relative to the importing file's folder and to the
 * repository's root, with and without trailing sentence punctuation.
 * Absolute and home paths name nothing in the repository. It reads more
 * than a runtime does (imports inside code too), which only ever refuses
 * more.
 */
export function instructionImportTargets(text: string, fromPath: string): readonly string[] {
  const slash = fromPath.lastIndexOf('/');
  const folder = slash < 0 ? '' : fromPath.slice(0, slash);
  const targets = new Set<string>();
  for (const match of text.matchAll(/(?:^|[\s([{"'`*_>])@([^\s()[\]{}"'`<>|]+)/gu)) {
    const token = match[1]!;
    for (const raw of new Set([token, token.replace(/[.,;:!?]+$/u, '')])) {
      if (raw === '' || raw.startsWith('/') || raw.startsWith('~')) continue;
      for (const joined of [folder === '' ? raw : `${folder}/${raw}`, raw]) {
        const normal = normalRepoPath(joined);
        if (normal !== null) targets.add(normal);
      }
    }
  }
  return [...targets];
}

interface TreeBlob {
  readonly path: string;
  readonly mode: string;
  readonly oid: string;
}

/** Claude Code's slash commands, subagents and skills, whose Markdown
 * files hold `@path` references read like a `CLAUDE.md`'s. */
const CLAUDE_EXTENSION_FOLDER = /(?:^|\/)\.claude\/(?:commands|agents|skills)\/(?:.*\/)?[^/]+\.(?:md|markdown)$/u;

/** Whether a file starts an import walk: an agent instruction file, or a
 * Markdown file in a `.claude/commands`, `.claude/agents` or
 * `.claude/skills` folder. */
export function startsInstructionImports(path: string): boolean {
  return isAgentInstructionFile(path) || CLAUDE_EXTENSION_FOLDER.test(foldedPath(path));
}

/**
 * Every repository file that an agent instruction file at `commit` imports
 * with `@path`, followed through further imports and through symlinks (a
 * `CLAUDE.md` linked to a document makes that document an instruction
 * file), folded for comparison. Such a file is read as instructions, so it
 * is never documentation. Null when git cannot say: the tree listing is cut
 * off, an instruction file or import cannot be read, or the chain passes
 * {@link INSTRUCTION_IMPORT_MAX_FILES}.
 */
export function instructionImportsAt(read: CarryRead, commit: string, check: () => void = () => {}): ReadonlySet<string> | null {
  const listing = read(['ls-tree', '-r', '-z', '--full-tree', commit]);
  if (listing.status !== 0 || listing.overflow) return null;
  const blobs = new Map<string, TreeBlob>();
  for (const entry of listing.stdout.toString('utf-8').split('\0')) {
    if (entry === '') continue;
    const tab = entry.indexOf('\t');
    if (tab < 0) return null;
    const [mode, type, oid] = entry.slice(0, tab).split(' ');
    if (type !== 'blob' || mode === undefined || oid === undefined) continue;
    const path = entry.slice(tab + 1);
    blobs.set(foldedPath(path), { path, mode, oid });
  }
  const imported = new Set<string>();
  const queue: { readonly blob: TreeBlob; readonly depth: number }[] = [];
  const seen = new Set<string>();
  for (const [folded, blob] of blobs) {
    if (!startsInstructionImports(blob.path)) continue;
    seen.add(folded);
    queue.push({ blob, depth: 0 });
  }
  let reads = 0;
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    check();
    reads += 1;
    if (reads > INSTRUCTION_IMPORT_MAX_FILES) return null;
    // A file in the chain that is not UTF-8 text is not read as harmless:
    // its imports cannot be seen, so every change waits.
    const text = readBlobText(read, next.blob.oid);
    if (text === null) return null;
    const slash = next.blob.path.lastIndexOf('/');
    const names = next.blob.mode === '120000'
      ? [normalRepoPath(slash < 0 ? text.trim() : `${next.blob.path.slice(0, slash)}/${text.trim()}`)].filter((name): name is string => name !== null)
      : instructionImportTargets(text, next.blob.path);
    for (const name of names) {
      const folded = foldedPath(name);
      const target = blobs.get(folded);
      if (target === undefined) continue;
      imported.add(folded);
      if (seen.has(folded) || next.depth + 1 > INSTRUCTION_IMPORT_MAX_DEPTH) continue;
      seen.add(folded);
      queue.push({ blob: target, depth: next.depth + 1 });
    }
  }
  return imported;
}

// ------------------------------------------------------------------
// Wording: only text people read moved (mechanical first filter, #711)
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

/**
 * Lines whose context makes a quoted sentence unsafe to accept mechanically:
 * lines inside a multi-line template literal, triple-quoted docstring or
 * block comment, and a changed line that itself holds a backtick, triple
 * quote, comment marker, regex/division slash or only a quoted sentence.
 * Conservative: a line that is not plainly code with an ordinary quoted
 * string waits for the owner.
 */
function multilineContextFlags(text: string): readonly boolean[] {
  const lines = text.split('\n');
  const flags = lines.map(() => false);
  let blockComment = false;
  let triple: string | null = null;
  let template = false;
  for (const [index, line] of lines.entries()) {
    if (blockComment || triple !== null || template) flags[index] = true;
    let at = 0;
    while (at < line.length) {
      if (blockComment) {
        const end = line.indexOf('*/', at);
        if (end < 0) break;
        blockComment = false;
        at = end + 2;
        continue;
      }
      if (triple !== null) {
        const end = line.indexOf(triple, at);
        if (end < 0) break;
        triple = null;
        at = end + 3;
        continue;
      }
      if (template) {
        if (line[at] === '\\') { at += 2; continue; }
        if (line[at] === '`') template = false;
        at += 1;
        continue;
      }
      const ch = line[at]!;
      if (ch === '/' && line[at + 1] === '/') break;
      if (ch === '/' && line[at + 1] === '*') { blockComment = true; at += 2; continue; }
      if (ch === '`') { template = true; at += 1; continue; }
      if ((ch === '"' || ch === "'") && line.startsWith(ch.repeat(3), at)) {
        triple = ch.repeat(3);
        at += 3;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const quote = ch;
        at += 1;
        while (at < line.length && line[at] !== quote) at += line[at] === '\\' ? 2 : 1;
        at += 1;
        continue;
      }
      at += 1;
    }
  }
  return flags;
}

function unsupportedWordingLine(line: string, context: boolean): boolean {
  if (context || line.includes('`') || line.includes('"""') || line.includes("'''")) return true;
  const lexed = lexLine(line);
  if (lexed === null) return true;
  const outside = lexed.outside.join('');
  if (lexed.outside.every((segment) => segment.trim() === '')) return true;
  if (outside.includes('/') || outside.includes('#') || outside.includes('--')) return true;
  if (lexed.outside.some((segment) => segment.trimStart().startsWith('*'))) return true;
  return false;
}

/** The changed strings a modified source file's wording change replaced, or
 * why it is not a wording change. */
function wordingChange(read: CarryRead, base: string, head: string, path: string, check: () => void): readonly WordingChange[] | LowRiskRefusal {
  const before = readText(read, base, path);
  const after = readText(read, head, path);
  if (before === null || after === null) return 'wording_unreadable';
  const oldLines = before.split('\n');
  const newLines = after.split('\n');
  if (oldLines.length !== newLines.length) return 'wording_lines_added_or_removed';
  const beforeContext = multilineContextFlags(before);
  const afterContext = multilineContextFlags(after);
  const changes: WordingChange[] = [];
  for (const [index, oldLine] of oldLines.entries()) {
    check();
    const newLine = newLines[index]!;
    if (oldLine === newLine) continue;
    if (unsupportedWordingLine(oldLine, beforeContext[index] === true) || unsupportedWordingLine(newLine, afterContext[index] === true)) return 'wording_code_context';
    const moved = movedText(oldLine, newLine);
    if (moved === 'code') return 'wording_code_changed';
    if (moved === 'not_text') return 'wording_not_text';
    for (const pair of moved) {
      if (Buffer.byteLength(pair.before, 'utf8') > WORDING_MAX_STRING_BYTES || Buffer.byteLength(pair.after, 'utf8') > WORDING_MAX_STRING_BYTES) return 'wording_too_large';
      changes.push({ path, line: index + 1, before: pair.before, after: pair.after });
    }
  }
  if (changes.length === 0) return 'wording_code_changed';
  return changes;
}

/** Whether any of `texts` still occurs anywhere in `head`'s tree (binary
 * files included): a text also matched or used as a key elsewhere waits for
 * the owner. Null when git cannot say. */
function occursAt(read: CarryRead, head: string, texts: readonly string[]): { readonly found: boolean; readonly path: string | null } | null {
  const unique = [...new Set(texts)];
  const result = read(['grep', '-F', '--text', '-l', '-z', '--no-color', '--no-textconv', ...unique.flatMap((text) => ['-e', text]), head, '--']);
  if (result.status === 1 && !result.overflow) return { found: false, path: null };
  if (result.status !== 0) return null;
  const [first] = result.stdout.toString('utf-8').split('\0');
  return { found: true, path: first === undefined || first === '' ? null : first.slice(head.length + 1) };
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
  const sole = soleMergeBase(read, tip, head);
  if (sole === null) return 'several_merge_bases';
  return sole === base ? true : 'merge_base_differs';
}

function fileClass(record: CoverageDiffRecord, isDocs: (path: string) => boolean): 'documentation' | 'test' | 'wording-candidate' | LowRiskRefusal {
  if (record.status === 'D') return 'file_deleted';
  if (isHiddenPath(record.path)) return 'hidden_path';
  if (isAgentInstructionFile(record.path)) return 'instruction_file';
  if (!isPlainFile(record)) return 'not_a_plain_file';
  if (isBuildOrConfigName(record.path)) return 'build_or_config_file';
  const test = testStanding(record.path);
  if (test !== null) return test;
  const extension = extensionOf(baseName(record.path));
  if (record.status === 'M' && WORDING_EXTENSIONS.has(extension)) return 'wording-candidate';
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
  const wording: WordingChange[] = [];
  for (const record of delta) {
    deadline.check();
    const judged = fileClass(record, isDocs);
    if (judged === 'wording-candidate') {
      if (!safeFixPath(record.path) || Buffer.byteLength(record.path, 'utf8') > WORDING_MAX_PATH_BYTES) return refuse('wording_path', record.path);
      const changed = wordingChange(read, base, head, record.path, deadline.check);
      if (typeof changed === 'string') return refuse(changed, record.path);
      if (wording.length + changed.length > WORDING_MAX_CHANGES) return refuse('wording_too_many', record.path);
      wording.push(...changed);
      files.push({ path: record.path, class: 'wording' });
      continue;
    }
    if (judged !== 'documentation' && judged !== 'test') return refuse(judged, record.path);
    const extension = extensionOf(baseName(record.path));
    if (judged === 'test' && extension === 'go') {
      const text = readText(read, head, record.path);
      if (text === null) return refuse('test_unreadable', record.path);
      const refusal = goTestRefusal(text);
      if (refusal !== null) return refuse(refusal, record.path);
    }
    if (judged === 'documentation' && TEXT_DOCUMENT_EXTENSIONS.has(extension)) {
      const after = readText(read, head, record.path);
      const before = record.status === 'A' ? '' : readText(read, base, record.path);
      if (after === null || before === null) return refuse('documentation_unreadable', record.path);
      if (hasRawHtml(before) || hasRawHtml(after)) return refuse('documentation_html', record.path);
      if (hasRunnableFence(before) || hasRunnableFence(after)) return refuse('documentation_active_content', record.path);
      if (newActiveLine(before, after) !== null) return refuse('documentation_active_content', record.path);
    }
    files.push({ path: record.path, class: judged });
  }
  // A file an instruction file imports is read as instructions too. Only a
  // change that passed every other rule pays for reading them.
  const imported = instructionImportsAt(read, base, deadline.check);
  if (imported === null) return refuse('instruction_imports_unreadable');
  const instruction = files.find((file) => imported.has(foldedPath(file.path)));
  if (instruction !== undefined) return refuse('instruction_file', instruction.path);
  if (wording.length > 0) {
    const elsewhere = occursAt(read, head, wording.map((change) => change.before));
    if (elsewhere === null) return refuse('wording_unreadable');
    if (elsewhere.found) return refuse('wording_text_elsewhere', elsewhere.path);
  }
  return { lowRisk: true, base, head, files, wording, manifestBlob: rules.manifestBlob };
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
