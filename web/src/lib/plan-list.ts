/**
 * The plans as the Plan room lists them (owner 2026-12-25): the header menu
 * shows the live ones and the All plans page shows every one. Pure, so both
 * read one rule: the groups are BUILD's bands (plan-band.ts), and a plan's
 * status is said in the words the board and the room's strip use.
 */

import { PLAN_GROUP_ORDER, planGroup, type PlanGroup } from './plan-band.js';
import type { PlanSummaryJson } from './plan-client.js';
import { buildReadyWords, buildStoppedWords, planDisplayName, planStepTable } from './plan-stage.js';

/** Coral waits on the owner, green is ready to merge, the rest is quiet. */
export type PlanStatusTone = 'alert' | 'done' | 'quiet';

export interface PlanListEntry {
  readonly id: string;
  readonly name: string;
  readonly group: PlanGroup;
  readonly status: string;
  readonly tone: PlanStatusTone;
  /** When it last changed, its last merge included. */
  readonly changedAt: string;
}

/** The groups the menu always lists; the others wait behind the search and
 * All plans, so the menu never grows with the plans that are over. */
export const LIVE_PLAN_GROUPS: readonly PlanGroup[] = ['needs-you', 'in-flight', 'settled'];

/** From this many plans on, the menu has a search. */
export const PLAN_SEARCH_FROM = 8;

function statusOf(plan: PlanSummaryJson, group: PlanGroup, forYou: number): Pick<PlanListEntry, 'status' | 'tone'> {
  if (group === 'archived') return { status: 'archived', tone: 'quiet' };
  if (group === 'settled') return { status: 'settled today', tone: 'quiet' };
  if (group === 'cold') return { status: 'all merged', tone: 'quiet' };
  if (group === 'needs-you') {
    const waiting = forYou > 0 ? forYou : plan.openQuestions;
    if (waiting > 0) return { status: `${waiting} for you`, tone: 'alert' };
    const stopped = buildStoppedWords(plan.build);
    if (stopped !== null) return { status: stopped, tone: 'alert' };
    const ready = buildReadyWords(plan.build);
    return ready !== null ? { status: ready, tone: 'done' } : { status: 'needs you', tone: 'alert' };
  }
  const steps = planStepTable({ ...plan, planning: true });
  if (plan.build?.started === true && !plan.build.unreadable) return { status: steps.find((step) => step.id === 'build')!.word, tone: 'quiet' };
  const now = steps.find((step) => step.state === 'now') ?? steps[0]!;
  return { status: `${now.label} · ${now.word}`, tone: 'quiet' };
}

export function planListEntries(
  plans: readonly PlanSummaryJson[],
  opts: { readonly forYou: ReadonlyMap<string, number>; readonly now: number },
): readonly PlanListEntry[] {
  return plans.map((plan) => {
    const forYou = opts.forYou.get(plan.id) ?? 0;
    const group = planGroup(plan, { forYou, now: opts.now });
    const doneAt = plan.build?.doneAt;
    return {
      id: plan.id,
      name: planDisplayName(plan.name),
      group,
      ...statusOf(plan, group, forYou),
      changedAt: doneAt !== undefined && doneAt > plan.updatedAt ? doneAt : plan.updatedAt,
    };
  });
}

/** The plans whose name holds every word typed, in any case and order. */
export function findPlans(entries: readonly PlanListEntry[], query: string): readonly PlanListEntry[] {
  const words = query.toLocaleLowerCase().split(/\s+/u).filter((word) => word !== '');
  return entries.filter((entry) => {
    const name = entry.name.toLocaleLowerCase();
    return words.every((word) => name.includes(word));
  });
}

export interface PlanListGroup {
  readonly group: PlanGroup;
  readonly entries: readonly PlanListEntry[];
}

/** The entries in BUILD's order of groups, a group with none left out. */
export function groupPlans(entries: readonly PlanListEntry[], groups: readonly PlanGroup[] = PLAN_GROUP_ORDER): readonly PlanListGroup[] {
  return groups
    .map((group) => ({ group, entries: entries.filter((entry) => entry.group === group) }))
    .filter((listed) => listed.entries.length > 0);
}

export type PlanFilter = 'all' | 'open' | 'done' | 'archived';

/** The All plans page's filters, in the order they show. */
export const PLAN_FILTERS: readonly { readonly id: PlanFilter; readonly label: string; readonly groups: readonly PlanGroup[] }[] = [
  { id: 'all', label: 'All', groups: PLAN_GROUP_ORDER },
  { id: 'open', label: 'Open', groups: ['needs-you', 'in-flight'] },
  { id: 'done', label: 'Done', groups: ['settled', 'cold'] },
  { id: 'archived', label: 'Archived', groups: ['archived'] },
];

export function filterPlans(entries: readonly PlanListEntry[], filter: PlanFilter): readonly PlanListEntry[] {
  const groups = PLAN_FILTERS.find((candidate) => candidate.id === filter)!.groups;
  return entries.filter((entry) => groups.includes(entry.group));
}

/** The newest change first; the plan id breaks a tie. */
export function newestFirst(entries: readonly PlanListEntry[]): readonly PlanListEntry[] {
  return [...entries].sort((left, right) => right.changedAt.localeCompare(left.changedAt) || left.id.localeCompare(right.id));
}
