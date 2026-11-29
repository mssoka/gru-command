import { createHash } from 'node:crypto';
import type { JobAmendmentRecord } from '../review-inputs/amendments.js';
import { amendmentSupersessions } from '../review-inputs/amendments.js';
import { hasLineUnsafe, lineSafeLiteral } from './line-safe.js';

/**
 * Blind-review input isolation (issue #316).
 *
 * A blind reviewer is only independent if the INPUT it can read carries no
 * task specification, prior assessment, deferred-work or triage text. A clean
 * checkout and a reproducible diff do not prove that: history embedded in a
 * document-like file (extensionless or .md/.markdown/.txt/.rst/.adoc), an
 * unfiltered historical diff, or a grep that lands in a planning file all
 * defeat it. Content scanning is gated to those document-like files; every
 * other file type is judged by path alone, so a source line that merely names a
 * planning path is not exposure. Root cause this module closes: the child's briefing was
 * free-form text composed by the parent from its ORIGINAL contract; nothing at
 * commissioning consulted the parent's EFFECTIVE contract (amendments,
 * including administrative clarifications) or inspected the input the child
 * would be handed, and report settlement (`acted`/`Done`) was the only
 * lifecycle fact — so a settled report was indistinguishable from independent
 * coverage.
 *
 * Everything here is deterministic and pure (no I/O): the dispatcher validates
 * BEFORE any worktree or reviewer exists, records provenance, and later checks
 * observed tool results against the SAME rule. Claims-needed reviewers
 * (`review_role: "claims"`) are a separate contract and never pass through it.
 */

export const REVIEW_ROLES = ['blind', 'claims'] as const;
export type ReviewRole = (typeof REVIEW_ROLES)[number];

/** Explicit role wins; otherwise a lane NAMED blind (word-bounded, as the
 * shipped `review (blind)` convention) is blind. Anything else is
 * unclassified (null): historical bindings are never re-interpreted. */
export function reviewRoleFor(input: {
  readonly explicit?: string | undefined;
  readonly title: string;
  readonly displayName?: string | undefined;
}): ReviewRole | null {
  if (input.explicit !== undefined) {
    if (!(REVIEW_ROLES as readonly string[]).includes(input.explicit)) {
      throw new BlindInputRefusal({
        code: 'invalid_review_role',
        status: 400,
        message: `review_role must be one of ${REVIEW_ROLES.join('|')} (got ${JSON.stringify(input.explicit)})`,
        violations: [],
        correction: `Send review_role as "blind" (isolated input) or "claims" (reviewer that legitimately needs claims).`,
      });
    }
    return input.explicit as ReviewRole;
  }
  return /\bblind\b/iu.test(`${input.title}\n${input.displayName ?? ''}`) ? 'blind' : null;
}

export type BlindViolationCode =
  | 'excluded-path'
  | 'history-content'
  | 'digest-mismatch'
  | 'target-mismatch'
  | 'empty-package'
  | 'package-required'
  /** A diff the gate cannot read as `diff --git` sections (prose, an empty
   * text, a preamble, an unreadable header): judged nothing, admits nothing. */
  | 'unparsed-diff'
  /** A package file or diff path the target's own git objects do not bear out. */
  | 'unbound-package'
  /** Claims inputs (required_inputs) named for a blind reviewer. */
  | 'claims-input'
  /** Earlier findings (review_delta.prior_findings) named for a blind reviewer (#636). */
  | 'prior-findings';

export interface BlindViolation {
  readonly code: BlindViolationCode;
  readonly where: string;
  readonly detail: string;
}

export type BlindRefusalCode =
  | 'invalid_review_role'
  | 'invalid_input_package'
  | 'blind_input_refused'
  | 'stale_parent_contract'
  | 'blind_coverage_owned'
  | 'blind_coverage_unreadable'
  /** The coverage release control (#513): a malformed request, then each way
   * a job's coverage is not releasable. None of them is audited as an event. */
  | 'invalid_request'
  | 'blind_coverage_not_blind'
  | 'blind_coverage_live'
  | 'blind_coverage_not_owned'
  | 'blind_coverage_already_released';

/** A named refusal at the commissioning boundary. `correction` is the path a
 * stranger can act on; `violations` never carry the private text itself. */
export class BlindInputRefusal extends Error {
  readonly code: BlindRefusalCode;
  readonly status: 400 | 409 | 422;
  readonly violations: readonly BlindViolation[];
  readonly correction: string;
  readonly details: Readonly<Record<string, unknown>>;
  constructor(input: {
    readonly code: BlindRefusalCode;
    readonly status: 400 | 409 | 422;
    readonly message: string;
    readonly violations: readonly BlindViolation[];
    readonly correction: string;
    readonly details?: Readonly<Record<string, unknown>>;
  }) {
    super(input.message);
    this.name = 'BlindInputRefusal';
    this.code = input.code;
    this.status = input.status;
    this.violations = input.violations;
    this.correction = input.correction;
    this.details = input.details ?? {};
  }
}

// ---------------------------------------------------------------------------
// Isolation rule
// ---------------------------------------------------------------------------

export interface BlindIsolationRule {
  readonly version: 'blind-isolation/v1';
  /** Private job material: never lifted by a permit. */
  readonly privateGlobs: readonly string[];
  /** Parent-declared exclusions (may be lifted for versioned config). */
  readonly excludeGlobs: readonly string[];
  /** Explicit versioned-config paths the parent allows. */
  readonly permitPaths: readonly string[];
  readonly requirePackage: boolean;
  /** Number of parent directives folded in (0 = defaults only). */
  readonly directives: number;
  readonly sha256: string;
}

const PRIVATE_GLOBS: readonly string[] = [
  '_bmad-output/**',
  'investigations/**',
  'docs/issues/**',
  '.gru-command/jobs/**',
  '.gru-command/reports/**',
  '.gru-command/reviews/**',
  '.gru-command/artifacts/**',
  '.gru-command/journal/**',
];

/** Versioned configuration formats a permit may lift. */
const CONFIG_EXTENSIONS: ReadonlySet<string> = new Set(['.toml', '.json', '.yaml', '.yml']);
/** Documents scanned by content (code files are not: a string literal that
 * names a planning path inside source is not exposure). */
const DOC_EXTENSIONS: ReadonlySet<string> = new Set(['.md', '.markdown', '.txt', '.rst', '.adoc', '']);

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function finalizeRule(rule: Omit<BlindIsolationRule, 'sha256'>): BlindIsolationRule {
  return { ...rule, sha256: sha256(JSON.stringify(rule)) };
}

export const DEFAULT_BLIND_ISOLATION_RULE: BlindIsolationRule = finalizeRule({
  version: 'blind-isolation/v1',
  privateGlobs: PRIVATE_GLOBS,
  excludeGlobs: [],
  permitPaths: [],
  requirePackage: false,
  directives: 0,
});

const DIRECTIVE_LINE = /^\s*(?:[-*]\s+)?blind-isolation\s*:\s*(.*?)\s*$/imu;

function directivesOf(text: string, ignoredAnchors: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const match = DIRECTIVE_LINE.exec(line);
    if (match === null) continue;
    if (ignoredAnchors.some((anchor) => line.includes(anchor))) continue;
    out.push(match[1] ?? '');
  }
  return out;
}

/**
 * The parent's EFFECTIVE blind-isolation rule: defaults plus directive lines
 * (`blind-isolation: exclude <glob>` / `permit <path>` / `require-package`)
 * from the original briefing and every amendment that is still effective —
 * administrative clarifications included, superseded ones and superseded
 * original lines ignored. Amendments are append-only, so the rule is a pure
 * function of the contract version the child is commissioned against.
 */
export function deriveBlindIsolationRule(input: {
  readonly briefing: string | null;
  readonly amendments: readonly JobAmendmentRecord[];
}): BlindIsolationRule {
  const ordered = [...input.amendments].sort((left, right) => left.version - right.version);
  const superseded = amendmentSupersessions(ordered);
  const effective = ordered.filter((amendment) => !superseded.has(amendment.id));
  const anchors = effective.flatMap((amendment) =>
    amendment.supersedes.filter((entry) => entry.startsWith('original:')).map((entry) => entry.slice('original:'.length)),
  );
  const lines = [
    ...directivesOf(input.briefing ?? '', anchors),
    ...effective.flatMap((amendment) => directivesOf(amendment.body, [])),
  ];
  const exclude: string[] = [];
  const permit: string[] = [];
  let requirePackage = false;
  for (const directive of lines) {
    const [verb, ...rest] = directive.split(/\s+/u);
    const argument = rest.join(' ');
    if (verb === 'exclude' && argument !== '') exclude.push(argument);
    else if (verb === 'permit' && argument !== '') permit.push(argument);
    else if (verb === 'require-package' && argument === '') requirePackage = true;
    else throw new Error(`unknown blind-isolation directive "${directive}" — use "exclude <glob>", "permit <path>" or "require-package"`);
  }
  return finalizeRule({
    version: 'blind-isolation/v1',
    privateGlobs: PRIVATE_GLOBS,
    excludeGlobs: exclude,
    permitPaths: permit,
    requirePackage,
    directives: lines.length,
  });
}

/** Rebuild a recorded rule; the digest must match its content, so access is
 * never judged against a rule different from the one admitted under. */
export function reviveBlindIsolationRule(parts: {
  readonly excludeGlobs: readonly string[];
  readonly permitPaths: readonly string[];
  readonly requirePackage: boolean;
  readonly directives: number;
  readonly sha256: string;
}): BlindIsolationRule {
  const rule = finalizeRule({
    version: 'blind-isolation/v1',
    privateGlobs: PRIVATE_GLOBS,
    excludeGlobs: parts.excludeGlobs,
    permitPaths: parts.permitPaths,
    requirePackage: parts.requirePackage,
    directives: parts.directives,
  });
  if (rule.sha256 !== parts.sha256) {
    throw new Error(`recorded blind isolation rule digest ${parts.sha256} does not match its content — refusing to judge access against a different rule`);
  }
  return rule;
}

/** Compiled glob patterns: a large tool output classifies many candidate
 * paths against the same few globs. */
const compiledGlobs = new Map<string, RegExp>();
const MAX_COMPILED_GLOBS = 1024;
function globToRegExp(glob: string): RegExp {
  const cached = compiledGlobs.get(glob);
  if (cached !== undefined) {
    // Least recently used goes first: a hit moves to the newest end.
    compiledGlobs.delete(glob);
    compiledGlobs.set(glob, cached);
    return cached;
  }
  const compiled = compileGlob(glob);
  if (compiledGlobs.size >= MAX_COMPILED_GLOBS) compiledGlobs.delete(compiledGlobs.keys().next().value as string);
  compiledGlobs.set(glob, compiled);
  return compiled;
}
function compileGlob(glob: string): RegExp {
  let out = '';
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    if (char === '*') {
      if (glob[index + 1] === '*') {
        out += '.*';
        index += 1;
        if (glob[index + 1] === '/') index += 1;
      } else out += '[^/]*';
    } else out += char.replace(/[.+?^${}()|[\]\\]/gu, '\\$&');
  }
  return new RegExp(`^${out}$`, 'u');
}

function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot).toLowerCase();
}

/** A path whose SHAPE alone puts it outside the package: empty, absolute
 * (POSIX, a Windows drive or a UNC share), a `..` segment or a NUL — in
 * either slash direction. */
function outsidePackageShape(path: string): boolean {
  const slashed = path.replace(/\\/gu, '/');
  return slashed === '' || slashed.startsWith('/') || /^[A-Za-z]:\//u.test(slashed) || /(^|\/)\.\.(\/|$)/u.test(slashed) || slashed.includes('\0');
}

/** A repository-relative spelling with every `.` segment and empty segment
 * dropped (`././a//b` is `a/b`): one spelling per path, so no prefix of dots
 * can step around a glob. */
export function normalizeRepoPath(path: string): string {
  return path.replace(/\\/gu, '/').split('/').filter((segment) => segment !== '.' && segment !== '').join('/');
}

/** A path as a refusal names it: always one JSON literal (a quote or a
 * backslash in it stays unambiguous), with every line-unsafe character
 * escaped too (the classes silas_action text refuses — control, format,
 * separator, private-use, unassigned — astral ones too), so no refusal can
 * break, reorder or hide a line. */
export function shownPath(path: string): string {
  return lineSafeLiteral(path);
}

/** A path as a violation's `where` (or a recorded read's `path`) holds it:
 * as written when line-safe and not opening with a quote; otherwise its
 * line-safe JSON literal. A leading quote therefore always marks the escaped
 * form: a real path opening with `"` is shown as its literal, never bare. */
export function shownWhere(path: string): string {
  return hasLineUnsafe(path) || path.startsWith('"') ? lineSafeLiteral(path) : path;
}

/** Why a package path is not admissible, or null when it is. */
export function classifyBlindPath(rawPath: string, rule: BlindIsolationRule): string | null {
  const path = rawPath.replace(/\\/gu, '/');
  if (outsidePackageShape(path)) {
    return `invalid package path ${shownPath(rawPath)} (must be a relative path inside the repository)`;
  }
  const normalized = normalizeRepoPath(path);
  // `.` or `./` names the repository itself, never a file in it.
  if (normalized === '') return `invalid package path ${shownPath(rawPath)} (names the repository root, not a file)`;
  if (rule.privateGlobs.some((glob) => globToRegExp(glob).test(normalized))) {
    return `${shownPath(normalized)} is private job material (planning, spec, review or triage artifacts)`;
  }
  const permitted =
    rule.permitPaths.includes(normalized) && CONFIG_EXTENSIONS.has(extensionOf(normalized));
  if (!permitted && rule.excludeGlobs.some((glob) => globToRegExp(glob).test(normalized))) {
    return `${shownPath(normalized)} is excluded by the parent isolation rule`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// History-bearing content
// ---------------------------------------------------------------------------

interface ContentFamily {
  readonly name: string;
  readonly weight: number;
  readonly test: (line: string) => boolean;
}

const CONTENT_FAMILIES: readonly ContentFamily[] = [
  {
    name: 'prior-assessment',
    weight: 2,
    test: (line) =>
      /^\s{0,3}(?:#{1,6}\s*|[-*]\s+|\d+\.\s+)?\**(?:(?:prior|previous|earlier|replacement)[ -])+(?:blind[ -])?(?:assessments?|reviews?|findings?|triage)\b/iu.test(line),
  },
  {
    name: 'disposition',
    weight: 2,
    test: (line) => /^\s{0,3}(?:[-*]\s+)?\**(?:disposition|triage)\**\s*[:=]/iu.test(line),
  },
  {
    name: 'round-findings',
    weight: 1,
    test: (line) =>
      /^\s{0,3}(?:#{1,6}\s*|[-*]\s+)?\**R\d+(?:\s*[/,&-]\s*R?\d+)*\**\s*(?:findings?|dispositions?|review)\b/iu.test(line),
  },
  {
    name: 'deferred-work',
    weight: 1,
    test: (line) => /^\s{0,3}#{1,6}\s*.*\b(?:deferred[ -]work|deferred findings|triage)\b/iu.test(line),
  },
  {
    name: 'task-spec-acceptance',
    weight: 1,
    test: (line) => /^\s{0,3}#{1,6}\s*acceptance criteria\b/iu.test(line),
  },
  {
    name: 'task-spec-status',
    weight: 1,
    test: (line) => /^status:\s*(?:ready-for-dev|in-progress|ready|done)\b/iu.test(line),
  },
  {
    name: 'task-spec-story',
    weight: 1,
    test: (line) => /^\s{0,3}#{1,6}\s*(?:user story|story|tasks?(?:\s*\/\s*subtasks)?)\b/iu.test(line),
  },
];

const EXCLUSION_THRESHOLD = 2;
/** `path:12:` grep prefixes and `  12→`/`12:` paged-read gutters. */
const LINE_PREFIX = /^(?:[^\s:][^\s]*?:\d+[:-]|\s*\d+[→|:\t])\s?/u;

export interface ContentClassification {
  readonly excluded: boolean;
  readonly score: number;
  readonly families: readonly string[];
}

/** Classify text by what it says (structure-anchored, so a source line that
 * merely names a planning file never counts). */
export function classifyHistoryContent(text: string): ContentClassification {
  const hits = new Set<string>();
  let score = 0;
  for (const raw of text.split('\n')) {
    const line = raw.replace(LINE_PREFIX, '');
    if (/^\s*(?:\/\/|\/\*)/u.test(line)) continue;
    for (const family of CONTENT_FAMILIES) {
      if (!hits.has(family.name) && family.test(line)) {
        hits.add(family.name);
        score += family.weight;
      }
    }
  }
  return { excluded: score >= EXCLUSION_THRESHOLD, score, families: [...hits] };
}

// ---------------------------------------------------------------------------
// Package
// ---------------------------------------------------------------------------

export interface BlindPackageFile {
  readonly path: string;
  readonly content: string;
  readonly sha256?: string;
  readonly blobSha?: string;
}

export interface BlindInputPackage {
  readonly baseSha: string;
  readonly targetSha: string;
  readonly diff?: { readonly text: string; readonly sha256?: string };
  readonly files?: readonly BlindPackageFile[];
}

export interface BlindPackageProvenance {
  readonly version: 'blind-package/v1';
  readonly baseSha: string;
  readonly targetSha: string;
  readonly diffSha256: string | null;
  readonly diffPaths: readonly string[];
  readonly files: readonly { readonly path: string; readonly sha256: string; readonly blobSha: string }[];
  readonly packageSha256: string;
}

export interface BlindPackageEvaluation {
  readonly ok: boolean;
  readonly violations: readonly BlindViolation[];
  readonly provenance: BlindPackageProvenance | null;
}

/** Git's own object id for a blob, so an archive can be matched to frozen
 * target blobs byte for byte. */
export function gitBlobSha(content: string): string {
  const body = Buffer.from(content, 'utf8');
  return createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex');
}

/** One hunk of a diff section: the old- and new-side lines it shows (its
 * context with its removals, its context with its additions), each from the
 * line its header names. */
export interface DiffHunk {
  readonly oldStart: number;
  readonly oldLines: readonly string[];
  readonly newStart: number;
  readonly newLines: readonly string[];
}

interface DiffSection {
  readonly path: string;
  readonly oldPath: string;
  readonly text: string;
  readonly body: string;
  readonly hunks: readonly DiffHunk[];
}

/** One C-quoted git path (`"a/sp\\303\\251c\\"ial"`): the text after the
 * quote, or null when the quoting is malformed. */
function unquoteGitPath(quoted: string): { readonly path: string; readonly rest: string } | null {
  const bytes: number[] = [];
  const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  for (let at = 1; at < quoted.length; at += 1) {
    // A whole code point, never half a surrogate pair: an unescaped astral
    // character (core.quotePath=false) keeps its bytes.
    const char = String.fromCodePoint(quoted.codePointAt(at)!);
    if (char === '"') {
      try {
        return { path: new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes)), rest: quoted.slice(at + 1) };
      } catch { return null; }
    }
    if (char !== '\\') { bytes.push(...Buffer.from(char, 'utf8')); at += char.length - 1; continue; }
    const next = quoted[at + 1];
    if (next === undefined) return null;
    if (/[0-7]/u.test(next)) {
      const octal = /^[0-7]{3}/u.exec(quoted.slice(at + 1))?.[0];
      if (octal === undefined) return null;
      bytes.push(Number.parseInt(octal, 8));
      at += 3;
      continue;
    }
    const code = escapes[next];
    if (code === undefined) return null;
    bytes.push(code);
    at += 1;
  }
  return null;
}

/** A whole path token of a diff line, C-quoted or not, or null when its
 * quoting is malformed. */
function gitPathToken(token: string): string | null {
  if (!token.startsWith('"')) return token;
  const quoted = unquoteGitPath(token);
  return quoted !== null && quoted.rest === '' ? quoted.path : null;
}

/** The two paths of a `diff --git` header, quoted (`"a/…" "b/…"`) or not;
 * `ambiguous` when an unquoted header names two different paths, which only
 * the section's own rename/copy/---/+++ lines can split; null when the header
 * cannot be read. */
type HeaderPaths = { readonly oldPath: string; readonly path: string } | { readonly ambiguous: string };
function diffHeaderPaths(line: string): HeaderPaths | null {
  const rest = line.slice('diff --git '.length);
  if (rest.startsWith('"')) {
    const first = unquoteGitPath(rest);
    if (first === null || !first.path.startsWith('a/') || !first.rest.startsWith(' ')) return null;
    const second = gitPathToken(first.rest.slice(1));
    return second !== null && second.startsWith('b/') ? { oldPath: first.path.slice(2), path: second.slice(2) } : null;
  }
  // `a/P b/P` names one path twice: split at the middle, so a path that
  // itself holds " b/" (`a/p b/q.ts b/p b/q.ts`) is read whole.
  if (rest.startsWith('a/') && (rest.length - 5) % 2 === 0) {
    const half = (rest.length - 5) / 2;
    const oldPath = rest.slice(2, 2 + half);
    if (half > 0 && rest.slice(2 + half, 5 + half) === ' b/' && rest.slice(5 + half) === oldPath) return { oldPath, path: oldPath };
  }
  const quotedNew = /^a\/(.+) ("b\/.*")$/u.exec(rest);
  if (quotedNew !== null) {
    const path = gitPathToken(quotedNew[2]!);
    return path === null ? null : { oldPath: quotedNew[1]!, path: path.slice(2) };
  }
  return /^a\/.+ b\/.+$/u.test(rest) ? { ambiguous: rest } : null;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;
/** The extended header lines git writes between `diff --git` and the first
 * hunk, other than the path-naming ones. */
const EXTENDED_HEADER = /^(?:(?:old|new) mode [0-7]{6}|(?:deleted|new) file mode [0-7]{6}|(?:dis)?similarity index \d{1,3}%|index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]{6})?|Binary files .+ and .+ differ)$/u;

/** The diff's sections, and what about the text could not be read: an empty
 * text, prose before the first header, a header that is no readable
 * `diff --git` line, or any line inside a section that is not git's own
 * section grammar (extended headers, then hunks holding exactly the lines
 * their headers count) — prose, a combined `diff --cc` line, a hunk cut
 * short, or a rename/copy/---/+++ line naming another path than the header.
 * A diff the gate cannot read admits nothing. */
function splitDiff(text: string): { readonly sections: readonly DiffSection[]; readonly unreadable: readonly string[] } {
  interface Group {
    readonly header: HeaderPaths;
    readonly at: number;
    readonly lines: string[];
    readonly body: string[];
    readonly hunks: { oldStart: number; oldLines: string[]; newStart: number; newLines: string[] }[];
    readonly named: { old: string[]; new: string[] };
    oldLeft: number;
    newLeft: number;
    broken: boolean;
  }
  const sections: DiffSection[] = [];
  const unreadable: string[] = [];
  let current: Group | { readonly broken: true } | null = null;
  const fail = (group: Group, index: number, problem: string): void => {
    if (!group.broken) unreadable.push(`line ${String(index + 1)} ${problem}`);
    group.broken = true;
  };
  const close = (group: Group, index: number): void => {
    if (group.broken) return;
    if (group.oldLeft > 0 || group.newLeft > 0) return fail(group, index, 'ends a hunk before the lines its header counts');
    let oldPath: string;
    let path: string;
    if ('ambiguous' in group.header) {
      // Only the section's own path lines can split `a/X b/Y`; they must
      // spell the header back exactly.
      const named = { old: group.named.old[0], new: group.named.new[0] };
      if (named.old === undefined || named.new === undefined || group.header.ambiguous !== `a/${named.old} b/${named.new}`) {
        return fail(group, group.at, 'is a diff header the gate cannot read');
      }
      oldPath = named.old;
      path = named.new;
    } else {
      oldPath = group.header.oldPath;
      path = group.header.path;
    }
    if (group.named.old.some((name) => name !== oldPath) || group.named.new.some((name) => name !== path)) {
      return fail(group, group.at, `names ${shownPath(oldPath)} → ${shownPath(path)}, but its rename, copy or ---/+++ lines name another path`);
    }
    sections.push({ path, oldPath, text: group.lines.join('\n'), body: group.body.join('\n'), hunks: group.hunks });
  };
  // A text ending in a newline holds no empty last line.
  const lines = text.split('\n');
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  for (const [index, line] of lines.entries()) {
    if (line.startsWith('diff --git ')) {
      if (current !== null && !current.broken) close(current as Group, index);
      const header = diffHeaderPaths(line);
      if (header === null) {
        // The lines after an unreadable header are its own (already
        // refused), never the previous section's, and never reported again.
        unreadable.push(`line ${String(index + 1)} is a diff header the gate cannot read`);
        current = { broken: true };
        continue;
      }
      current = { header, at: index, lines: [line], body: [], hunks: [], named: { old: [], new: [] }, oldLeft: 0, newLeft: 0, broken: false };
      continue;
    }
    if (current === null) {
      if (line.trim() !== '') unreadable.push(`line ${String(index + 1)} comes before any diff header`);
      continue;
    }
    if (current.broken) continue;
    const group = current as Group;
    group.lines.push(line);
    const hunk = group.hunks.at(-1);
    if (hunk !== undefined && (group.oldLeft > 0 || group.newLeft > 0)) {
      // Inside a hunk: exactly the lines its header counts (an empty line
      // is a context line whose leading space was stripped).
      const kind = line === '' ? ' ' : line[0];
      const content = line.slice(1);
      if (kind === '\\') continue;
      if ((kind === ' ' && group.oldLeft > 0 && group.newLeft > 0) || (kind === '-' && group.oldLeft > 0) || (kind === '+' && group.newLeft > 0)) {
        if (kind !== '+') { hunk.oldLines.push(content); group.oldLeft -= 1; }
        if (kind !== '-') { hunk.newLines.push(content); group.newLeft -= 1; }
        group.body.push(content);
        continue;
      }
      fail(group, index, 'is not a line of the hunk its header counts');
      continue;
    }
    const counted = HUNK_HEADER.exec(line);
    if (counted !== null) {
      const oldCount = counted[2] === undefined ? 1 : Number(counted[2]);
      const newCount = counted[4] === undefined ? 1 : Number(counted[4]);
      group.hunks.push({ oldStart: Number(counted[1]), oldLines: [], newStart: Number(counted[3]), newLines: [] });
      group.oldLeft = oldCount;
      group.newLeft = newCount;
      continue;
    }
    // A finished hunk may carry git's no-newline marker; blank separators
    // carry nothing.
    if (line === '' || (hunk !== undefined && line.startsWith('\\'))) continue;
    if (hunk === undefined) {
      if (EXTENDED_HEADER.test(line)) continue;
      const pathLine = /^(rename|copy) (from|to) (.+)$/u.exec(line);
      if (pathLine !== null) {
        const name = gitPathToken(pathLine[3]!);
        if (name === null) { fail(group, index, 'names a path the gate cannot read'); continue; }
        (pathLine[2] === 'from' ? group.named.old : group.named.new).push(name);
        continue;
      }
      const sideLine = /^(---|\+\+\+) (.+?)\t?$/u.exec(line);
      if (sideLine !== null) {
        const name = gitPathToken(sideLine[2]!);
        const prefix = sideLine[1] === '---' ? 'a/' : 'b/';
        if (name === '/dev/null') continue;
        if (name === null || !name.startsWith(prefix)) { fail(group, index, 'names a path the gate cannot read'); continue; }
        (sideLine[1] === '---' ? group.named.old : group.named.new).push(name.slice(2));
        continue;
      }
    }
    fail(group, index, 'is not part of any diff section the gate can read');
  }
  if (current !== null && !current.broken) close(current as Group, lines.length);
  if (sections.length === 0 && unreadable.length === 0) unreadable.push(text.trim() === '' ? 'the diff text is empty' : 'the diff carries no diff header');
  return { sections, unreadable };
}

function sectionViolations(section: DiffSection, rule: BlindIsolationRule): readonly BlindViolation[] {
  const out: BlindViolation[] = [];
  for (const path of new Set([section.path, section.oldPath])) {
    const reason = classifyBlindPath(path, rule);
    if (reason !== null) out.push({ code: 'excluded-path', where: shownWhere(path), detail: reason });
  }
  // A document renamed to a source extension still carries its history text.
  if (out.length === 0 && [section.path, section.oldPath].some((path) => DOC_EXTENSIONS.has(extensionOf(path))) &&
      classifyHistoryContent(section.body).excluded) {
    out.push({
      code: 'history-content',
      where: shownWhere(section.path),
      detail: `${shownPath(section.path)} carries task-spec, prior-assessment, deferred-work or triage text in its diff body`,
    });
  }
  return out;
}

/** A package diff's sections as git objects name them: each section's old
 * and new repository paths, normalized, and its hunks. Only for a diff the
 * gate could read — an unreadable one is a caller error, said loud. */
export function blindDiffSections(text: string): readonly { readonly oldPath: string; readonly path: string; readonly hunks: readonly DiffHunk[] }[] {
  const parsed = splitDiff(text);
  if (parsed.unreadable.length > 0) {
    throw new Error(`blind package diff cannot be bound: ${parsed.unreadable.join('; ')} — evaluate the package before binding it`);
  }
  return parsed.sections.map((section) => ({ oldPath: normalizeRepoPath(section.oldPath), path: normalizeRepoPath(section.path), hunks: section.hunks }));
}

/** Every repository path a package diff names, old and new, normalized. */
export function blindDiffPaths(text: string): readonly string[] {
  return [...new Set(blindDiffSections(text).flatMap((section) => [section.oldPath, section.path]))];
}

export function evaluateBlindPackage(pkg: BlindInputPackage, rule: BlindIsolationRule): BlindPackageEvaluation {
  const violations: BlindViolation[] = [];
  const files = pkg.files ?? [];
  if (pkg.diff === undefined && files.length === 0) {
    return {
      ok: false,
      violations: [{ code: 'empty-package', where: 'input_package', detail: 'the package carries neither a diff nor any file' }],
      provenance: null,
    };
  }
  const fileRecords: { path: string; sha256: string; blobSha: string }[] = [];
  for (const file of files) {
    // A file's path heads its fenced bytes in the reviewer's briefing: a
    // line-unsafe character there could put text outside the data fence or
    // disguise the heading.
    if (hasLineUnsafe(file.path)) {
      const shown = lineSafeLiteral(file.path);
      violations.push({ code: 'excluded-path', where: shown, detail: `invalid package path ${shown} (holds a control, format, separator, private-use or unassigned character)` });
      continue;
    }
    const reason = classifyBlindPath(file.path, rule);
    if (reason !== null) {
      violations.push({ code: 'excluded-path', where: shownWhere(file.path), detail: reason });
      continue;
    }
    const computed = sha256(file.content);
    const blob = gitBlobSha(file.content);
    if (file.sha256 !== undefined && file.sha256 !== computed) {
      violations.push({ code: 'digest-mismatch', where: shownWhere(file.path), detail: `declared sha256 does not match the bytes supplied for ${shownPath(file.path)}` });
    }
    if (file.blobSha !== undefined && file.blobSha !== blob) {
      violations.push({ code: 'digest-mismatch', where: shownWhere(file.path), detail: `declared git blob id does not match the bytes supplied for ${shownPath(file.path)}` });
    }
    if (DOC_EXTENSIONS.has(extensionOf(file.path)) && classifyHistoryContent(file.content).excluded) {
      violations.push({
        code: 'history-content',
        where: shownWhere(file.path),
        detail: `${shownPath(file.path)} carries task-spec, prior-assessment, deferred-work or triage text`,
      });
    }
    fileRecords.push({ path: normalizeRepoPath(file.path), sha256: computed, blobSha: blob });
  }
  let diffSha: string | null = null;
  const diffPaths: string[] = [];
  if (pkg.diff !== undefined) {
    diffSha = sha256(pkg.diff.text);
    if (pkg.diff.sha256 !== undefined && pkg.diff.sha256 !== diffSha) {
      violations.push({ code: 'digest-mismatch', where: 'diff', detail: 'declared diff sha256 does not match the diff bytes supplied' });
    }
    const parsed = splitDiff(pkg.diff.text);
    for (const problem of parsed.unreadable) violations.push({ code: 'unparsed-diff', where: 'diff', detail: problem });
    for (const section of parsed.sections) {
      diffPaths.push(normalizeRepoPath(section.path));
      violations.push(...sectionViolations(section, rule));
    }
  }
  if (violations.length > 0) return { ok: false, violations, provenance: null };
  const sorted = [...fileRecords].sort((left, right) => left.path.localeCompare(right.path));
  const identity = {
    version: 'blind-package/v1' as const,
    baseSha: pkg.baseSha,
    targetSha: pkg.targetSha,
    diffSha256: diffSha,
    diffPaths,
    files: sorted,
  };
  return { ok: true, violations: [], provenance: { ...identity, packageSha256: sha256(JSON.stringify(identity)) } };
}

/** The briefing is part of the child's input: history-bearing prose pasted
 * into it is refused like any package file. Naming a path is not exposure. */
export function evaluateBlindBriefing(briefing: string, _rule: BlindIsolationRule): readonly BlindViolation[] {
  return classifyHistoryContent(briefing).excluded
    ? [{ code: 'history-content', where: 'briefing', detail: 'the briefing embeds task-spec, prior-assessment, deferred-work or triage text' }]
    : [];
}

function refusalField(field: string, message: string): BlindInputRefusal {
  return new BlindInputRefusal({
    code: 'invalid_input_package',
    status: 400,
    message: `input_package${field === '' ? '' : `.${field}`}: ${message}`,
    violations: [],
    correction: 'Send input_package as {base_sha, target_sha, diff?: {text, sha256?}, files?: [{path, content, sha256?, blob_sha?}]}.',
  });
}

/** Parse the HTTP shape; every present-but-malformed field fails loud. */
export function parseBlindInputPackage(raw: unknown): BlindInputPackage {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw refusalField('', 'must be an object');
  const body = raw as Record<string, unknown>;
  const allowed = new Set(['base_sha', 'target_sha', 'diff', 'files']);
  for (const key of Object.keys(body)) if (!allowed.has(key)) throw refusalField('', `unknown field "${key}"`);
  const str = (value: unknown, name: string): string => {
    if (typeof value !== 'string' || value.trim() === '') throw refusalField(name, 'must be a non-empty string');
    return value.trim();
  };
  const baseSha = str(body['base_sha'], 'base_sha');
  const targetSha = str(body['target_sha'], 'target_sha');
  let diff: { text: string; sha256?: string } | undefined;
  if (body['diff'] !== undefined) {
    const d = body['diff'];
    if (typeof d !== 'object' || d === null || Array.isArray(d)) throw refusalField('diff', 'must be an object');
    const dd = d as Record<string, unknown>;
    for (const key of Object.keys(dd)) if (key !== 'text' && key !== 'sha256') throw refusalField('diff', `unknown field "${key}"`);
    if (typeof dd['text'] !== 'string') throw refusalField('diff.text', 'must be a string');
    diff = { text: dd['text'], ...(dd['sha256'] !== undefined ? { sha256: str(dd['sha256'], 'diff.sha256') } : {}) };
  }
  let files: BlindPackageFile[] | undefined;
  if (body['files'] !== undefined) {
    if (!Array.isArray(body['files'])) throw refusalField('files', 'must be an array');
    files = (body['files'] as unknown[]).map((entry, index) => {
      const name = `files[${index}]`;
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw refusalField(name, 'must be an object');
      const e = entry as Record<string, unknown>;
      for (const key of Object.keys(e)) {
        if (!['path', 'content', 'sha256', 'blob_sha'].includes(key)) throw refusalField(name, `unknown field "${key}"`);
      }
      if (typeof e['path'] !== 'string') throw refusalField(`${name}.path`, 'must be a string');
      if (typeof e['content'] !== 'string') throw refusalField(`${name}.content`, 'must be a string (the exact file bytes as UTF-8 text)');
      return {
        path: e['path'],
        content: e['content'],
        ...(e['sha256'] !== undefined ? { sha256: str(e['sha256'], `${name}.sha256`) } : {}),
        ...(e['blob_sha'] !== undefined ? { blobSha: str(e['blob_sha'], `${name}.blob_sha`) } : {}),
      };
    });
  }
  return { baseSha, targetSha, ...(diff !== undefined ? { diff } : {}), ...(files !== undefined ? { files } : {}) };
}

// ---------------------------------------------------------------------------
// Observed access
// ---------------------------------------------------------------------------

export interface ObservedToolResult {
  readonly index: number;
  readonly toolName: string | null;
  readonly text: string;
  /** The file a file-read tool call (Claude `Read`, pi `read`) asked for,
   * paired with this, its result; absent for every other result. */
  readonly readPath?: string;
  /** The result reported an error (nothing was read). */
  readonly isError?: boolean;
}

export interface ProhibitedAccess {
  readonly index: number;
  readonly toolName: string | null;
  readonly code: 'excluded-path-read' | 'history-content-read';
  readonly path: string | null;
  readonly detail: string;
  /** Digest only: the private text never rides the ledger. */
  readonly excerptSha256: string;
}

/** A grep result line: `path:LINE:` (or `path:LINE-` context). The path may
 * contain spaces (#357) — it ends at the numeric line delimiter — and may
 * open with a Windows drive (`C:\`), but never starts with whitespace (an
 * indented stack frame is not a grep result). */
const GREP_LINE = /^((?:\.\/|[A-Za-z]:[\\/])?[^\s:][^:\n]*):\d+[:-]/u;

/** No path is longer than PATH_MAX: a spaced grep line's candidates are the
 * word and component starts within its last this-many characters. The path
 * is a suffix of the capture, so every start of a real one — however deep,
 * however much padding precedes it — is judged, and the work per line stays
 * bounded. */
const MAX_PATH_CHARS = 4096;
/** A spaced candidate whose SHAPE may still classify it (candidates arrive
 * with `/` separators — grepPathCandidates normalises them): its last path
 * component is non-empty with no whitespace, and it is a parent path
 * (`../x`), an absolute one naming at least a directory and a file (POSIX or
 * a Windows drive), or a UNC share naming an unspaced host, a share and a
 * file — a real spaced path (`/srv/a b/notes.md`, `C:/Data/a b/Makefile`),
 * never prose or a clock time whose words follow the last slash
 * (`/var/log/app.log started at 10`), a lone `/word` (`ratio 3 /4:12:`), a
 * spaced `//a b/…` or a bare `//host` URL. */
function fileLikeOutside(candidate: string): boolean {
  // Index arithmetic, not a split: a dense line yields thousands of
  // candidates, and none allocates per component.
  const lastSlash = candidate.lastIndexOf('/');
  const last = candidate.slice(lastSlash + 1);
  if (last === '' || /\s/u.test(last)) return false;
  if (candidate.startsWith('../')) return true;
  if (candidate.startsWith('//')) {
    // A UNC share (`//host/share/…/file`) names a host — never spaced, so
    // `//a b/…` prose is not one — a share and a file.
    const hostEnd = candidate.indexOf('/', 2);
    const shareEnd = hostEnd < 0 ? -1 : candidate.indexOf('/', hostEnd + 1);
    return hostEnd > 2 && shareEnd > hostEnd + 1 && !/\s/u.test(candidate.slice(2, hostEnd));
  }
  // A POSIX or drive-letter absolute path names a directory and a file (a
  // file directly under a root, `/x` or `C:/x`, is too like prose to count).
  if (candidate.startsWith('/')) return candidate.indexOf('/', 1) > 1;
  if (/^[A-Za-z]:\//u.test(candidate)) return candidate.indexOf('/', 3) > 3;
  return false;
}

/** The paths a tool-result line may name as a grep hit, each with whether
 * its SHAPE alone (absolute, `..`) may classify it. A space-free capture is
 * the path itself. A spaced capture (#357) is ambiguous — prose or a clock
 * time reaches a `:digits:` too — so it, and every suffix of it that starts a
 * word or a path component (prose in front of a spaced excluded path names
 * that path, and so does a spaced absolute prefix in front of a repository
 * path), is judged by the isolation globs; by shape only when it is file-like
 * (see fileLikeOutside). */
export function grepPathCandidates(line: string): readonly { readonly path: string; readonly byShape: boolean }[] {
  const captured = GREP_LINE.exec(line)?.[1];
  if (captured === undefined) return [];
  // One separator: a Windows-style hit is judged as the same path.
  const path = captured.trimEnd().replace(/\\/gu, '/');
  if (!/\s/u.test(path)) return [{ path, byShape: true }];
  const from = Math.max(0, path.length - MAX_PATH_CHARS);
  const starts = from === 0 ? [0] : [];
  // A start is a word after whitespace, or a component after a slash — never
  // the second slash of `//`, which no path component begins with.
  const start = /(?<=\s)\S|(?<=\/)[^\s/]/gu;
  start.lastIndex = from;
  for (let match = start.exec(path); match !== null; match = start.exec(path)) starts.push(match.index);
  return starts.map((at) => {
    const candidate = path.slice(at);
    return { path: candidate, byShape: fileLikeOutside(candidate) };
  });
}
/** Why a grep-hit candidate is excluded, or null. */
function excludedGrepPath(candidate: { readonly path: string; readonly byShape: boolean }, rule: BlindIsolationRule): string | null {
  if (outsidePackageShape(candidate.path) && !candidate.byShape) return null;
  return classifyBlindPath(candidate.path, rule);
}

/** The numbers `git grep -n` prints between a name and the rest of a line:
 * `:7:` after a match, `-7-` after a context line. The closing character is
 * only looked at, so `a-10-29-b.md-7-x` offers `-10-`, `-29-` and `-7-`. */
const GREP_NUMBER_DELIMITER = /[:-]\d+(?=[:-])/gu;
/** A line is only searched this far: its first this-many delimiters. */
const MAX_GREP_DELIMITERS = 64;
/** A name with no whitespace that ends in a dotted extension. */
const UNSPACED_FILE_NAME = /^\S*\.[A-Za-z][A-Za-z0-9]{0,15}$/u;
/** What a name goes on with after a dotted part of its own, up to its real
 * extension: dash-separated numbers (`report.final` + `-2026-10-29.md`). */
const DATED_NAME_TAIL = /^(?:-\d+)+\.[A-Za-z][A-Za-z0-9]{0,15}$/u;

/** A name a grep result may offer, with whether its SHAPE alone may classify
 * it (see gitGrepCandidate). */
interface GrepCandidate {
  readonly path: string;
  readonly byShape: boolean;
}

/** An excluded path a grep result named, with why it is excluded. */
interface GrepHit {
  readonly path: string;
  readonly detail: string;
}

/** The guesses at a repository path a result offers, head by head, and
 * whether its path is settled (`closed`: a match line's number, or a name that
 * ends in an extension, ended it) or the heads are all there is. `regionEnd`
 * is where the heads stop: the index of the delimiter the last head stands
 * before, so the line's own grammar says the path ended there. */
interface GrepNames {
  readonly heads: readonly (readonly GrepCandidate[])[];
  readonly closed: boolean;
  readonly regionEnd: number;
}

/** A text reaches a repository file name when its last component ends in a
 * dotted extension (`…/deferred-work.md`, `<rev>:…/a.md`). A head that only
 * reaches a date-like part of a name (`…/2026`, `…/2026-10`) has not: the
 * rest of the name may still follow. */
function endsAtFileName(text: string): boolean {
  return /\.[A-Za-z][A-Za-z0-9]{0,15}$/u.test(text.trimEnd());
}

type GrepShape = 'none' | 'parent';

/** One guess at a repository path. Only a parent-relative guess (`../x`) may
 * be judged by its shape, the way `path:N:` judges one: a ref can hold no
 * `..`, so whatever follows `<rev>:` that does is a path outside the checkout
 * (`git grep -n x HEAD -- ..` run from a subdirectory prints it). An absolute
 * or drive-letter guess is not, nor is a bare `.` or `..`: git prints no such
 * name after a revision, and a stack frame or URL (`file:///srv/a.js:12:3`)
 * reads as one. A spaced guess needs a file-like end (see fileLikeOutside),
 * so prose never counts. */
function gitGrepCandidate(path: string, shape: GrepShape): GrepCandidate {
  const slashed = path.replace(/\\/gu, '/');
  const absolute = slashed.startsWith('/') || /^[A-Za-z]:\//u.test(slashed);
  const outside = shape === 'parent' && !absolute && /(^|\/)\.\.(\/|$)/u.test(slashed) && /[^./]/u.test(slashed);
  return { path, byShape: outside && (!/\s/u.test(slashed) || fileLikeOutside(slashed)) };
}

/** What a head — the line up to a delimiter — may name. A head without a `:`
 * is a repository path itself (a worktree line). One with a `:` names
 * `<rev>:<…>`, never a repository path itself, so it offers what follows the
 * revision, the remaining `:` read as `/` (`<dir>:<file>`; that slash form
 * first, it is the repository spelling) and as written. The tree root,
 * `<rev>:`, prints `<rev>::<path>`: its path follows a second colon, which is
 * no part of it. */
function gitGrepHeadPaths(head: string): readonly GrepCandidate[] {
  const name = head.trimEnd();
  const colon = name.indexOf(':');
  if (colon < 0) return name === '' ? [] : [gitGrepCandidate(name, 'parent')];
  const revision = name.slice(0, colon);
  // Up to six digits is the line number of an earlier grep, not a commit id.
  if (/^\d{1,6}$/u.test(revision)) return [];
  const tree = name.slice(colon + 1);
  // git never prints `<rev>: <path>`: a space right after the colon is prose,
  // so it names no revision form and records nothing.
  if (/^\s/u.test(tree)) return [];
  const stripped = tree.startsWith(':') ? tree.slice(1) : tree;
  // A ref holds no whitespace: prose before the colon names no revision, so
  // what follows it is judged by the globs alone, never by its shape.
  const shape: GrepShape = /\s/u.test(revision) || /^(?:[/\\]|[A-Za-z]:[/\\])/u.test(stripped) ? 'none' : 'parent';
  const joined = stripped.replace(/:/gu, '/');
  const out: GrepCandidate[] = [];
  if (joined !== '') out.push(gitGrepCandidate(joined, shape));
  if (stripped !== joined) out.push(gitGrepCandidate(stripped, shape));
  return out;
}

/**
 * What a `git grep -n` line may name beyond the `path:LINE:` form (#520).
 * Against a revision it prints `<rev>:<path>:7:text` (`<rev>:<path>-7-text`
 * for context) and against `<rev>:<dir>` it prints `<rev>:<dir>:<file>:7:text`;
 * in the worktree a context line is `<path>-7-text`. So everything before a
 * delimiter may be a path, and what the first colon ends may be a revision,
 * whatever it is spelled — it is never validated as a ref, but the numbers
 * and dots inside it (`pr-528`, `v2.beta-5-gabc1234`, `release-2026-10-29`)
 * are no delimiters of the path: the search starts behind it. A prefix that
 * holds a delimiter of its own is also read as a worktree line, because the
 * text of a context line may open with `word:` (`…-7-Status: done`).
 *
 * The matched line's TEXT carries delimiters of its own (`...:7:Updated on
 * 2026-10-29`, `...-7-DATE=2026-10-29`, a quoted `notes.md:12:`), and
 * `ProhibitedAccess.excerptSha256` is digest only: the private text never
 * rides the ledger, and a recorded `path` is a repository path. So only the
 * heads of the PATH REGION are guesses at a path — the line up to the first
 * delimiter that ends the path:
 *
 * - a match line's line number, `:7:` (opened and closed by a colon) — unless
 *   whitespace follows an earlier delimiter and the head has not reached a file
 *   name, when it is more likely text (`NOTES-7-meeting at 12:30:45`);
 * - a head that has reached a file name (see endsAtFileName), unless the name
 *   goes on with dash-separated numbers to a later extension
 *   (`report.final-2026-10-29.md` holds a dotted part of its own, see
 *   DATED_NAME_TAIL): `.../2026-10-29-notes.md-7-` ends at `.md`, not at the
 *   `-10-` or `-29-` before it, and what follows is text.
 *
 * Every head up to there is a guess (a date-like part of a name is a prefix
 * of the whole name). A path that no delimiter settled (no extension) offers
 * the heads that hold no whitespace — a spaced one may be prose — and a line
 * whose last number sits inside a name (its tail is an unspaced name with an
 * extension, `dir/gc-520-notes.md`) is a listing, not a grep line. A line
 * opening with whitespace is no grep line either (an indented frame). Only the
 * first MAX_GREP_DELIMITERS delimiters of a line count, and a head longer than
 * MAX_PATH_CHARS is never a path. Judge these by the isolation globs (and the
 * shape rule of gitGrepCandidate): they are guesses at a path.
 */
function gitGrepLineNames(line: string): readonly GrepNames[] {
  if (line === '' || /^\s/u.test(line)) return [];
  const colon = line.indexOf(':');
  const revisionEnd = colon > 0 && colon <= MAX_PATH_CHARS && !/\s/u.test(line.slice(0, colon)) && !/\d/u.test(line[colon + 1] ?? '') ? colon + 1 : 0;
  const behind = gitGrepNamesBehind(line, revisionEnd);
  // The text of a worktree context line may open with `word:` (`…-7-Status: done`, a URL):
  // that colon is no revision's. A prefix that holds a delimiter of its own is read both ways.
  const worktree = revisionEnd > 0 && new RegExp(GREP_NUMBER_DELIMITER).test(line.slice(0, revisionEnd - 1)) ? gitGrepNamesBehind(line, 0) : null;
  return [behind, worktree].filter((names): names is GrepNames => names !== null);
}

function gitGrepNamesBehind(line: string, revisionEnd: number): GrepNames | null {
  const delimiter = new RegExp(GREP_NUMBER_DELIMITER);
  delimiter.lastIndex = revisionEnd;
  const found: { readonly index: number; readonly length: number }[] = [];
  for (let match = delimiter.exec(line); match !== null && found.length < MAX_GREP_DELIMITERS && match.index <= MAX_PATH_CHARS; match = delimiter.exec(line)) {
    found.push({ index: match.index, length: match[0].length });
  }
  if (found.length === 0) return null;
  const lineNumber = found.map((d) => line[d.index] === ':' && line[d.index + d.length] === ':');
  const fileName = found.map((d) => endsAtFileName(line.slice(Math.max(0, d.index - 32), d.index)));
  let stop = -1;
  for (let k = 0; k < found.length; k += 1) {
    if (lineNumber[k]) {
      // After a first delimiter and whitespace, `:7:` is more likely text (`… at 12:30:45`) than the line number.
      if (k === 0 || fileName[k] || !/\s/u.test(line.slice(found[0]!.index, found[k]!.index))) { stop = k; break; }
      continue;
    }
    if (!fileName[k]) continue;
    const next = found.findIndex((_, j) => j > k && fileName[j]);
    if (next < 0 || !DATED_NAME_TAIL.test(line.slice(found[k]!.index, found[next]!.index))) { stop = k; break; }
  }
  const last = stop >= 0 ? stop : found.length - 1;
  if (!(stop >= 0 && lineNumber[stop])) {
    const end = found[last]!.index + found[last]!.length + 1;
    const tail = line.slice(end, end + MAX_PATH_CHARS + 1).trimEnd();
    if (tail.length <= MAX_PATH_CHARS && UNSPACED_FILE_NAME.test(tail)) return null;
  }
  const space = line.slice(0, MAX_PATH_CHARS + 1).search(/\s/u);
  const heads: (readonly GrepCandidate[])[] = [];
  for (let k = 0; k <= last; k += 1) {
    if (stop < 0 && space >= 0 && space < found[k]!.index) continue;
    heads.push(gitGrepHeadPaths(line.slice(0, found[k]!.index)));
  }
  return { heads, closed: stop >= 0, regionEnd: found[last]!.index };
}

/** The excluded path some names offer: when the path is settled the longest
 * (a date-like part of a name is a prefix of the whole), otherwise the
 * shortest, so a guess that has run on into the text is never preferred over
 * the one before it; of equal length the first, and within a head the
 * repository spelling. Of several readings of one line, the longest. */
function excludedNames(readings: readonly GrepNames[], rule: BlindIsolationRule): GrepHit | undefined {
  let found: GrepHit | undefined;
  for (const names of readings) {
    let best: GrepHit | undefined;
    for (const head of names.heads) {
      for (const candidate of head) {
        if (best !== undefined && (names.closed ? candidate.path.length <= best.path.length : candidate.path.length >= best.path.length)) continue;
        // The repository itself (`.`, `./`) is no file of it, so no read of one.
        if (normalizeRepoPath(candidate.path) === '') continue;
        const detail = excludedGrepPath(candidate, rule);
        if (detail !== null) best = { path: candidate.path, detail };
      }
    }
    if (best !== undefined && (found === undefined || best.path.length > found.path.length)) found = best;
  }
  return found;
}

/** The excluded path a result's `git grep` revision and context-line forms
 * name (see gitGrepLineNames), over the lines' readings: per reading the path
 * its names offer (excludedNames), over the result the longest, and of equal
 * length the first, so one tool result always records one path. Undefined when
 * none is excluded. */
function gitGrepHit(
  readings: readonly { readonly line: string; readonly names: readonly GrepNames[] }[],
  rule: BlindIsolationRule,
): GrepHit | undefined {
  let best: GrepHit | undefined;
  for (const { names } of readings) {
    for (const reading of names) {
      const hit = excludedNames([reading], rule);
      if (hit !== undefined && (best === undefined || hit.path.length > best.path.length)) best = hit;
    }
  }
  return best;
}

/** `git grep --heading` prints a result's name on a line of its own, above the
 * numbered lines that belong to it. Such a line is a HEADING — and a numbered
 * line under it makes the name a read of that path — exactly when it stands
 * above a numbered line (`N:text`, `N-text`) and the isolation globs exclude the
 * path one of its heads names (`gitGrepHeadPaths`): a worktree name, a spaced
 * name or a `<rev>:<path>` head. The globs decide, never the shape of the name,
 * so an extensionless or spaced heading the rule excludes counts like any other,
 * and a name whose first component begins with digits (`1-1-notes/NOTES`) is no
 * less a name: it is a heading whenever the globs exclude it. A heading is a
 * NAME git prints whole, so the whole line is the name unless what precedes its
 * first colon can be a revision (a ref holds no whitespace): text before a colon
 * (`… 'note: <path>',`) names no revision, and the line is judged as one name,
 * never by what follows the colon. Null when the line is no heading. */
function gitGrepHeadingFor(line: string, next: string | undefined, rule: BlindIsolationRule): string | null {
  if (line === '' || line === '--' || /^\s/u.test(line)) return null;
  // A heading introduces numbered lines; a name with no lines under it (a listing, `git grep -l`) names nothing.
  if (!/^\d+[:-]/u.test(next ?? '')) return null;
  if (line.length > MAX_PATH_CHARS) return null;
  // A line that already names a path and a line number is a match line, not a heading.
  if (GREP_LINE.test(line)) return null;
  // The repository itself and a directory name are no file of it (a Windows-style name ends at `\` as at `/`).
  if (line === '.' || line === '..' || line.endsWith('/') || line.endsWith('\\')) return null;
  const colon = line.indexOf(':');
  const heads = colon > 0 && /\s/u.test(line.slice(0, colon))
    ? [gitGrepCandidate(line, 'parent')]
    : gitGrepHeadPaths(line);
  const excluded = heads.some(
    (candidate) => normalizeRepoPath(candidate.path) !== '' && excludedGrepPath(candidate, rule) !== null,
  );
  return excluded ? line : null;
}

/**
 * What the reviewer actually SAW: tool results whose grep lines land in an
 * excluded path or whose body is history-bearing text. This is observed
 * access, not inferred intent from a file name or a search command.
 *
 * The `git grep --heading` form is observed: a line that stands above a
 * numbered line is a heading when the isolation globs exclude the path it names
 * (see gitGrepHeadingFor), and the first numbered line under it then adds the
 * equivalent `path:1:text` line, so the recorded path is the heading's
 * repository path. The globs decide, never the shape of the name: a name whose
 * first component begins with digits is still a heading when the globs exclude
 * it, and only a line that is itself a `path:N:text` or `path:N-text` line is
 * none (a bare `N:text` line is none for any real line number:
 * gitGrepHeadPaths rejects a 1-6 digit revision). Attribution ends at a blank
 * line, at `--`, at any non-numbered line or at the next heading; a numbered
 * line never replaces the heading in force, because it is either a line of that
 * result or a digit-leading context line of it, and the heading above is the
 * fail-closed reading either way. One reading is taken per heading — a minimal
 * line synthesised from the heading alone, never from the numbered line's own
 * text, which only proves that content followed it — so a result with many
 * numbered lines stays one result. So the change can only ADD a recorded read.
 */
export function scanObservedAccess(
  results: readonly ObservedToolResult[],
  rule: BlindIsolationRule,
  /** The reviewer's checkout: a read tool names absolute paths inside it. */
  laneRoots: readonly string[] = [],
): readonly ProhibitedAccess[] {
  const out: ProhibitedAccess[] = [];
  for (const result of results) {
    // A file-read call that RETURNED content read that file — observed, not
    // intent: an excluded path read directly, whatever its bytes look like.
    // An empty or binary result (an image, a PDF) still returned the file.
    // Only file-content calls carry a readPath; a search is judged below by
    // what its output lines name, as before.
    const read = result.readPath === undefined || result.isError === true
      ? null : readPathViolation(result.readPath, rule, laneRoots);
    if (read !== null) {
      out.push({
        index: result.index,
        toolName: result.toolName,
        code: 'excluded-path-read',
        path: read.path,
        detail: read.detail,
        excerptSha256: sha256(result.text),
      });
      continue;
    }
    const lines = result.text.split('\n').map((raw) => (raw.endsWith('\r') ? raw.slice(0, -1) : raw));
    // CRLF output: the separators are git's own, the carriage return is not part of them.
    // An excluded heading's first numbered line also reads as the equivalent
    // `path:1:text` line, so the heading's path is recorded as the non-heading
    // form records it.
    const readings: { readonly line: string; readonly names: readonly GrepNames[] }[] = [];
    let heading: string | null = null;
    // One attributed reading per heading: it is synthesised from the heading alone,
    // so it stays bounded by the headings of a result, not by its numbered lines.
    let attributed = false;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const numbered = /^\d+[:-]/u.test(line);
      if (line === '' || line === '--') {
        heading = null;
        attributed = false;
      } else {
        // An excluded name wins over the numbered branch, but only where no heading
        // is in force: a numbered-looking line under a heading is a line of that
        // result (a `path-N-text` context line included), so it never steals the
        // heading. A repository name may begin with digits, and only a real
        // `path:N:text` line is no heading (a bare numbered line names no real line
        // number, see gitGrepHeadingFor).
        const found: string | null = heading !== null && numbered ? null : gitGrepHeadingFor(line, lines[i + 1], rule);
        if (found !== null) {
          heading = found;
          attributed = false;
        } else if (!numbered) {
          heading = null;
          attributed = false;
        }
      }
      readings.push({ line, names: gitGrepLineNames(line) });
      if (numbered && heading !== null && !attributed) {
        attributed = true;
        // The heading alone: the numbered line under it only proves that content
        // followed, and its own tail may name nothing (a `-C` context line whose
        // whole text is an unspaced dotted token).
        const asMatch = `${heading}:1:x`;
        readings.push({ line: asMatch, names: gitGrepLineNames(asMatch) });
      }
    }
    // The `path:LINE:` forms first (unchanged: a spaced capture records the
    // whole capture, so prose in front of a spaced path still names it), except
    // on a line whose own grep grammar ends its path before that capture: a
    // context-line number inside the capture means the rest is the line's text,
    // which never rides the record. That line is judged by its path region.
    const grammarDecides = ({ line, names }: { readonly line: string; readonly names: readonly GrepNames[] }): boolean => {
      const capture = GREP_LINE.exec(line)?.[1];
      // Only a spaced capture is ambiguous enough for the line's grammar to
      // override it (prose or a clock time reaches a `:digits:` too); a
      // whitespace-free capture is the path the older rule has always read.
      if (capture === undefined || !/\s/u.test(capture)) return false;
      return names.some((reading) => reading.closed && reading.regionEnd < capture.length);
    };
    const excluded = readings
      .filter((reading) => !grammarDecides(reading))
      .flatMap((reading) => grepPathCandidates(reading.line))
      .map((candidate) => ({ path: candidate.path, detail: excludedGrepPath(candidate, rule) }))
      .find((hit) => hit.detail !== null) ?? gitGrepHit(readings, rule);
    if (excluded !== undefined) {
      out.push({
        index: result.index,
        toolName: result.toolName,
        code: 'excluded-path-read',
        path: shownWhere(excluded.path),
        detail: excluded.detail ?? 'excluded path',
        excerptSha256: sha256(result.text),
      });
      continue;
    }
    const content = classifyHistoryContent(result.text);
    if (content.excluded) {
      out.push({
        index: result.index,
        toolName: result.toolName,
        code: 'history-content-read',
        path: null,
        detail: `tool output carried history-bearing text (${content.families.join(', ')})`,
        excerptSha256: sha256(result.text),
      });
    }
  }
  return out;
}

/** Why a file a tool call named is excluded, or null. Absolute paths
 * inside the reviewer's checkout are judged by their repository path (the
 * checkout itself is no file); absolute paths outside it are outside the
 * package, like an absolute grep hit; with no known checkout an absolute
 * path is not judged (no false read). */
function readPathViolation(rawPath: string, rule: BlindIsolationRule, laneRoots: readonly string[]): { readonly path: string; readonly detail: string } | null {
  const slashed = rawPath.replace(/\\/gu, '/');
  let path = slashed;
  // The repository root (`.`, `./`) is no file, relative or absolute.
  if (!outsidePackageShape(slashed) && normalizeRepoPath(slashed) === '') return null;
  if (outsidePackageShape(slashed) && !slashed.includes('\0')) {
    const root = laneRoots.map((lane) => lane.replace(/\\/gu, '/').replace(/\/+$/u, '')).find((lane) => slashed === lane || slashed.startsWith(`${lane}/`));
    if (root !== undefined) {
      path = normalizeRepoPath(slashed.slice(root.length + 1));
      if (path === '') return null;
    } else if (laneRoots.length === 0) {
      return null;
    } else if (slashed.startsWith('/') || /^[A-Za-z]:\//u.test(slashed)) {
      return { path: shownWhere(slashed), detail: `${shownPath(slashed)} is outside the reviewer's checkout, so outside its package` };
    }
  }
  const detail = classifyBlindPath(path, rule);
  return detail === null ? null : { path: shownWhere(path), detail };
}
