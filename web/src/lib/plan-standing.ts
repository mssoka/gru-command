/**
 * Where an approved plan stands (owner 2026-12-20, docs/PLAN-ROOM.md "The
 * standing band"): once the owner approves a build plan, the Plan room says
 * so in one place, at the top of the Blueprint, and folds the reading walk
 * away. Pure: the page draws what this says.
 *
 * It reads only the facts "Where this stands" reads (the build in a few
 * numbers, `BuildSummary`, through `allMerged`), the heists' states and the
 * approvals, so the strip, the band and FOR YOU never disagree. Nothing
 * claims more than GC knows: with no status, an unreadable one, or no heist
 * handed over, the standing is `open` and the page is as it was.
 */

import type { PlanShapeName } from './board-protocol.js';
import type { BuildPlan } from '../../../src/plans/blueprint-doc.js';
import { buildFactsOf, firstTicks, type BuildViewFacts } from '../../../src/plans/build-rules.js';
import type { BuildSummary, HeistState } from '../../../src/plans/build-status-types.js';
import { PLANNER_NAME } from './plan-deck.js';
import { allMerged, buildStoppedWords } from './plan-stage.js';

/**
 * - `open`: no heist handed over yet, GC can't read the build, or the plan
 *   is archived: the page is as it was before any approval.
 * - `approved`: heists are handed over and none has begun (each waits for
 *   others or for a minion).
 * - `building`: a handed-over heist has begun (a minion has it, Perkins
 *   checks it, it waits to merge or merges, it merged, it stopped or is
 *   held), and not every heist is merged.
 * - `built`: every heist of the newest version is merged.
 */
export type PlanStanding = 'open' | 'approved' | 'building' | 'built';

export interface PlanStandingFacts {
  /** The plan still takes answers (an archived one keeps its page). */
  readonly planning: boolean;
  /** The newest Blueprint version, 0 with none, and its shape. */
  readonly blueprintRevision: number;
  readonly shape: PlanShapeName | null;
  /** The build in a few numbers, as "Where this stands" reads it; null
   * while there is none or GC's build view of this version is not read. */
  readonly build: BuildSummary | null;
  /** Every heist the status lists, with its state (`status.heists`). */
  readonly heists: readonly { readonly state: HeistState }[];
  /** The versions approvals handed over (`approvals`). */
  readonly approvals: readonly { readonly revision: number }[];
  /** GC says the newest version, a draft, can be agreed on the page now
   * (#808): it waits for the owner, not for Margo. */
  readonly agreeable?: boolean;
}

export interface PlanStandingView {
  readonly standing: PlanStanding;
  /** The owner has more of the Blueprint to approve (`approvable` after a
   * first approval: part of it approved, or a newer version changed heists). */
  readonly moreToApprove: boolean;
  /** The newest version is newer than the newest approval's and not agreed:
   * Margo is drafting a change. */
  readonly changing: boolean;
  /** Changing, and the draft can be agreed now: it waits for the owner to
   * agree it (#808). */
  readonly toAgree: boolean;
  /** The newest version an approval handed over; null in `open`. */
  readonly approvedVersion: number | null;
}

const OPEN: PlanStandingView = { standing: 'open', moreToApprove: false, changing: false, toAgree: false, approvedVersion: null };

/** States in which a handed-over heist has not begun: it waits for others,
 * or for a minion. */
const NOT_BEGUN: ReadonlySet<HeistState> = new Set(['waiting', 'queued']);

/** Where the plan stands, by the table in docs/PLAN-ROOM.md. */
export function planStanding(facts: PlanStandingFacts): PlanStandingView {
  const build = facts.build;
  if (!facts.planning || build === null || build.unreadable || !build.started) return OPEN;
  const handed = facts.heists.filter((heist) => heist.state !== 'planned');
  const standing: PlanStanding = allMerged(build) ? 'built' : handed.every((heist) => NOT_BEGUN.has(heist.state)) ? 'approved' : 'building';
  const approvedVersion = facts.approvals.length === 0 ? null : Math.max(...facts.approvals.map((approval) => approval.revision));
  const changing = approvedVersion !== null && facts.blueprintRevision > approvedVersion && facts.shape !== 'agreed';
  return {
    standing,
    moreToApprove: build.approvable === true,
    changing,
    toAgree: changing && facts.agreeable === true,
    approvedVersion,
  };
}

/** The reading walk folds by itself: approved, and nothing in the Blueprint
 * left to approve or being redrafted. */
export function foldsByItself(view: PlanStandingView): boolean {
  return view.standing !== 'open' && !view.moreToApprove && !view.changing;
}

/** What the owner chose (fold or read) holds while this stays the same: a
 * new draft opens the reader again, the next full approval folds it. */
export function standingFoldKey(view: PlanStandingView, blueprintRevision: number): string {
  return [view.approvedVersion ?? 0, blueprintRevision, view.moreToApprove ? 'more' : '', view.changing ? 'changing' : ''].join(':');
}

/** How many heists Approve offers now: the build rules' own ticks
 * (`firstTicks`), as the page's Approve and FOR YOU read them. */
export function heistsToApprove(build: BuildPlan, view: BuildViewFacts): number {
  return firstTicks(buildFactsOf(build, view, true)).size;
}

/** "A minion is building Shared list." / "Minions are building Shared list
 * and Export.": the end card's words for the heists a minion has. */
export function buildingWords(titles: readonly string[]): string | null {
  if (titles.length === 0) return null;
  if (titles.length === 1) return `A minion is building ${titles[0]}.`;
  return `Minions are building ${titles.slice(0, -1).join(', ')} and ${titles.at(-1)}.`;
}

/** "All 5 heists are merged, so the plan is done. It stays open: Change the
 * plan reopens it." once the plan's build has heists and every one is merged
 * (the Build plan step's "all 5 merged"); null otherwise. A done plan leaves
 * PLANS by itself (lead 2026-12-20); the header's Archive plan is the
 * owner's own "close it for good", never done by itself. */
export function allMergedOffer(build: BuildSummary | null): string | null {
  if (!allMerged(build)) return null;
  const merged = build!.total === 1 ? 'Its one heist is merged' : `All ${build!.total} heists are merged`;
  return `${merged}, so the plan is done. It stays open: Change the plan reopens it.`;
}

/** What the band says, from the facts the standing was read from. */
export interface StandingWordsFacts {
  readonly view: PlanStandingView;
  readonly build: BuildSummary;
  /** The heists handed over (not `planned`): how many are with the minions. */
  readonly handedOver: number;
  /** The titles of the heists a minion has now (`working`). */
  readonly building: readonly string[];
  /** Heists Approve offers now (the build rules' `firstTicks`). */
  readonly toApprove: number;
  /** The newest Blueprint version: the one Margo drafts while changing. */
  readonly blueprintRevision: number;
}

export interface StandingWords {
  /** Green for good news and done, yellow in motion. */
  readonly tone: 'done' | 'work';
  readonly headline: string;
  /** "version 4" beside Plan approved or Partly approved; null otherwise. */
  readonly version: string | null;
  /** The one plain sentence under the headline; null when the approve line
   * says it all (Partly approved). */
  readonly sentence: string | null;
  /** Once every heist is merged: the sentence says the plan is done. */
  readonly done: boolean;
  /** Beside Go to Approve: "3 of 5 heists are approved. 2 wait for your
   * approval." (Partly approved: "3 of 5 heists are with the minions;
   * nothing has started yet. 2 wait for your approval."). */
  readonly approve: string | null;
  /** "Margo is drafting version 4. The minions keep building what you
   * approved."; or, once that draft can be agreed, "Version 4 is a draft
   * that waits for you to agree it. …" (#808). */
  readonly changing: string | null;
  /** The changing line is about the owner's agreement: Go to Agree beside it. */
  readonly toAgree: boolean;
  /** "1 stopped, 2 held" (coral): FOR YOU lists what waits, not the band. */
  readonly stopped: string | null;
}

const heists = (count: number): string => (count === 1 ? '1 heist' : `${count} heists`);

/** The band's words for a standing other than `open`. */
export function standingWords(facts: StandingWordsFacts): StandingWords {
  const { view, build } = facts;
  if (view.standing === 'open') throw new Error('standingWords: an open plan has no standing band');
  // Done, unless Margo is drafting a change to it: then it is not done.
  const offer = view.standing === 'built' && !view.changing ? allMergedOffer(build) : null;
  // Part of the build plan approved and nothing begun: one pair of
  // sentences on the approve line, nothing said twice (lead 2026-12-20).
  const partly = view.standing === 'approved' && view.moreToApprove;
  const sentence = partly
    ? null
    : view.standing === 'approved'
      ? `${heists(facts.handedOver)} ${facts.handedOver === 1 ? 'is' : 'are'} with the minions. Nothing has started yet.`
      : offer ?? (view.standing === 'built'
        ? (build.total === 1 ? 'Its one heist is merged.' : `All ${build.total} heists are merged.`)
        : [`${build.merged} of ${build.total} merged.`, buildingWords(facts.building)].filter((part) => part !== null).join(' '));
  const left = Math.min(facts.toApprove, build.total);
  const waits = left === 0
    ? `Version ${facts.blueprintRevision} waits for your approval.`
    : `${left} ${left === 1 ? 'waits' : 'wait'} for your approval.`;
  const approve = !view.moreToApprove
    ? null
    : partly
      ? `${facts.handedOver} of ${heists(build.total)} ${facts.handedOver === 1 ? 'is' : 'are'} with the minions; nothing has started yet. ${waits}`
      : left === 0
        ? waits
        : `${build.total - left} of ${heists(build.total)} ${build.total - left === 1 ? 'is' : 'are'} approved. ${waits}`;
  const meanwhile = view.standing === 'built' ? 'What you approved stays built.' : 'The minions keep building what you approved.';
  const changing = !view.changing
    ? null
    : view.toAgree
      ? `Version ${facts.blueprintRevision} is a draft that waits for you to agree it. ${meanwhile}`
      : `${PLANNER_NAME} is drafting version ${facts.blueprintRevision}. ${meanwhile}`;
  return {
    tone: view.standing === 'building' ? 'work' : 'done',
    headline: partly ? 'Partly approved' : view.standing === 'approved' ? 'Plan approved' : view.standing === 'building' ? 'Being built' : 'Built',
    version: view.standing === 'approved' && view.approvedVersion !== null ? `version ${view.approvedVersion}` : null,
    sentence,
    done: offer !== null,
    approve,
    changing,
    toAgree: view.toAgree,
    stopped: buildStoppedWords(build),
  };
}
