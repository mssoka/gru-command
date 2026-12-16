/**
 * Where a plan stands (#693 phase 2, docs/PLAN-ROOM.md "Where this stands"):
 * the three moments the owner is in the room — Shape, Decide, Build plan —
 * derived from what GC records, and the addresses the board uses to open a
 * plan or its deck. Pure, so the PLANS band, FOR YOU's plan row and the
 * Plan room's strip read one rule.
 */

import { hasVisibleCharacters, type PlanShapeName } from './board-protocol.js';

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

/** What the steps say: the stage's facts, whether a Blueprint is drawn
 * yet, and whether the plan still takes answers (an archived one does not;
 * the band never shows one). */
export interface PlanStepFacts extends PlanStageFacts {
  readonly blueprintRevision: number;
  readonly planning: boolean;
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

/** Where a step is: passed, the stage itself, still in motion beside it
 * (Margo drafts on while cards wait), or ahead. */
export type PlanStepState = 'done' | 'now' | 'going' | 'next';

/** A step's colour, with the board's meanings: green passed, yellow in
 * motion, coral a question for the owner, quiet listed with no alarm,
 * dashed nothing yet. */
export type PlanStepTone = 'done' | 'work' | 'alert' | 'quiet' | 'dash';

export interface PlanStepView extends PlanStageStep {
  readonly state: PlanStepState;
  readonly tone: PlanStepTone;
  /** What the step holds, in the words both the band and the strip use. */
  readonly word: string;
}

/**
 * The one table the PLANS band and the Plan room's strip both draw, so they
 * read alike at every stage. Nothing claims more than GC knows: Shape is
 * "not started" until Margo draws a Blueprint and "drafting" until it is
 * agreed, also while cards wait (she drafts on with her picks); Decide
 * counts the cards that wait; Build plan is "next up" once the Blueprint
 * is agreed.
 */
export function planStepTable(facts: PlanStepFacts): readonly PlanStepView[] {
  const stage = planStage(facts);
  const agreed = facts.shape === 'agreed';
  const drawn = facts.blueprintRevision > 0;
  const shape = ((): Pick<PlanStepView, 'state' | 'tone' | 'word'> => {
    if (agreed) return { state: 'done', tone: 'done', word: 'agreed' };
    if (!drawn) return { state: stage === 'shape' ? 'now' : 'next', tone: 'dash', word: 'not started' };
    return { state: stage === 'shape' ? 'now' : 'going', tone: 'work', word: 'drafting' };
  })();
  const decide = ((): Pick<PlanStepView, 'state' | 'tone' | 'word'> => {
    if (facts.openQuestions > 0) {
      return facts.planning
        ? { state: 'now', tone: 'alert', word: `${facts.openQuestions} for you` }
        : { state: 'now', tone: 'quiet', word: `${facts.openQuestions} left open` };
    }
    return agreed ? { state: 'done', tone: 'done', word: 'none waiting' } : { state: 'next', tone: 'dash', word: 'none waiting' };
  })();
  const build: Pick<PlanStepView, 'state' | 'tone' | 'word'> = agreed
    ? { state: 'now', tone: 'work', word: 'next up' }
    : { state: 'next', tone: 'dash', word: 'not yet' };
  const [shapeStep, decideStep, buildStep] = PLAN_STAGE_STEPS as readonly [PlanStageStep, PlanStageStep, PlanStageStep];
  return [{ ...shapeStep, ...shape }, { ...decideStep, ...decide }, { ...buildStep, ...build }];
}

/** A plan's name as the board shows it: a name stored before names needed
 * a visible character may show nothing, so it is drawn as words instead. */
export const UNNAMED_PLAN = 'A plan with no name';

export function planDisplayName(name: string): string {
  return hasVisibleCharacters(name) ? name : UNNAMED_PLAN;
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

/** True when the PLANS band shows: a list with a plan in it, or `null`
 * (the server could not read them, which the band says). Absent (a server
 * from before the band) and an empty list hide it. The section nav's PLANS
 * shortcut follows the same rule. */
export function plansBandShown<T>(plans: readonly T[] | null | undefined): plans is readonly T[] | null {
  return plans === null || (plans !== undefined && plans.length > 0);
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
