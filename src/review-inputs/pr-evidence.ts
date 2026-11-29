import type { CiEvidenceRecord } from './ci-evidence.js';
import { CI_EVIDENCE_MAX_CHECKS } from './ci-evidence.js';

/**
 * PR-body evidence checks (issue #635): two claims a pull-request body makes
 * that have a recorded source of truth, checked mechanically instead of by
 * a review lens.
 *
 * - `pr-body-ci-count`: an explicit CI check-count claim — "all 16 checks",
 *   "16/16 checks", "16 of 16 checks", "16 checks passed/green", "16 check
 *   runs, all success" — must equal the number of check runs in the
 *   recorded rollup. The rollup is the host-recorded GREEN observation bound
 *   to the head (`CiEvidenceRecord.checks`, from the `github.ci-green` /
 *   branch-state events): green means every run completed, so its run count
 *   is the total. Skipped when no green rollup is recorded, or when the
 *   record is cut at its bound (the true count is then unknown). GitHub's
 *   rollup counts check runs, not legacy commit statuses. A claimed TEST
 *   count ("302 tests") has no recorded source anywhere in GC, so it is not
 *   checked.
 *
 * - `pr-body-cited-test`: a test file citation (a `dir/…/name.test.ts`
 *   path, or a bare `name.test.ts` the caller can resolve, optionally
 *   `:line`) with a test name right after it must hold at the head: the file
 *   exists, the line exists, and the name occurs in one of the files the
 *   paragraph cites (as written; as the trailing title of a full "suite
 *   title test title" name; segment by segment of an `a > b` name; or, for
 *   an abbreviated `a … b` name, by one of its fragments). The paired forms:
 *   `` `path` › **name** `` (an emphasized name needs `›`, `>` or `→`),
 *   `path "name"` / `` path `name` `` (a quoted or code-span name may also
 *   follow directly or after a dash), `` `path > name` `` inside one code
 *   span, and further names chained with "and", "or" or ",".
 *
 * Conservative by design — a false refusal blocks a review: fenced code
 * blocks, HTML comments and blockquotes are never read; a CI claim inside
 * inline code or a quotation is a quotation, not a claim; a path inside a
 * longer code span (a command line) is not a citation; a quoted text BEFORE
 * a path is not read as a name; a name needs three or more words and must
 * not look like code or a command; and a paragraph that talks about
 * removing, deleting, renaming or dropping is not judged.
 */

export const PR_EVIDENCE_CHECKS = ['pr-body-ci-count', 'pr-body-cited-test'] as const;
export type PrEvidenceCheck = (typeof PR_EVIDENCE_CHECKS)[number];

export interface PrEvidenceFinding {
  readonly check: PrEvidenceCheck;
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
  /** Read a repo-relative file at the head: its text, or null when the
   * path does not exist there. Throws on an operational failure. */
  readonly readFile: (path: string) => string | null;
  /** Resolve a bare test file name (`x.test.ts`) to the repo paths that
   * carry it at the head. Absent: bare names are not checked. */
  readonly findFiles?: (basename: string) => readonly string[];
  /** The head the files are read at (for messages). */
  readonly head?: string | null;
}

export interface PrEvidenceResult {
  readonly findings: readonly PrEvidenceFinding[];
  /** Count claims compared with the rollup. */
  readonly ciClaims: number;
  /** Test citations checked at the head. */
  readonly citations: number;
}

/** Bounds: a sprawling body cannot make admission read the whole tree. */
const MAX_CITATION_BLOCKS = 40;
const MAX_TEST_FILE_CHARS = 4 * 1024 * 1024;

/** The green rollup a frozen CI record proves, or null when it proves none. */
export function rollupFromCiRecord(record: CiEvidenceRecord | null | undefined, headSha?: string): PrEvidenceRollup | null {
  if (record === null || record === undefined || record.state !== 'green') return null;
  if (headSha !== undefined && record.sha !== headSha) return null;
  if (record.checks.length === 0 || record.checks.length >= CI_EVIDENCE_MAX_CHECKS) return null;
  return { checkCount: record.checks.length, sha: record.sha };
}

/** The body's own prose as blocks (paragraphs and list items, wrapped
 * lines joined): fenced code blocks, HTML comments and blockquote lines are
 * dropped, so quoted output and quoted text are never read as claims. */
function proseBlocks(body: string): string[] {
  const text = body.replace(/\r\n?/gu, '\n').replace(/<!--[\s\S]*?(?:-->|$)/gu, '');
  const blocks: string[] = [];
  let current: string[] = [];
  const flush = (): void => {
    if (current.length > 0) blocks.push(current.join(' ').replace(/\s+/gu, ' ').trim());
    current = [];
  };
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/u.exec(line);
    if (fence !== null) {
      if (marker !== null && marker[1]!.startsWith(fence[0]!) && marker[1]!.length >= fence.length) fence = null;
      continue;
    }
    if (marker !== null) { flush(); fence = marker[1]!; continue; }
    if (/^\s{0,3}>/u.test(line)) { flush(); continue; }
    if (line.trim() === '' || /^\s{0,3}#{1,6}\s/u.test(line)) { flush(); if (line.trim() !== '') blocks.push(line.trim()); continue; }
    if (/^\s*(?:[-*+]|\d{1,3}[.)])\s/u.test(line) || /^\s*\|/u.test(line)) flush();
    current.push(line);
  }
  flush();
  return blocks;
}

/** Inline code spans and quotations are what someone else said, not
 * claims; emphasis markers are dropped so `**15** checks` still reads. */
function claimProse(block: string): string {
  return block
    .replace(/`[^`]*`/gu, ' ')
    .replace(/"[^"]*"/gu, ' ')
    .replace(/“[^”]*”/gu, ' ')
    .replace(/\*\*|__/gu, '');
}

const CHECKS_WORD = String.raw`(?:(?:CI|GitHub|required)\s+)?checks?\b`;
const PASSED = String.raw`(?:pass(?:ed|es|ing)?|green|succeeded|successful|success)\b`;
const CLAIM_FORMS: readonly RegExp[] = [
  new RegExp(String.raw`\ball\s+(\d{1,4})\s+${CHECKS_WORD}`, 'giu'),
  new RegExp(String.raw`\b\d{1,4}\s*/\s*(\d{1,4})\s+${CHECKS_WORD}`, 'giu'),
  new RegExp(String.raw`\b\d{1,4}\s+of\s+(\d{1,4})\s+${CHECKS_WORD}`, 'giu'),
  new RegExp(String.raw`\b(\d{1,4})\s+(?:(?:CI|GitHub|required)\s+)?check(?:s|\s+runs?)\b\s*,?\s*(?:(?:are|all|have|were)\s+)*${PASSED}`, 'giu'),
];

interface CountClaim {
  readonly claimed: number;
  readonly excerpt: string;
}

function countClaims(blocks: readonly string[]): CountClaim[] {
  const claims: CountClaim[] = [];
  for (const block of blocks) {
    const prose = claimProse(block);
    const seen: number[] = [];
    for (const form of CLAIM_FORMS) {
      for (const match of prose.matchAll(form)) {
        const start = match.index;
        // One phrase can match two forms ("16/16 checks passed").
        if (seen.some((at) => Math.abs(at - start) < 12)) continue;
        seen.push(start);
        claims.push({ claimed: Number(match[1]), excerpt: match[0].replace(/\s+/gu, ' ').trim() });
      }
    }
  }
  return claims;
}

const PATH_TEXT = String.raw`(?:[\w.@-]+\/)*[\w.@-]+\.test\.[cm]?[jt]sx?`;
const CITATION = new RegExp(String.raw`(?<![\w./@-])(${PATH_TEXT})(?::(\d+))?(?![\w/-])`, 'gu');
const CITATION_TEXT = new RegExp(PATH_TEXT, 'u');
/** A code span that is itself a citation: `path[:line] > name`. */
const SPAN_CITATION = new RegExp(String.raw`^(${PATH_TEXT})(?::(\d+))?(?:\s+[>›]\s+(.+))?$`, 'u');
const NOT_JUDGED = /\b(?:remov|delet|renam|drop)\w*/iu;
const COMMAND_LIKE = /^(?:npx|npm|node|git|gh|vitest|cd|sh|bash)\s|^-/u;
/** What may sit between a citation and the name it introduces: an
 * emphasized name (bold or italic) needs an explicit arrow, a quoted or
 * code-span name may also follow directly or after a dash; a
 * further name may chain from a paired one with "and", "or" or ",". */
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
  readonly names: readonly string[];
}

function cleanName(text: string): string {
  return text.trim().replace(/^(['"“‘])(.*)\1$/su, '$2').replace(/^['"“‘](.*)['"”’]$/su, '$1').trim();
}

/** Code, not a title: a call, an arrow, braces, a statement or assignment. */
const CODE_LIKE = /^[\w.$]+\(|=>|[{};]|\s=\s/u;

function nameShaped(text: string): boolean {
  const words = text.replace(/\.{3}|…/gu, ' ').trim().split(/\s+/u).filter((word) => word !== '');
  return words.length >= MIN_NAME_WORDS && !COMMAND_LIKE.test(text) && !CODE_LIKE.test(text) && !CITATION_TEXT.test(text);
}

/** The gap between two tokens, without the markup around them. */
function joinerBetween(block: string, from: number, to: number): string {
  return block.slice(from, to).replace(/[`*_()[\]\s]/gu, '');
}

/** Blocks that cite a test file AND name a test right after the citation:
 * `path › **name**`, `path:12 "name"`, `` `path > name` ``, and further
 * names chained with "and"/",". */
function citationBlocks(blocks: readonly string[]): CitationBlock[] {
  const out: CitationBlock[] = [];
  for (const block of blocks) {
    if (NOT_JUDGED.test(block)) continue;
    const spans = [...block.matchAll(/`([^`]+)`/gu)].map((match) => ({ start: match.index, end: match.index + match[0].length, text: match[1] as string }));
    const citations: CitationToken[] = [];
    const names: NameToken[] = [];
    const inSpan = (at: number): boolean => spans.some((span) => at > span.start && at < span.end);
    for (const span of spans) {
      const cited = SPAN_CITATION.exec(span.text.trim());
      if (cited === null) continue;
      citations.push({ start: span.start, end: span.end, path: (cited[1] as string).replace(/^\.\//u, ''), line: cited[2] === undefined ? null : Number(cited[2]) });
      if (cited[3] !== undefined) {
        const name = cleanName(cited[3]);
        if (nameShaped(name)) names.push({ start: span.start, end: span.end, name, emphasis: false });
      }
    }
    for (const match of block.matchAll(CITATION)) {
      if (inSpan(match.index)) continue; // inside a span: handled above, or part of a command
      citations.push({ start: match.index, end: match.index + match[0].length, path: (match[1] as string).replace(/^\.\//u, ''), line: match[2] === undefined ? null : Number(match[2]) });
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
      for (const match of block.matchAll(pattern)) {
        if (!pattern.source.startsWith('`') && inSpan(match.index)) continue;
        const name = cleanName(match[1] as string);
        if (!nameShaped(name) || SPAN_CITATION.test(name)) continue;
        candidates.push({ start: match.index, end: match.index + match[0].length, name, emphasis });
      }
    }
    candidates.sort((left, right) => left.start - right.start);
    // A candidate is a cited name only when it sits right after a citation,
    // or chains from a name already paired. (A name BEFORE a path is not
    // read: "the comment says X (path:12)" quotes text, not a test.) Each
    // paired name remembers the citation it hangs from.
    // A `path > name` span already carries its name: only a chained name
    // ("and", ",") may follow it.
    const anchors: { readonly token: Token; readonly citation: CitationToken; readonly name: boolean }[] =
      citations.map((citation) => ({ token: citation, citation, name: names.some((name) => name.start === citation.start) }));
    const anchored = new Set<CitationToken>(citations.filter((citation) => names.some((name) => name.start === citation.start)));
    for (const candidate of candidates) {
      const before = anchors.filter((anchor) => anchor.token.end <= candidate.start).sort((left, right) => right.token.end - left.token.end)[0];
      if (before === undefined) continue;
      const gap = joinerBetween(block, before.token.end, candidate.start);
      const paired = before.name
        ? CHAIN_JOINER.test(gap)
        : (candidate.emphasis ? EMPHASIS_JOINER : QUOTE_JOINER).test(gap);
      if (!paired) continue;
      names.push(candidate);
      anchors.push({ token: candidate, citation: before.citation, name: true });
      anchored.add(before.citation);
    }
    if (citations.length === 0 || names.length === 0) continue;
    out.push({ citations, anchored: [...anchored], names: [...new Set(names.map((entry) => entry.name))] });
    if (out.length >= MAX_CITATION_BLOCKS) break;
  }
  return out;
}

/** Source text with the common string escapes undone, so a title written
 * `'doesn\'t'` matches the name `doesn't`. */
function unescapedSource(source: string): string {
  return source.replace(/\\(['"`\\])/gu, '$1');
}

/** Titles the file declares with it/test/describe (first string argument). */
function declaredTitles(source: string): string[] {
  const titles: string[] = [];
  const pattern = /\b(?:it|test|describe|suite)(?:\.[A-Za-z]+)*(?:\([^()]*\))?\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/gu;
  for (const match of source.matchAll(pattern)) titles.push((match[2] as string).replace(/\\(.)/gu, '$1'));
  return titles;
}

function nameOccurs(name: string, source: string): boolean {
  const text = unescapedSource(source);
  if (text.includes(name)) return true;
  // An abbreviated name ("A1 #554 … expected 3 to be 2"): the elided text
  // may carry an error message, so one fragment occurring is enough.
  if (/…|\.{3}/u.test(name)) {
    return name.split(/…|\.{3}/u).map((part) => part.trim()).filter((part) => part !== '').some((fragment) => text.includes(fragment));
  }
  const segments = name.split(/\s+[>›]\s+/u).map((part) => part.trim()).filter((part) => part !== '');
  if (segments.length > 1 && segments.every((segment) => text.includes(segment))) return true;
  // A full vitest name is "suite title test title": its tail is a title.
  return declaredTitles(source).some((title) => title.length >= 8 && name.endsWith(title));
}

function short(text: string, max = 120): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** `pr-body-ci-count` alone: needs no repository read. */
export function checkPrBodyCiCount(input: Pick<PrEvidenceInput, 'body' | 'rollup' | 'head'>): {
  readonly findings: readonly PrEvidenceFinding[];
  readonly ciClaims: number;
} {
  if (input.rollup === null) return { findings: [], ciClaims: 0 };
  const rollup = input.rollup;
  const at = input.head === undefined || input.head === null ? 'the head' : `head ${input.head}`;
  const claims = countClaims(proseBlocks(input.body));
  const wrong = new Map<number, string>();
  for (const claim of claims) {
    if (claim.claimed !== rollup.checkCount && !wrong.has(claim.claimed)) wrong.set(claim.claimed, claim.excerpt);
  }
  const findings = [...wrong].map(([claimed, excerpt]): PrEvidenceFinding => ({
    check: 'pr-body-ci-count',
    detail: `the PR body claims ${claimed} CI checks ("${short(excerpt)}"), but the recorded green rollup at ${rollup.sha ?? at} holds ${rollup.checkCount} check runs — correct the body (gh pr edit) to the recorded count, then request the review again`,
  }));
  return { findings, ciClaims: claims.length };
}

/** `pr-body-cited-test` alone. Throws when `readFile`/`findFiles` does. */
export function checkPrBodyCitedTests(input: Omit<PrEvidenceInput, 'rollup'>): {
  readonly findings: readonly PrEvidenceFinding[];
  readonly citations: number;
} {
  const findings: PrEvidenceFinding[] = [];
  const at = input.head === undefined || input.head === null ? 'the head' : `head ${input.head}`;
  let citations = 0;
  const files = new Map<string, string | null>();
  const read = (path: string): string | null => {
    if (!files.has(path)) {
      const text = input.readFile(path);
      files.set(path, text === null ? null : text.slice(0, MAX_TEST_FILE_CHARS));
    }
    return files.get(path) ?? null;
  };
  /** Repo paths a citation names: itself, or a bare file name's matches
   * (null when a bare name cannot be resolved here). */
  const resolve = (path: string): readonly string[] | null => {
    if (path.includes('/')) return [path];
    return input.findFiles === undefined ? null : input.findFiles(path);
  };
  for (const entry of citationBlocks(proseBlocks(input.body))) {
    const existing = new Map<string, string>();
    for (const citation of entry.citations) {
      for (const path of resolve(citation.path) ?? []) {
        const text = read(path);
        if (text !== null) existing.set(path, text);
      }
    }
    for (const citation of entry.anchored) {
      const paths = resolve(citation.path);
      if (paths === null) continue;
      citations += 1;
      const present = paths.filter((path) => existing.has(path));
      if (present.length === 0) {
        findings.push({
          check: 'pr-body-cited-test',
          detail: `the PR body cites ${citation.path} next to a test name, but no such test file exists at ${at} — cite the file the test lives in`,
        });
        continue;
      }
      if (citation.line !== null && present.length === 1) {
        const text = existing.get(present[0] as string) as string;
        const lineCount = text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
        if (citation.line < 1 || citation.line > lineCount) {
          findings.push({
            check: 'pr-body-cited-test',
            detail: `the PR body cites ${citation.path}:${citation.line}, but that file has ${lineCount} lines at ${at} — cite the line the test is on`,
          });
        }
      }
    }
    if (existing.size === 0) continue;
    for (const name of entry.names) {
      if ([...existing.values()].some((text) => nameOccurs(name, text))) continue;
      findings.push({
        check: 'pr-body-cited-test',
        detail: `the PR body cites the test "${short(name)}" in ${[...existing.keys()].join(', ')}, but no test by that name exists there at ${at} — quote the test's real name`,
      });
    }
  }
  return { findings, citations };
}

/** Run both checks over one PR body. */
export function checkPrEvidence(input: PrEvidenceInput): PrEvidenceResult {
  const count = checkPrBodyCiCount(input);
  const cited = checkPrBodyCitedTests(input);
  return { findings: [...count.findings, ...cited.findings], ciClaims: count.ciClaims, citations: cited.citations };
}
