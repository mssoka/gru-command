/**
 * Where a plan sits, in BUILD's bands (owner 2026-12-20: "once the plan is
 * done … moved to settled or cold … like we have in build"). The PLANS band
 * and the Plan room's picker read this one rule, with BUILD's band names
 * and meanings (`BandId`, board-bands.ts):
 *
 *   needs-you — something of it waits on the owner;
 *   in-flight — not done, and nothing of it waits on the owner;
 *   settled   — done, and it became done today (local day, as BUILD reads
 *               a merged job);
 *   cold      — done before today.
 *
 * Done: the newest Blueprint is agreed (Margo is not redrafting it), its
 * build has heists and every one is merged, and nothing waits on the
 * owner. Nothing is stored: a done plan that changes (a new draft, a card,
 * something to approve) is in flight or needs the owner again by the same
 * rule. Nothing archives by itself: Archive stays the owner's own "close
 * for good", since an archived plan takes no more changes.
 */

import type { BandId } from './board-bands.js';
import type { PlanBoardView } from './board-protocol.js';
import { ownerPlanRows } from './owner-band.js';
import { buildReadyWords, buildStoppedWords } from './plan-stage.js';

/** What the rule reads of a plan: the board's plan, or the plan list's
 * (`PlanSummaryJson`, which carries the same fields and its status). */
export type PlanBandFacts = PlanBoardView;

export interface PlanBandOptions {
  /** What FOR YOU counts for the plan (`roomCounts(...).byPlan`, BUILD's
   * rows): its cards, its build plan, its pull requests ready to merge.
   * Absent before the board snapshot is known. */
  readonly forYou?: number;
  readonly now?: number;
}

/**
 * Something of the plan waits on the owner: a FOR YOU row of it (cards, a
 * decision board, a conflict, a draft to agree, the build plan to approve, a repository GC
 * could not create, a pull request ready to merge), or a heist of its build
 * ready to merge, stopped or held (the band's green and coral notes). The
 * readings are FOR YOU's and the band's own; none is made again here.
 */
export function planWaitsOnOwner(plan: PlanBandFacts, forYou = 0): boolean {
  return forYou > 0
    || ownerPlanRows([plan]).length > 0
    || buildReadyWords(plan.build) !== null
    || buildStoppedWords(plan.build) !== null;
}

/** The newest agreed Blueprint's build has heists and every one is merged.
 * A build GC can't read is never done; neither is one Margo redrafts. */
export function planBuilt(plan: PlanBandFacts): boolean {
  const build = plan.build ?? null;
  return plan.shape === 'agreed' && build !== null && !build.unreadable && build.total > 0 && build.merged === build.total;
}

/** True when `at` is before the start of `now`'s local day. A time that
 * cannot be read is not before it (never a guess). */
function beforeToday(at: string, now: number): boolean {
  const then = Date.parse(at);
  if (!Number.isFinite(then)) return false;
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  return then < today.getTime();
}

/** The plan's band. A done plan with no time it was done (a server older
 * than `doneAt`) reads Settled, never Cold. */
export function planBand(plan: PlanBandFacts, opts: PlanBandOptions = {}): BandId {
  if (planWaitsOnOwner(plan, opts.forYou ?? 0)) return 'needs-you';
  if (!planBuilt(plan)) return 'in-flight';
  const doneAt = plan.build?.doneAt;
  if (doneAt === undefined) return 'settled';
  return beforeToday(doneAt, opts.now ?? Date.now()) ? 'cold' : 'settled';
}

/** The picker's groups: BUILD's bands, then the archived plans. */
export type PlanGroup = BandId | 'archived';

export const PLAN_GROUP_ORDER: readonly PlanGroup[] = ['needs-you', 'in-flight', 'settled', 'cold', 'archived'];

/** The picker's plain labels, in BUILD's order. */
export const PLAN_GROUP_LABELS: Readonly<Record<PlanGroup, string>> = {
  'needs-you': 'Needs you',
  'in-flight': 'In progress',
  settled: 'Settled',
  cold: 'Cold',
  archived: 'Archived',
};

/** A listed plan's group: archived (kept as it was, takes no changes), else
 * its band. */
export function planGroup(plan: PlanBandFacts & { readonly status?: string }, opts: PlanBandOptions = {}): PlanGroup {
  return plan.status === 'archived' ? 'archived' : planBand(plan, opts);
}

/** How many plans in motion or settled today the PLANS band shows before
 * "All plans"; a plan that waits on the owner is always shown. */
export const PLANS_BAND_SIZE = 5;

export interface PlansBandEntry<P> {
  readonly plan: P;
  readonly band: BandId;
}

/** The PLANS band for one snapshot. `absent`: the server sends no plans
 * block (one from before the band); `unreadable`: it could not read them;
 * `folded`: nothing in motion and nothing settled today, so PLANS folds
 * into the Empty row; `listed`: the band shows. */
export interface PlansBandList<P> {
  readonly state: 'absent' | 'unreadable' | 'folded' | 'listed';
  /** The rows: what waits on the owner, then in flight, then settled today. */
  readonly shown: readonly PlansBandEntry<P>[];
  /** Plans in motion or settled today past the band's size. */
  readonly more: number;
  /** Plans done before today: behind "All plans", never drawn. */
  readonly cold: number;
  /** Plans that wait on the owner or are in flight. */
  readonly inMotion: number;
  readonly settled: number;
}

/**
 * The band's plans: those that wait on the owner first (newest card wait
 * first, then the newest change), then those in flight (newest change
 * first), then those settled today (the newest done first); the plan id
 * breaks a tie. Every plan that waits on the owner is shown; the rest fill
 * the band up to its size. Cold plans are counted, not listed.
 */
export function plansBandList<P extends PlanBandFacts>(
  plans: readonly P[] | null | undefined,
  opts: { readonly forYou?: ReadonlyMap<string, number>; readonly now?: number; readonly size?: number } = {},
): PlansBandList<P> {
  if (plans === undefined) return { state: 'absent', shown: [], more: 0, cold: 0, inMotion: 0, settled: 0 };
  if (plans === null) return { state: 'unreadable', shown: [], more: 0, cold: 0, inMotion: 0, settled: 0 };
  const now = opts.now ?? Date.now();
  const banded = plans.map((plan) => ({ plan, band: planBand(plan, { forYou: opts.forYou?.get(plan.id) ?? 0, now }) }));
  const of = (band: BandId): PlansBandEntry<P>[] => banded.filter((entry) => entry.band === band);
  const byChange = (left: PlansBandEntry<P>, right: PlansBandEntry<P>): number =>
    (right.plan.oldestWaitingAt ?? '').localeCompare(left.plan.oldestWaitingAt ?? '')
    || right.plan.updatedAt.localeCompare(left.plan.updatedAt)
    || left.plan.id.localeCompare(right.plan.id);
  const byDone = (left: PlansBandEntry<P>, right: PlansBandEntry<P>): number =>
    (right.plan.build?.doneAt ?? '').localeCompare(left.plan.build?.doneAt ?? '') || byChange(left, right);
  const waiting = of('needs-you').sort(byChange);
  const going = of('in-flight').sort(byChange);
  const settled = of('settled').sort(byDone);
  const cold = of('cold').length;
  const rest = [...going, ...settled];
  const room = Math.max(0, (opts.size ?? PLANS_BAND_SIZE) - waiting.length);
  const shown = [...waiting, ...rest.slice(0, room)];
  return {
    state: shown.length === 0 ? 'folded' : 'listed',
    shown,
    more: Math.max(0, rest.length - room),
    cold,
    inMotion: waiting.length + going.length,
    settled: settled.length,
  };
}

/** The band's count, in the words its rows use: "2 in motion · 1 settled
 * today"; a part with none is left out. */
export function plansCountWords(list: Pick<PlansBandList<unknown>, 'inMotion' | 'settled'>): string {
  return [
    list.inMotion > 0 ? `${list.inMotion} in motion` : null,
    list.settled > 0 ? `${list.settled} settled today` : null,
  ].filter((part) => part !== null).join(' · ');
}

/** How many plans the band lists: in motion and settled today (cold ones
 * are behind "All plans"). The PLANS shortcut's number. */
export function plansListed(list: Pick<PlansBandList<unknown>, 'inMotion' | 'settled'>): number {
  return list.inMotion + list.settled;
}

/** "+2 cold", the quiet line for the plans behind "All plans" (BUILD's
 * "+K older settled"); null with none. */
export function plansColdWords(cold: number): string | null {
  return cold > 0 ? `+${cold} cold` : null;
}

/** Why PLANS is folded into the Empty row: no plan open at all, or every
 * open plan done before today. */
export function plansFoldedReason(cold: number): string {
  return cold > 0 ? `nothing in motion · ${cold} cold · All plans` : 'no open plans · All plans';
}
