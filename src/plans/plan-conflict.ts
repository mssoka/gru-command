import { createHash } from 'node:crypto';
import { hasRefusedReasonChars } from '../notifications/owner-language.js';
import type { Snapshot } from '../intake/types.js';

/**
 * A heist that finds its plan can't be built as written (#693 phase 6,
 * docs/PLAN-ROOM.md "When the work and the plan disagree"). Its minion, or
 * Gru for it, reports the part of the plan by the id its briefing lists,
 * the plan's own words it disagrees with, what is so instead and the proof.
 *
 * GC holds every report to the same mechanical checks, whoever sends it:
 * the part must be one of the job's frozen slice, with the bytes the job
 * was given, and the quote must be a verbatim run of that part's text. A
 * report that passes is data: it reaches Margo fenced and the owner only as
 * evidence, never as the card's words.
 */

/** What a report came to. */
export interface PlanConflictOutcome {
  readonly planId: string;
  /** The conflict's card key. */
  readonly key: string;
  readonly reportId: string;
  /** `carded`: its card is in the deck; `waiting`: for a place in it;
   * `decided`: the owner answered it; `answered`: Margo found the plan
   * answers it, and the card is closed. */
  readonly state: 'carded' | 'waiting' | 'decided' | 'answered';
  /** Margo's answer from the plan, when `state` is `answered`. */
  readonly planAnswer: Pick<PlanConflictAnswer, 'part' | 'quote' | 'words'> | null;
  /** The owner's decision, when `state` is `decided`: what they chose, their
   * note, and whether they kept the plan as it is. */
  readonly decision: { readonly says: string; readonly note: string | null; readonly leave: boolean } | null;
  /** Reports this heist may still make for this approval of it. */
  readonly reportsLeft: number;
  /** True when this same report was recorded before. */
  readonly again: boolean;
}

/** The events a conflict leaves: its report, join, reading, decision from
 * the plan, owner decision, hold, resume and later amendment. */
export const PLAN_CONFLICT_REPORTED_EVENT = 'plan.conflict-reported';
export const PLAN_CONFLICT_JOINED_EVENT = 'plan.conflict-joined';
export const PLAN_CONFLICT_DECIDED_EVENT = 'plan.conflict-decided';
export const PLAN_CONFLICT_ANSWERED_EVENT = 'plan.conflict-answered';
export const PLAN_CONFLICT_HELD_EVENT = 'plan.conflict-held';
export const PLAN_CONFLICT_RESUMED_EVENT = 'plan.conflict-resumed';
export const PLAN_BUILD_AMENDED_EVENT = 'plan.build-amended';

/** The hold on a plan heist that reported a conflict and ended its turn
 * (#693 phase 6): the job waits for the conflict to be decided and carried
 * out, not for review. `owner`: the owner decides on the Plan page; `gc`:
 * GC is carrying out the decision. */
export interface PlanConflictHold {
  readonly planId: string;
  readonly key: string;
  readonly jobId: string;
  readonly heist: string;
  readonly title: string;
  readonly part: string;
  readonly label: string;
  readonly reason: string;
  readonly heldBy: 'owner' | 'gc';
}

/** Who reported it, as the owner reads it: the heist's minion, or Gru for it. */
export function reportedBy(report: Pick<PlanConflictReport, 'by' | 'title'>): string {
  return report.by === 'gru' ? `Gru (for ${report.title})` : `${report.title}'s minion`;
}

/** How a report turn ended: Margo worded the card or answered from the
 * plan, or her reading failed, was refused, or had nothing left to read. */
export type PlanConflictReadOutcome = 'worded' | 'answered' | 'failed' | 'refused' | 'skipped';

/** Margo's answer from the plan to a conflict (`plan.conflict-answered`). */
export interface PlanConflictAnswer {
  readonly key: string;
  readonly reportId: string;
  readonly part: string;
  readonly quote: string;
  readonly words: string;
  readonly seq: number;
}

/** Text a report carries, each field: a quote, what is so, a proposal. */
export const PLAN_CONFLICT_TEXT_MAX_CHARS = 2_000;
/** The proof: files with lines, or a command's output. */
export const PLAN_CONFLICT_PROOF_MAX_BYTES = 8 * 1024;
/** Conflict cards open at once in one plan, outside the deck's eight, so a
 * conflict never waits behind parked questions. Reports beyond wait in
 * order for a place. */
export const PLAN_CONFLICT_OPEN_MAX = 4;
/** Reports one heist may make for one approval of it (one job). A minion
 * that disagrees with the plan in more places stops, and the owner talks it
 * over with Margo: one talk, not ten cards. */
export const PLAN_CONFLICT_REPORTS_PER_JOB = 3;

export type PlanConflictErrorCode =
  | 'plan_conflict_invalid'
  | 'plan_conflict_job'
  | 'plan_conflict_ended'
  | 'plan_conflict_not_plan'
  | 'plan_conflict_part'
  | 'plan_conflict_quote'
  | 'plan_conflict_limit'
  | 'plan_conflict_decided';

const STATUS: Readonly<Record<PlanConflictErrorCode, number>> = {
  plan_conflict_invalid: 400,
  plan_conflict_job: 404,
  plan_conflict_ended: 409,
  plan_conflict_not_plan: 409,
  plan_conflict_part: 409,
  plan_conflict_quote: 409,
  plan_conflict_limit: 409,
  plan_conflict_decided: 409,
};

/** A refused report, by a stable name, with what to do instead. */
export class PlanConflictError extends Error {
  readonly status: number;
  constructor(readonly code: PlanConflictErrorCode, message: string) {
    super(message);
    this.name = 'PlanConflictError';
    this.status = STATUS[code];
  }
}

/** Who filed it: the heist's own minion (its job token), or Gru for it
 * (the instance token), when the report came another way. */
export type PlanConflictReporter = 'minion' | 'gru';

export interface PlanConflictReportInput {
  /** The part, by the id the briefing's provenance lists: `requirement-R3`,
   * `step-add-item`, `decision-data-storage`, `assumption-sync-speed`,
   * `heist-quick-add` or `how`. */
  readonly part: string;
  /** The plan's own words the work disagrees with, verbatim. */
  readonly says: string;
  /** What is so instead. */
  readonly instead: string;
  /** Files at the job's head with lines, or a command's output. */
  readonly proof: string;
  readonly proposal: string | null;
}

function refuse(message: string): never {
  throw new PlanConflictError('plan_conflict_invalid', message);
}

function reportText(value: unknown, what: string, max: number): string {
  if (typeof value !== 'string') refuse(`${what} must be a string`);
  const normal = value.replaceAll('\r\n', '\n');
  if (hasRefusedReasonChars(normal)) refuse(`${what} must not contain control or text-direction characters (tab and line break aside)`);
  const trimmed = normal.trim();
  if (trimmed === '') refuse(`${what} must not be blank`);
  if (trimmed.length > max) refuse(`${what} must be at most ${max} characters`);
  return trimmed;
}

/** Strict parse of a report's body. */
export function parsePlanConflictReport(value: unknown): PlanConflictReportInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) refuse('the report must be a JSON object');
  const raw = value as Record<string, unknown>;
  const allowed = ['part', 'says', 'instead', 'proof', 'proposal'];
  const unknown = Object.keys(raw).find((key) => !allowed.includes(key));
  if (unknown !== undefined) refuse(`the report has an unknown field "${unknown.slice(0, 40)}" (allowed: ${allowed.join(', ')})`);
  const part = raw['part'];
  if (typeof part !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/u.test(part)) {
    refuse('part must be the id of a part of the plan as your briefing\'s provenance lists it, such as "requirement-R3" or "step-add-item"');
  }
  const proof = reportText(raw['proof'], 'proof', PLAN_CONFLICT_PROOF_MAX_BYTES);
  if (Buffer.byteLength(proof) > PLAN_CONFLICT_PROOF_MAX_BYTES) refuse(`proof must be at most ${PLAN_CONFLICT_PROOF_MAX_BYTES} bytes: quote the lines that show it, not whole files`);
  return {
    part,
    says: reportText(raw['says'], 'says', PLAN_CONFLICT_TEXT_MAX_CHARS),
    instead: reportText(raw['instead'], 'instead', PLAN_CONFLICT_TEXT_MAX_CHARS),
    proof,
    proposal: raw['proposal'] === undefined || raw['proposal'] === null ? null : reportText(raw['proposal'], 'proposal', PLAN_CONFLICT_TEXT_MAX_CHARS),
  };
}

/** Words compared as the owner reads them: line breaks and runs of spaces
 * are one space, so a quote may wrap where the plan does not. */
export function quoteWords(text: string): string {
  return text.replaceAll('\r\n', '\n').replace(/\s+/gu, ' ').trim();
}

/** The parts of the plan one job was handed: its plan and version, and
 * each part's id with the sha256 of the bytes it was given. Null when the
 * briefing is not a plan heist's. */
export interface JobPlanSlice {
  readonly planId: string;
  readonly revision: number;
  /** The heist's key in the plan. */
  readonly heist: string;
  readonly title: string;
  readonly parts: ReadonlyMap<string, string>;
}

const LOCATOR = /^plan:([^@/]+)@(\d+)\/(.+)$/u;

/** Read a briefing for its slice of a plan. A briefing that is not JSON, or
 * names no plan part, is no plan heist's (null). */
export function jobPlanSlice(briefing: string | null): JobPlanSlice | null {
  if (briefing === null) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(briefing); } catch { return null; }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const body = parsed as { readonly plan?: unknown; readonly heist?: { readonly id?: unknown; readonly title?: unknown }; readonly provenance?: { readonly snapshots?: unknown } };
  if (typeof body.plan !== 'object' || body.plan === null) return null;
  const snapshots = body.provenance?.snapshots;
  if (!Array.isArray(snapshots)) return null;
  let planId: string | null = null;
  let revision: number | null = null;
  const parts = new Map<string, string>();
  for (const snapshot of snapshots as readonly Partial<Snapshot>[]) {
    if (snapshot.kind !== 'plan' || typeof snapshot.locator !== 'string' || typeof snapshot.id !== 'string' || typeof snapshot.sha256 !== 'string') continue;
    const match = LOCATOR.exec(snapshot.locator);
    if (match === null) continue;
    const [, plan, version] = match as unknown as readonly [string, string, string];
    if ((planId !== null && planId !== plan) || (revision !== null && revision !== Number(version))) {
      throw new Error(`a briefing's plan parts name two plan versions (${planId}@${revision}, ${plan}@${version})`);
    }
    planId = plan;
    revision = Number(version);
    parts.set(snapshot.id, snapshot.sha256);
  }
  const heist = body.heist;
  if (planId === null || revision === null || typeof heist?.id !== 'string' || typeof heist.title !== 'string') return null;
  return { planId, revision, heist: heist.id, title: heist.title, parts };
}

/** A part of the plan as the owner names it on a card. */
export function partLabel(snapshot: Pick<Snapshot, 'id' | 'raw'>): string {
  const value = JSON.parse(snapshot.raw) as Record<string, unknown>;
  const words = (key: string): string => {
    const text = value[key];
    if (typeof text !== 'string') return snapshot.id;
    const flat = quoteWords(text);
    return flat.length > 80 ? `${flat.slice(0, 79)}…` : flat;
  };
  if (snapshot.id === 'how') return 'How it is built';
  if (snapshot.id.startsWith('requirement-')) return typeof value['id'] === 'string' ? value['id'] : snapshot.id;
  if (snapshot.id.startsWith('step-')) return `the step “${words('title')}”`;
  if (snapshot.id.startsWith('decision-')) return `the answer to “${words('question')}”`;
  if (snapshot.id.startsWith('assumption-')) return `the assumption “${words('says')}”`;
  if (snapshot.id.startsWith('heist-')) return `the heist “${words('title')}”`;
  return snapshot.id;
}

/** Every text a part carries, as its briefing gave it: a step's title, sub
 * and what; an answer's question, answer and note; a heist's goal, verify
 * and reasons. A quote must lie within one of them. */
export function partTexts(snapshot: Pick<Snapshot, 'id' | 'raw' | 'text'>): readonly string[] {
  const raw = JSON.parse(snapshot.raw) as unknown;
  const record = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const strings = (...keys: readonly string[]): string[] => keys.flatMap((key) => (typeof record[key] === 'string' ? [record[key] as string] : []));
  const out = ((): string[] => {
    if (snapshot.id.startsWith('requirement-')) return strings('text');
    if (snapshot.id.startsWith('step-')) return strings('title', 'sub', 'what');
    if (snapshot.id.startsWith('decision-')) return strings('question', 'answer', 'note');
    if (snapshot.id.startsWith('assumption-')) return strings('says');
    if (snapshot.id.startsWith('heist-')) return strings('title', 'goal', 'verify', 'because');
    return [snapshot.text];
  })();
  return out.filter((text) => text.trim() !== '');
}

/** Whether `says` is a verbatim run of the part's words, line breaks and
 * runs of spaces aside. */
export function partSays(snapshot: Pick<Snapshot, 'id' | 'raw' | 'text'>, says: string): boolean {
  const quote = quoteWords(says);
  return quote !== '' && partTexts(snapshot).some((text) => quoteWords(text).includes(quote));
}

/** What the plan says in a part, for the card: GC's own quote of the
 * version the heist was built from, never the report's. */
export const PLAN_SAYS_MAX_CHARS = 4_000;
export function planSaysOf(snapshot: Pick<Snapshot, 'id' | 'raw' | 'text'>): string {
  let words = snapshot.text;
  if (snapshot.id.startsWith('step-')) {
    const step = JSON.parse(snapshot.raw) as { readonly title?: unknown; readonly sub?: unknown; readonly what?: unknown };
    words = [step.title, step.sub, step.what].filter((text): text is string => typeof text === 'string' && text.trim() !== '').join('\n');
  }
  return words.length > PLAN_SAYS_MAX_CHARS ? `${words.slice(0, PLAN_SAYS_MAX_CHARS - 1)}…` : words;
}

/** One card per contradiction: the same part and the same words are the
 * same conflict, whichever heist runs into it. The key is a card key
 * (a lowercase slug of at most 64 characters). */
export function planConflictKey(part: string, says: string): string {
  const slug = part.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 40).replace(/-+$/u, '');
  const hash = createHash('sha256').update(quoteWords(says)).digest('hex').slice(0, 12);
  return `conflict-${slug === '' ? 'part' : slug}-${hash}`;
}

/** One stored report (`plan.conflict-reported`), read back. */
export interface PlanConflictReport {
  readonly reportId: string;
  readonly planId: string;
  readonly key: string;
  readonly jobId: string;
  readonly heist: string;
  readonly title: string;
  readonly by: PlanConflictReporter;
  readonly part: string;
  readonly revision: number;
  readonly says: string;
  readonly instead: string;
  readonly proof: string;
  readonly proposal: string | null;
  readonly at: string;
  /** Its place in the ledger's events: what came before and after it. */
  readonly seq: number;
}

/** A stored report event's payload, every field checked. */
export function planConflictReportOf(payload: unknown, ts: string, seq: number): PlanConflictReport {
  const raw = (typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? payload : {}) as Record<string, unknown>;
  const text = (key: string): string => {
    const value = raw[key];
    if (typeof value !== 'string' || value === '') throw new Error(`a plan.conflict-reported event has no ${key}`);
    return value;
  };
  const revision = raw['revision'];
  const by = raw['by'];
  const proposal = raw['proposal'];
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || (by !== 'minion' && by !== 'gru') || (proposal !== null && typeof proposal !== 'string')) {
    throw new Error('a plan.conflict-reported event is malformed');
  }
  return {
    reportId: text('reportId'), planId: text('planId'), key: text('key'), jobId: text('jobId'), heist: text('heist'), title: text('title'), by,
    part: text('part'), revision, says: text('says'), instead: text('instead'), proof: text('proof'), proposal, at: ts, seq,
  };
}

/** A conflict as its reports tell it: the part and words, the heists that
 * ran into it, oldest report first. */
export interface PlanConflict {
  readonly key: string;
  readonly part: string;
  readonly revision: number;
  readonly says: string;
  readonly reports: readonly PlanConflictReport[];
  readonly firstAt: string;
}

/** Fold one plan's reports, oldest first, into its conflicts, in the order
 * they were first reported. */
export function foldPlanConflicts(reports: readonly PlanConflictReport[]): readonly PlanConflict[] {
  const byKey = new Map<string, PlanConflictReport[]>();
  for (const report of reports) {
    const list = byKey.get(report.key);
    if (list === undefined) byKey.set(report.key, [report]);
    else list.push(report);
  }
  return [...byKey.entries()].map(([key, list]) => {
    const first = list[0]!;
    return { key, part: first.part, revision: first.revision, says: first.says, reports: list, firstAt: first.at };
  });
}
