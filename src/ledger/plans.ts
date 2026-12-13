import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { assertOwnerPlainText } from '../notifications/owner-language.js';
import { boundedString, parseDecisionOptions, type NotificationDecisionOption } from './notification-decision.js';

/**
 * Plan room (#693) — durable vocabulary and persistence for planning a
 * project inside GC: a plan, its Blueprint (one living document, kept as
 * numbered revisions) and the deck of questions the planner asks the owner.
 *
 * This module owns the three `plan*` tables' rows, the write-boundary
 * parsers and the answer rules; the state changes themselves are `LedgerApi`
 * transactions (row + event together). See docs/PLAN-ROOM.md.
 *
 * A question is identified by a key the planner chooses (`data-storage`),
 * unique within its plan. That key is what makes "never asked twice" a
 * storage rule: asking an answered key again returns the stored answer as a
 * conflict, not a second card.
 */

export const PLAN_STATUSES = ['planning', 'archived'] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export const PLAN_CARD_KINDS = ['options', 'keep', 'open'] as const;
/** `options`: pick one of 2-4. `keep`: the planner assumed something; keep
 * it or change it. `open`: the owner's own words. */
export type PlanCardKind = (typeof PLAN_CARD_KINDS)[number];

export const PLAN_QUESTION_STATUSES = ['open', 'answered', 'withdrawn'] as const;
export type PlanQuestionStatus = (typeof PLAN_QUESTION_STATUSES)[number];

/** A deck is short by rule, not by hope: past this many unanswered cards the
 * planner is told to decide the rest herself and mark them as assumptions. */
export const MAX_OPEN_PLAN_QUESTIONS = 8;
export const PLAN_NAME_MAX_CHARS = 80;
export const PLAN_BLUEPRINT_MAX_CHARS = 200_000;
export const PLAN_NOTE_MAX_CHARS = 1_000;
export const PLAN_ANSWER_TEXT_MAX_CHARS = 2_000;

const PLAN_ID = /^plan-[0-9a-f]{12}$/;
const QUESTION_KEY = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type PlanErrorCode =
  | 'plan_invalid'
  | 'plan_not_found'
  | 'plan_archived'
  | 'revision_conflict'
  | 'question_not_found'
  | 'question_answered'
  | 'question_withdrawn'
  | 'deck_full';

const PLAN_ERROR_STATUS: Readonly<Record<PlanErrorCode, number>> = {
  plan_invalid: 400,
  plan_not_found: 404,
  plan_archived: 409,
  revision_conflict: 409,
  question_not_found: 404,
  question_answered: 409,
  question_withdrawn: 409,
  deck_full: 409,
};

/** A refused plan write. `code` is the stable machine name a caller branches
 * on; the message says what to do instead. */
export class PlanError extends Error {
  readonly status: number;
  constructor(readonly code: PlanErrorCode, message: string) {
    super(message);
    this.name = 'PlanError';
    this.status = PLAN_ERROR_STATUS[code];
  }
}

export interface PlanRecord {
  readonly id: string;
  readonly name: string;
  /** The managed repository this plan is for, or null for a project that
   * has no repository yet. */
  readonly repo: string | null;
  readonly status: PlanStatus;
  /** 0 until the planner writes the first Blueprint. */
  readonly blueprintRevision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PlanSummary extends PlanRecord {
  readonly openQuestions: number;
}

export interface PlanBlueprint {
  readonly planId: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly body: string;
}

export interface PlanCard {
  readonly kind: PlanCardKind;
  readonly question: string;
  readonly context: string;
  /** A short label for why this card exists ("hard to undo later"). */
  readonly tag: string | null;
  /** `options` cards only; empty otherwise. */
  readonly options: readonly NotificationDecisionOption[];
  /** `options` cards only: the planner's pick, always one of `options`. */
  readonly recommendedOption: string | null;
  /** Why the planner picks or assumed it. Required on `options` cards. */
  readonly recommendation: string | null;
  /** `keep` cards only: the thing the planner assumed. */
  readonly keep: string | null;
}

export type PlanAnswer =
  | { readonly kind: 'option'; readonly optionId: string }
  /** The owner hands the choice back: the planner's pick (or her assumption)
   * stands, recorded as an assumption the owner can overturn. */
  | { readonly kind: 'your-call' }
  | { readonly kind: 'keep' }
  | { readonly kind: 'change'; readonly text: string }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'nothing' };

export interface PlanQuestion {
  readonly planId: string;
  readonly key: string;
  /** Asking order within the plan, from 1. */
  readonly seq: number;
  readonly status: PlanQuestionStatus;
  readonly card: PlanCard;
  readonly answer: PlanAnswer | null;
  /** The owner's own words attached to the answer. */
  readonly note: string | null;
  readonly askedAt: string;
  readonly answeredAt: string | null;
  /** Set while the owner has put an unanswered card to the back of the deck. */
  readonly parkedAt: string | null;
}

export interface PlanView {
  readonly plan: PlanRecord;
  readonly blueprint: PlanBlueprint | null;
  readonly questions: readonly PlanQuestion[];
}

type Row = Record<string, unknown>;

function invalid(error: unknown): PlanError {
  return new PlanError('plan_invalid', error instanceof Error ? error.message : String(error));
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PlanError('plan_invalid', `${what} must be an object`);
  }
  return value as Record<string, unknown>;
}

function onlyKeys(raw: Record<string, unknown>, allowed: readonly string[], what: string): void {
  const unknown = Object.keys(raw).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    throw new PlanError('plan_invalid', `${what} has an unknown field "${unknown}" (allowed: ${allowed.join(', ')})`);
  }
}

function optionalText(value: unknown, what: string, max: number, allowNewlines = false): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  return boundedString(value, what, max, { allowNewlines });
}

export function newPlanId(): string {
  return `plan-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

export function assertPlanId(id: string): void {
  if (!PLAN_ID.test(id)) throw new PlanError('plan_not_found', `plan "${id}" not found`);
}

export function assertQuestionKey(key: string): void {
  if (!QUESTION_KEY.test(key)) {
    throw new PlanError('plan_invalid', `question key "${key}" must be a lowercase slug (a-z, 0-9, hyphen), at most 64 characters`);
  }
}

export interface PlanCreateInput {
  readonly name: string;
  readonly repo: string | null;
}

/** Strict parse of a new plan. `isManagedRepo` is the instance's own list:
 * a plan can only be tied to a repository GC already manages. */
export function parsePlanCreate(value: unknown, isManagedRepo: (name: string) => boolean): PlanCreateInput {
  const raw = record(value, 'plan');
  onlyKeys(raw, ['name', 'repo'], 'plan');
  try {
    const name = boundedString(raw['name'], 'plan name', PLAN_NAME_MAX_CHARS);
    const repo = optionalText(raw['repo'], 'plan repo', 128);
    if (repo !== null && !isManagedRepo(repo)) {
      throw new Error(`plan repo "${repo}" is not one of this instance's managed repositories; leave it out for a project that has no repository yet`);
    }
    return { name, repo };
  } catch (error) {
    throw invalid(error);
  }
}

export interface PlanQuestionInput {
  readonly key: string;
  readonly card: PlanCard;
}

/** Strict parse of one card at the write boundary: a malformed or
 * machine-worded card is a loud planner bug, never something the owner is
 * shown. */
export function parsePlanQuestion(value: unknown): PlanQuestionInput {
  const raw = record(value, 'question');
  onlyKeys(raw, ['key', 'kind', 'question', 'context', 'tag', 'options', 'recommendedOption', 'recommendation', 'keep'], 'question');
  const key = typeof raw['key'] === 'string' ? raw['key'] : '';
  assertQuestionKey(key);
  const what = `question "${key}"`;
  const kind = raw['kind'];
  if (!PLAN_CARD_KINDS.includes(kind as PlanCardKind)) {
    throw new PlanError('plan_invalid', `${what} kind must be one of ${PLAN_CARD_KINDS.join(', ')}`);
  }
  try {
    const question = boundedString(raw['question'], `${what} question`, 300);
    const context = boundedString(raw['context'], `${what} context`, 600, { allowNewlines: true });
    const tag = optionalText(raw['tag'], `${what} tag`, 40);
    const recommendation = optionalText(raw['recommendation'], `${what} recommendation`, 300);
    assertOwnerPlainText(`${what} question`, question);
    assertOwnerPlainText(`${what} context`, context);
    if (tag !== null) assertOwnerPlainText(`${what} tag`, tag);
    if (recommendation !== null) assertOwnerPlainText(`${what} recommendation`, recommendation);
    const base = { question, context, tag, recommendation };
    if (kind === 'options') {
      if (raw['keep'] !== undefined && raw['keep'] !== null) throw new Error(`${what}: only a keep card carries "keep"`);
      const options = parseDecisionOptions(raw['options']);
      if (options.length < 2) throw new Error(`${what} needs at least 2 options (one choice is a keep card)`);
      for (const option of options) {
        assertOwnerPlainText(`${what} option "${option.id}" label`, option.label);
        assertOwnerPlainText(`${what} option "${option.id}" consequence`, option.consequence);
      }
      const recommendedOption = typeof raw['recommendedOption'] === 'string' ? raw['recommendedOption'] : null;
      if (recommendedOption === null || !options.some((option) => option.id === recommendedOption)) {
        throw new Error(`${what} recommendedOption must name one of its options: every options card carries your pick, so agreeing is one tap`);
      }
      if (recommendation === null) throw new Error(`${what} recommendation must say why you pick "${recommendedOption}"`);
      return { key, card: { kind, ...base, options, recommendedOption, keep: null } };
    }
    if (raw['options'] !== undefined || raw['recommendedOption'] !== undefined) {
      throw new Error(`${what}: only an options card carries "options" and "recommendedOption"`);
    }
    if (kind === 'keep') {
      const keep = boundedString(raw['keep'], `${what} keep`, 200);
      assertOwnerPlainText(`${what} keep`, keep);
      return { key, card: { kind, ...base, options: [], recommendedOption: null, keep } };
    }
    if (raw['keep'] !== undefined && raw['keep'] !== null) throw new Error(`${what}: only a keep card carries "keep"`);
    return { key, card: { kind: 'open', ...base, options: [], recommendedOption: null, keep: null } };
  } catch (error) {
    throw error instanceof PlanError ? error : invalid(error);
  }
}

/** Strict parse of one batch of cards: a non-empty list with distinct keys,
 * never more than a whole deck. */
export function parsePlanQuestions(value: unknown): readonly PlanQuestionInput[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new PlanError('plan_invalid', 'questions must be a non-empty list of cards');
  }
  if (value.length > MAX_OPEN_PLAN_QUESTIONS) {
    throw new PlanError('plan_invalid', `questions holds ${value.length} cards; a deck holds at most ${MAX_OPEN_PLAN_QUESTIONS}`);
  }
  const inputs = value.map((entry) => parsePlanQuestion(entry));
  const seen = new Set<string>();
  for (const input of inputs) {
    if (seen.has(input.key)) throw new PlanError('plan_invalid', `question key "${input.key}" is used twice in one batch`);
    seen.add(input.key);
  }
  return inputs;
}

export interface PlanAnswerInput {
  readonly answer: PlanAnswer;
  readonly note: string | null;
}

/** Strict parse of the owner's answer against the card it answers. */
export function parsePlanAnswer(card: PlanCard, value: unknown): PlanAnswerInput {
  const raw = record(value, 'answer body');
  onlyKeys(raw, ['answer', 'note'], 'answer body');
  const answer = record(raw['answer'], 'answer');
  const kind = answer['kind'];
  try {
    const note = optionalText(raw['note'], 'note', PLAN_NOTE_MAX_CHARS, true);
    const text = (): string => boundedString(answer['text'], 'answer text', PLAN_ANSWER_TEXT_MAX_CHARS, { allowNewlines: true });
    if (card.kind === 'options') {
      if (kind === 'your-call') return { answer: { kind }, note };
      if (kind === 'option') {
        const optionId = answer['optionId'];
        if (typeof optionId !== 'string' || !card.options.some((option) => option.id === optionId)) {
          throw new Error(`answer optionId must be one of: ${card.options.map((option) => option.id).join(', ')}`);
        }
        return { answer: { kind, optionId }, note };
      }
      throw new Error('an options card is answered with kind "option" or "your-call"');
    }
    if (card.kind === 'keep') {
      if (kind === 'keep' || kind === 'your-call') return { answer: { kind }, note };
      if (kind === 'change') return { answer: { kind, text: text() }, note };
      throw new Error('a keep card is answered with kind "keep", "change" or "your-call"');
    }
    if (kind === 'nothing') return { answer: { kind }, note };
    if (kind === 'text') return { answer: { kind, text: text() }, note };
    throw new Error('an open card is answered with kind "text" or "nothing"');
  } catch (error) {
    throw invalid(error);
  }
}

/** Blueprint text at the write boundary: non-blank, bounded, LF newlines. */
export function parseBlueprintBody(value: unknown): string {
  if (typeof value !== 'string') throw new PlanError('plan_invalid', 'blueprint body must be a string');
  const body = value.replaceAll('\r\n', '\n').trim();
  if (body === '') throw new PlanError('plan_invalid', 'blueprint body must not be blank');
  if (body.length > PLAN_BLUEPRINT_MAX_CHARS) {
    throw new PlanError('plan_invalid', `blueprint body must be at most ${PLAN_BLUEPRINT_MAX_CHARS} characters`);
  }
  for (const char of body) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a)) {
      throw new PlanError('plan_invalid', 'blueprint body must not contain control characters');
    }
  }
  return body;
}

function text(value: unknown, column: string): string {
  if (typeof value !== 'string') throw new Error(`plan row column ${column} is not text`);
  return value;
}

function nullableText(value: unknown, column: string): string | null {
  return value === null || value === undefined ? null : text(value, column);
}

function planFromRow(row: Row): PlanRecord {
  const status = row['status'];
  if (!PLAN_STATUSES.includes(status as PlanStatus)) throw new Error(`plans row has unknown status "${String(status)}"`);
  return {
    id: text(row['id'], 'plans.id'),
    name: text(row['name'], 'plans.name'),
    repo: nullableText(row['repo'], 'plans.repo'),
    status: status as PlanStatus,
    blueprintRevision: Number(row['blueprint_revision']),
    createdAt: text(row['created_at'], 'plans.created_at'),
    updatedAt: text(row['updated_at'], 'plans.updated_at'),
  };
}

function questionFromRow(row: Row): PlanQuestion {
  const status = row['status'];
  if (!PLAN_QUESTION_STATUSES.includes(status as PlanQuestionStatus)) {
    throw new Error(`plan_questions row has unknown status "${String(status)}"`);
  }
  const answer = nullableText(row['answer'], 'plan_questions.answer');
  return {
    planId: text(row['plan_id'], 'plan_questions.plan_id'),
    key: text(row['key'], 'plan_questions.key'),
    seq: Number(row['seq']),
    status: status as PlanQuestionStatus,
    card: JSON.parse(text(row['card'], 'plan_questions.card')) as PlanCard,
    answer: answer === null ? null : (JSON.parse(answer) as PlanAnswer),
    note: nullableText(row['note'], 'plan_questions.note'),
    askedAt: text(row['asked_at'], 'plan_questions.asked_at'),
    answeredAt: nullableText(row['answered_at'], 'plan_questions.answered_at'),
    parkedAt: nullableText(row['parked_at'], 'plan_questions.parked_at'),
  };
}

export function selectPlan(db: DatabaseSync, id: string): PlanRecord | null {
  const row = db.prepare('SELECT * FROM plans WHERE id = ?').get(id) as Row | undefined;
  return row === undefined ? null : planFromRow(row);
}

export function selectPlanSummaries(db: DatabaseSync): readonly PlanSummary[] {
  const rows = db.prepare(`
    SELECT p.*, (SELECT COUNT(*) FROM plan_questions q WHERE q.plan_id = p.id AND q.status = 'open') AS open_questions
    FROM plans p ORDER BY p.updated_at DESC, p.id`).all() as Row[];
  return rows.map((row) => ({ ...planFromRow(row), openQuestions: Number(row['open_questions']) }));
}

export function insertPlan(db: DatabaseSync, plan: PlanRecord): void {
  db.prepare(`INSERT INTO plans (id, name, repo, status, blueprint_revision, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(plan.id, plan.name, plan.repo, plan.status, plan.blueprintRevision, plan.createdAt, plan.updatedAt);
}

export function touchPlan(db: DatabaseSync, id: string, now: string): void {
  db.prepare('UPDATE plans SET updated_at = ? WHERE id = ?').run(now, id);
}

export function updatePlanStatus(db: DatabaseSync, id: string, status: PlanStatus, now: string): void {
  db.prepare('UPDATE plans SET status = ?, updated_at = ? WHERE id = ?').run(status, now, id);
}

export function selectBlueprint(db: DatabaseSync, planId: string, revision: number): PlanBlueprint | null {
  const row = db.prepare('SELECT * FROM plan_blueprints WHERE plan_id = ? AND revision = ?').get(planId, revision) as Row | undefined;
  if (row === undefined) return null;
  return {
    planId: text(row['plan_id'], 'plan_blueprints.plan_id'),
    revision: Number(row['revision']),
    createdAt: text(row['created_at'], 'plan_blueprints.created_at'),
    body: text(row['body'], 'plan_blueprints.body'),
  };
}

export function insertBlueprint(db: DatabaseSync, blueprint: PlanBlueprint): void {
  db.prepare('INSERT INTO plan_blueprints (plan_id, revision, created_at, body) VALUES (?, ?, ?, ?)')
    .run(blueprint.planId, blueprint.revision, blueprint.createdAt, blueprint.body);
  db.prepare('UPDATE plans SET blueprint_revision = ?, updated_at = ? WHERE id = ?')
    .run(blueprint.revision, blueprint.createdAt, blueprint.planId);
}

export function selectQuestion(db: DatabaseSync, planId: string, key: string): PlanQuestion | null {
  const row = db.prepare('SELECT * FROM plan_questions WHERE plan_id = ? AND key = ?').get(planId, key) as Row | undefined;
  return row === undefined ? null : questionFromRow(row);
}

export function selectQuestions(db: DatabaseSync, planId: string): readonly PlanQuestion[] {
  return (db.prepare('SELECT * FROM plan_questions WHERE plan_id = ? ORDER BY seq').all(planId) as Row[]).map(questionFromRow);
}

export function countOpenQuestions(db: DatabaseSync, planId: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM plan_questions WHERE plan_id = ? AND status = 'open'`).get(planId) as Row;
  return Number(row['n']);
}

export function insertQuestion(db: DatabaseSync, planId: string, input: PlanQuestionInput, now: string): void {
  const next = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM plan_questions WHERE plan_id = ?').get(planId) as Row;
  db.prepare(`INSERT INTO plan_questions (plan_id, key, seq, status, asked_at, card) VALUES (?, ?, ?, 'open', ?, ?)`)
    .run(planId, input.key, Number(next['seq']), now, JSON.stringify(input.card));
}

export function updateQuestionCard(db: DatabaseSync, planId: string, key: string, card: PlanCard): void {
  db.prepare('UPDATE plan_questions SET card = ? WHERE plan_id = ? AND key = ?').run(JSON.stringify(card), planId, key);
}

export function updateQuestionAnswer(db: DatabaseSync, planId: string, key: string, input: PlanAnswerInput, now: string): void {
  db.prepare(`UPDATE plan_questions SET status = 'answered', answer = ?, note = ?, answered_at = ?, parked_at = NULL
    WHERE plan_id = ? AND key = ?`).run(JSON.stringify(input.answer), input.note, now, planId, key);
}

export function updateQuestionParked(db: DatabaseSync, planId: string, key: string, now: string): void {
  db.prepare('UPDATE plan_questions SET parked_at = ? WHERE plan_id = ? AND key = ?').run(now, planId, key);
}

export function updateQuestionWithdrawn(db: DatabaseSync, planId: string, key: string): void {
  db.prepare(`UPDATE plan_questions SET status = 'withdrawn', parked_at = NULL WHERE plan_id = ? AND key = ?`).run(planId, key);
}

/** The words an answer stands for, for the planner and for the event log:
 * an option's label, the kept assumption, or the owner's own text. */
export function describePlanAnswer(card: PlanCard, answer: PlanAnswer): string {
  const pick = card.options.find((option) => option.id === card.recommendedOption)?.label ?? card.keep ?? '';
  switch (answer.kind) {
    case 'option':
      return card.options.find((option) => option.id === answer.optionId)?.label ?? answer.optionId;
    case 'your-call':
      return `${pick} (the planner's call)`;
    case 'keep':
      return `${card.keep ?? ''} (kept)`;
    case 'change':
      return `Change to: ${answer.text}`;
    case 'text':
      return answer.text;
    case 'nothing':
      return 'Nothing to add';
  }
}
