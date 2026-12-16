/**
 * Where a plan stands (#693 phase 2, docs/PLAN-ROOM.md "Where this stands"):
 * the three moments the owner is in the room — Shape, Decide, Build plan —
 * derived from what GC records, and the addresses the board uses to open a
 * plan or its deck. Pure, so the PLANS band, FOR YOU's plan row and the
 * Plan room's strip read one rule.
 */

import type { PlanShapeName } from './board-protocol.js';

export type PlanStage = 'shape' | 'decide' | 'build';

export interface PlanStageStep {
  readonly id: PlanStage;
  readonly label: string;
}

/** The three moments, in order. */
export const PLAN_STAGE_STEPS: readonly PlanStageStep[] = [
  { id: 'shape', label: 'Shape' },
  { id: 'decide', label: 'Decide' },
  { id: 'build', label: 'Build plan' },
];

/** The facts a stage is read from: the current Blueprint's shape (null with
 * no Blueprint, and for a phase-1 Markdown one) and the cards that wait. */
export interface PlanStageFacts {
  readonly shape: PlanShapeName | null;
  readonly openQuestions: number;
}

/**
 * Decide while a card waits (parked ones too); Build plan once the
 * Blueprint is agreed; Shape otherwise, while Margo drafts with no card
 * waiting. GC refuses an agreed Blueprint while a card waits, so the
 * order of the first two checks never decides anything on real data. A
 * phase-1 plan has no shape, so it is in Shape or Decide.
 */
export function planStage(facts: PlanStageFacts): PlanStage {
  if (facts.openQuestions > 0) return 'decide';
  return facts.shape === 'agreed' ? 'build' : 'shape';
}

export type PlanStepState = 'done' | 'now' | 'next';

/** Each step against the stage: the ones before it done, it now, the rest next. */
export function planStageSteps(stage: PlanStage): readonly (PlanStageStep & { readonly state: PlanStepState })[] {
  const at = PLAN_STAGE_STEPS.findIndex((step) => step.id === stage);
  return PLAN_STAGE_STEPS.map((step, index) => ({ ...step, state: index < at ? 'done' : index === at ? 'now' : 'next' }));
}

/** "1 question" / "4 questions". */
export function questionCount(count: number): string {
  return `${count} ${count === 1 ? 'question' : 'questions'}`;
}

/** The Plan room's address, `/plan`. */
export const PLAN_ROOM_HREF = '/plan';

/** The query a link to the Plan room adds to open the question deck. */
export const PLAN_DECK_PARAM = 'deck';

/** A plan's page in the Plan room, with the deck asked for when `deck`. */
export function planRoomHref(planId: string, deck = false): string {
  const path = `${PLAN_ROOM_HREF}/${encodeURIComponent(planId)}`;
  return deck ? `${path}?${PLAN_DECK_PARAM}=1` : path;
}

/** True when an address's query asks for the deck (`?deck=1`). */
export function deckAsked(search: string): boolean {
  return new URLSearchParams(search).get(PLAN_DECK_PARAM) === '1';
}

/** How many plans the PLANS band shows before "All plans". */
export const PLANS_BAND_SIZE = 5;

export interface PlansBandView<P> {
  readonly shown: readonly P[];
  /** Plans past the band's size, reached through "All plans". */
  readonly more: number;
}

/**
 * The band's plans: those with cards waiting first, in FOR YOU's order (the
 * newest wait first, by when the oldest card was asked), then the rest,
 * newest change first; the plan id breaks a tie. A plan that waits on the
 * owner is never behind "All plans" while one that does not is shown.
 */
export function plansBand<P extends PlanStageFacts & { readonly id: string; readonly oldestWaitingAt: string | null; readonly updatedAt: string }>(
  plans: readonly P[],
  size = PLANS_BAND_SIZE,
): PlansBandView<P> {
  // A plan waits exactly when it has a wait time (the snapshot validator
  // holds that), and any stamp sorts before none: waiting plans come first.
  const sorted = [...plans].sort(
    (left, right) =>
      (right.oldestWaitingAt ?? '').localeCompare(left.oldestWaitingAt ?? '') ||
      right.updatedAt.localeCompare(left.updatedAt) ||
      left.id.localeCompare(right.id),
  );
  return { shown: sorted.slice(0, size), more: Math.max(0, sorted.length - size) };
}
