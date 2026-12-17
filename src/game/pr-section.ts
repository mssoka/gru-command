import type { TestChecklistView } from './checklist-types.js';
import { renderChecklistSummary } from './checklist-render.js';

/** Host-owned PR description section markers (issue #746). Everything
 * between them is GC's; PR-body evidence checks strip these host sections
 * before reading claims. */
export const CHECKLIST_SECTION_BEGIN = '<!-- gc-test-checklist:begin (written by Gru Command; edits inside are replaced) -->';
export const CHECKLIST_SECTION_END = '<!-- gc-test-checklist:end -->';
const MEDIA_BEGIN = '<!-- gc-media:begin (written by Gru Command; edits inside are replaced) -->';
export const MEDIA_SECTION_END = '<!-- gc-media:end -->';

export interface LineSpan {
  readonly start: number;
  readonly end: number;
}

/** Marker lines outside fenced code blocks (same discipline as the PR
 * media markers: a marker quoted in a fence is not a marker). */
function markerSpans(body: string, begin: string, end: string): { begins: LineSpan[]; ends: LineSpan[] } {
  const begins: LineSpan[] = [];
  const ends: LineSpan[] = [];
  let offset = 0;
  let fence: string | null = null;
  for (const raw of body.split('\n')) {
    const start = offset;
    const finish = start + raw.length;
    offset = finish + 1;
    const line = raw.replace(/\r$/u, '').trim();
    const fenceOpen = /^(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence === null && fenceOpen !== null && !(fenceOpen[1]!.startsWith('`') && fenceOpen[2]!.includes('`'))) {
      fence = fenceOpen[1]!;
      continue;
    }
    if (fence !== null) {
      if (new RegExp(`^${fence[0]}{${fence.length},}\\s*$`, 'u').test(line)) fence = null;
      continue;
    }
    if (line === begin) begins.push({ start, end: finish });
    else if (line === end) ends.push({ start, end: finish });
  }
  return { begins, ends };
}

/** The checklist section's span, null when none, 'damaged' when the markers
 * do not form exactly one ordered pair. */
export function findChecklistSection(body: string): LineSpan | null | 'damaged' {
  const { begins, ends } = markerSpans(body, CHECKLIST_SECTION_BEGIN, CHECKLIST_SECTION_END);
  if (begins.length === 0 && ends.length === 0) return null;
  if (begins.length !== 1 || ends.length !== 1 || ends[0]!.start < begins[0]!.end) return 'damaged';
  return { start: begins[0]!.start, end: ends[0]!.end };
}

/** The rendered host-owned PR section for one checklist view. */
export function renderChecklistPrSection(view: TestChecklistView): string {
  const text = renderChecklistSummary(view)
    .replace(/<!--/gu, '&lt;!--')
    .replace(/-->/gu, '--&gt;');
  return `${CHECKLIST_SECTION_BEGIN}\n${text}\n${CHECKLIST_SECTION_END}`;
}

/** Remove stray/damaged checklist marker lines (and a damaged marker range)
 * while leaving every byte outside the host section untouched. Fence-aware. */
function stripDamagedChecklistMarkers(body: string): { text: string; removed: boolean } {
  const spans = markerSpans(body, CHECKLIST_SECTION_BEGIN, CHECKLIST_SECTION_END);
  if (spans.begins.length === 0 && spans.ends.length === 0) return { text: body, removed: false };
  // A damaged section's range is from the first begin to the last end after
  // it; stray orphan markers are dropped by line only.
  const firstBegin = spans.begins[0];
  const lastEnd = spans.ends.at(-1);
  const range = firstBegin !== undefined && lastEnd !== undefined && lastEnd.end >= firstBegin.start
    ? { start: firstBegin.start, end: lastEnd.end }
    : null;
  const all = [...spans.begins, ...spans.ends].sort((left, right) => left.start - right.start);
  const edits: { start: number; end: number }[] = range === null ? all : [range];
  if (range !== null) {
    for (const span of all) {
      if (span.start >= range.start && span.end <= range.end) continue;
      edits.push(span);
    }
  }
  let out = body;
  for (const span of edits.sort((left, right) => right.start - left.start)) {
    // Also consume the line break after a removed marker line when present.
    let end = span.end;
    if (end < out.length && out[end] === '\n') end += 1;
    out = `${out.slice(0, span.start)}${out.slice(end)}`;
  }
  return { text: out, removed: true };
}

/** Idempotently place the checklist section in the description: replace an
 * existing section in place, append when absent, and repair damaged markers
 * by dropping the malformed host block and appending a clean one. Bytes
 * outside the host section are preserved. */
export function spliceChecklistSection(body: string, section: string): string {
  const span = findChecklistSection(body);
  if (span !== null && span !== 'damaged') {
    return `${body.slice(0, span.start)}${section}${body.slice(span.end)}`;
  }
  const cleaned = span === 'damaged' ? stripDamagedChecklistMarkers(body).text : body;
  const base = cleaned.replace(/\s+$/u, '');
  return base === '' ? section : `${base}\n\n${section}`;
}

/** Blank the content of GC host sections (test checklist and PR media) for
 * PR-body evidence parsing, preserving newlines so line numbers stay true. */
export function stripHostSections(body: string): string {
  const markers = new Set([CHECKLIST_SECTION_BEGIN, CHECKLIST_SECTION_END, MEDIA_BEGIN, MEDIA_SECTION_END]);
  const lines = body.split('\n');
  let fence: string | null = null;
  let inHost = false;
  const blank = (line: string): string => line.replace(/[^\r]/gu, ' ');
  const out = lines.map((raw) => {
    const line = raw.replace(/\r$/u, '').trim();
    const fenceOpen = /^(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence === null && fenceOpen !== null && !(fenceOpen[1]!.startsWith('`') && fenceOpen[2]!.includes('`'))) {
      fence = fenceOpen[1]!;
      return inHost ? blank(raw) : raw;
    }
    if (fence !== null) {
      if (new RegExp(`^${fence[0]}{${fence.length},}\\s*$`, 'u').test(line)) fence = null;
      return inHost ? blank(raw) : raw;
    }
    if (raw.trim() === CHECKLIST_SECTION_BEGIN || raw.trim() === MEDIA_BEGIN) {
      inHost = true;
      return blank(raw);
    }
    if (inHost) {
      if (raw.trim() === CHECKLIST_SECTION_END || raw.trim() === MEDIA_SECTION_END) inHost = false;
      return blank(raw);
    }
    if (markers.has(raw.trim())) return blank(raw);
    return raw;
  });
  return out.join('\n');
}
