import type { CiEvidenceRecord } from './ci-evidence.js';
import { CI_BRANCH_STATE_EVENT, CI_EVIDENCE_MAX_CHECKS, CI_GREEN_EVENT } from './ci-evidence.js';
import { stripHostSections } from '../game/pr-section.js';

/**
 * PR-body evidence checks (issue #635): two claims a pull-request body makes
 * that have a recorded source of truth, checked mechanically instead of by
 * a review lens. Built for GitHub pull requests on npm/vitest repositories
 * (GC's own); every rule leans toward NOT refusing when it cannot be sure,
 * because a refusal stops a review.
 *
 * - `pr-body-ci-count`: an explicit CI check-count claim — "all 16 checks",
 *   "16/16 checks", "16 of 16 checks", "16 checks passed/green", "16 check
 *   runs, all success" — compared with the recorded GitHub rollup. Only a
 *   claim tied to CI counts: its sentence names CI, GitHub or "at the head",
 *   or it sits on a line starting `CI:`; a sentence about a round, an
 *   earlier/previous run or a local run is history, not a claim; and when
 *   several claims qualify only the LAST is judged. The rollup is the
 *   host-recorded GREEN GitHub check-run record bound to the head (a GitLab
 *   record holds one synthetic pipeline entry, so it is never a rollup).
 *   Green means every run completed as success, skipped or neutral, and the
 *   record does not carry which, so a claim of N passes when N is at most the
 *   recorded total (N may be the successful count). GitHub's own "All N
 *   checks" also counts legacy commit statuses (Vercel, codecov), which the
 *   rollup does not record, so an N above the check runs is refused only
 *   when it also exceeds check runs plus the head's commit-status count — a
 *   count the caller reads only then; an unknown count leaves the claim
 *   unchecked with a note. Skipped with no green rollup, or a record cut at
 *   its 50-check bound. A claimed TEST count ("302 tests") has no recorded
 *   source anywhere in GC, so it is not checked.
 *
 * - `pr-body-cited-test`: a test file citation (a `dir/…/name.test.ts`
 *   path, or a bare `name.test.ts` the caller can resolve, optionally
 *   `:line`) with a test name right after it must hold at the head: the file
 *   exists (a path missing at the head is looked up by suffix first), the
 *   line exists, and the name occurs in one of the files the paragraph cites
 *   (as written; as the trailing title of a full "suite title test title"
 *   name; segment by segment of an `a > b` name; by one fragment of an
 *   abbreviated `a … b` name; or against a title whose `%s`/`$var`/`${…}`
 *   placeholders match anything). Curly quotes compare equal to straight
 *   ones. A file that builds titles dynamically (`.each`, a template-literal
 *   or non-literal title) is never judged for a missing name. The paired
 *   forms: `` `path` › **name** `` (an emphasized name needs `›`, `>` or
 *   `→`), `path "name"` / `` path `name` `` (directly or after a dash),
 *   `` `path > name` `` inside one code span, and further names chained
 *   with "and", "or" or ",".
 *
 * Never read: fenced code blocks (at any indentation), HTML comments,
 * blockquotes, a CI claim inside inline code or a quotation, a path inside a
 * longer code span (a command line), a quoted text BEFORE a path, a name of
 * fewer than three words or one that looks like code or a command, and a
 * paragraph that talks about moving, removing, deleting, renaming, dropping,
 * replacing, superseding or splitting tests, or about follow-up/upcoming
 * work. A file that cannot be read or listed (an operational git failure)
 * leaves its citations unchecked and adds a note — never a finding.
 *
 * The body marker `<!-- gru-command: evidence-checks off -->` turns both
 * checks off, so a false positive is never a dead end.
 */

export const PR_EVIDENCE_CHECKS = ['pr-body-ci-count', 'pr-body-cited-test'] as const;
export type PrEvidenceCheck = (typeof PR_EVIDENCE_CHECKS)[number];

/** The documented opt-out: a body carrying it skips both checks. */
export const PR_EVIDENCE_OPT_OUT = '<!-- gru-command: evidence-checks off -->';
const OPT_OUT = /<!--\s*gru-command:\s*evidence-checks\s+off\s*-->/iu;

export interface PrEvidenceFinding {
  readonly check: PrEvidenceCheck;
  /** The 1-based body line the offending claim or citation is on. */
  readonly line: number;
  readonly detail: string;
}

/** The recorded CI rollup a count claim is compared with. */
export interface PrEvidenceRollup {
  readonly checkCount: number;
  /** The head the rollup is bound to (for messages). */
  readonly sha: string | null;
}

export interface PrEvidenceInput {
  readonly body: string;
  /** Null: no rollup is recorded, so count claims are not checked. */
  readonly rollup: PrEvidenceRollup | null;
  /** The head's legacy commit-status count (GitHub's "All N checks" counts
   * them beside check runs). Read only when a claim exceeds the check runs;
   * absent or null there means unknown, and the claim is not refused. */
  readonly statuses?: number | null;
  /** Read a repo-relative file at the head: its text, or null when the
   * path does not exist there. A throw is an operational failure: the
   * citation is left unchecked and noted, never refused. */
  readonly readFile: (path: string) => string | null;
  /** Repo paths at the head whose file name is `basename`; null when the
   * tree cannot be listed. Absent or null: bare names and the suffix
   * fallback are not checked. */
  readonly findFiles?: (basename: string) => readonly string[] | null;
  /** The head the files are read at (for messages). */
  readonly head?: string | null;
}

export interface PrEvidenceResult {
  readonly findings: readonly PrEvidenceFinding[];
  /** Count claims judged against the rollup (0 or 1: only the last). */
  readonly ciClaims: number;
  /** Test citations checked at the head. */
  readonly citations: number;
  /** What was left unchecked and why (operational failures). */
  readonly notes: readonly string[];
  /** The body carries the opt-out marker: nothing was checked. */
  readonly optedOut: boolean;
}

/** Bounds: a sprawling body cannot make admission read the whole tree. */
const MAX_CITATION_BLOCKS = 40;
const MAX_TEST_FILE_CHARS = 4 * 1024 * 1024;

/** The kinds of record that hold GitHub check runs (one entry per run). */
const CHECK_RUN_SOURCES: ReadonlySet<string> = new Set([CI_GREEN_EVENT, CI_BRANCH_STATE_EVENT]);

/** The green GitHub rollup a CI record proves, or null when it proves none:
 * not green, another head, not a GitHub check-run record (a GitLab record
 * holds one synthetic pipeline entry), empty, or cut at its bound. */
export function rollupFromCiRecord(record: CiEvidenceRecord | null | undefined, headSha?: string): PrEvidenceRollup | null {
  if (record === null || record === undefined || record.state !== 'green') return null;
  if (record.sourceKind === null || !CHECK_RUN_SOURCES.has(record.sourceKind)) return null;
  if (headSha !== undefined && record.sha !== headSha) return null;
  if (record.checks.length === 0 || record.checks.length >= CI_EVIDENCE_MAX_CHECKS) return null;
  return { checkCount: record.checks.length, sha: record.sha };
}

/** True when the body opts out of both checks. */
export function prBodyOptsOut(body: string): boolean {
  return OPT_OUT.test(body);
}

interface Block {
  /** The block's lines joined with `\n` (offsets map back to lines). */
  readonly text: string;
  /** The body line (1-based) the block starts on. */
  readonly line: number;
  /** The block is a line starting `CI:`. */
  readonly ciLine: boolean;
}

const CI_LINE = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?CI(?:\*\*|__)?\s*:/u;

/** The body's own prose as blocks (paragraphs and list items, wrapped lines
 * kept together): fenced code blocks at any indentation, HTML comments and
 * blockquote lines are dropped, so quoted output is never read as a claim. */
function proseBlocks(body: string): Block[] {
  // GC host sections (checklist, media) are not the author's claims; blank
  // them line-preservingly, then comments, so line numbers stay true.
  const text = stripHostSections(body).replace(/\r\n?/gu, '\n').replace(/<!--[\s\S]*?(?:-->|$)/gu, (comment) => comment.replace(/[^\n]/gu, ' '));
  const blocks: Block[] = [];
  let current: string[] = [];
  let start = 0;
  let ciLine = false;
  const flush = (): void => {
    if (current.some((line) => line.trim() !== '')) blocks.push({ text: current.join('\n'), line: start, ciLine });
    current = [];
    ciLine = false;
  };
  let fence: string | null = null;
  for (const [index, line] of text.split('\n').entries()) {
    const marker = /^\s*(`{3,}|~{3,})/u.exec(line);
    if (fence !== null) {
      if (marker !== null && marker[1]!.startsWith(fence[0]!) && marker[1]!.length >= fence.length) fence = null;
      continue;
    }
    if (marker !== null) { flush(); fence = marker[1]!; continue; }
    if (/^\s{0,3}>/u.test(line)) { flush(); continue; }
    if (line.trim() === '' || /^\s{0,3}#{1,6}\s/u.test(line)) {
      flush();
      if (line.trim() !== '') blocks.push({ text: line, line: index + 1, ciLine: false });
      continue;
    }
    const opens = /^\s*(?:[-*+]|\d{1,3}[.)])\s/u.test(line) || /^\s*\|/u.test(line) || CI_LINE.test(line);
    if (opens) flush();
    if (current.length === 0) { start = index + 1; ciLine = CI_LINE.test(line); }
    current.push(line);
  }
  flush();
  return blocks;
}

function lineAt(block: Block, offset: number): number {
  let line = block.line;
  for (let at = 0; at < offset && at < block.text.length; at += 1) if (block.text[at] === '\n') line += 1;
  return line;
}

/** Inline code spans and quotations are what someone else said, not
 * claims; emphasis markers are dropped so `**15** checks` still reads.
 * Lengths are preserved so offsets still map to lines. */
function claimProse(text: string): string {
  const blank = (match: string): string => match.replace(/[^\n]/gu, ' ');
  return text
    .replace(/`[^`]*`/gu, blank)
    .replace(/"[^"]*"/gu, blank)
    .replace(/“[^”]*”/gu, blank)
    .replace(/\*\*|__/gu, '  ');
}

/** Sentence spans of a block: a `.`, `!`, `?` or `;` followed by space ends one. */
function sentences(text: string): { readonly start: number; readonly end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let start = 0;
  for (let at = 0; at < text.length; at += 1) {
    if ('.!?;'.includes(text[at] as string) && (at + 1 === text.length || /\s/u.test(text[at + 1] as string))) {
      spans.push({ start, end: at + 1 });
      start = at + 1;
    }
  }
  if (start < text.length) spans.push({ start, end: text.length });
  return spans;
}

const CHECKS_WORD = String.raw`(?:(?:CI|GitHub)\s+)?checks?\b`;
const PASSED = String.raw`(?:pass(?:ed|es|ing)?|green|succeeded|successful|success)\b`;
const CLAIM_FORMS: readonly RegExp[] = [
  new RegExp(String.raw`\ball\s+(\d{1,4})\s+${CHECKS_WORD}`, 'giu'),
  new RegExp(String.raw`\b\d{1,4}\s*/\s*(\d{1,4})\s+${CHECKS_WORD}`, 'giu'),
  new RegExp(String.raw`\b\d{1,4}\s+of\s+(\d{1,4})\s+${CHECKS_WORD}`, 'giu'),
  new RegExp(String.raw`\b(\d{1,4})\s+(?:(?:CI|GitHub)\s+)?check(?:s|\s+runs?)\b\s*,?\s*(?:(?:are|all|have|were)\s+)*${PASSED}`, 'giu'),
];
/** A sentence that ties a count to the code host's CI. */
const NAMES_CI = /\bCI\b|\bGitHub\b|\bat (?:the|this) head\b/iu;
/** A sentence about another run: history, not a claim about this head. */
const HISTORY = /\b(?:rounds?|earlier|previous|previously|local|locally)\b/iu;

interface CountClaim {
  readonly claimed: number;
  readonly excerpt: string;
  readonly line: number;
}

/** Every qualifying count claim, in body order. */
function countClaims(blocks: readonly Block[]): CountClaim[] {
  const claims: CountClaim[] = [];
  for (const block of blocks) {
    const prose = claimProse(block.text);
    for (const span of sentences(prose)) {
      const sentence = prose.slice(span.start, span.end);
      if (HISTORY.test(sentence)) continue;
      if (!block.ciLine && !NAMES_CI.test(sentence)) continue;
      const found: { at: number; claimed: number; excerpt: string }[] = [];
      for (const form of CLAIM_FORMS) {
        for (const match of sentence.matchAll(form)) {
          // One phrase can match two forms ("16/16 checks passed").
          if (found.some((entry) => Math.abs(entry.at - match.index) < 12)) continue;
          found.push({ at: match.index, claimed: Number(match[1]), excerpt: match[0].replace(/\s+/gu, ' ').trim() });
        }
      }
      found.sort((left, right) => left.at - right.at);
      for (const entry of found) claims.push({ claimed: entry.claimed, excerpt: entry.excerpt, line: lineAt(block, span.start + entry.at) });
    }
  }
  return claims;
}

const PATH_TEXT = String.raw`(?:[\w.@-]+\/)*[\w.@-]+\.test\.[cm]?[jt]sx?`;
const CITATION = new RegExp(String.raw`(?<![\w./@-])(${PATH_TEXT})(?::(\d+))?(?![\w/-])`, 'gu');
const CITATION_TEXT = new RegExp(PATH_TEXT, 'u');
/** A code span that is itself a citation: `path[:line] > name`. */
const SPAN_CITATION = new RegExp(String.raw`^(${PATH_TEXT})(?::(\d+))?(?:\s+[>›]\s+(.+))?$`, 'su');
const NOT_JUDGED = /\b(?:remov|delet|renam|drop|mov|replac|supersed|split)\w*|\bfollow-?ups?\b|\bupcoming\b/iu;
const COMMAND_LIKE = /^(?:npx|npm|node|git|gh|vitest|cd|sh|bash)\s|^-/u;
/** What may sit between a citation and the name it introduces: an
 * emphasized name (bold or italic) needs an explicit arrow, a quoted or
 * code-span name may also follow directly or after a dash; a further name
 * may chain from a paired one with "and", "or" or ",". */
const EMPHASIS_JOINER = /^(?:›|>|→)$/u;
const QUOTE_JOINER = /^(?:|›|>|→|—|–|-)$/u;
const CHAIN_JOINER = /^(?:,|and|or|,and|,or)$/u;
const MIN_NAME_WORDS = 3;

interface Token {
  readonly start: number;
  readonly end: number;
}

interface CitationToken extends Token {
  readonly path: string;
  readonly line: number | null;
  /** The body line the citation is on. */
  readonly bodyLine: number;
}

interface NameToken extends Token {
  readonly name: string;
  readonly emphasis: boolean;
}

interface CitationBlock {
  /** Every citation in the block: a name may live in any of them. */
  readonly citations: readonly CitationToken[];
  /** The citations a name sits next to: these must exist at the head. */
  readonly anchored: readonly CitationToken[];
  readonly names: readonly { readonly name: string; readonly line: number }[];
}

/** Curly quotes and apostrophes compare equal to straight ones. */
function straightQuotes(text: string): string {
  return text.replace(/[‘’]/gu, "'").replace(/[“”]/gu, '"');
}

function cleanName(text: string): string {
  return straightQuotes(text.replace(/\s+/gu, ' ').trim().replace(/^(['"“‘])(.*)\1$/su, '$2').replace(/^['"“‘](.*)['"”’]$/su, '$1').trim());
}

/** Code, not a title: a call, an arrow, braces, a statement or assignment. */
const CODE_LIKE = /^[\w.$]+\(|=>|[{};]|\s=\s/u;

function nameShaped(text: string): boolean {
  const words = text.replace(/\.{3}|…/gu, ' ').trim().split(/\s+/u).filter((word) => word !== '');
  return words.length >= MIN_NAME_WORDS && !COMMAND_LIKE.test(text) && !CODE_LIKE.test(text) && !CITATION_TEXT.test(text);
}

/** The gap between two tokens, without the markup around them. */
function joinerBetween(text: string, from: number, to: number): string {
  return text.slice(from, to).replace(/[`*_()[\]\s]/gu, '');
}

/** Blocks that cite a test file AND name a test right after the citation:
 * `path › **name**`, `path:12 "name"`, `` `path > name` ``, and further
 * names chained with "and"/",". */
function citationBlocks(blocks: readonly Block[]): CitationBlock[] {
  const out: CitationBlock[] = [];
  for (const block of blocks) {
    const text = block.text;
    if (NOT_JUDGED.test(text)) continue;
    const spans = [...text.matchAll(/`([^`]+)`/gu)].map((match) => ({ start: match.index, end: match.index + match[0].length, text: match[1] as string }));
    const citations: CitationToken[] = [];
    const names: NameToken[] = [];
    const inSpan = (at: number): boolean => spans.some((span) => at > span.start && at < span.end);
    for (const span of spans) {
      const cited = SPAN_CITATION.exec(span.text.trim());
      if (cited === null) continue;
      citations.push({
        start: span.start, end: span.end, path: (cited[1] as string).replace(/^\.\//u, ''),
        line: cited[2] === undefined ? null : Number(cited[2]), bodyLine: lineAt(block, span.start),
      });
      if (cited[3] !== undefined) {
        const name = cleanName(cited[3]);
        if (nameShaped(name)) names.push({ start: span.start, end: span.end, name, emphasis: false });
      }
    }
    for (const match of text.matchAll(CITATION)) {
      if (inSpan(match.index)) continue; // inside a span: handled above, or part of a command
      citations.push({
        start: match.index, end: match.index + match[0].length, path: (match[1] as string).replace(/^\.\//u, ''),
        line: match[2] === undefined ? null : Number(match[2]), bodyLine: lineAt(block, match.index),
      });
    }
    const candidates: NameToken[] = [];
    const forms: readonly { readonly pattern: RegExp; readonly emphasis: boolean }[] = [
      { pattern: /\*\*([^*]+)\*\*/gu, emphasis: true },
      { pattern: /(?<!\*)\*([^*\s][^*]*[^*\s])\*(?!\*)/gu, emphasis: true },
      { pattern: /"([^"]+)"/gu, emphasis: false },
      { pattern: /“([^”]+)”/gu, emphasis: false },
      { pattern: /`([^`]+)`/gu, emphasis: false },
    ];
    for (const { pattern, emphasis } of forms) {
      for (const match of text.matchAll(pattern)) {
        if (!pattern.source.startsWith('`') && inSpan(match.index)) continue;
        const name = cleanName(match[1] as string);
        if (!nameShaped(name) || SPAN_CITATION.test(name)) continue;
        candidates.push({ start: match.index, end: match.index + match[0].length, name, emphasis });
      }
    }
    candidates.sort((left, right) => left.start - right.start);
    // A candidate is a cited name only when it sits right after a citation,
    // or chains from a name already paired (a quoted text BEFORE a path is
    // quoted text, not a test). A `path > name` span already carries its
    // name, so only a chained name may follow it.
    const anchors: { readonly token: Token; readonly citation: CitationToken; readonly name: boolean }[] =
      citations.map((citation) => ({ token: citation, citation, name: names.some((name) => name.start === citation.start) }));
    const anchored = new Set<CitationToken>(citations.filter((citation) => names.some((name) => name.start === citation.start)));
    for (const candidate of candidates) {
      const before = anchors.filter((anchor) => anchor.token.end <= candidate.start).sort((left, right) => right.token.end - left.token.end)[0];
      if (before === undefined) continue;
      const gap = joinerBetween(text, before.token.end, candidate.start);
      const paired = before.name
        ? CHAIN_JOINER.test(gap)
        : (candidate.emphasis ? EMPHASIS_JOINER : QUOTE_JOINER).test(gap);
      if (!paired) continue;
      names.push(candidate);
      anchors.push({ token: candidate, citation: before.citation, name: true });
      anchored.add(before.citation);
    }
    if (citations.length === 0 || names.length === 0) continue;
    const unique = new Map<string, number>();
    for (const entry of names) if (!unique.has(entry.name)) unique.set(entry.name, lineAt(block, entry.start));
    out.push({ citations, anchored: [...anchored], names: [...unique].map(([name, line]) => ({ name, line })) });
    if (out.length >= MAX_CITATION_BLOCKS) break;
  }
  return out;
}

/** Source text with the common string escapes undone and quotes
 * straightened, so a title written `'doesn\'t'` matches `doesn’t`. */
function normalizedSource(source: string): string {
  return straightQuotes(source.replace(/\\(['"`\\])/gu, '$1'));
}

/** String-literal titles the file declares with it/test/describe. */
function declaredTitles(source: string): string[] {
  const titles: string[] = [];
  const pattern = /(?<![\w.$])(?:it|test|describe|suite)(?:\.[A-Za-z]+)*(?:\([^()]*\))?\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/gu;
  for (const match of source.matchAll(pattern)) titles.push(straightQuotes((match[2] as string).replace(/\\(.)/gu, '$1')));
  return titles;
}

/** The file builds some titles at run time (`.each`, a template-literal or
 * non-literal title): a name missing from its text proves nothing. */
function dynamicTitles(source: string): boolean {
  // (A method call such as `PATTERN.test(text)` is not a declaration.)
  return /(?<![\w.$])(?:it|test|describe)(?:\.[A-Za-z]+)*\.each\b/u.test(source) ||
    /(?<![\w.$])(?:it|test|describe)(?:\.[A-Za-z]+)*(?:\([^()]*\))?\(\s*(?:`|[A-Za-z_$])/u.test(source);
}

const PLACEHOLDER = /%[sdifjoO#%]|\$\{[^}]*\}|\$[A-Za-z_][\w.]*/u;
const PLACEHOLDERS = new RegExp(PLACEHOLDER.source, 'gu');

/** A declared title with placeholders, as a pattern matching a name's tail. */
function titlePattern(title: string): RegExp | null {
  if (!PLACEHOLDER.test(title)) return null;
  const parts = title.split(PLACEHOLDERS).map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'));
  return new RegExp(`(?:^|\\s)${parts.join('.+?')}$`, 'su');
}

function nameOccurs(name: string, source: string): boolean {
  const text = normalizedSource(source);
  if (text.includes(name)) return true;
  // An abbreviated name ("A1 #554 … expected 3 to be 2"): the elided text
  // may carry an error message, so one fragment occurring is enough.
  if (/…|\.{3}/u.test(name)) {
    return name.split(/…|\.{3}/u).map((part) => part.trim()).filter((part) => part !== '').some((fragment) => text.includes(fragment));
  }
  const segments = name.split(/\s+[>›]\s+/u).map((part) => part.trim()).filter((part) => part !== '');
  if (segments.length > 1 && segments.every((segment) => text.includes(segment))) return true;
  // A full vitest name is "suite title test title": its tail is a title.
  return declaredTitles(source).some((title) => {
    const pattern = titlePattern(title);
    return pattern !== null ? pattern.test(name) : title.length >= 8 && name.endsWith(title);
  });
}

function short(text: string, max = 120): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function headLabel(head: string | null | undefined): string {
  return head === undefined || head === null ? 'the head' : `head ${head}`;
}

/** True when the body's judged count claim exceeds the rollup's check runs:
 * only then is the head's commit-status count worth reading. */
export function prBodyCountExceedsRollup(body: string, rollup: PrEvidenceRollup | null): boolean {
  if (rollup === null || prBodyOptsOut(body)) return false;
  const last = countClaims(proseBlocks(body)).at(-1);
  return last !== undefined && last.claimed > rollup.checkCount;
}

/** `pr-body-ci-count` alone: needs no repository read. */
export function checkPrBodyCiCount(input: Pick<PrEvidenceInput, 'body' | 'rollup' | 'head' | 'statuses'>): {
  readonly findings: readonly PrEvidenceFinding[];
  readonly ciClaims: number;
  readonly notes: readonly string[];
} {
  if (input.rollup === null || prBodyOptsOut(input.body)) return { findings: [], ciClaims: 0, notes: [] };
  const rollup = input.rollup;
  const last = countClaims(proseBlocks(input.body)).at(-1);
  if (last === undefined) return { findings: [], ciClaims: 0, notes: [] };
  // N below the total may be the successful count (skipped and neutral runs
  // are green too, and the record does not say which): only an overcount
  // is provably wrong — and GitHub's own total also counts legacy commit
  // statuses, which the rollup does not record, so an overcount is refused
  // only against check runs PLUS a known status count.
  if (last.claimed <= rollup.checkCount) return { findings: [], ciClaims: 1, notes: [] };
  const statuses = input.statuses;
  if (statuses === undefined || statuses === null) {
    return {
      findings: [], ciClaims: 1,
      notes: [`line ${last.line} claims ${last.claimed} CI checks, more than the ${rollup.checkCount} recorded check runs, but the head's commit statuses could not be read: not checked`],
    };
  }
  if (last.claimed <= rollup.checkCount + statuses) return { findings: [], ciClaims: 1, notes: [] };
  return {
    ciClaims: 1,
    notes: [],
    findings: [{
      check: 'pr-body-ci-count',
      line: last.line,
      detail: `line ${last.line}: the PR body claims ${last.claimed} CI checks ("${short(last.excerpt)}"), but the head ${rollup.sha ?? headLabel(input.head)} has ${rollup.checkCount} recorded check runs and ${statuses} commit statuses — correct the body (gh pr edit) to the real count`,
    }],
  };
}

/** `pr-body-cited-test` alone. Operational read failures become notes. */
export function checkPrBodyCitedTests(input: Omit<PrEvidenceInput, 'rollup'>): {
  readonly findings: readonly PrEvidenceFinding[];
  readonly citations: number;
  readonly notes: readonly string[];
} {
  const findings: PrEvidenceFinding[] = [];
  const notes: string[] = [];
  if (prBodyOptsOut(input.body)) return { findings, citations: 0, notes };
  const at = headLabel(input.head);
  let citations = 0;
  /** A file's text; null = absent; undefined = could not be read. */
  const files = new Map<string, string | null | undefined>();
  const read = (path: string): string | null | undefined => {
    if (!files.has(path)) {
      try {
        const text = input.readFile(path);
        files.set(path, text === null ? null : text.slice(0, MAX_TEST_FILE_CHARS));
      } catch (error) {
        notes.push(`${path} could not be read at ${at} (${error instanceof Error ? error.message : String(error)}): its citations were not checked`);
        files.set(path, undefined);
      }
    }
    return files.get(path);
  };
  let listingFailed = false;
  const find = (basename: string): readonly string[] | null => {
    if (input.findFiles === undefined) return null;
    let found: readonly string[] | null;
    try {
      found = input.findFiles(basename);
    } catch (error) {
      found = null;
      if (!listingFailed) notes.push(`the tree at ${at} could not be listed (${error instanceof Error ? error.message : String(error)}): bare test names were not checked`);
    }
    if (found === null) listingFailed = true;
    return found;
  };
  /** The repo paths a citation names, or null when that cannot be decided
   * here (a bare name with no listing, an unreadable file). A path missing
   * at the head is looked up by suffix before it counts as missing. */
  const resolve = (path: string): readonly string[] | null => {
    const basename = path.slice(path.lastIndexOf('/') + 1);
    if (path.includes('/')) {
      const direct = read(path);
      if (direct === undefined) return null;
      if (direct !== null) return [path];
      const listed = find(basename);
      if (listed === null) return null;
      return listed.filter((candidate) => candidate.endsWith(`/${path}`) || path.endsWith(`/${candidate}`));
    }
    return find(basename);
  };
  for (const entry of citationBlocks(proseBlocks(input.body))) {
    const existing = new Map<string, string>();
    let undecided = false;
    const resolved = new Map<CitationToken, readonly string[] | null>();
    for (const citation of entry.citations) {
      const paths = resolve(citation.path);
      resolved.set(citation, paths);
      if (paths === null) { undecided = true; continue; }
      for (const path of paths) {
        const text = read(path);
        if (text === undefined) undecided = true;
        else if (text !== null) existing.set(path, text);
      }
    }
    for (const citation of entry.anchored) {
      const paths = resolved.get(citation) ?? null;
      if (paths === null) continue;
      citations += 1;
      const present = paths.filter((path) => existing.has(path));
      if (present.length === 0) {
        if (paths.some((path) => files.get(path) === undefined && files.has(path))) continue; // unreadable, not missing
        findings.push({
          check: 'pr-body-cited-test',
          line: citation.bodyLine,
          detail: `line ${citation.bodyLine}: the PR body cites ${citation.path} next to a test name, but no such test file exists at ${at} — cite the file the test lives in`,
        });
        continue;
      }
      if (citation.line !== null && present.length === 1) {
        const text = existing.get(present[0] as string) as string;
        const lineCount = text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
        if (citation.line < 1 || citation.line > lineCount) {
          findings.push({
            check: 'pr-body-cited-test',
            line: citation.bodyLine,
            detail: `line ${citation.bodyLine}: the PR body cites ${citation.path}:${citation.line}, but that file has ${lineCount} lines at ${at} — cite the line the test is on`,
          });
        }
      }
    }
    // A name may live in a file this paragraph cites that could not be
    // decided, or in a file that builds titles at run time: not judged.
    if (existing.size === 0 || undecided || [...existing.values()].some(dynamicTitles)) continue;
    for (const { name, line } of entry.names) {
      if ([...existing.values()].some((text) => nameOccurs(name, text))) continue;
      findings.push({
        check: 'pr-body-cited-test',
        line,
        detail: `line ${line}: the PR body cites the test "${short(name)}" in ${[...existing.keys()].join(', ')}, but no test by that name exists there at ${at} — quote the test's real name`,
      });
    }
  }
  return { findings, citations, notes };
}

/** Run both checks over one PR body. */
export function checkPrEvidence(input: PrEvidenceInput): PrEvidenceResult {
  const optedOut = prBodyOptsOut(input.body);
  const count = checkPrBodyCiCount(input);
  const cited = checkPrBodyCitedTests(input);
  return {
    findings: [...count.findings, ...cited.findings],
    ciClaims: count.ciClaims,
    citations: cited.citations,
    notes: [...count.notes, ...cited.notes],
    optedOut,
  };
}

/** A review-lens dispatch refused before any job row exists because its
 * pull request's body fails a PR-body evidence check (issue #635). */
export class PrEvidenceRefusedError extends Error {
  readonly checks: readonly PrEvidenceCheck[];
  constructor(readonly jobId: string, readonly findings: readonly PrEvidenceFinding[]) {
    const checks = [...new Set(findings.map((finding) => finding.check))];
    super(
      `review dispatch refused job "${jobId}" before any job row: the pull request's body fails ${checks.join(' and ')} — ` +
        `${findings.map((finding) => finding.detail).join('; ')}. No minion was spawned; correct the body (gh pr edit) and dispatch again, ` +
        `or, if this is a false positive, add ${PR_EVIDENCE_OPT_OUT} to the body`,
    );
    this.name = 'PrEvidenceRefusedError';
    this.checks = checks;
  }
}
