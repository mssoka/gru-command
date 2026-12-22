/**
 * What a plan's build is now (#693 phase 3): the shape the one status
 * function (`src/plans/build-status.ts`) fills, `GET /api/plans/:id/build`
 * gives as `build.status`, and the Plan room's waves view, the PLANS band
 * and Gru read. Types and constants only.
 */

/** A heist's states, in the order a card reads them, least advanced first.
 *
 * - `planned`: no approval handed it over yet (or it was approved on an
 *   older version whose heist read differently).
 * - `waiting`: handed over; waits for heists not yet merged (`waitingOn`).
 * - `queued`: free to start; waits for a minion (a free slot, admission,
 *   the briefing check).
 * - `working`: a minion has it.
 * - `with-perkins`: delivered; in review, not yet passed with green checks.
 * - `ready-to-merge`: Perkins passed it, the checks are green, and it waits
 *   for the owner's merge (`prUrl` always set).
 * - `merging`: passed and green, and GC merges it by itself (automatic
 *   merging): never "for you".
 * - `merged`: its pull request is merged.
 * - `failed`: it stopped and will not finish by itself (`reason`).
 * - `held`: held by the owner, GC or its minion (`heldBy`, `reason`).
 */
import type { BuildHeistProfileName } from './profile-names.js';
import type { PlanBoardApprovalDecision } from './board.js';
import type { BuildHold } from './build-plan.js';
import type { BuildHandover } from './build-rules.js';
import type { TaskProfileChoice } from '../task-profiles.js';

/** GC's own heist in every approval: the Blueprint, as Markdown, in the
 * repository. A dot keeps it apart from every build heist's key (a slug).
 * Defined here, pure, and re-exported by build-slice for the server. */
export const BLUEPRINT_FILE_HEIST = 'plan.blueprint';
export const BLUEPRINT_FILE_TITLE = 'Put the Blueprint in the repository';

/** GC's heist that takes out what a heist the plan no longer has built
 * (the owner's "Take it out"): `plan.take-out.<that heist's key>`. A dot
 * keeps it apart from every build heist's key. */
export const TAKE_OUT_HEIST_PREFIX = 'plan.take-out.';

/** A version's heist identities, by key. A hand-over recorded with another
 * identity the same heist had still matches it here ({@link
 * sameHeistIdentity}): the one from before task profiles were left out of it
 * (GC 1.1.1), or the set-up heist's from before its merge (#812). */
export class HeistIdentities extends Map<string, string> {
  readonly #before = new Map<string, readonly string[]>();

  /** Records another identity a hand-over of `key` may carry. */
  recordedBefore(key: string, identity: string): void {
    this.#before.set(key, [...this.#before.get(key) ?? [], identity]);
  }

  /** Whether `recorded`, an identity a hand-over recorded, is heist `key`
   * as this version reads it. */
  matches(key: string, recorded: string | null | undefined): boolean {
    if (recorded === null || recorded === undefined) return false;
    return this.get(key) === recorded || this.#before.get(key)?.includes(recorded) === true;
  }

  /** The same identities without `key`. */
  without(key: string): HeistIdentities {
    const copy = new HeistIdentities([...this].filter(([candidate]) => candidate !== key));
    for (const [candidate, before] of this.#before) {
      if (candidate !== key) for (const identity of before) copy.recordedBefore(candidate, identity);
    }
    return copy;
  }
}

/** Whether a recorded hand-over identity is heist `key` of a version. */
export function sameHeistIdentity(identities: ReadonlyMap<string, string>, key: string, recorded: string | null | undefined): boolean {
  if (identities instanceof HeistIdentities) return identities.matches(key, recorded);
  return recorded !== null && recorded !== undefined && identities.get(key) === recorded;
}

/** The take-out heist id for a dropped heist's key. */
export function takeOutHeistId(key: string): string {
  return `${TAKE_OUT_HEIST_PREFIX}${key}`;
}

/** The heist a take-out heist takes out, or null for any other heist. */
export function takenOutKey(heistId: string): string | null {
  return heistId.startsWith(TAKE_OUT_HEIST_PREFIX) ? heistId.slice(TAKE_OUT_HEIST_PREFIX.length) : null;
}

/** Whether a hand-over's work will never come: its entry failed or was
 * cancelled, its job was binned, or its job is `done`. GC reads a merge it
 * sees as `merged`, so `done` is closed without one, and nothing that waits
 * for its merge can ever start (#814, #817). A job closed as `done` by hand
 * can hide a merge: GC doesn't look again, and counts it as not merged. */
export function handOverDead(entryState: string, jobStatus: string | null | undefined): boolean {
  return entryState === 'failed' || entryState === 'cancelled' || jobStatus === 'binned' || jobStatus === 'done';
}

/** The hand-over a dropped heist is read by, of its own (oldest first): the
 * newest alive one, but one that waits on work of its own that died can
 * never start, so an earlier alive one goes before it (#817). */
export function droppedNewest<T extends { readonly dead: boolean; readonly started: boolean }>(
  own: readonly T[],
  handOverOf: (item: T) => { readonly entryId: string; readonly prerequisites: readonly string[] },
): T | undefined {
  const alive = own.filter((item) => !item.dead);
  const stuck = (item: T): boolean => !item.started && own.some((other) => other.dead && handOverOf(item).prerequisites.includes(handOverOf(other).entryId));
  return [...alive].reverse().find((item) => !stuck(item)) ?? alive.at(-1);
}

export const HEIST_STATES = ['planned', 'waiting', 'queued', 'working', 'with-perkins', 'ready-to-merge', 'merging', 'merged', 'failed', 'held'] as const;
export type HeistState = (typeof HEIST_STATES)[number];

/** Where several heists show as one (a requirement, a step, the plan), the
 * first state here that any of them is in: what needs the owner first
 * (failed, held, then a pull request waiting for their merge), then the
 * least advanced. */
export const HEIST_ATTENTION_ORDER: readonly HeistState[] = ['failed', 'held', 'ready-to-merge', 'planned', 'waiting', 'queued', 'working', 'with-perkins', 'merging', 'merged'];

/** The one state several heists show as (`HEIST_ATTENTION_ORDER`): `planned`
 * for none, as for a requirement no heist covers. */
export function attentionState(states: readonly HeistState[]): HeistState {
  return HEIST_ATTENTION_ORDER.find((state) => states.includes(state)) ?? 'planned';
}

/** A heist another one waits on, with its state, so a card can say
 * "Waiting for you to merge Accounts". */
export interface HeistWait {
  readonly key: string;
  readonly title: string;
  readonly state: HeistState;
}

export interface HeistStatus {
  readonly key: string;
  readonly state: HeistState;
  /** The requirement ids it covers. */
  readonly requirements: readonly string[];
  /** The ids of the flow steps that name those requirements. */
  readonly steps: readonly string[];
  /** The card's one line, in the owner's words: "With Perkins", "Waiting
   * for you to merge Accounts", "Failed: the checks failed twice". */
  readonly words: string;
  /** `waiting`: each heist it waits on that is not merged; [] otherwise. */
  readonly waitingOn: readonly HeistWait[];
  /** `failed` and `held`: why, in plain words; null otherwise. */
  readonly reason: string | null;
  /** `held`: who holds it, a hold by Gru or Silas named as theirs; null
   * otherwise. */
  readonly heldBy: 'owner' | 'gru' | 'silas' | 'gc' | 'minion' | null;
  /** Its job, once one is dispatched. */
  readonly jobId: string | null;
  /** Its pull or merge request, once one is on record; always set for
   * `ready-to-merge`. */
  readonly prUrl: string | null;
  /** The Blueprint version it was handed over on; null while `planned`. */
  readonly revision: number | null;
  /** A heist handed over keeps its state, words, job and pull request
   * whatever a newer version says. When the newest version reads it
   * differently, this says so beside them: "Being built as version 1 read
   * it; version 2 changes it", "Merged as …", "Approved as …"; null
   * otherwise. So `planned` means only never handed over. */
  readonly changed: string | null;
  /** The set-up heist's card note about CI, when there is one: the host's
   * reason a job never started, what GC read of the repository's CI
   * settings when it made it, or that CI has not run yet. Absent otherwise. */
  readonly ciNote?: string | null;
  /** True while its job is held for a plan conflict (blocked, with a live
   * `plan-conflict` obligation): archiving the plan clears that hold and
   * bins the job, so the Plan page's Archive confirm counts it. Absent
   * otherwise. */
  readonly conflictHeld?: true;
}

/** A requirement (`R3`) or a step (its id): one state for its heists
 * (`attentionState`); `planned` when no heist covers it. */
export interface PartStatus {
  readonly id: string;
  readonly state: HeistState;
  readonly heists: readonly string[];
}

/** A plan's build in a few numbers: `GET /api/plans` (each plan's `build`,
 * null without an agreed build plan), the PLANS band and FOR YOU. GC's own
 * Blueprint heist is not counted. */
export interface BuildSummary {
  readonly total: number;
  readonly merged: number;
  readonly ready: number;
  readonly failed: number;
  readonly held: number;
  /** At least one heist was handed over. */
  readonly started: boolean;
  /** GC can't read this plan's build: the page says "GC can't tell how this
   * build stands", `heists` is [] and the lines say so; other plans are
   * untouched. */
  readonly unreadable: boolean;
  /** The owner has something to approve of the newest version as the page
   * opens it: a heist the page opens ticked, or a dropped heist to cancel
   * (`canApprove`, src/plans/build-rules.ts). FOR YOU and "Where this
   * stands" offer the build plan only when this is true. Absent (an older
   * server, or before the status fills it): no, never yes. */
  readonly approvable?: boolean;
  /** The owner can agree the newest version on the Plan page now: it is a
   * draft that carries its build plan and nothing keeps it back. True
   * exactly when the build view's `agree.ready` is (`agreeStanding`,
   * src/plans/build-rules.ts; #808 A3); a planner turn does not change it.
   * FOR YOU's "waits for you to agree it" row and the counts read it.
   * Absent (an older server, or a summary that is null because the newest
   * version has no build plan): no, never yes. */
  readonly agreeable?: boolean;
  /** When the build was all merged: every heist of the newest version is
   * merged, and this is when the last of them was (its job's last change,
   * the time BUILD's bands read a merged job by). The PLANS band reads a
   * done plan as Settled on that day and Cold after it. Absent while a
   * heist is not merged, when GC can't read the build, and from a server
   * older than it: a done plan then reads Settled, never Cold. */
  readonly doneAt?: string;
}

/** `GET /api/plans/:id/build`'s `build.status`. */
export interface BuildStatus {
  /** Every heist of the newest version's build plan, in its order; then the
   * heists the newest version dropped while their work goes on (they leave
   * once merged or stopped). The summary counts only the newest version's
   * heists. */
  readonly heists: readonly HeistStatus[];
  readonly requirements: readonly PartStatus[];
  readonly steps: readonly PartStatus[];
  readonly summary: BuildSummary;
  /** Lines GC wrote that Gru may quote: "3 of 8 heists merged; Saved lists
   * is with Perkins; Sharing waits on Saved lists." */
  readonly lines: readonly string[];
}

// ---------------------------------------------------------------------
// The build view's wire shape (`GET /api/plans/:id/build` and the
// approval's answer), type-only so the server, the page and the mock all
// read the one shape the server exports.
// ---------------------------------------------------------------------

/** One difference between what the owner approved last and what the plan
 * says now: GC's words naming the part, then the plan's own words, whole
 * (null where there is none: something new, or something gone). An owner's
 * note is never in one. */
export interface BuildHeistChange {
  readonly what: string;
  readonly now: string | null;
  readonly before: string | null;
}

/** A heist of the newest version, as GC would hand it over. */
export interface BuildHeistView {
  readonly key: string;
  readonly title: string;
  /** The game-dev task profile this heist will run as (owner override or
   * the Blueprint's); absent in a software plan. */
  readonly profile?: BuildHeistProfileName;
  readonly handover: BuildHandover;
  /** Its current pipeline entry, or null. */
  readonly entry: { readonly id: string; readonly state: 'waiting' | 'ready' | 'admitting' | 'admitted' | 'failed' | 'cancelled'; readonly job: string | null } | null;
  /** Its newest live started entry, or null: the work a change changes.
   * `takeOut` when that entry takes the heist's work out: it came back, so
   * it is built from the start once that is merged (#814). */
  readonly base: { readonly id: string; readonly job: string | null; readonly takeOut?: true } | null;
  /** What changed from the current entry (what the owner approved last) to
   * this version, in the owner's words; empty when nothing did or no
   * entry was handed over. */
  readonly changes: readonly BuildHeistChange[];
  /** True when the heist's held minion is amended in place instead of
   * getting a follow-up (#693 phase 6): the change goes to its running job
   * and a directive resumes it. */
  readonly amend?: true;
  /** Heists whose not-started entries wait on its work: ticking it (or a
   * take-out of it) moves them onto its new entry. */
  readonly moves: readonly string[];
}

/** A heist handed over before that the newest version no longer has. */
export interface BuildDropped {
  readonly key: string;
  readonly title: string;
  readonly entryId: string;
  /** Not started: the next approval cancels it. Started: it finishes. */
  readonly started: boolean;
  /** Heists whose not-started entries wait on its entry: cancelling it
   * or taking it out moves them onto new ones. */
  readonly moves: readonly string[];
  /** Heists of the newest version that build a requirement it built too:
   * their work stays when it is taken out. */
  readonly sameWork: readonly string[];
  /** A take-out of it has been handed over already. */
  readonly takeOut: boolean;
  /** It started, and a change to it still waits: the next approval cancels
   * that change (#817). */
  readonly changeWaits?: true;
}

export type BuildLimitKind = 'answers' | 'heist' | 'blueprint' | 'plan' | 'approval' | 'setup';

/** Something too large to hand over, in words the owner and Margo read.
 * The approval refuses a ticked heist a limit names; `approval` holds
 * nothing and asks for an approval in parts. */
export interface BuildLimit {
  readonly kind: BuildLimitKind;
  readonly heists: readonly string[];
  readonly words: string;
}

/** An approval of a plan's build, as GC recorded it. */
export interface BuildApprovalView {
  readonly approvalId: string;
  readonly planId: string;
  readonly revision: number;
  readonly sha256: string;
  readonly selected: readonly string[];
  readonly moved: readonly string[];
  readonly cancelled: readonly string[];
  readonly blueprintFile: boolean;
  readonly repo: string;
  readonly after: string | null;
  /** The board choice the approval recorded (#745); absent when none. */
  readonly boardDecision?: PlanBoardApprovalDecision;
  readonly approvedAt: string;
}

/** A repository GC is creating for a plan now: the step it is on. Held in
 * memory: the ledger records how it ended. */
export type RepoCreatingStep = 'check' | 'folder' | 'commit' | 'remote' | 'private' | 'push' | 'config' | 'manage';

export interface RepoCreating {
  readonly approvalId: string;
  readonly name: string;
  readonly host: string;
  readonly step: RepoCreatingStep;
  readonly startedAt: string;
}

/** Why GC could not create a plan's repository, as the view shows it. */
export interface NewRepositoryFailure {
  readonly approvalId: string;
  readonly name: string;
  readonly host: string;
  readonly step: string;
  readonly words: string;
  readonly stays: string | null;
  readonly failedAt: string;
}

/** The repository GC created for a plan, as the view shows it. */
export interface NewRepositoryCreated {
  readonly approvalId: string;
  readonly name: string;
  readonly host: string;
  /** Who GC was signed in as. */
  readonly account: string;
  /** Where it lives: the account, or an organisation (#805). */
  readonly owner: string;
  readonly url: string;
  readonly createdAt: string;
  readonly ci: string | null;
}

/** A plan that has no repository, or got one from GC: what the page shows
 * about it. */
export interface NewRepositoryView {
  /** A name from the plan's, for the page's field. */
  readonly suggested: string;
  readonly creating: RepoCreating | null;
  /** How the newest try ended, while the plan has no repository. */
  readonly failure: NewRepositoryFailure | null;
  readonly created: NewRepositoryCreated | null;
}

/** What the build view says of a plan (`GET /api/plans/:id/build`). */
export interface BuildView {
  readonly planId: string;
  /** The newest Blueprint version; 0 when there is none. */
  readonly revision: number;
  readonly shape: 'drafting' | 'agreed' | null;
  /** The sha256 an approval of this version sends; null with no build plan. */
  readonly sha256: string | null;
  readonly repo: string | null;
  /** What holds heists back now. */
  readonly holds: readonly BuildHold[];
  readonly limits: readonly BuildLimit[];
  readonly heists: readonly BuildHeistView[];
  readonly dropped: readonly BuildDropped[];
  /** Where GC puts the copy of the plan in the repository, and whether the
   * copy handed over already reads as this version. */
  readonly blueprintFile: { readonly path: string; readonly current: boolean };
  readonly approvals: readonly BuildApprovalView[];
  /** Who merges each heist's pull request: the owner, or GC once Perkins
   * passed it. The page says it before the owner approves. */
  readonly mergedBy: 'owner' | 'gc';
  /** The notes the owner sent that Margo has not closed, with what each is
   * on: while one waits, nothing of the plan is approved. */
  readonly notesWaiting: readonly { readonly id: string; readonly on: string }[];
  /** What each heist is now and its numbers, when the server reads them
   * (src/plans/build-status.ts); absent from a GC that does not send it. */
  readonly status?: BuildStatus | null;
  /** Null for a plan built in a repository GC did not create for it. */
  readonly newRepository: NewRepositoryView | null;
  /** Whether the owner can agree the newest version on the Plan page now
   * (#808): `ready` with no words, or GC's sentence of why not and what to
   * do. Null when there is no Blueprint document, or the newest version is
   * agreed. Absent from a GC that does not send it: the page shows no
   * press. */
  readonly agree?: { readonly ready: boolean; readonly words: string | null } | null;
  /** True only for a plan in an explicit game-dev repository. */
  readonly gameDev?: true;
  /** The game-dev task profiles the owner can choose, resolved for this
   * instance; absent in a software plan. */
  readonly profiles?: readonly TaskProfileChoice[];
}

/** A heist an approval handed over, with its pipeline entry. */
export interface HandedOver {
  readonly key: string;
  readonly title: string;
  readonly entryId: string;
  /** The pipeline entry's state once the pipeline has looked at it
   * (`ready`: it can start now; `waiting`: on others). */
  readonly state: string | null;
}

export interface BuildApproved {
  readonly approval: BuildApprovalView;
  readonly handedOver: readonly HandedOver[];
  /** Entries this approval cancelled before they started. */
  readonly cancelled: readonly { readonly key: string; readonly title: string; readonly entryId: string }[];
  /** True when this was the same approval sent again. */
  readonly again: boolean;
  /** What the FEED row and the plan's conversation say. */
  readonly words: string;
}
