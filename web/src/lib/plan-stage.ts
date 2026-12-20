/**
 * Where a plan stands (#693 phase 2, docs/PLAN-ROOM.md "Where this stands"):
 * the three moments the owner is in the room — Shape, Decide, Build plan —
 * derived from what GC records, and the addresses the board uses to open a
 * plan or its deck. Pure, so the PLANS band, FOR YOU's plan row and the
 * Plan room's strip read one rule.
 */

import type { BuildSummary } from '../../../src/plans/build-status-types.js';
import type { PlanShapeName } from './board-protocol.js';
import { hasVisibleCharacters } from './visible-text.js';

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
  /** The build in a few numbers (#693 phase 3): null or absent while the
   * newest Blueprint has no build plan, or from a server older than it. */
  readonly build?: BuildSummary | null;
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
 * (Margo drafts on while cards wait), ahead, or held where an archived
 * plan was left (nothing on it moves again). */
export type PlanStepState = 'done' | 'now' | 'going' | 'next' | 'held';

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
 * is agreed. An archived plan takes no more changes, so nothing on it is
 * in motion (`archivedStepTable`).
 */
export function planStepTable(facts: PlanStepFacts): readonly PlanStepView[] {
  if (!facts.planning) return archivedStepTable(facts);
  const stage = planStage(facts);
  const agreed = facts.shape === 'agreed';
  const drawn = facts.blueprintRevision > 0;
  const shape = ((): StepLook => {
    if (agreed) return { state: 'done', tone: 'done', word: 'agreed' };
    if (!drawn) return { state: stage === 'shape' ? 'now' : 'next', tone: 'dash', word: 'not started' };
    return { state: stage === 'shape' ? 'now' : 'going', tone: 'work', word: 'drafting' };
  })();
  const decide = ((): StepLook => {
    if (facts.openQuestions > 0) return { state: 'now', tone: 'alert', word: `${facts.openQuestions} for you` };
    return agreed ? { state: 'done', tone: 'done', word: 'none waiting' } : { state: 'next', tone: 'dash', word: 'none waiting' };
  })();
  return steps(shape, decide, buildStep(facts, agreed, stage === 'build'));
}

/** Every heist of the newest version's build plan is merged (the Build plan
 * step's "all 5 merged"): the one reading the strip, the Plan room's
 * standing band and its Archive offer share. */
export function allMerged(build: BuildSummary | null | undefined): boolean {
  return build !== null && build !== undefined && !build.unreadable && build.total > 0 && build.merged === build.total;
}

/**
 * The Build plan step (#693 phase 3). Once heists are handed over it counts
 * what is merged ("2 of 8 merged"; "all 8 merged", passed, once every heist
 * is), whatever the Blueprint's shape, since the work goes on while Margo
 * drafts a change. Before that, an agreed Blueprint whose build plan GC has
 * read with no card waiting is "ready for you" to approve; an agreed one
 * without build numbers is "next up"; otherwise "not yet".
 */
function buildStep(facts: PlanStepFacts, agreed: boolean, current: boolean): StepLook {
  const build = facts.build ?? null;
  // GC can't read this build (its log says why; Gru looks): say so.
  if (build?.unreadable === true) return { state: current ? 'now' : 'going', tone: 'dash', word: 'GC can\'t tell how it stands' };
  // "ready for you" only when there is something to approve, by the same
  // answer the page and FOR YOU read (`BuildSummary.approvable`; absent: no).
  // Only an agreed Blueprint's build plan is the stage.
  if (current && build?.approvable === true) return { state: 'now', tone: 'work', word: 'ready for you' };
  // Handed over: counted whatever the shape, so a draft of a change never
  // unsays the work going on (the Plan room's band says "Being built").
  if (build !== null && build.started) {
    if (allMerged(build)) return { state: current ? 'done' : 'going', tone: 'done', word: `all ${build.total} merged` };
    // While Margo drafts a change or a card waits, the build goes on beside
    // the step that is the stage.
    return { state: current ? 'now' : 'going', tone: 'work', word: `${build.merged} of ${build.total} merged` };
  }
  if (!agreed) return { state: 'next', tone: 'dash', word: 'not yet' };
  // A card that waits on an agreed plan is the stage: the build is next.
  if (!current) return { state: 'next', tone: 'dash', word: 'next up' };
  if (build?.approvable === true) return { state: 'now', tone: 'work', word: 'ready for you' };
  return { state: 'now', tone: 'work', word: 'next up' };
}

/** "1 ready for you to merge" when a heist of the build waits for the
 * owner's merge, null otherwise: the band shows it in green under the plan. */
export function buildReadyWords(build: BuildSummary | null | undefined): string | null {
  if (build === null || build === undefined || build.ready === 0) return null;
  return `${build.ready} ready for you to merge`;
}

/** "1 stopped, 2 held" when heists of the build stopped (failed) or are
 * held, null otherwise: the band shows it in coral beside the ready count,
 * so a build that can't go on never reads as merely slow. */
export function buildStoppedWords(build: BuildSummary | null | undefined): string | null {
  if (build === null || build === undefined) return null;
  const parts = [build.failed > 0 ? `${build.failed} stopped` : null, build.held > 0 ? `${build.held} held` : null].filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join(', ');
}

type StepLook = Pick<PlanStepView, 'state' | 'tone' | 'word'>;

/**
 * An archived plan, as it was left: no step is the stage or in motion, so
 * nothing is yellow and none is current. Shape is `agreed` (green) when the
 * Blueprint was agreed, `not agreed` (quiet) when it was drawn and never
 * agreed, `not started` when it never was; Decide lists the cards left
 * open (quiet, never coral: they take no answer); Build plan is `not yet`.
 */
function archivedStepTable(facts: PlanStepFacts): readonly PlanStepView[] {
  const agreed = facts.shape === 'agreed';
  const shape: StepLook = agreed
    ? { state: 'done', tone: 'done', word: 'agreed' }
    : facts.blueprintRevision > 0
      ? { state: 'held', tone: 'quiet', word: 'not agreed' }
      : { state: 'held', tone: 'dash', word: 'not started' };
  const decide: StepLook = facts.openQuestions > 0
    ? { state: 'held', tone: 'quiet', word: `${facts.openQuestions} left open` }
    : agreed
      ? { state: 'done', tone: 'done', word: 'none waiting' }
      : { state: 'held', tone: 'dash', word: 'none waiting' };
  // Its build stays as it was: archiving a finished plan never unsays
  // what was merged. All merged is passed (green); part of it is quiet.
  const build = facts.build ?? null;
  const built: StepLook = build === null || build.unreadable || !build.started || build.total === 0
    ? { state: 'held', tone: 'dash', word: 'not yet' }
    : allMerged(build)
      ? { state: 'done', tone: 'done', word: `all ${build.total} merged` }
      : { state: 'held', tone: 'quiet', word: `${build.merged} of ${build.total} merged` };
  return steps(shape, decide, built);
}

function steps(shape: StepLook, decide: StepLook, build: StepLook): readonly PlanStepView[] {
  const [shapeStep, decideStep, buildStep] = PLAN_STAGE_STEPS as readonly [PlanStageStep, PlanStageStep, PlanStageStep];
  return [{ ...shapeStep, ...shape }, { ...decideStep, ...decide }, { ...buildStep, ...build }];
}

/** A plan's name as the board shows it: a name stored before names needed
 * a visible character may show nothing, so it is drawn as words instead. */
export const UNNAMED_PLAN = 'A plan with no name';

/** The same words inside a sentence ("Margo has 1 question on a plan with
 * no name"), where a capital would read as a typo. */
export const UNNAMED_PLAN_IN_TEXT = 'a plan with no name';

/** The name where it stands alone (the band's link). */
export function planDisplayName(name: string): string {
  return hasVisibleCharacters(name) ? name : UNNAMED_PLAN;
}

/** The name inside running text: a headline, a list's accessible name, a
 * button's title. */
export function planNameInText(name: string): string {
  return hasVisibleCharacters(name) ? name : UNNAMED_PLAN_IN_TEXT;
}

/** "1 question" / "4 questions". */
export function questionCount(count: number): string {
  return `${count} ${count === 1 ? 'question' : 'questions'}`;
}

/** The Plan room's address, `/plan`. */
export const PLAN_ROOM_HREF = '/plan';

/** The query a link to the Plan room adds to open the question deck. */
export const PLAN_DECK_PARAM = 'deck';
/** The query that opens the deck at one card (`?card=<key>`). */
export const PLAN_CARD_PARAM = 'card';
/** The query that opens the deck at one decision board (`?board=1`). */
export const PLAN_BOARD_PARAM = 'board';

/** A plan's page in the Plan room, with the deck asked for when `deck`. */
export function planRoomHref(planId: string, deck = false): string {
  const path = `${PLAN_ROOM_HREF}/${encodeURIComponent(planId)}`;
  return deck ? `${path}?${PLAN_DECK_PARAM}=1` : path;
}

/** A plan's page in the Plan room opened at one card (FOR YOU's conflict row). */
export function planConflictHref(planId: string, key: string): string {
  return `${planRoomHref(planId)}?${PLAN_CARD_PARAM}=${encodeURIComponent(key)}`;
}

/** A plan's page in the Plan room opened at one decision board (#745). */
export function planBoardHref(planId: string, key: string): string {
  return `${planRoomHref(planId)}?${PLAN_CARD_PARAM}=${encodeURIComponent(key)}&${PLAN_BOARD_PARAM}=1`;
}

/** The query that opens a plan at its build plan (`?build=1`, BUILD's
 * "Open the build plan"): under its FOR YOU row (owner ruling 2026-12-19,
 * option A), else the Build plan chapter. */
export const PLAN_BUILD_PARAM = 'build';

/** A plan's page in the Plan room opened at its build plan. */
export function planBuildHref(planId: string): string {
  return `${planRoomHref(planId)}?${PLAN_BUILD_PARAM}=1`;
}

/** True when an address asks for the plan's build plan (`?build=1`). */
export function buildAsked(search: string): boolean {
  return new URLSearchParams(search).get(PLAN_BUILD_PARAM) === '1';
}

/** True when an address asks for the board view of a card (`?board=1`). */
export function boardAsked(search: string): boolean {
  return new URLSearchParams(search).get(PLAN_BOARD_PARAM) === '1';
}

/** The card an address asks the deck to open at, or null. */
export function cardAsked(search: string): string | null {
  const key = new URLSearchParams(search).get(PLAN_CARD_PARAM);
  return key === null || key === '' ? null : key;
}

/** The query a link to the BUILD page adds to open one job there
 * (`/?job=<id>`): the Plan page links a heist that stopped to its job. */
export const BOARD_JOB_PARAM = 'job';

/** The job an address asks the BUILD page to open, or null. */
export function jobAsked(search: string): string | null {
  const id = new URLSearchParams(search).get(BOARD_JOB_PARAM);
  return id === null || id === '' ? null : id;
}

/** True when an address's query asks for the deck (`?deck=1`). */
export function deckAsked(search: string): boolean {
  return new URLSearchParams(search).get(PLAN_DECK_PARAM) === '1';
}

/** True when the PLANS band shows after FOR YOU: a list with a plan in
 * it, or `null` (the server could not read them, which the band says).
 * Absent (a server from before the band) and an empty list draw no band. */
export function plansBandShown<T>(plans: readonly T[] | null | undefined): plans is readonly T[] | null {
  return plans === null || (plans !== undefined && plans.length > 0);
}

/** True when PLANS folds into the board's Empty row, like an empty jobs
 * section: the server read the plans and none is open (every plan is
 * archived, or there is none). */
export function plansFolded<T>(plans: readonly T[] | null | undefined): boolean {
  return plans !== null && plans !== undefined && plans.length === 0;
}

/** The PLANS pill's id in the Empty row: the PLANS shortcut's target while
 * PLANS is folded. */
export const PLANS_FOLDED_ID = 'board-plans-folded';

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
