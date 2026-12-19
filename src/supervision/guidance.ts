/**
 * Supervision guidance: the typed question the supervisor asks about a
 * runtime failure, the deterministic service that answers it (confidence
 * bands by risk class, request and answer validation), and what the
 * supervisor does with the answer. Jev, the outside provider that could
 * answer instead, is removed (owner ruling 2026-12-19).
 */

import { deterministicFailureClass, FAILURE_CLASSES, type FailureClass } from './failure-class.js';
import { filteredState } from '../redaction.js';

export const RISK_CLASSES = ['read_only', 'operational', 'destructive'] as const;
export type RiskClass = (typeof RISK_CLASSES)[number];

export interface RiskThresholds {
  readonly act: number;
  readonly confirm: number;
  readonly requireConfirmOnAct: boolean;
}

export type ThresholdsConfig = Readonly<Record<RiskClass, RiskThresholds>>;

export interface NoulQuestion {
  readonly type: 'noul';
  readonly instructions: string;
  readonly criteria?: Readonly<{ true: string; false: string }>;
}

export interface ChoiceQuestion<Choice extends string = string> {
  readonly type: 'choice';
  readonly instructions: string;
  readonly options: readonly Choice[];
  readonly criteria: Readonly<Record<Choice, string>>;
}

export interface ScoreQuestion {
  readonly type: 'score';
  readonly instructions: string;
  readonly criteria: readonly string[];
}

export type Question = NoulQuestion | ChoiceQuestion | ScoreQuestion;
export type QuestionSet = Readonly<Record<string, Question>>;

/** Noul intentionally has no confidence field: its probability is the gate. */
export interface NoulAnswer {
  readonly type: 'noul';
  readonly noul: number;
}

export interface ChoiceAnswer<Choice extends string = string> {
  readonly type: 'choice';
  readonly choice: Choice;
  readonly probabilities: Readonly<Record<Choice, number>>;
  readonly confidence: number;
}

export interface ScoreAnswer {
  readonly type: 'score';
  readonly score: number;
  /** Provider echoes the ordered rubric as a numeric-key legend. */
  readonly legend?: Readonly<Record<string, string>>;
  readonly probabilities: Readonly<Record<string, number>>;
  readonly confidence: number;
}

export type Answer = NoulAnswer | ChoiceAnswer | ScoreAnswer;
export type AnswerFor<Q extends Question> =
  Q extends NoulQuestion ? NoulAnswer :
    Q extends ChoiceQuestion<infer C> ? ChoiceAnswer<C> : ScoreAnswer;
export type AnswersFor<Q extends QuestionSet> = Readonly<{ [K in keyof Q]: AnswerFor<Q[K]> }>;

export type RoutePath = 'act' | 'confirm' | 'fallback';

export interface DecisionRoute {
  readonly path: RoutePath;
  readonly metric: number;
  readonly metricKind: 'probability' | 'confidence';
  readonly requiresConfirm: boolean;
  readonly riskClass: RiskClass;
}

/** Why a deterministic answer was served: Jev, the outside provider that
 * could answer instead, is removed (owner ruling 2026-12-19). */
export type DecisionFailureReason = 'disabled';

export interface DecisionProvenance {
  readonly source: 'deterministic' | 'jev';
  readonly fallbackReason: DecisionFailureReason | null;
  readonly model: string | null;
  readonly latencyMs: number;
  readonly usage: null;
  readonly profile: null;
}

/** Optional input naming the asking surface. */
export interface DecisionSurface {
  readonly surface?: string;
}

export interface DecisionRequest<Q extends QuestionSet> {
  /** Filtered state only. Never pass credentials or whole transcripts. */
  readonly state: string;
  readonly questions: Q;
  /** Required for every question; omission is a programmer error. */
  readonly risks: Readonly<{ [K in keyof Q]: RiskClass }>;
  /** Always-available answer set used by the deterministic service/fallback. */
  readonly fallback: AnswersFor<Q>;
}

export interface DecisionOutcome<Q extends QuestionSet> {
  readonly answers: AnswersFor<Q>;
  readonly routes: Readonly<{ [K in keyof Q]: DecisionRoute }>;
  readonly provenance: DecisionProvenance;
}

export interface DecisionService {
  decide<Q extends QuestionSet>(request: DecisionRequest<Q>, opts?: DecisionSurface): Promise<DecisionOutcome<Q>>;
}

function finiteUnit(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${field} must be a finite number between 0 and 1`);
  }
  return value;
}

export function validateThresholds(thresholds: RiskThresholds, label = 'thresholds'): void {
  const act = finiteUnit(thresholds.act, `${label}.act`);
  const confirm = finiteUnit(thresholds.confirm, `${label}.confirm`);
  if (confirm >= act) {
    throw new Error(`${label}.confirm (${confirm}) must be less than ${label}.act (${act})`);
  }
  if (typeof thresholds.requireConfirmOnAct !== 'boolean') {
    throw new Error(`${label}.requireConfirmOnAct must be a boolean`);
  }
}

/** Refuses unusable bands, and any table whose destructive class could act
 * without a human. */
export function validateThresholdConfig(config: ThresholdsConfig): void {
  for (const risk of ['read_only', 'operational', 'destructive'] as const) {
    validateThresholds(config[risk], `thresholds.${risk}`);
  }
  if (!config.destructive.requireConfirmOnAct) {
    throw new Error('thresholds.destructive.requireConfirmOnAct must be true: a destructive route always waits for a human');
  }
}

/**
 * The confidence bands by risk class, fixed in code: `[decisions.thresholds]`
 * left config.toml with Jev, the outside provider it tuned (owner ruling
 * 2026-12-19), and every install ran these defaults. The destructive class
 * always requires a human; this module refuses to load if it does not.
 */
export const DECISION_THRESHOLDS: ThresholdsConfig = Object.freeze({
  read_only: Object.freeze({ act: 0.6, confirm: 0.4, requireConfirmOnAct: false }),
  operational: Object.freeze({ act: 0.75, confirm: 0.55, requireConfirmOnAct: false }),
  destructive: Object.freeze({ act: 0.85, confirm: 0.7, requireConfirmOnAct: true }),
});
validateThresholdConfig(DECISION_THRESHOLDS);

export function decisionRoute(
  answer: Answer,
  riskClass: RiskClass,
  thresholds: ThresholdsConfig,
): DecisionRoute {
  const selected = thresholds[riskClass];
  validateThresholds(selected, `thresholds.${riskClass}`);
  const metricKind = answer.type === 'noul' ? 'probability' : 'confidence';
  const metric = finiteUnit(
    answer.type === 'noul' ? answer.noul : answer.confidence,
    answer.type === 'noul' ? 'answer.noul' : 'answer.confidence',
  );
  const path = metric >= selected.act ? 'act' : metric >= selected.confirm ? 'confirm' : 'fallback';
  return {
    path,
    metric,
    metricKind,
    requiresConfirm:
      path === 'confirm' || (path === 'act' && selected.requireConfirmOnAct),
    riskClass,
  };
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(actual: readonly string[], expected: readonly string[], field: string): void {
  const a = [...actual].sort();
  const e = [...expected].sort();
  if (a.length !== e.length || a.some((key, index) => key !== e[index])) {
    throw new Error(`${field} must contain exactly: ${e.join(', ')}`);
  }
}

function validateDistribution(
  value: unknown,
  expected: readonly string[],
  field: string,
): Readonly<Record<string, number>> {
  if (!plainRecord(value)) throw new Error(`${field} must be a probability record`);
  exactKeys(Object.keys(value), expected, field);
  const out: Record<string, number> = {};
  for (const key of expected) out[key] = finiteUnit(value[key], `${field}.${key}`);
  const sum = Object.values(out).reduce((total, probability) => total + probability, 0);
  if (Math.abs(sum - 1) > 0.001) {
    throw new Error(`${field} must sum to 1`);
  }
  return out;
}

export function validateQuestionSet(questions: QuestionSet): void {
  const entries = Object.entries(questions);
  if (entries.length === 0) throw new Error('questions must not be empty');
  for (const [id, question] of entries) {
    if (id.trim() === '') throw new Error('question id must not be empty');
    if (question.instructions.trim() === '') throw new Error(`question ${id}: instructions must not be empty`);
    if (question.type === 'noul') {
      if (question.criteria !== undefined) {
        if (question.criteria.true.trim() === '' || question.criteria.false.trim() === '') {
          throw new Error(`question ${id}: noul criteria must describe true and false`);
        }
      }
      continue;
    }
    if (question.type === 'choice') {
      if (question.options.length < 2 || new Set(question.options).size !== question.options.length) {
        throw new Error(`question ${id}: choice options must contain at least two unique values`);
      }
      exactKeys(Object.keys(question.criteria), question.options, `question ${id}.criteria`);
      if (question.options.some((option) => question.criteria[option]?.trim() === '')) {
        throw new Error(`question ${id}: every choice criterion must be non-empty`);
      }
      continue;
    }
    if (question.criteria.length < 2 || question.criteria.some((criterion) => criterion.trim() === '')) {
      throw new Error(`question ${id}: score criteria need at least two non-empty ordered levels`);
    }
  }
}

export function validateAnswer(question: Question, raw: unknown, id: string): Answer {
  if (!plainRecord(raw) || raw.type !== question.type) {
    throw new Error(`answer ${id}: type must be ${question.type}`);
  }
  if (question.type === 'noul') {
    exactKeys(Object.keys(raw), ['type', 'noul'], `answer ${id}`);
    return { type: 'noul', noul: finiteUnit(raw.noul, `answer ${id}.noul`) };
  }
  if (question.type === 'choice') {
    exactKeys(Object.keys(raw), ['type', 'choice', 'probabilities', 'confidence'], `answer ${id}`);
    if (typeof raw.choice !== 'string' || !question.options.includes(raw.choice)) {
      throw new Error(`answer ${id}.choice is not one of the requested options`);
    }
    return {
      type: 'choice',
      choice: raw.choice,
      probabilities: validateDistribution(raw.probabilities, question.options, `answer ${id}.probabilities`),
      confidence: finiteUnit(raw.confidence, `answer ${id}.confidence`),
    };
  }
  const required = ['type', 'score', 'probabilities', 'confidence'];
  const keys = Object.keys(raw);
  const missing = required.filter((key) => !keys.includes(key));
  const unexpected = keys.filter((key) => ![...required, 'legend'].includes(key));
  if (missing.length > 0 || unexpected.length > 0) {
    throw new Error(`answer ${id} has an incompatible score schema`);
  }
  // The TypeSafe API returns a probability-weighted value that can land
  // BETWEEN rubric levels (docs.typesafe.ai/api: e.g. 1.05 on a 3-level
  // rubric). Accept any finite score inside the rubric range; integer
  // levels remain the common case, never a requirement.
  if (
    typeof raw.score !== 'number' || !Number.isFinite(raw.score) ||
    raw.score < 0 || raw.score > question.criteria.length - 1
  ) {
    throw new Error(`answer ${id}.score is outside the requested rubric`);
  }
  const levels = question.criteria.map((_, index) => String(index));
  let legend: Record<string, string> | undefined;
  if (raw.legend !== undefined) {
    if (!plainRecord(raw.legend)) throw new Error(`answer ${id}.legend must be a record`);
    exactKeys(Object.keys(raw.legend), levels, `answer ${id}.legend`);
    legend = {};
    for (const [index, level] of levels.entries()) {
      const value = raw.legend[level];
      if (typeof value !== 'string' || value !== question.criteria[index]) {
        throw new Error(`answer ${id}.legend does not match the requested rubric`);
      }
      legend[level] = value;
    }
  }
  return {
    type: 'score',
    score: raw.score,
    ...(legend !== undefined ? { legend } : {}),
    probabilities: validateDistribution(raw.probabilities, levels, `answer ${id}.probabilities`),
    confidence: finiteUnit(raw.confidence, `answer ${id}.confidence`),
  };
}

export function validateRequest<Q extends QuestionSet>(request: DecisionRequest<Q>): void {
  if (typeof request.state !== 'string' || request.state.trim() === '') {
    throw new Error('decision state must be a non-empty filtered string');
  }
  validateQuestionSet(request.questions);
  const ids = Object.keys(request.questions);
  exactKeys(Object.keys(request.risks), ids, 'risks');
  exactKeys(Object.keys(request.fallback), ids, 'fallback');
  for (const id of ids) {
    const question = request.questions[id];
    if (question === undefined) continue;
    validateAnswer(question, request.fallback[id], id);
  }
}

export function deterministicOutcome<Q extends QuestionSet>(
  request: DecisionRequest<Q>,
  thresholds: ThresholdsConfig,
  reason: DecisionFailureReason,
): DecisionOutcome<Q> {
  validateRequest(request);
  const routes: Record<string, DecisionRoute> = {};
  for (const id of Object.keys(request.questions)) {
    routes[id] = decisionRoute(request.fallback[id] as Answer, request.risks[id] as RiskClass, thresholds);
  }
  return {
    answers: request.fallback,
    routes: routes as DecisionOutcome<Q>['routes'],
    provenance: {
      source: 'deterministic',
      fallbackReason: reason,
      model: null,
      latencyMs: 0,
      usage: null,
      profile: null,
    },
  };
}

export class DeterministicDecisionService implements DecisionService {
  constructor(
    private readonly thresholds: ThresholdsConfig,
    private readonly reason: DecisionFailureReason = 'disabled',
  ) {
    validateThresholdConfig(thresholds);
  }

  async decide<Q extends QuestionSet>(
    request: DecisionRequest<Q>,
    _opts?: { readonly surface?: string },
  ): Promise<DecisionOutcome<Q>> {
    return deterministicOutcome(request, this.thresholds, this.reason);
  }
}

/** The name the supervisor gives its recovery question. */
export const DECISION_SURFACE_SUPERVISION = 'supervision_guidance';

export function choiceProbabilities<Choice extends string>(
  choices: readonly Choice[],
  selected: Choice,
): Record<Choice, number> {
  return Object.fromEntries(choices.map((choice) => [choice, choice === selected ? 1 : 0])) as Record<Choice, number>;
}

function scoreFallback(score: number, levels: number): ScoreAnswer {
  return {
    type: 'score',
    score,
    probabilities: Object.fromEntries(Array.from({ length: levels }, (_, index) => [String(index), index === score ? 1 : 0])),
    confidence: 1,
  };
}

export const SUPERVISION_QUESTIONS = {
  failure_class: {
    type: 'choice',
    instructions: 'Classify the observed runtime failure signature into exactly one operational class.',
    options: FAILURE_CLASSES,
    criteria: {
      provider_policy_refusal: 'The provider refused this attempt on policy grounds; the refused attempt must not be replayed.',
      transient_runtime: 'A temporary runtime failure where one bounded restart is reasonable.',
      authentication_wall: 'Credentials are absent, invalid, rejected, or unauthorized; blind restart will not fix it.',
      quota_wall: 'Quota, rate, plan, balance, or provider capacity blocks requests; blind restart will not fix it.',
      network_failure: 'DNS, connection, socket, or transport failure.',
      turn_hang: 'An open turn has no events and no session-file growth past the deterministic timeout.',
      fatal_runtime: 'The runtime process/session reported an unrecoverable fatal error or crash.',
      unknown: 'The signature cannot be reliably classified.',
    },
  },
  restart_advised: {
    type: 'noul',
    instructions: 'Would one bounded runtime restart plausibly recover this exact failure?',
    criteria: {
      true: 'A restart can plausibly restore service without retrying a known authentication or quota wall.',
      false: 'A restart is futile or unsafe; operator escalation is required instead.',
    },
  },
  severity: {
    type: 'score',
    instructions: 'Rate the urgency of this runtime failure using the ordered rubric.',
    criteria: ['low: transient and recoverable', 'medium: degraded; inspect', 'high: operator intervention required'],
  },
} as const satisfies QuestionSet;
export type SupervisionQuestions = typeof SUPERVISION_QUESTIONS;
export const SUPERVISION_RISKS: Readonly<Record<keyof SupervisionQuestions, RiskClass>> = {
  failure_class: 'operational', restart_advised: 'operational', severity: 'read_only',
};

export function supervisionDecisionRequest(input: {
  readonly reason: string;
  readonly typed?: { readonly status?: number; readonly bodyCode?: string } | null;
  readonly agentId: string;
  readonly role: string;
  readonly restartCount: number;
  readonly breakerLimit: number;
}): DecisionRequest<typeof SUPERVISION_QUESTIONS> {
  const failureClass = deterministicFailureClass(input.reason, input.typed);
  const restart = failureClass !== 'provider_policy_refusal' && failureClass !== 'authentication_wall' && failureClass !== 'quota_wall';
  return {
    state: filteredState(input),
    questions: SUPERVISION_QUESTIONS,
    risks: SUPERVISION_RISKS,
    fallback: {
      failure_class: {
        type: 'choice',
        choice: failureClass,
        probabilities: choiceProbabilities(FAILURE_CLASSES, failureClass),
        confidence: 1,
      },
      restart_advised: { type: 'noul', noul: restart ? 1 : 0 },
      severity: scoreFallback(restart ? 1 : 2, 3),
    },
  };
}

/** What the supervisor DOES with a decision outcome (2026-10-11). The
 * parts of an outcome a consumer reads. */
export type OutcomeView<Q extends QuestionSet> = Pick<DecisionOutcome<Q>, 'answers' | 'routes'> & {
  readonly provenance: Pick<DecisionProvenance, 'source'>;
};

/** The answers a consumer reads: a `fallback`-band route serves the
 * deterministic answer; any band at or above `confirm` serves the
 * provider's. */
export function servedAnswers<Q extends QuestionSet>(
  fallback: AnswersFor<Q>,
  outcome: Pick<DecisionOutcome<Q>, 'answers' | 'routes'>,
): AnswersFor<Q> {
  return Object.fromEntries(Object.keys(fallback).map((id) => [
    id,
    outcome.routes[id]?.path === 'fallback' ? fallback[id] : outcome.answers[id],
  ])) as AnswersFor<Q>;
}

/** What the supervisor does next: run the restart rung (when the caller
 * allows restarts) or stop the agent for guidance with `reason`. */
export type SupervisionAction =
  | { readonly kind: 'restart' }
  | { readonly kind: 'stop'; readonly reason: string };

export interface SupervisionGuidance {
  readonly failureClass: FailureClass;
  readonly restartAdvised: boolean;
  readonly restartAuthorized: boolean;
  readonly action: SupervisionAction;
}

const isWall = (failureClass: FailureClass): boolean =>
  failureClass === 'provider_policy_refusal' || failureClass === 'authentication_wall' || failureClass === 'quota_wall';

/** Supervision guidance (`supervision/supervisor.ts`). `deterministicClass`
 * is `deterministicFailureClass(reason)` — the same class the request's
 * baseline answer carries. */
export function supervisionGuidance(
  fallback: AnswersFor<SupervisionQuestions>,
  outcome: OutcomeView<SupervisionQuestions>,
  deterministicClass: FailureClass,
): SupervisionGuidance {
  const served = servedAnswers<SupervisionQuestions>(fallback, outcome);
  // Model guidance may refine unknown/transient failures, but it cannot
  // contradict a terminal policy refusal or provider wall already evident
  // in the runtime error. Neither permits a blind restart.
  // Only the deterministic signature can assert policy refusal. A model
  // guess from unrelated prose is not provider evidence and must not create
  // a policy-labelled stop whose ordinary re-arm could replay the turn.
  const suggestedClass = served.failure_class.choice === 'provider_policy_refusal' && deterministicClass !== 'provider_policy_refusal'
    ? deterministicClass : served.failure_class.choice;
  const failureClass = isWall(deterministicClass) ? deterministicClass : suggestedClass;
  const classifiedWall = isWall(failureClass);
  const restartAdvised = classifiedWall ? false : served.restart_advised.noul >= 0.5;
  const restartRoute = outcome.routes.restart_advised;
  const restartAuthorized =
    restartAdvised && restartRoute.path === 'act' && restartRoute.requiresConfirm === false;
  const action: SupervisionAction =
    // A wall stops unconditionally: model advice never burns rungs on it.
    classifiedWall ? { kind: 'stop', reason: failureClass }
    // THE GRANT LEG: a high-confidence act-band answer yields the same
    // unattended restart the deterministic ladder would have run — no
    // human ack required, no escalation row.
    : restartAuthorized ? { kind: 'restart' }
    // Uncertain advice is not a stop order: low confidence falls back to
    // the exact deterministic behavior (the ladder) the no-service path
    // would run, instead of stopping an agent the ladder would restart.
    : restartRoute.path === 'fallback' ? { kind: 'restart' }
    // Confirm band (or act with requireConfirm): the human gate owns it.
    : { kind: 'stop', reason: restartAdvised ? 'restart_confirmation_required' : failureClass };
  return { failureClass, restartAdvised, restartAuthorized, action };
}
