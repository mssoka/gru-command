import type { FailureClass, SupervisionQuestions } from './questions.js';
import type { AnswersFor, DecisionOutcome, DecisionProvenance, QuestionSet } from './types.js';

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
