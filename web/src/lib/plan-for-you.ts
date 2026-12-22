/**
 * FOR YOU on PLAN (owner ruling 2026-12-19, option A of
 * `.lavish/plan-for-you/plan-for-you.html`): the band BUILD has, across the
 * top of the Plan page, for the plan shown. Pure derivations, so the
 * band's rules are testable without a DOM.
 *
 * One source of truth: the rows are BUILD's own (`ownerRows` of the board
 * snapshot, owner-band.ts), filtered to the plan. Nothing here decides
 * what waits on the owner; it only says which of BUILD's rows belong to
 * which plan, counts them, and words the band's one-line rows with the
 * words BUILD's rows use.
 */

import type { BuildPlan } from '../../../src/plans/blueprint-doc.js';
import { buildFactsOf, firstTicks, type BuildViewFacts } from '../../../src/plans/build-rules.js';
import { formatAge } from './board-time.js';
import { isBoard, type PlanQuestionJson } from './plan-deck.js';
import {
  PLAN_AGREE_ROW_CONSEQUENCE,
  PLAN_BUILD_ROW_CONSEQUENCE,
  PLAN_CONFLICT_ROW_CONSEQUENCE,
  PLAN_ROW_CONSEQUENCE,
  isAnsweredRow,
  PR_READY_WORDS,
  prReadyWords,
  safePrUrl,
  type OwnerPlanRow,
  type OwnerPrRow,
  type OwnerRow,
} from './owner-band.js';
import { cardAsked, planNameInText } from './plan-stage.js';

/** The plan a FOR YOU row belongs to: a plan row's plan, a ready pull
 * request's plan when its heist is one of a plan's; null for the rest
 * (decisions, notices, lesson proposals, a job no plan made). */
export function ownerRowPlanId(row: OwnerRow): string | null {
  if (row.kind === 'plan') return row.plan.id;
  if (row.kind === 'pr') return row.pr.plan?.id ?? null;
  return null;
}

/** BUILD's rows that belong to one plan, in BUILD's order. */
export function planOwnerRows(rows: readonly OwnerRow[], planId: string): readonly (OwnerPlanRow | OwnerPrRow)[] {
  return rows.filter((row): row is OwnerPlanRow | OwnerPrRow => ownerRowPlanId(row) === planId);
}

/** Where "Margo has N more questions" opens the deck (#820): the first
 * waiting card with no FOR YOU row of its own. The rows of their own are
 * those of `ownerPlanRows` (owner-band.ts): each conflict card, and the
 * board asked first. Null when every card has one, so the deck opens at its
 * first. `waiting`: the plan's waiting cards in deck order. */
export function firstWithoutRow(waiting: readonly PlanQuestionJson[]): string | null {
  const boards = waiting.filter((question) => isBoard(question.card));
  const rowed = boards.reduce<PlanQuestionJson | null>((first, board) => (first === null || board.seq < first.seq ? board : first), null);
  return waiting.find((question) => question.card.kind !== 'conflict' && question !== rowed)?.key ?? null;
}

export interface RoomCounts {
  /** The PLAN tab: what waits on the owner in plans. */
  readonly plan: number;
  /** The BUILD tab: BUILD's whole FOR YOU band, plans included. */
  readonly build: number;
  /** Each plan's count, for the plan picker; a plan with none is absent. */
  readonly byPlan: ReadonlyMap<string, number>;
}

/** What the tabs and the picker count, from BUILD's rows. `answered`: the
 * rows the owner answered on this page that the snapshot still lists; they
 * stop counting at once (answering in PLAN lowers both counts before the
 * next snapshot says so). An answered decision is Gru's work, never a
 * count (ownerCounts). */
export function roomCounts(rows: readonly OwnerRow[], answered: ReadonlySet<string> = new Set()): RoomCounts {
  const byPlan = new Map<string, number>();
  let build = 0;
  let plan = 0;
  for (const row of rows) {
    if (isAnsweredRow(row) || answered.has(row.actionId)) continue;
    build += 1;
    const planId = ownerRowPlanId(row);
    if (planId === null) continue;
    plan += 1;
    byPlan.set(planId, (byPlan.get(planId) ?? 0) + 1);
  }
  return { plan, build, byPlan };
}

/** The band's headline: "2 things wait on you in Pantry Pal". With answers
 * of the owner's still on the band (yellow), "Nothing else waits…". */
export function forYouHeadline(count: number, planName: string, answeredShown: boolean): string {
  const name = planNameInText(planName);
  if (count === 0) return `Nothing ${answeredShown ? 'else ' : ''}waits on you in ${name}`;
  return `${count} ${count === 1 ? 'thing waits' : 'things wait'} on you in ${name}`;
}

/** The link to the rest of BUILD's band: "2 more wait on you in BUILD"
 * beside rows of this plan, "2 in BUILD" on the line that says nothing
 * waits here; null when BUILD holds nothing beyond this plan's rows.
 * `others`: BUILD's rows that are not this plan's. */
export function buildMoreWords(others: number, ownShown: boolean): string | null {
  if (others <= 0) return null;
  if (!ownShown) return `${others} in BUILD`;
  return `${others} more ${others === 1 ? 'waits' : 'wait'} on you in BUILD`;
}

/** What a count change says to a screen reader, once. */
export function countAnnouncement(count: number, planName: string): string {
  return count === 0 ? `Nothing waits on you in ${planNameInText(planName)}.` : `${forYouHeadline(count, planName, false)}.`;
}

export type BandKind = 'board' | 'questions' | 'conflict' | 'build' | 'repository' | 'pr' | 'agree';

/** One row of the band, folded to one line: its kind, the sentence in
 * words, its age and its one button. */
export interface BandLine {
  readonly actionId: string;
  readonly kind: BandKind;
  /** Coral for what only the owner can answer, green for one step from
   * the owner (approve a ready build plan, merge), as on BUILD. */
  readonly tone: 'question' | 'ready';
  readonly chip: string;
  readonly title: string;
  readonly sub: string;
  /** "waiting 15m", "ready 3m", "checked 2m ago". */
  readonly age: { readonly prefix: string; readonly since: string; readonly suffix: string };
  /** The one button's words, and its words while its answer is open. */
  readonly action: string;
  readonly hide: string | null;
  /** Its words on a phone's short line ("Review", "Open", "PR ↗"). */
  readonly short: string;
  /** The card the deck opens at (a conflict), or the board's card. */
  readonly cardKey: string | null;
  /** A pull request's page (https only), for Open PR. */
  readonly href: string | null;
}

/** BUILD's PR row's facts (owner-band.ts, rendered by board.ts). */
export { PR_READY_WORDS };

/** The band's line for one of BUILD's rows of this plan. */
export function bandLine(row: OwnerPlanRow | OwnerPrRow): BandLine {
  if (row.kind === 'pr') {
    const gitlab = row.pr.provider === 'gitlab';
    return {
      actionId: row.actionId,
      kind: 'pr',
      tone: 'ready',
      chip: 'Merge',
      title: `${row.pr.jobTitle} is ready to merge`,
      sub: prReadyWords(row.pr).join(' · '),
      age: { prefix: 'checked ', since: row.pr.checkedAt, suffix: ' ago' },
      action: gitlab ? 'Open MR ↗' : 'Open PR ↗',
      hide: null,
      short: gitlab ? 'MR ↗' : 'PR ↗',
      cardKey: null,
      href: safePrUrl(row.pr.prUrl),
    };
  }
  const base = { actionId: row.actionId, title: row.headline, age: { prefix: 'waiting ', since: row.ts, suffix: '' }, href: null };
  switch (row.reason) {
    case 'board':
      return {
        ...base,
        kind: 'board',
        tone: 'question',
        chip: 'Decision board',
        sub: row.board === undefined ? row.words ?? PLAN_ROW_CONSEQUENCE : `${row.board.optionCount} options · Recommended: ${row.board.recommendedLabel}`,
        action: 'Review the board',
        hide: 'Hide the board',
        short: 'Review',
        cardKey: row.board?.key ?? null,
      };
    case 'questions':
      return { ...base, kind: 'questions', tone: 'question', chip: 'Questions', sub: PLAN_ROW_CONSEQUENCE, action: 'Answer the questions', hide: null, short: 'Answer', cardKey: null };
    case 'conflict':
      return {
        ...base,
        kind: 'conflict',
        tone: 'question',
        chip: 'Plan conflict',
        sub: PLAN_CONFLICT_ROW_CONSEQUENCE,
        action: 'Open the card',
        hide: null,
        short: 'Open',
        // The card BUILD's link opens (`?card=<key>`).
        cardKey: cardAsked(new URL(row.href, 'http://plan.invalid').search),
      };
    case 'repository':
      return {
        ...base,
        kind: 'repository',
        tone: 'question',
        chip: 'Repository',
        sub: row.words ?? '',
        age: { prefix: 'failed ', since: row.ts, suffix: '' },
        action: 'Open the build plan',
        hide: 'Hide the build plan',
        short: 'Open',
        cardKey: null,
      };
    case 'build':
      return {
        ...base,
        kind: 'build',
        tone: 'ready',
        chip: 'Build plan',
        sub: PLAN_BUILD_ROW_CONSEQUENCE,
        age: { prefix: 'ready ', since: row.ts, suffix: '' },
        action: 'Open the build plan',
        hide: 'Hide the build plan',
        short: 'Open',
        cardKey: null,
      };
    // A draft to agree (#808): green, one step from the owner, as the build
    // plan to approve is; its button opens the build plan, Agree in view.
    case 'agree':
      return {
        ...base,
        kind: 'agree',
        tone: 'ready',
        chip: 'Blueprint',
        sub: PLAN_AGREE_ROW_CONSEQUENCE,
        age: { prefix: 'ready ', since: row.ts, suffix: '' },
        action: 'Open the build plan',
        hide: 'Hide the build plan',
        short: 'Open',
        cardKey: null,
      };
  }
}

/** A line's age as the band says it. */
export function bandAge(line: BandLine, now = Date.now()): string {
  return `${line.age.prefix}${formatAge(line.age.since, now)}${line.age.suffix}`;
}

/** An answer the owner gave on this page, yellow on the band until GC has
 * taken it on (owner ruling: "the row turns yellow … and goes once GC has
 * handed it over"). */
export interface BandAnswer {
  /** The row it answered (a deck sitting has its own id). */
  readonly actionId: string;
  readonly chip: string;
  /** Who carries it on: Margo for answers she reads, GC for an approval
   * (an approval starts no Margo turn: owner ruling 2026-12-19). */
  readonly who: 'Margo' | 'GC';
  /** What happens next, in GC's words where GC gave them. */
  readonly words: string;
  /** Heists an approval handed over: the row stays until a minion has
   * started each. */
  readonly handed: readonly string[];
  readonly at: string;
}

/** Where things stand for an answer the band shows yellow. */
export interface AnswerFacts {
  /** The snapshot still lists the row the answer was to. */
  readonly listed: boolean;
  /** Margo's turn is queued or thinking, or her answers window is armed. */
  readonly margoBusy: boolean;
  /** Heists of `handed` no minion has started yet. */
  readonly notStarted: number;
}

/** True while the yellow row stays: GC still lists what was answered, or
 * whoever carries it on has not taken it yet. */
export function answerStays(answer: BandAnswer, facts: AnswerFacts): boolean {
  if (facts.listed) return true;
  if (answer.who === 'Margo') return facts.margoBusy;
  return answer.handed.length > 0 && facts.notStarted > 0;
}

/** The yellow row's words for a deck sitting with answers. */
export function deckAnswerWords(count: number): string {
  return `You answered ${count === 1 ? 'a card' : `${count} cards`}. Margo reads your answers next.`;
}

/** True when approving `selected` leaves heists Approve offers now
 * (`firstTicks`, the build rules' own): the owner approves the rest later,
 * so FOR YOU's build plan row stays open for it rather than turning yellow. */
export function approvalLeavesSome(build: BuildPlan, view: BuildViewFacts, selected: readonly string[]): boolean {
  return [...firstTicks(buildFactsOf(build, view, true))].some((key) => !selected.includes(key));
}

/** The yellow row's words for an approval: the choice, then GC's words. */
export function approvalAnswerWords(words: string, choice: string | null): string {
  return choice === null ? words : `You chose “${choice}”. ${words}`;
}

/** The count a plan option in the picker carries: "· 2 for you", or
 * "· nothing waits" once the board snapshot is known; nothing before it. */
export function pickerCountWords(count: number | undefined, known: boolean): string {
  if (!known) return '';
  return count === undefined || count === 0 ? ' · nothing waits' : ` · ${count} for you`;
}
