/**
 * Verify-scope lint (issue #635): deterministic checks for the classes of
 * verify-scope mistake that LLM review lenses kept catching round after
 * round. Each check is a mechanical property of the declared shell command,
 * so a five-line rule asserts it instead of a review round.
 *
 * The lint is PURE: it reads only the scope's command text and the facts the
 * caller supplies (the heavy-test list, the repository's npm scripts, the
 * test files known to spawn the build). It never runs the command and never
 * touches the filesystem. Every rule is deliberately conservative — it flags
 * only explicit, unambiguous forms, because a false finding blocks real
 * work; anything the bounded shell reader cannot judge is left alone.
 *
 * The checks:
 *
 * - `posix-grep-class`: a `grep`/`egrep` pattern that uses `\s`, `\S`, `\d`,
 *   `\D`, `\w` or `\W` without `-P`/`--perl-regexp`. None of these is a POSIX
 *   class: GNU grep and macOS grep accept `\s`/`\w` as extensions, but
 *   busybox, other BSD and strictly POSIX greps do not (and `\d` is not even
 *   a GNU extension), so a guard built on one can be vacuous on another host.
 *   Use `[[:space:]]`, `[[:digit:]]`, `[[:alnum:]_]` — `-P` is no fix for
 *   portability, since stock BSD/macOS grep rejects it. (`-F` fixed-string
 *   searches and patterns held in variables are not judged.)
 *
 * - `report-path-cleared`: a producer that writes a report to a file
 *   (`--outputFile[=.<reporter>]`, `--test-reporter-destination`) must not be
 *   able to leave a previous run's report in place. The path is fresh when it
 *   lives under a variable assigned from `mktemp` in this scope; otherwise an
 *   `rm` of that exact path (or a directory containing it) must run before
 *   the producer — and again between two producers, or inside the loop body,
 *   that write the same path. A shell redirection (`> file`) truncates the
 *   file before the command runs and is never a finding.
 *
 * - `producer-exit-asserted`: a named-case gate — a test run filtered with
 *   `-t`/`--testNamePattern`, or a producer that writes a report — must not
 *   mask its own exit status. Flagged forms:
 *     1. piped into another command (`producer | tail`) while
 *        `set -o pipefail` is not in effect and no later command reads
 *        `PIPESTATUS` (the pipeline's status is the last command's);
 *     2. `|| true`, `|| :`, `|| echo …`, `|| printf …` directly after the
 *        producer, with nothing later asserting a status (the failure is
 *        replaced by a success);
 *     3. at the top level of the scope, its failure ends its and-or list
 *        and the next list runs anyway: the list is not the scope's last,
 *        is not an `if`/`while` condition, nothing later asserts a status,
 *        and either `set -e` is off or the producer is not the last command
 *        of an `&&` list (POSIX `set -e` ignores a failure that is not the
 *        last command of an and-or list, so `set -e; producer && x; next`
 *        still continues).
 *   "Asserts a status" means a later `exit`, `return`, `false`, `[`, `[[`,
 *   `test`, or any read of `$?`.
 *   A `|| status=$?` capture, `|| exit …`, `|| { …; }` handler, an `if`
 *   condition, a backgrounded `producer &` and anything nested inside a
 *   subshell, group or loop body (other than forms 1 and 2) are not judged.
 *   Not covered: a `-t` filter that matches nothing still exits 0, so only a
 *   report read afterwards proves the named case ran.
 *
 * - `dist-needs-build`: a scope that spawns something under `dist/` must
 *   declare a literal `npm run build` step before it, one whose failure
 *   stops the spawn: earlier in the same `&&` chain, or (under `set -e`) as
 *   the last command of an earlier list. `npm run build || true`, a piped
 *   build without pipefail, or `npm run build;` with set -e off is no
 *   declaration. Build reuse (`src/verify/build-reuse.ts`) only ever
 *   substitutes a DECLARED build step, so without one a green run can
 *   certify a stale or absent build. An npm script whose own body ends on
 *   its build failing (`npm run e2e` = `npm run build && …`) counts too.
 *   Spawning means: an executable path under `dist/`, `node` running (or
 *   `--import`/`--require`-ing) a file under `dist/`, an `npm run <script>`
 *   whose script does either before its own `npm run build` (when the
 *   caller supplies the npm scripts), or a test run naming a file the caller
 *   lists in `buildConsumers`.
 *
 * - `heavy-config`: a `vitest run` that names a classified heavy test file
 *   must use `--config vitest.heavy.config.ts` (the default config excludes
 *   it, so the run selects nothing and exits quietly), and a heavy-config run
 *   must name only heavy files (the heavy config includes exactly the heavy
 *   list). Runs are recognized through npx/pnpm/yarn/bun/`npm exec`,
 *   `node …/vitest.mjs`, and an `npm run <script> -- <files>` whose script
 *   is one vitest command; a shell glob argument is matched against the
 *   heavy list. A heavy path named inside a command the reader cannot
 *   resolve (`bash -c '…'`, `eval`, a `$variable` runner, another npm
 *   script, any other command mentioning vitest) is flagged unless that
 *   command names the heavy config too — the coarse rule of the test this
 *   lint replaced. Skipped when the caller supplies no heavy list.
 *
 * Scope: GC's own npm/vitest conventions (`dist/`, `npm run build`, the
 * vitest heavy config). A repository on another toolchain gets the grep,
 * report-path and producer-exit checks; the other two find nothing to flag.
 */

import { REUSABLE_BUILD_STEP } from './build-reuse.js';

/** Every lint check, by stable name. */
export const VERIFY_SCOPE_LINT_CHECKS = [
  'posix-grep-class',
  'report-path-cleared',
  'producer-exit-asserted',
  'dist-needs-build',
  'heavy-config',
] as const;
export type VerifyScopeLintCheck = (typeof VERIFY_SCOPE_LINT_CHECKS)[number];

/** One lint finding: the check that failed and what to change. */
export interface VerifyScopeLintFinding {
  readonly check: VerifyScopeLintCheck;
  readonly detail: string;
}

export interface VerifyScopeLintOptions {
  /** Repo-relative heavy test paths (`test/x.test.ts`). Absent or null:
   * the heavy-config check is skipped (the repository has no heavy phase,
   * or the caller does not know it). */
  readonly heavyPaths?: readonly string[] | null;
  /** The heavy phase's config file name. Default `vitest.heavy.config.ts`. */
  readonly heavyConfig?: string;
  /** The repository's npm scripts (package.json `scripts`), so an
   * `npm run <script>` that spawns `dist/` is seen. Absent: not resolved. */
  readonly packageScripts?: Readonly<Record<string, string>> | null;
  /** Repo-relative test files that spawn the build output (`dist/`). A test
   * run naming one is a build consumer. Absent: none. */
  readonly buildConsumers?: readonly string[] | null;
}

export const DEFAULT_HEAVY_CONFIG = 'vitest.heavy.config.ts';

/** The one literal build step build reuse can substitute. */
const BUILD_STEP = REUSABLE_BUILD_STEP;

// ------------------------------------------------------------------
// A bounded, quote-aware shell reader
// ------------------------------------------------------------------

type Connector = '&&' | '||' | '|' | ';' | '&' | '\n' | 'end';

interface Word {
  /** Quote-removed text; `$name`, `${name}` and `$(...)` stay literal. */
  readonly text: string;
  /** Exact source text. */
  readonly raw: string;
  /** True when any part of the word was quoted or escaped. */
  readonly quoted: boolean;
}

interface Command {
  /** Leading `NAME=value` words. */
  readonly assignments: readonly { readonly name: string; readonly value: string }[];
  /** The command and its arguments (after assignments). */
  readonly argv: readonly Word[];
  /** Raw text of every word, assignments included (for `$?` reads). */
  readonly rawWords: readonly string[];
  readonly next: Connector;
  /** Compound nesting depth: subshell, group, if, loop, case. */
  readonly depth: number;
  /** Enclosing loop ids, outermost first. */
  readonly loops: readonly number[];
  /** Inside an if/while/until condition, or negated with `!`. */
  readonly condition: boolean;
  /** Read from inside a `$(...)`/backtick substitution. */
  readonly substitution: boolean;
}

const OPERATOR_CHARS = new Set([';', '&', '|', '(', ')', '<', '>', '\n']);
const BLANK = new Set([' ', '\t', '\r']);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/** Index just past the `)` closing the `(` at `open` (quote-aware, nested). */
function closeParen(text: string, open: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < text.length; i += 1) {
    const char = text[i] as string;
    if (quote !== null) {
      if (char === '\\' && quote === '"') { i += 1; continue; }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '\\') { i += 1; continue; }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === '(') depth += 1;
    else if (char === ')') { depth -= 1; if (depth === 0) return i + 1; }
  }
  return text.length;
}

/** Index just past the `}` closing the `${` whose `{` is at `open`. */
function closeBrace(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\\') { i += 1; continue; }
    if (char === '{') depth += 1;
    else if (char === '}') { depth -= 1; if (depth === 0) return i + 1; }
  }
  return text.length;
}

/** Read one `$…` expansion starting at `at`; returns its end and, for a
 * command substitution, its body. Arithmetic `$((…))` is not a command. */
function readDollar(text: string, at: number): { readonly end: number; readonly body: string | null } {
  if (text[at + 1] === '(') {
    const end = closeParen(text, at + 1);
    if (text[at + 2] === '(') return { end, body: null };
    return { end, body: text.slice(at + 2, Math.max(at + 2, end - 1)) };
  }
  if (text[at + 1] === '{') return { end: closeBrace(text, at + 1), body: null };
  return { end: at + 1, body: null };
}

interface ReadWord {
  readonly word: Word;
  readonly end: number;
  readonly substitutions: readonly string[];
}

/** Read one shell word starting at `start` (not at blank or operator). */
function readWord(text: string, start: number): ReadWord {
  let i = start;
  let value = '';
  let quoted = false;
  const substitutions: string[] = [];
  while (i < text.length) {
    const char = text[i] as string;
    if (BLANK.has(char) || OPERATOR_CHARS.has(char)) break;
    if (char === '\\') {
      quoted = true;
      const next = text[i + 1];
      if (next !== undefined && next !== '\n') value += next;
      i += 2;
      continue;
    }
    if (char === "'") {
      quoted = true;
      const end = text.indexOf("'", i + 1);
      const stop = end < 0 ? text.length : end;
      value += text.slice(i + 1, stop);
      i = stop + 1;
      continue;
    }
    if (char === '"') {
      quoted = true;
      i += 1;
      while (i < text.length && text[i] !== '"') {
        const inner = text[i] as string;
        if (inner === '\\') {
          const next = text[i + 1];
          // Inside double quotes a backslash escapes only $ ` " \ and newline.
          if (next !== undefined && '$`"\\\n'.includes(next)) {
            if (next !== '\n') value += next;
          } else {
            value += '\\';
            if (next !== undefined) value += next;
          }
          i += 2;
          continue;
        }
        if (inner === '$') {
          const read = readDollar(text, i);
          if (read.body !== null) substitutions.push(read.body);
          value += text.slice(i, read.end);
          i = read.end;
          continue;
        }
        if (inner === '`') {
          const end = text.indexOf('`', i + 1);
          const stop = end < 0 ? text.length : end;
          substitutions.push(text.slice(i + 1, stop));
          value += text.slice(i, stop + 1);
          i = stop + 1;
          continue;
        }
        value += inner;
        i += 1;
      }
      i += 1;
      continue;
    }
    if (char === '$') {
      const read = readDollar(text, i);
      if (read.body !== null) substitutions.push(read.body);
      value += text.slice(i, read.end);
      i = read.end;
      continue;
    }
    if (char === '`') {
      const end = text.indexOf('`', i + 1);
      const stop = end < 0 ? text.length : end;
      substitutions.push(text.slice(i + 1, stop));
      value += text.slice(i, stop + 1);
      i = stop + 1;
      continue;
    }
    value += char;
    i += 1;
  }
  return { word: { text: value, raw: text.slice(start, Math.min(i, text.length)), quoted }, end: Math.min(i, text.length), substitutions };
}

type Frame = '(' | '{' | 'if' | 'loop' | 'case';

/**
 * Split a command string into simple commands in execution-text order. The
 * reader understands quotes, escapes, `$(...)`/backtick substitutions,
 * redirections (and heredoc bodies), comments, and the compound keywords
 * enough to know each command's nesting and whether it is a condition. It
 * never throws: an unbalanced script reads as far as it can.
 */
/** How many substitution levels the lint's reader descends into. */
const SUBSTITUTION_NESTING_MAX = 32;
/** How many compound frames (subshells, groups, ifs, loops, cases) the
 * reader keeps (#665). Deeper ones are only counted, so a command's depth
 * stays exact while the work per command stays bounded: an open-only run of
 * `(a;` within the length limit no longer reads in quadratic time. Loop
 * identity is lost past this depth, and the lint only advises. */
const FRAME_DEPTH_MAX = 64;

function readCommands(text: string, substitution = false, baseDepth = 0, baseLoops: readonly number[] = [], substitutionNesting = 0): Command[] {
  const commands: Command[] = [];
  const frames: { readonly kind: Frame; readonly loop: number | null }[] = [];
  let loopCounter = baseLoops.length === 0 ? 0 : Math.max(...baseLoops) + 1;
  let condition = false;
  let negated = false;
  let words: Word[] = [];
  let skipHeader = false; // inside a `for NAME in …` header
  let pending: string[] = []; // substitution bodies of the current command
  const heredocs: { readonly delimiter: string; readonly stripTabs: boolean }[] = [];
  let uncounted = 0; // frames opened past FRAME_DEPTH_MAX and not yet closed
  const depth = (): number => baseDepth + frames.length + uncounted;
  const loops = (): number[] => [...baseLoops, ...frames.flatMap((frame) => (frame.loop === null ? [] : [frame.loop]))];
  const pushFrame = (frame: { readonly kind: Frame; readonly loop: number | null }): void => {
    if (frames.length < FRAME_DEPTH_MAX) frames.push(frame);
    else uncounted += 1;
  };

  const finish = (next: Connector): void => {
    if (skipHeader) {
      if (next === ';' || next === '\n') skipHeader = false;
      words = [];
      pending = [];
      return;
    }
    // A substitution body is read only to a bounded depth (#665): the reader
    // recurses once per level, and the lint only advises, so it stops there.
    if (substitutionNesting < SUBSTITUTION_NESTING_MAX) {
      for (const body of pending) commands.push(...readCommands(body, true, depth() + 1, loops(), substitutionNesting + 1));
    }
    pending = [];
    if (words.length === 0) return;
    const assignments: { name: string; value: string }[] = [];
    let index = 0;
    for (; index < words.length; index += 1) {
      const word = words[index] as Word;
      const eq = word.raw.indexOf('=');
      if (eq <= 0 || !NAME.test(word.raw.slice(0, eq))) break;
      assignments.push({ name: word.raw.slice(0, eq), value: word.text.slice(word.text.indexOf('=') + 1) });
    }
    commands.push({
      assignments,
      argv: words.slice(index),
      rawWords: words.map((word) => word.raw),
      next,
      depth: depth(),
      loops: loops(),
      condition: condition || negated,
      substitution,
    });
    words = [];
    if (next !== '|') negated = false;
  };

  const keyword = (word: Word): boolean => {
    if (word.quoted || words.length > 0) return false;
    switch (word.text) {
      case 'if': pushFrame({ kind: 'if', loop: null }); condition = true; return true;
      case 'elif': condition = true; return true;
      case 'then': case 'else': case 'do': condition = false; return true;
      case 'fi': popFrame('if'); return true;
      case 'while': case 'until': pushFrame({ kind: 'loop', loop: loopCounter++ }); condition = true; return true;
      case 'for': pushFrame({ kind: 'loop', loop: loopCounter++ }); skipHeader = true; return true;
      case 'done': popFrame('loop'); return true;
      case 'case': pushFrame({ kind: 'case', loop: null }); return true;
      case 'esac': popFrame('case'); return true;
      case '{': pushFrame({ kind: '{', loop: null }); return true;
      case '}': popFrame('{'); return true;
      case '!': negated = true; return true;
      case 'time': return true;
      default: return false;
    }
  };
  const popFrame = (kind: Frame): void => {
    if (uncounted > 0) {
      uncounted -= 1;
      return;
    }
    const at = frames.map((frame) => frame.kind).lastIndexOf(kind);
    if (at >= 0) frames.splice(at);
  };

  let i = 0;
  while (i < text.length) {
    const char = text[i] as string;
    if (BLANK.has(char)) { i += 1; continue; }
    if (char === '\\' && text[i + 1] === '\n') { i += 2; continue; }
    if (char === '#') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (char === '\n') {
      finish('\n');
      i += 1;
      // Heredoc bodies are stdin data, never commands.
      for (const heredoc of heredocs.splice(0)) {
        while (i < text.length) {
          const end = text.indexOf('\n', i);
          const line = end < 0 ? text.slice(i) : text.slice(i, end);
          i = end < 0 ? text.length : end + 1;
          if ((heredoc.stripTabs ? line.replace(/^\t+/u, '') : line) === heredoc.delimiter) break;
        }
      }
      continue;
    }
    if (char === '&' && text[i + 1] === '&') { finish('&&'); i += 2; continue; }
    if (char === '|' && text[i + 1] === '|') { finish('||'); i += 2; continue; }
    if (char === '|') { finish('|'); i += text[i + 1] === '&' ? 2 : 1; continue; }
    if (char === ';') { finish(';'); i += text[i + 1] === ';' ? 2 : 1; continue; }
    if (char === '&' && text[i + 1] !== '>') { finish('&'); i += 1; continue; }
    if (char === '(') {
      finish(';');
      pushFrame({ kind: '(', loop: null });
      i += 1;
      continue;
    }
    if (char === ')') {
      finish(';');
      if (frames.length > 0 && frames[frames.length - 1]?.kind === 'case') { i += 1; continue; }
      popFrame('(');
      i += 1;
      continue;
    }
    if (char === '<' || char === '>' || char === '&') {
      // A redirection: operator, optional blank, one target word (data).
      let op = '';
      while (i < text.length && '<>&|-'.includes(text[i] as string) && op.length < 3) {
        if (text[i] === '-' && !op.startsWith('<<')) break;
        if (text[i] === '|' && op !== '>') break;
        op += text[i];
        i += 1;
      }
      while (i < text.length && BLANK.has(text[i] as string)) i += 1;
      if (i < text.length && !OPERATOR_CHARS.has(text[i] as string)) {
        const target = readWord(text, i);
        pending.push(...target.substitutions);
        if (op.startsWith('<<') && op !== '<<<') {
          heredocs.push({ delimiter: target.word.text, stripTabs: op === '<<-' });
        }
        i = target.end;
      }
      continue;
    }
    const read = readWord(text, i);
    i = read.end;
    // An all-digit unquoted word glued to a redirection is its IO number.
    if (!read.word.quoted && /^[0-9]+$/u.test(read.word.text) && (text[i] === '<' || text[i] === '>')) continue;
    if (words.length === 0 && !skipHeader && keyword(read.word)) {
      if (read.word.text === 'case') {
        // A case statement's patterns are not commands: skip to `esac`.
        const esac = /(^|[\s;])esac(?=$|[\s;)])/u.exec(text.slice(i));
        i = esac === null ? text.length : i + esac.index + esac[0].length;
        popFrame('case');
      }
      continue;
    }
    pending.push(...read.substitutions);
    words.push(read.word);
  }
  finish('end');
  return commands;
}

// ------------------------------------------------------------------
// Command recognition
// ------------------------------------------------------------------

const ENV_WRAPPERS = new Set(['command', 'exec', 'nohup', 'time']);

/** The argv a command actually runs: `env VAR=… cmd`, `command cmd`. */
function effectiveArgv(command: Command): readonly string[] {
  let argv = command.argv.map((word) => word.text);
  for (let guard = 0; guard < 4 && argv.length > 0; guard += 1) {
    const head = argv[0] as string;
    if (ENV_WRAPPERS.has(head)) { argv = argv.slice(1); continue; }
    if (head === 'env') {
      let index = 1;
      while (index < argv.length && (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(argv[index] as string) || (argv[index] as string).startsWith('-'))) index += 1;
      argv = argv.slice(index);
      continue;
    }
    break;
  }
  return argv;
}

const NPX_VALUE_OPTIONS = new Set(['--package', '-p', '--cache', '--userconfig', '--registry']);

/** The vitest arguments of a vitest invocation (after `vitest`), or null. */
function vitestArgs(argv: readonly string[]): readonly string[] | null {
  if (argv.length === 0) return null;
  const head = argv[0] as string;
  if (head === 'vitest' || /(^|\/)node_modules\/\.bin\/vitest$/u.test(head)) return argv.slice(1);
  if (head === 'npx' || head === 'bunx' || head === 'pnpx') {
    let index = 1;
    while (index < argv.length && (argv[index] as string).startsWith('-')) {
      index += NPX_VALUE_OPTIONS.has(argv[index] as string) ? 2 : 1;
    }
    return argv[index] === 'vitest' ? argv.slice(index + 1) : null;
  }
  // `pnpm vitest …`, `pnpm exec vitest …`, `yarn vitest …`, `npm exec -- vitest …`.
  if (head === 'pnpm' || head === 'yarn' || head === 'npm' || head === 'bun') {
    let index = 1;
    if (argv[index] === 'exec' || argv[index] === 'x' || (head === 'pnpm' && argv[index] === 'dlx')) index += 1;
    else if (head === 'npm') return null;
    while (index < argv.length && (argv[index] as string).startsWith('-')) index += 1;
    return argv[index] === 'vitest' ? argv.slice(index + 1) : null;
  }
  if (head === 'node') {
    const script = nodeScript(argv);
    if (script !== null && /(^|\/)node_modules\/vitest\/vitest\.mjs$/u.test(script.path)) return argv.slice(script.index + 1);
  }
  return null;
}

/** Node options that take a separate value. */
const NODE_VALUE_OPTIONS = new Set(['--import', '-r', '--require', '--loader', '--experimental-loader', '--env-file', '--input-type', '--conditions', '-C', '--title', '--max-old-space-size']);

/** The script `node` runs (first operand), with its argv index; null for
 * `node -e`/`-p`/`--test`/REPL. `preloads` lists `--import`/`-r` values. */
function nodeScript(argv: readonly string[]): { readonly path: string; readonly index: number; readonly preloads: readonly string[] } | null {
  const preloads: string[] = [];
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print') return null;
    if (NODE_VALUE_OPTIONS.has(arg)) {
      if (arg === '--import' || arg === '-r' || arg === '--require' || arg === '--loader' || arg === '--experimental-loader') {
        preloads.push(argv[index + 1] ?? '');
      }
      index += 1;
      continue;
    }
    const eq = /^(--import|--require|--loader|--experimental-loader)=(.*)$/u.exec(arg);
    if (eq !== null) { preloads.push(eq[2] ?? ''); continue; }
    if (arg.startsWith('-')) continue;
    return { path: arg, index, preloads };
  }
  return preloads.length > 0 ? { path: '', index: argv.length, preloads } : null;
}

const TEST_FILE = /^(?:\.\/)?((?:[\w@+-][\w.@+-]*\/)*[\w.@+-]+\.test\.[cm]?[jt]sx?)$/u;
const VITEST_VALUE_OPTIONS = new Set([
  '-t', '--testNamePattern', '-c', '--config', '--outputFile', '--reporter', '--project', '--shard', '--pool',
  '--environment', '--maxWorkers', '--minWorkers', '--testTimeout', '--hookTimeout', '--retry', '--mode', '--exclude',
]);

interface VitestRun {
  readonly config: string | null;
  readonly files: readonly string[];
  /** Positional arguments the shell expands as globs (`test/*.test.ts`). */
  readonly globs: readonly string[];
  /** `--root`/`--dir`/`-r` moved file resolution elsewhere. */
  readonly rerooted: boolean;
  readonly named: boolean;
}

function parseVitestRun(args: readonly string[]): VitestRun | null {
  let rest = args;
  if (rest[0] === 'run' || rest[0] === 'related') rest = rest.slice(1);
  else if (rest.length > 0 && !(rest[0] as string).startsWith('-') && !TEST_FILE.test(rest[0] as string)) return null; // watch/bench/list/…
  let config: string | null = null;
  let rerooted = false;
  let named = false;
  const files: string[] = [];
  const globs: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] as string;
    const option = /^(--[A-Za-z][\w.-]*|-[A-Za-z])(?:=(.*))?$/u.exec(arg);
    if (option !== null) {
      const name = option[1] as string;
      const inline = option[2];
      const value = inline ?? (VITEST_VALUE_OPTIONS.has(name) ? rest[index + 1] : undefined);
      if (inline === undefined && VITEST_VALUE_OPTIONS.has(name)) index += 1;
      if (name === '-c' || name === '--config') config = (value ?? '').replace(/^\.\//u, '');
      if (name === '--root' || name === '--dir' || name === '-r') rerooted = true;
      if (name === '-t' || name === '--testNamePattern') named = true;
      continue;
    }
    const file = TEST_FILE.exec(arg);
    if (file !== null) files.push(file[1] as string);
    else if (/[*?[]/u.test(arg)) globs.push(arg.replace(/^\.\//u, ''));
  }
  return { config, files, globs, rerooted, named };
}

/** Report files a command writes through an option (never a redirection). */
function reportPaths(argv: readonly string[]): string[] {
  const paths: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    const match = /^(--outputFile(?:\.[\w-]+)?|--test-reporter-destination)(?:=(.*))?$/u.exec(arg);
    if (match === null) continue;
    const value = match[2] ?? argv[index + 1];
    if (match[2] === undefined) index += 1;
    if (value !== undefined && value !== '') paths.push(normalizePath(value));
  }
  return paths;
}

function normalizePath(path: string): string {
  return path.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu, '$$$1').replace(/^\.\//u, '').replace(/\/+$/u, '');
}

const UNDER_DIST = /^(?:\.\.?\/)*dist\//u;

// ------------------------------------------------------------------
// The checks
// ------------------------------------------------------------------

const GREP_VALUE_SHORT = new Set(['e', 'f', 'm', 'A', 'B', 'C', 'd', 'D']);
const GREP_VALUE_LONG = new Set([
  'regexp', 'file', 'max-count', 'after-context', 'before-context', 'context', 'include', 'exclude',
  'exclude-dir', 'exclude-from', 'label', 'binary-files', 'devices', 'directories',
]);
const NON_POSIX_ESCAPE = /^[sSdDwW]$/u;

function grepFindings(command: Command, out: VerifyScopeLintFinding[], scope: string): void {
  const argv = effectiveArgv(command);
  const head = argv[0];
  if (head !== 'grep' && head !== 'egrep') return;
  const patterns: string[] = [];
  let perl = false;
  let fixed = false;
  let fromFile = false;
  const operands: string[] = [];
  let options = true;
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (options && arg === '--') { options = false; continue; }
    if (options && arg.startsWith('--')) {
      const [name = '', inline] = arg.slice(2).split(/=(.*)/su);
      const value = inline ?? (GREP_VALUE_LONG.has(name) ? argv[++index] : undefined);
      if (name === 'perl-regexp') perl = true;
      if (name === 'fixed-strings') fixed = true;
      if (name === 'regexp' && value !== undefined) patterns.push(value);
      if (name === 'file') fromFile = true;
      continue;
    }
    if (options && arg.startsWith('-') && arg.length > 1) {
      for (let letter = 1; letter < arg.length; letter += 1) {
        const flag = arg[letter] as string;
        if (flag === 'P') perl = true;
        if (flag === 'F') fixed = true;
        if (GREP_VALUE_SHORT.has(flag)) {
          const value = letter + 1 < arg.length ? arg.slice(letter + 1) : argv[++index];
          if (flag === 'e' && value !== undefined) patterns.push(value);
          if (flag === 'f') fromFile = true;
          break;
        }
      }
      continue;
    }
    operands.push(arg);
  }
  if (perl || fixed) return;
  if (patterns.length === 0 && !fromFile && operands[0] !== undefined) patterns.push(operands[0]);
  for (const pattern of patterns) {
    if (/\$[A-Za-z_{(]/u.test(pattern)) continue; // holds a variable or substitution: not judged
    for (let at = 0; at < pattern.length; at += 1) {
      if (pattern[at] !== '\\') continue;
      const next = pattern[at + 1] ?? '';
      if (NON_POSIX_ESCAPE.test(next)) {
        out.push({
          check: 'posix-grep-class',
          detail: `scope "${scope}" greps for ${JSON.stringify(pattern)}: \\${next} is not a POSIX class (GNU and macOS grep accept it as an extension; busybox, other BSD and POSIX greps need a bracket class, so the guard can be vacuous there) — use ${posixFor(next)} (grep -P is no portable fix: stock BSD/macOS grep rejects -P)`,
        });
        break;
      }
      at += 1;
    }
  }
}

function posixFor(letter: string): string {
  switch (letter) {
    case 's': return '[[:space:]]';
    case 'S': return '[^[:space:]]';
    case 'd': return '[[:digit:]]';
    case 'D': return '[^[:digit:]]';
    case 'w': return '[[:alnum:]_]';
    default: return '[^[:alnum:]_]';
  }
}

/** The paths an `rm` command removes. */
function removedPaths(command: Command): string[] {
  const argv = effectiveArgv(command);
  if (argv[0] !== 'rm') return [];
  const paths: string[] = [];
  let options = true;
  for (const arg of argv.slice(1)) {
    if (options && arg === '--') { options = false; continue; }
    if (options && arg.startsWith('-')) continue;
    paths.push(normalizePath(arg));
  }
  return paths;
}

function clears(removed: string, path: string): boolean {
  if (removed === '') return false;
  if (removed === path || path.startsWith(`${removed}/`)) return true;
  if (!removed.includes('*')) return false;
  const glob = new RegExp(`^${removed.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, '\\$&')).join('[^/]*')}$`, 'u');
  return glob.test(path);
}

/** The leading `$NAME` of a path, if any. */
function leadingVariable(path: string): string | null {
  return /^\$([A-Za-z_][A-Za-z0-9_]*)(?:\/|$)/u.exec(path)?.[1] ?? null;
}

/** `NAME=value` pairs a command assigns: leading assignments, and the
 * operands of `export`/`local`/`readonly`. */
function assignedNames(command: Command): { readonly name: string; readonly value: string }[] {
  const argv = command.argv.map((word) => word.text);
  if (argv[0] !== 'export' && argv[0] !== 'local' && argv[0] !== 'readonly') return [...command.assignments];
  const declared = argv.slice(1).flatMap((arg) => {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/su.exec(arg);
    return match === null ? [] : [{ name: match[1] as string, value: match[2] as string }];
  });
  return [...command.assignments, ...declared];
}

function reportFindings(commands: readonly Command[], out: VerifyScopeLintFinding[], scope: string): void {
  const fresh = new Set<string>();
  const writes = new Map<string, number>(); // path -> index of the last producer writing it
  const removals: { readonly index: number; readonly path: string; readonly loops: readonly number[] }[] = [];
  for (const [index, command] of commands.entries()) {
    for (const assignment of assignedNames(command)) {
      const value = normalizePath(assignment.value);
      const variable = leadingVariable(value);
      if (/^(?:\$\(|`)\s*mktemp\b/u.test(assignment.value) || (variable !== null && fresh.has(variable))) {
        fresh.add(assignment.name);
      } else {
        fresh.delete(assignment.name);
      }
    }
    for (const path of removedPaths(command)) removals.push({ index, path, loops: command.loops });
    for (const path of reportPaths(effectiveArgv(command))) {
      // A path built from a command substitution (a timestamp, a head sha)
      // names a new file per run: not judged.
      if (path.includes('$(') || path.includes('`')) continue;
      const variable = leadingVariable(path);
      const underFresh = variable !== null && fresh.has(variable);
      const previous = writes.get(path);
      writes.set(path, index);
      const removedBetween = (from: number, loop?: number): boolean => removals.some((removal) =>
        removal.index > from && removal.index < index && clears(removal.path, path) &&
        (loop === undefined || removal.loops.includes(loop)));
      let problem: string | null = null;
      const loop = command.loops[command.loops.length - 1];
      // A loop writes the same report every iteration, unless the path
      // varies with the iteration (it names a variable past its directory).
      const perIteration = path.slice(variable === null ? 0 : variable.length + 1).includes('$');
      if (loop !== undefined && !perIteration) {
        const firstInLoop = commands.findIndex((entry) => entry.loops.includes(loop));
        if (!removedBetween(firstInLoop - 1, loop)) {
          problem = 'is written on every iteration of a loop, and nothing in the loop body removes it before the producer runs again';
        }
      }
      if (problem === null && previous !== undefined && !removedBetween(previous)) {
        problem = 'was already written by an earlier producer in this scope and is not removed in between';
      }
      if (problem === null && previous === undefined && !underFresh && !removedBetween(-1)) {
        problem = "is a fixed path that is not removed before the producer runs (a stale report from an earlier run would be read as this run's)";
      }
      if (problem !== null) {
        out.push({
          check: 'report-path-cleared',
          detail: `scope "${scope}" writes the report ${JSON.stringify(path)}, which ${problem} — rm -f it first, or write it under a fresh mktemp directory`,
        });
      }
    }
  }
}

/** A named-case gate: a `-t` filtered test run or a report writer. */
function isNamedGate(command: Command): boolean {
  const argv = effectiveArgv(command);
  if (reportPaths(argv).length > 0) return true;
  const args = vitestArgs(argv);
  if (args === null) return false;
  return parseVitestRun(args)?.named === true;
}

const READS_STATUS = /\$\?|\$\{\?\}/u;

/** A command that asserts a status: an explicit exit, `false`, a test
 * (`[`, `[[`, `test`), or anything reading `$?`. */
function asserts(command: Command): boolean {
  const head = effectiveArgv(command)[0];
  return head === 'exit' || head === 'return' || head === 'false' || head === '[' || head === '[[' || head === 'test' ||
    command.rawWords.some((raw) => READS_STATUS.test(raw));
}

function exitFindings(commands: readonly Command[], out: VerifyScopeLintFinding[], scope: string): void {
  // Substitution bodies run inside their parent word; the and-or structure
  // is read over the commands the scope itself sequences.
  const main = commands.filter((entry) => !entry.substitution);
  const states = shellOptions(main);
  const label = (command: Command): string => effectiveArgv(command).slice(0, 4).join(' ');
  /** A later command asserts a status, so the scope may still fail. */
  const assertedLater = (from: number): boolean => main.slice(from + 1).some(asserts);
  for (const [index, command] of main.entries()) {
    if (!isNamedGate(command)) continue;
    const { errexit, pipefail } = states[index] as ShellOptions;
    const name = label(command);
    if (command.next === '|' && !pipefail) {
      // A later read of PIPESTATUS recovers the gate's own status.
      if (main.slice(index + 1).some((later) => later.rawWords.some((raw) => /PIPESTATUS/u.test(raw)))) continue;
      const into = main[index + 1];
      out.push({
        check: 'producer-exit-asserted',
        detail: `scope "${scope}" pipes the named-case gate \`${name} …\` into \`${into === undefined ? '…' : label(into)}\` without set -o pipefail (or a later PIPESTATUS read): the pipeline's status is the last command's, so the gate's own failure is lost`,
      });
      continue;
    }
    if (command.condition || command.next === '&') continue;
    // Walk the gate's and-or list: on failure `&&` skips the next pipeline,
    // and the first `||` hands the failure to its right-hand side.
    let at = index;
    let handler: number | null = null;
    let lastOfList = true;
    let judged = true;
    for (;;) {
      const current = main[at] as Command;
      const op = current.next;
      if (op !== '&&' && op !== '||' && op !== '|') break;
      const following = main[at + 1];
      if (following === undefined) break;
      // A compound (group, subshell, if, loop) in the list is not judged.
      if (following.depth !== command.depth) { judged = false; break; }
      if (op === '||') { handler = at + 1; break; }
      if (op === '&&') lastOfList = false;
      at += 1;
    }
    if (handler !== null) {
      const handlerCommand = main[handler] as Command;
      const handled = effectiveArgv(handlerCommand);
      const swallows = handlerCommand.assignments.length === 0 &&
        (handled[0] === 'true' || handled[0] === ':' || handled[0] === 'echo' || handled[0] === 'printf');
      // `gate || echo …; exit 1`: a later explicit exit, false, test or $?
      // read still decides the scope's status.
      if (swallows && !assertedLater(handler)) {
        out.push({
          check: 'producer-exit-asserted',
          detail: `scope "${scope}" follows the named-case gate \`${name} …\` with \`|| ${handled.slice(0, 2).join(' ')}\` and nothing later asserts a status: the gate's failure is replaced by a success — capture it (|| status=$?) and assert it`,
        });
      }
      continue;
    }
    if (!judged || command.depth > 0) continue;
    // The failure is the list's status. The scope's last list returns it;
    // otherwise set -e must stop here, or a later command must assert.
    const listEnd = main[at] as Command;
    if (listEnd.next === 'end' || main[at + 1] === undefined) continue;
    if (assertedLater(at)) continue;
    if (errexit && lastOfList) continue;
    out.push({
      check: 'producer-exit-asserted',
      detail: errexit
        ? `scope "${scope}" runs the named-case gate \`${name} …\` inside an && list that more commands follow, and nothing later asserts a status: set -e ignores a failure that is not the last command of an && list — end the list at the gate, or capture status=$? and assert it`
        : `scope "${scope}" sequences the named-case gate \`${name} …\` with ";" while set -e is off, and nothing later reads $? or asserts a status: the gate's failure is discarded — use &&, set -e, or capture status=$? and assert it`,
    });
  }
}

const NPM_RUN = new Set(['run', 'run-script', 'rum', 'urn']);

/** The npm script an `npm …` command runs (null when not a root-package script). */
function npmScript(argv: readonly string[]): string | null {
  if (argv[0] !== 'npm') return null;
  if (argv.some((arg) => arg === '-w' || arg.startsWith('--workspace') || arg.startsWith('--prefix') || arg === '-ws' || arg === '--workspaces')) return null;
  const operands = argv.slice(1).filter((arg) => !arg.startsWith('-'));
  const verb = operands[0];
  if (verb === undefined) return null;
  if (NPM_RUN.has(verb)) return operands[1] ?? null;
  if (verb === 'test' || verb === 't' || verb === 'tst') return 'test';
  if (verb === 'start') return 'start';
  return null;
}

function isBuildStep(argv: readonly string[]): boolean {
  return argv.join(' ') === BUILD_STEP;
}

interface ShellOptions {
  readonly errexit: boolean;
  readonly pipefail: boolean;
}

/** The `set -e` / `set -o pipefail` state in effect at each command (a
 * linear reading: a `set` inside a subshell is not scoped). */
function shellOptions(commands: readonly Command[]): ShellOptions[] {
  let errexit = false;
  let pipefail = false;
  return commands.map((command) => {
    const state = { errexit, pipefail };
    const argv = effectiveArgv(command);
    if (argv[0] === 'set' && !command.substitution) {
      for (let at = 1; at < argv.length; at += 1) {
        const arg = argv[at] as string;
        if ((arg === '-o' || arg === '+o') && argv[at + 1] !== undefined) {
          if (argv[at + 1] === 'errexit') errexit = arg === '-o';
          if (argv[at + 1] === 'pipefail') pipefail = arg === '-o';
          at += 1;
          continue;
        }
        if (!/^[-+][A-Za-z]+$/u.test(arg)) continue;
        if (arg.includes('e')) errexit = arg.startsWith('-');
        if (arg.endsWith('o') && argv[at + 1] === 'pipefail') { pipefail = arg.startsWith('-'); at += 1; }
      }
    }
    return state;
  });
}

/** The index of the last command a failure of `commands[index]` still
 * skips: the rest of its `&&`/`|` chain, compounds inside that chain
 * included, up to (not past) an `||` handler or the end of the list. */
function chainEnd(commands: readonly Command[], index: number): number {
  const depth = (commands[index] as Command).depth;
  let at = index;
  for (;;) {
    const current = commands[at] as Command;
    let next = at + 1;
    while (next < commands.length && (commands[next] as Command).substitution) next += 1;
    if (next >= commands.length) return commands.length - 1;
    const following = commands[next] as Command;
    if (current.next === '&&' || current.next === '|') { at = next; continue; }
    if (current.next !== '||' && current.depth > depth && following.depth > depth) { at = next; continue; }
    return next - 1;
  }
}

/** True when an npm script's body ends in failure whenever its own build
 * fails, so running the script is itself a declared build. */
function scriptBuilds(body: string): boolean {
  const commands = readCommands(body);
  return commands.some((command, index) => {
    if (!isBuildStep(effectiveArgv(command)) || command.condition || command.substitution) return false;
    if (command.next === '||' || command.next === '&') return false;
    return command.next === 'end' || chainEnd(commands, index) === commands.length - 1;
  });
}

/** Report the first dist spawn that a declared build does not guard,
 * walking npm scripts. A build guards what follows only when its failure
 * stops it: the rest of its `&&` chain, or — under `set -e`, as the last
 * command of its list — the rest of the scope. `npm run build || true`, a
 * piped build without pipefail, or `npm run build;` with set -e off guards
 * nothing. */
function distFindings(
  commands: readonly Command[],
  options: VerifyScopeLintOptions,
  out: VerifyScopeLintFinding[],
  scope: string,
  via: readonly string[],
): boolean {
  const consumers = new Set((options.buildConsumers ?? []).map((path) => path.replace(/^\.\//u, '')));
  const states = shellOptions(commands);
  let guardedScope = false;
  let guardedUntil = -1;
  for (const [index, command] of commands.entries()) {
    if (guardedScope) return false;
    const guarded = index <= guardedUntil;
    const argv = effectiveArgv(command);
    if (argv.length === 0) continue;
    const script = npmScript(argv);
    const body = script === null ? undefined : options.packageScripts?.[script];
    const builds = isBuildStep(argv) || (body !== undefined && script !== null && !via.includes(script) && via.length < 4 && scriptBuilds(body));
    if (builds) {
      const state = states[index] as ShellOptions;
      const stops = !command.condition && command.next !== '||' && command.next !== '&' && (command.next !== '|' || state.pipefail);
      if (stops && (command.next === '&&' || command.next === '|')) guardedUntil = Math.max(guardedUntil, chainEnd(commands, index));
      else if (stops && state.errexit) guardedScope = true;
      continue;
    }
    if (guarded) continue;
    const where = via.length === 0 ? '' : ` (through npm script ${via.map((name) => `"${name}"`).join(' → ')})`;
    let spawned: string | null = null;
    const head = argv[0] as string;
    if (UNDER_DIST.test(head)) spawned = head;
    if (spawned === null && head === 'node') {
      const node = nodeScript(argv);
      if (node !== null) spawned = [node.path, ...node.preloads].find((path) => UNDER_DIST.test(path)) ?? null;
    }
    if (spawned === null) {
      const args = vitestArgs(argv);
      const run = args === null ? null : parseVitestRun(args);
      if (run !== null && !run.rerooted) spawned = run.files.find((file) => consumers.has(file)) ?? null;
    }
    if (spawned !== null) {
      out.push({
        check: 'dist-needs-build',
        detail: `scope "${scope}" spawns ${spawned}${where} with no declared "${BUILD_STEP}" that stops the scope when it fails: build reuse only substitutes a declared build, so this run can certify a stale or absent build — add "${BUILD_STEP} &&" before it`,
      });
      return true; // one finding per scope is enough
    }
    if (script !== null && body !== undefined && !via.includes(script) && via.length < 4) {
      if (distFindings(readCommands(body), options, out, scope, [...via, script])) return true;
    }
  }
  return false;
}

/** A shell glob as a whole-path pattern (`*` and `?` stay in one segment). */
function globPattern(glob: string): RegExp {
  let source = '';
  for (let at = 0; at < glob.length; at += 1) {
    const char = glob[at] as string;
    if (char === '*') {
      if (glob[at + 1] === '*') { source += '.*'; at += 1; } else source += '[^/]*';
    } else if (char === '?') source += '[^/]';
    else if (char === '[') {
      const close = glob.indexOf(']', at + 1);
      if (close < 0) source += '\\[';
      else { source += `[${glob.slice(at + 1, close).replace(/^!/u, '^').replace(/\\/gu, '\\\\')}]`; at = close; }
    } else source += char.replace(/[.+^${}()|\\]/gu, '\\$&');
  }
  return new RegExp(`^${source}$`, 'u');
}

/** Runners whose arguments the lint cannot resolve into a vitest run. */
const OPAQUE_RUNNERS: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'eval', 'xargs', 'npm', 'pnpm', 'yarn', 'bun', 'bunx', 'npx', 'pnpx']);

/** The vitest run an `npm run <script> -- <args>` amounts to, when the
 * script is one plain vitest command; null otherwise. */
function scriptVitestRun(argv: readonly string[], options: VerifyScopeLintOptions): VitestRun | null {
  const script = npmScript(argv);
  const body = script === null ? undefined : options.packageScripts?.[script];
  if (body === undefined) return null;
  const inner = readCommands(body);
  if (inner.length !== 1) return null;
  const args = vitestArgs(effectiveArgv(inner[0] as Command));
  if (args === null) return null;
  const dashes = argv.indexOf('--');
  return parseVitestRun([...args, ...(dashes < 0 ? [] : argv.slice(dashes + 1))]);
}

function heavyFindings(commands: readonly Command[], options: VerifyScopeLintOptions, out: VerifyScopeLintFinding[], scope: string): void {
  if (options.heavyPaths === undefined || options.heavyPaths === null) return;
  const heavyList = options.heavyPaths.map((path) => path.replace(/^\.\//u, ''));
  const heavy = new Set(heavyList);
  const heavyConfig = (options.heavyConfig ?? DEFAULT_HEAVY_CONFIG).replace(/^\.\//u, '');
  const unheavy = (file: string, how: string): void => {
    out.push({
      check: 'heavy-config',
      detail: `scope "${scope}" names the heavy file ${file}${how} without --config ${heavyConfig}: the default config excludes it, so the run selects nothing for it — run it with --config ${heavyConfig}`,
    });
  };
  for (const command of commands) {
    const argv = effectiveArgv(command);
    const args = vitestArgs(argv);
    const run = args === null ? scriptVitestRun(argv, options) : parseVitestRun(args);
    if (run !== null) {
      if (run.rerooted) continue;
      if (run.config === heavyConfig) {
        for (const file of run.files) {
          if (!file.startsWith('test/') || heavy.has(file)) continue;
          out.push({
            check: 'heavy-config',
            detail: `scope "${scope}" names the fast file ${file} in a --config ${heavyConfig} run: the heavy config includes only the heavy list, so ${file} never runs there — run it without the heavy config`,
          });
        }
        continue;
      }
      if (run.config !== null && run.config !== 'vitest.config.ts') continue;
      for (const file of run.files) if (heavy.has(file)) unheavy(file, '');
      for (const glob of run.globs) {
        const pattern = globPattern(glob);
        const matched = heavyList.find((path) => pattern.test(path));
        if (matched !== undefined) unheavy(matched, ` (through the glob ${glob})`);
      }
      continue;
    }
    // A command the reader cannot resolve into a vitest run (a shell -c
    // string, eval, a $variable runner, an npm script with extra args, …):
    // the coarse rule of the test this lint replaced — a heavy path named
    // there needs the heavy config named there too.
    const head = argv[0] ?? '';
    const raw = command.rawWords.join(' ');
    const opaque = OPAQUE_RUNNERS.has(head) || head.startsWith('$') || /vitest/u.test(raw);
    if (!opaque || raw.includes(heavyConfig) || /test:backend:heavy/u.test(raw)) continue;
    const named = heavyList.find((path) => raw.includes(path));
    if (named !== undefined) unheavy(named, ` inside a command the lint cannot read (${head} …)`);
  }
}

/**
 * Lint one verify scope's command. Returns every finding (empty = clean),
 * in check order. Pure: no filesystem or process access.
 */
export function lintVerifyScope(scope: string, command: string, options: VerifyScopeLintOptions = {}): readonly VerifyScopeLintFinding[] {
  const commands = readCommands(command);
  const findings: VerifyScopeLintFinding[] = [];
  for (const entry of commands) grepFindings(entry, findings, scope);
  reportFindings(commands, findings, scope);
  exitFindings(commands, findings, scope);
  distFindings(commands, options, findings, scope, []);
  heavyFindings(commands, options, findings, scope);
  return findings;
}

/** Repo-relative test files a scope's test runs name (cwd-relative as
 * written; runs under `--root`/`--dir` are left out). Callers read these to
 * decide `buildConsumers`. */
export function scopeTestFiles(command: string): readonly string[] {
  const files = new Set<string>();
  for (const entry of readCommands(command)) {
    const args = vitestArgs(effectiveArgv(entry));
    const run = args === null ? null : parseVitestRun(args);
    if (run !== null && !run.rerooted) for (const file of run.files) files.add(file);
  }
  return [...files].sort();
}

/**
 * True when a test file's source spawns a compiled `dist/` JavaScript entry
 * through a child-process call whose argument list names it literally, e.g.
 * `spawn(process.execPath, ['dist/main.js'], …)`. A narrow, explicit form
 * (a path held in a variable is not seen); callers use it to build
 * `buildConsumers` for the files their scopes name.
 */
export function sourceSpawnsBuild(source: string): boolean {
  return /\b(?:spawn|spawnSync|execFile|execFileSync|fork)\(\s*[^;]{0,200}?\[[^\]]{0,400}?['"`](?:\.\/)?dist\/[\w./-]+\.m?js['"`]/su.test(source);
}
