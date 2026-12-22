import type { AgreeDraft, AgreeRead, BlueprintDocument, BuildHeistProfileName, BuildPlan } from './blueprint-doc.js';
import { BUILD_HEIST_PROFILES } from './profile-names.js';
import { dashedHeistSteps, holdWords, joinNames, type BuildHold } from './build-plan.js';
import { parseBoardDecision, type PlanBoardDecisionChoice } from './board.js';
import { takeOutHeistId, takenOutKey, type BuildHeistChange } from './build-status-types.js';
export { takeOutHeistId, takenOutKey };
export type { BuildHeistChange } from './build-status-types.js';

/**
 * Who may build what, and what an approval of a plan's build does (#693
 * phase 3, docs/PLAN-ROOM.md "Approving the build"): one set of rules for
 * the approval route, the Plan page and its mock, so what the page says
 * before the press is what GC does after it. Pure, with no Node import.
 *
 * - **Each heist's tick**, by how it stands against what was handed over
 *   (its handover): one never handed over is built, one changed since is
 *   built as it reads now, one that stopped is tried again from the
 *   beginning. One handed over as it reads now has no tick, and nor has one
 *   that has started: it is built as the version that was approved.
 * - **What goes with a tick**: what the heist waits for, unless that is
 *   handed over as it reads now; the heists whose queued work waits on its
 *   earlier hand-over (they move onto the new one), and what those wait
 *   for. A heist one of these can't go with can't be ticked, and says why.
 * - **What an approval does**: what it hands over, what moves, what it
 *   cancels, what it refuses and in which words, and which heists can be
 *   handed to the minions at once and which wait for what to be merged.
 */

/** How a heist stands against what was handed over before. */
export type BuildHandover = 'new' | 'handed-over' | 'changed' | 'started' | 'failed';

export const BUILD_HANDOVERS: readonly BuildHandover[] = ['new', 'handed-over', 'changed', 'started', 'failed'];

/** A rule was given something GC never sends: a caller bug, named. */
export class BuildRulesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BuildRulesError';
  }
}

/** A heist handed over before, as GC knows it now. */
export interface HeistStanding {
  readonly handover: BuildHandover;
  /** Its work is merged: a heist that waits on it can be handed to the
   * minions at once. */
  readonly merged: boolean;
  /** The heists whose queued work, not started, waits on its work, near or
   * far: handing it over again moves them onto the new hand-over. */
  readonly moves: readonly string[];
  /** The Blueprint version its work is built as; null when GC can't say. */
  readonly builtAs: number | null;
  /** It has a live started entry whose work a change changes. */
  readonly hasBase: boolean;
  /** That entry's work is merged: a change starts at once. */
  readonly baseMerged: boolean;
  /** That entry takes the heist's work out: it came back, and is built from
   * the start once that is merged (#814). */
  readonly takenOut?: boolean;
  /** What changed from the current entry to this version, in the owner's
   * words; empty when nothing did. */
  readonly changes: readonly BuildHeistChange[];
  /** A handover this page doesn't know: no tick, and what waits on it held
   * back. */
  readonly unknown: boolean;
  /** A held conflict heist changed in place (#693 phase 6): its change is
   * an amendment to the running job, so no follow-up waits on its base and
   * what waits on that job does not move. What waits on an earlier change
   * of it that still waits does: the amendment replaces that change (#817). */
  readonly amend?: boolean;
}

/** A heist handed over before that the plan no longer has, and whose work
 * was not given up. */
export interface DroppedStanding {
  readonly key: string;
  readonly title: string;
  /** Started: it finishes. Not started: the next approval cancels it. */
  readonly started: boolean;
  /** The heists whose queued work waits on its work, near or far. */
  readonly moves: readonly string[];
  /** A take-out of it has been handed over already: no tick for another. */
  readonly takeOut?: boolean;
  /** It started, and a change to it still waits: the next approval cancels
   * that change (#817). */
  readonly changeWaits?: boolean;
}

/** What holds a heist back: an answer the owner owes, Margo redrawing it
 * with one, the answers too long for a minion, the heist too large, or the
 * whole plan too long to hand over in one piece. */
export type HeldBy = 'answer' | 'redraw' | 'answers' | 'too-large' | 'plan' | 'setup';

/** Everything the rules read. A heist with no standing was never handed
 * over. */
export interface BuildFacts {
  readonly build: BuildPlan;
  readonly standing: ReadonlyMap<string, HeistStanding>;
  readonly dropped: readonly DroppedStanding[];
  readonly held: ReadonlyMap<string, HeldBy>;
}

const PLANNER = 'Margo';

/** On its own card, and after "which" on a card that waits for it. */
const HELD_WORDS: Readonly<Record<HeldBy, { readonly own: string; readonly which: string }>> = {
  answer: { own: 'Waits on your answer.', which: 'waits on your answer' },
  redraw: { own: `Waits for ${PLANNER} to redraw it with your answer.`, which: `waits for ${PLANNER} to redraw it with your answer` },
  answers: { own: 'Waits until the answers are folded into the Blueprint.', which: 'waits until the answers are folded into the Blueprint' },
  'too-large': { own: `Too much for one minion: ask ${PLANNER} to split it.`, which: 'is too much for one minion' },
  plan: { own: 'Waits until the Blueprint is shorter.', which: 'waits until the Blueprint is shorter' },
  setup: { own: `Waits for ${PLANNER} to start the plan with one heist that sets the new repository up.`, which: `waits for ${PLANNER} to start the plan with one heist that sets the new repository up` },
};

const HELD_RANK: Readonly<Record<HeldBy, number>> = { answer: 0, 'too-large': 1, answers: 2, plan: 3, redraw: 4, setup: 5 };

/** Which heists are held back, and by what: the cards' holds and GC's
 * limits. One the owner can act on says so first. */
export function heldHeists(holds: readonly Pick<BuildHold, 'reason' | 'heists'>[], limits: readonly { readonly kind: string; readonly heists: readonly string[] }[] = []): ReadonlyMap<string, HeldBy> {
  const out = new Map<string, HeldBy>();
  const hold = (key: string, by: HeldBy): void => {
    const was = out.get(key);
    if (was === undefined || HELD_RANK[by] < HELD_RANK[was]) out.set(key, by);
  };
  for (const entry of holds) for (const key of entry.heists) hold(key, entry.reason === 'waiting' ? 'answer' : 'redraw');
  for (const limit of limits) {
    if (limit.kind === 'heist') for (const key of limit.heists) hold(key, 'too-large');
    if (limit.kind === 'answers') for (const key of limit.heists) hold(key, 'answers');
    if (limit.kind === 'plan') for (const key of limit.heists) hold(key, 'plan');
    if (limit.kind === 'setup') for (const key of limit.heists) hold(key, 'setup');
  }
  return out;
}

/** What GC's build view says that the rules read: the route reads its own
 * view with it, and the page the view it receives, so both see the same
 * facts. A handover is a word GC may one day add to. */
export interface BuildViewFacts {
  readonly heists: readonly {
    readonly key: string;
    readonly handover: string;
    readonly entry: { readonly state?: string; readonly job: string | null } | null;
    readonly base?: { readonly job: string | null; readonly takeOut?: boolean } | null;
    readonly amend?: boolean;
    readonly changes?: readonly BuildHeistChange[];
    readonly moves: readonly string[];
  }[];
  readonly dropped: readonly { readonly key: string; readonly title: string; readonly started: boolean; readonly moves?: readonly string[]; readonly sameWork?: readonly string[]; readonly takeOut?: boolean; readonly changeWaits?: boolean }[];
  readonly holds: readonly Pick<BuildHold, 'reason' | 'heists'>[];
  readonly limits: readonly { readonly kind: string; readonly heists: readonly string[] }[];
  readonly approvals: readonly { readonly revision: number; readonly selected: readonly string[]; readonly moved: readonly string[] }[];
}

export function knownHandover(value: string): value is BuildHandover {
  return (BUILD_HANDOVERS as readonly string[]).includes(value);
}

/**
 * The rules' facts from a build view (`null` before it is read: every
 * heist new). Holds and limits count only on the version GC builds from
 * (`live`). A heist with a handover the page doesn't know has no tick and
 * holds back what waits on it, as one that started does.
 */
export function buildFactsOf(build: BuildPlan, view: BuildViewFacts | null, live: boolean): BuildFacts {
  if (view === null) return { build, standing: new Map(), dropped: [], held: new Map() };
  const builtAs = (key: string): number | null =>
    [...view.approvals].reverse().find((approval) => approval.selected.includes(key) || approval.moved.includes(key))?.revision ?? null;
  const standing = new Map<string, HeistStanding>(view.heists.map((heist) => [heist.key, {
    handover: knownHandover(heist.handover) ? heist.handover : 'started',
    merged: heist.entry?.job === 'merged',
    moves: heist.moves,
    builtAs: builtAs(heist.key),
    hasBase: heist.base != null,
    baseMerged: heist.base?.job === 'merged',
    ...(heist.base?.takeOut === true ? { takenOut: true } : {}),
    changes: heist.changes ?? [],
    unknown: !knownHandover(heist.handover),
    ...(heist.amend === true ? { amend: true } : {}),
  }]));
  return {
    build,
    standing,
    dropped: view.dropped.map((heist) => ({ key: heist.key, title: heist.title, started: heist.started, moves: heist.moves ?? [], takeOut: heist.takeOut === true, ...(heist.changeWaits === true ? { changeWaits: true } : {}) })),
    held: live ? heldHeists(view.holds, view.limits) : new Map(),
  };
}

function handoverOf(facts: BuildFacts, key: string): BuildHandover {
  return facts.standing.get(key)?.handover ?? 'new';
}

/** Handed over as it reads now: what waits on it can go without it. */
export function standsApproved(facts: BuildFacts, key: string): boolean {
  return handoverOf(facts, key) === 'handed-over';
}

/** What a heist's tick does: build it (never handed over), build the new
 * version (changed since it was handed over, not started), make the change
 * to work that started (a follow-up), try it again from the beginning (it
 * stopped), or take out a dropped heist's work. Null when it has no tick:
 * handed over as it reads now, or a dropped heist that never started (the
 * approval cancels it without a tick). */
export type TickKind = 'build' | 'new-version' | 'again' | 'change' | 'take-out';

export function tickKind(facts: BuildFacts, key: string): TickKind | null {
  if (facts.standing.get(key)?.unknown === true) return null;
  const out = takenOutKey(key);
  if (out !== null) return facts.dropped.some((heist) => heist.key === out && heist.started && heist.takeOut !== true) ? 'take-out' : null;
  switch (handoverOf(facts, key)) {
    case 'new': return 'build';
    case 'changed': return facts.standing.get(key)?.hasBase === true ? 'change' : 'new-version';
    case 'failed': return 'again';
    case 'started': return 'change';
    case 'handed-over':
      return null;
  }
}

/** "It is built as version 1 reads it.": a heist that started before it
 * changed (a tick that changes work that has started comes later); one that
 * came back says what became of its earlier work. */
export function startedWords(facts: BuildFacts, key: string): string {
  const standing = facts.standing.get(key);
  if (standing?.takenOut === true) return standing.baseMerged ? 'Its earlier version was taken out.' : 'Its earlier version is being taken out.';
  const version = standing?.builtAs ?? null;
  return version === null ? 'It is built as you approved it before.' : `It is built as version ${version} reads it.`;
}

const byKeyOf = (build: BuildPlan): ReadonlyMap<string, BuildPlan['heists'][number]> => new Map(build.heists.map((heist) => [heist.key, heist]));

/** The heists whose queued work moves when `key`'s goes again, in the
 * plan's order: only the plan's own, never `key`. */
function moversOf(facts: BuildFacts, key: string): readonly string[] {
  const moves = new Set(facts.standing.get(key)?.moves ?? []);
  return facts.build.heists.map((heist) => heist.key).filter((other) => other !== key && moves.has(other));
}

/** The heists every approval moves: those whose queued work waits on work
 * of a heist the plan dropped that any approval cancels: the heist itself
 * when it has not started, or the change waiting for its started work. */
function droppedMovers(facts: BuildFacts): ReadonlySet<string> {
  const inPlan = new Set(facts.build.heists.map((heist) => heist.key));
  return new Set(facts.dropped.filter((heist) => !heist.started || heist.changeWaits === true).flatMap((heist) => heist.moves).filter((key) => inPlan.has(key)));
}

/**
 * What has to go with `key` when it goes, as `key` itself says it: what it
 * waits for that doesn't stand approved, and the heists it moves when its
 * queued work waits on `key`'s: changed ones go with it as they read now;
 * one handed over as it reads now moves as it is, and what it waits for
 * that doesn't stand approved goes too. `via` says why each has to.
 */
function needsOf(facts: BuildFacts, key: string, going: (other: string) => boolean): readonly { readonly key: string; readonly via: 'waits' | 'moves' }[] {
  const byKey = byKeyOf(facts.build);
  const heist = byKey.get(key);
  if (heist === undefined) throw new BuildRulesError(`the build plan has no heist "${key}"`);
  const out: { readonly key: string; readonly via: 'waits' | 'moves' }[] = [];
  for (const before of heist.after) if (!standsApproved(facts, before)) out.push({ key: before, via: 'waits' });
  if (tickKind(facts, key) !== 'build') {
    for (const mover of moversOf(facts, key)) {
      if (!standsApproved(facts, mover)) out.push({ key: mover, via: 'moves' });
      else for (const before of byKey.get(mover)!.after) if (before !== key && !going(before) && !standsApproved(facts, before)) out.push({ key: before, via: 'moves' });
    }
  }
  return out;
}

/**
 * The heists that can't be ticked now, each with why, on its card: held
 * back itself ("Waits on your answer."), or something that would have to
 * go with it can't: held back, or started ("Waits for Shared list, which
 * waits on your answer."). Heists with no tick are not named.
 */
export function blockedTicks(facts: BuildFacts): ReadonlyMap<string, string> {
  const byKey = byKeyOf(facts.build);
  const out = new Map<string, string>();
  const cannot = (key: string): string | null => {
    const held = facts.held.get(key);
    if (held !== undefined) return HELD_WORDS[held].which;
    if (facts.standing.get(key)?.unknown === true) return 'is handed over in a way this page does not know';
    return null;
  };
  for (const heist of facts.build.heists) {
    if (tickKind(facts, heist.key) === null) continue;
    const own = facts.held.get(heist.key);
    if (own !== undefined) {
      out.set(heist.key, HELD_WORDS[own].own);
      continue;
    }
    // What goes with it, near or far (a heist that moves as it is too: GC
    // hands it over again), and how the first that can't is reached.
    const along = (key: string): readonly { readonly key: string; readonly via: 'waits' | 'moves' }[] => [
      ...needsOf(facts, key, () => false),
      ...(tickKind(facts, key) === 'build' ? [] : moversOf(facts, key).filter((mover) => standsApproved(facts, mover)).map((mover) => ({ key: mover, via: 'moves' as const }))),
    ];
    const reached = new Map<string, 'waits' | 'moves'>();
    const stack = [...along(heist.key)];
    while (stack.length > 0) {
      const need = stack.pop()!;
      if (reached.has(need.key) || need.key === heist.key) continue;
      reached.set(need.key, need.via);
      if (cannot(need.key) !== null) continue;
      stack.push(...along(need.key).map((next) => ({ key: next.key, via: need.via })));
    }
    const blocker = facts.build.heists.find((other) => reached.has(other.key) && cannot(other.key) !== null);
    if (blocker === undefined) continue;
    const which = cannot(blocker.key)!;
    const title = byKey.get(blocker.key)!.title;
    out.set(heist.key, reached.get(blocker.key) === 'waits'
      ? `Waits for ${title}, which ${which}.`
      : `${title} would go with it, and ${title} ${which}.`);
  }
  return out;
}

/** The ticks GC takes: every ticked heist has what has to go with it
 * ticked, or standing approved. One that doesn't is dropped, near or far. */
export function settleTicks(facts: BuildFacts, ticked: ReadonlySet<string>): ReadonlySet<string> {
  const next = new Set([...ticked].filter((key) => tickKind(facts, key) !== null && !blockedTicks(facts).has(key)));
  for (let dropped = true; dropped;) {
    dropped = false;
    for (const heist of facts.build.heists) {
      if (!next.has(heist.key)) continue;
      if (needsOf(facts, heist.key, (key) => next.has(key)).every((need) => next.has(need.key))) continue;
      next.delete(heist.key);
      dropped = true;
    }
  }
  return next;
}

/** The ticks after the owner ticks `key`: what has to go with it comes
 * too, near or far. One that can't leaves `key` out. */
export function tickHeist(facts: BuildFacts, ticked: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const blocked = blockedTicks(facts);
  const next = new Set(ticked);
  if (takenOutKey(key) !== null) {
    if (tickKind(facts, key) !== null && !blocked.has(key)) next.add(key);
    return settleTicks(facts, next);
  }
  if (!byKeyOf(facts.build).has(key)) throw new BuildRulesError(`the build plan has no heist "${key}"`);
  const stack = [key];
  while (stack.length > 0) {
    const at = stack.pop()!;
    if (next.has(at) && at !== key) continue;
    if (tickKind(facts, at) === null || blocked.has(at)) continue;
    next.add(at);
    for (const need of needsOf(facts, at, (other) => next.has(other))) if (!next.has(need.key)) stack.push(need.key);
  }
  return settleTicks(facts, next);
}

/** The ticks after the owner leaves `key` out: what can't go without it goes too. */
export function untickHeist(facts: BuildFacts, ticked: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(ticked);
  next.delete(key);
  return settleTicks(facts, next);
}

/** The ticks the page starts with: every heist never approved, or changed
 * since, that can be ticked, and those an approval can't go without (they
 * wait on work it cancels). One that stopped waits for the owner to tick it. */
export function firstTicks(facts: BuildFacts): ReadonlySet<string> {
  const blocked = blockedTicks(facts);
  const forced = droppedMovers(facts);
  const start = facts.build.heists
    .map((heist) => heist.key)
    .filter((key) => !blocked.has(key) && (tickKind(facts, key) === 'build' || tickKind(facts, key) === 'new-version' || tickKind(facts, key) === 'change' || (forced.has(key) && tickKind(facts, key) !== null)));
  // Nothing comes along that is not ticked here: one that needs a heist
  // that stopped stays unticked with it.
  return settleTicks(facts, new Set(start));
}

/** A refusal, in the words the route answers with. */
export interface BuildRefusal {
  readonly code: 'build_selection';
  readonly words: string;
  readonly heists: readonly string[];
}

/** What one approval does. */
export interface ApprovalEffect {
  /** The heists ticked, in the plan's order. */
  readonly ticked: readonly string[];
  /** Heists GC hands over again as they are: their queued work waited on
   * work that goes again or is cancelled. */
  readonly moved: readonly string[];
  /** Ticked and moved, in the plan's order. */
  readonly going: readonly string[];
  /** Heists the plan dropped, not started: this approval cancels them. */
  readonly cancels: readonly string[];
  /** Dropped heists whose work started, that this approval takes out. */
  readonly takeOuts: readonly string[];
  /** The Blueprint's copy goes into the repository. */
  readonly copy: boolean;
  /** Why the route refuses it; null when it goes through. */
  readonly refusal: BuildRefusal | null;
  /** For each heist that goes: what it waits for, to be merged: itself
   * first when it changes (or tries again on) its own started work, or
   * comes back while that is taken out; then the heists it waits for, in
   * the plan's order. None when the minions can take it at once. */
  readonly waits: ReadonlyMap<string, readonly string[]>;
}

/**
 * What an approval of `ticked` (and the copy, when `copy`) does, in the
 * order the route checks it: a heist handed over as it reads now, or
 * started, can't be ticked; a changed heist whose queued work waits on
 * work that goes again has to be ticked too; what a heist that goes waits
 * for has to go too or stand approved; and an approval that does nothing
 * is refused.
 */
export function approvalEffect(facts: BuildFacts, ticked: ReadonlySet<string>, copy: boolean, recordsDecision = false): ApprovalEffect {
  const heists = facts.build.heists;
  const byKey = byKeyOf(facts.build);
  const titles = (keys: readonly string[]): string => joinNames(keys.map((key) => byKey.get(key)?.title ?? key));
  const inOrder = (keys: ReadonlySet<string>): string[] => heists.map((heist) => heist.key).filter((key) => keys.has(key));
  const unknown = [...ticked].filter((key) => {
    if (byKey.has(key)) return false;
    const out = takenOutKey(key);
    return out === null || !facts.dropped.some((heist) => heist.key === out && heist.started && heist.takeOut !== true);
  });
  if (unknown.length > 0) throw new BuildRulesError(`the build plan has no heist ${unknown.map((key) => `"${key}"`).join(', ')}`);
  const tickedBuild = inOrder(new Set([...ticked].filter((key) => byKey.has(key))));
  const takeOuts = facts.dropped.filter((heist) => heist.started && heist.takeOut !== true && ticked.has(takeOutHeistId(heist.key))).map((heist) => heist.key);
  const cancels = facts.dropped.filter((heist) => !heist.started).map((heist) => heist.key);
  const effect = (moved: ReadonlySet<string>, refusal: BuildRefusal | null): ApprovalEffect => {
    const going = new Set([...tickedBuild, ...moved]);
    const waits = new Map(inOrder(going).map((key) => {
      const after = byKey.get(key)!.after.filter((before) => going.has(before) || facts.standing.get(before)?.merged !== true);
      // Whatever takes it there (a change, a retry, a move), its new entry
      // waits on its live started one, as the hand-off queues it (`builtOn`).
      const standing = facts.standing.get(key);
      const own = standing?.hasBase === true && !standing.baseMerged && standing.amend !== true ? [key] : [];
      return [key, [...own, ...after]];
    }));
    return { ticked: tickedBuild, moved: inOrder(moved), going: inOrder(going), cancels, takeOuts, copy, refusal, waits };
  };
  const refuse = (words: string, keys: readonly string[]): ApprovalEffect => effect(new Set(), { code: 'build_selection', words, heists: keys });

  const already = inOrder(new Set(tickedBuild)).filter((key) => handoverOf(facts, key) === 'handed-over');
  if (already.length > 0) {
    const one = already.length === 1;
    return refuse(`${titles(already)} ${one ? 'is' : 'are'} already handed over as ${one ? 'it reads' : 'they read'} in this version: untick ${one ? 'it' : 'them'}.`, already);
  }
  // A heist the page can't tick now: never asked for, but said why, as on
  // its card ("Charlie part: Waits for Alpha part, which is built as
  // version 1 reads it.").
  const blocked = blockedTicks(facts);
  const cannot = (key: string): string | null => {
    const why = blocked.get(key) ?? (tickKind(facts, key) === null ? startedWords(facts, key) : null);
    return why === null ? null : `${byKey.get(key)!.title}: ${why}`;
  };
  // What moves: queued work waiting on work that goes again or is taken
  // out, or on a dropped heist's work this approval cancels, near or far.
  const moved = new Set<string>();
  const gone: { readonly key: string; readonly verb: string; readonly change?: string }[] = [
    ...inOrder(new Set(tickedBuild)).filter((key) => tickKind(facts, key) !== 'build' && facts.standing.get(key)?.amend !== true).map((key) => ({ key, verb: 'hands over again' })),
    // Changed, not started: its newest hand-over is a change still waiting.
    ...tickedBuild.filter((key) => facts.standing.get(key)?.amend === true && handoverOf(facts, key) === 'changed').map((key) => ({ key, verb: 'replaces', change: 'the earlier change to ' })),
    ...facts.dropped.filter((heist) => !heist.started).map((heist) => ({ key: heist.key, verb: 'cancels' })),
    ...facts.dropped.filter((heist) => heist.started && takeOuts.includes(heist.key)).map((heist) => ({ key: heist.key, verb: 'takes out' })),
    ...facts.dropped.filter((heist) => heist.changeWaits === true).map((heist) => ({ key: heist.key, verb: 'cancels', change: 'the change to ' })),
  ];
  for (const { key, verb, change } of gone) {
    const movers = byKey.has(key) ? moversOf(facts, key) : facts.dropped.find((heist) => heist.key === key)!.moves.filter((other) => byKey.has(other));
    for (const mover of movers) {
      if (ticked.has(mover) || moved.has(mover)) continue;
      if (!standsApproved(facts, mover)) {
        const name = byKey.get(mover)!.title;
        const on = `${change ?? ''}${byKey.get(key)?.title ?? facts.dropped.find((heist) => heist.key === key)!.title}`;
        const why = cannot(mover);
        return refuse(why === null
          ? `${name} waits on ${on}, which this approval ${verb}: tick ${name} too, so it waits on what the plan says now.`
          : `${name} waits on ${on}, which this approval ${verb}, so ${name} has to go again too, and it can't yet. ${why}`, [mover]);
      }
      moved.add(mover);
    }
  }
  const going = new Set([...tickedBuild, ...moved]);
  for (const key of inOrder(going)) {
    const missing = byKey.get(key)!.after.filter((before) => !going.has(before) && !standsApproved(facts, before));
    if (missing.length === 0) continue;
    const names = titles(missing);
    const stuck = missing.find((before) => cannot(before) !== null);
    if (stuck !== undefined) return refuse(`${byKey.get(key)!.title} waits on ${names}, and ${byKey.get(stuck)!.title} can't go yet. ${cannot(stuck)!}`, missing);

    return refuse(`${byKey.get(key)!.title} waits on ${names}: tick ${names} too, or approve ${missing.length === 1 ? 'it' : 'them'} first.`, missing);
  }
  if (going.size === 0 && takeOuts.length === 0 && !copy && cancels.length === 0 && !recordsDecision) {
    return refuse('There is nothing to approve: every heist is handed over as it reads in this version, and the repository\'s copy is current.', []);
  }
  return effect(moved, null);
}

/** A board whose choice an approval records: its card's key and the heists
 * it releases. */
export interface PressedBoard {
  readonly key: string;
  readonly releases: readonly string[];
}

/** What a build view says that a board press reads: the holds whole. */
export type BoardViewFacts = Omit<BuildViewFacts, 'holds'> & { readonly holds: readonly BuildHold[] };

/** What approving a decision board does before the rules judge it (#745,
 * #819): one answer for the route, the board's page and the mock. */
export interface BoardPress {
  /** The facts with the choice made, and without the other boards' holds. */
  readonly facts: BuildFacts;
  /** The holds that still refuse a heist. */
  readonly holds: readonly BuildHold[];
  /** The heists the press ticks, with what has to go with them. */
  readonly ticks: ReadonlySet<string>;
  /** The released heists that can't go now, each with why. */
  readonly blocked: ReadonlyMap<string, string>;
}

/**
 * A board's press on the build as it reads with the choice made. It ticks
 * every released heist that has not started, with what has to go with it,
 * and what every approval moves (`droppedMovers`). One that started keeps
 * its work: a change to it is a follow-up the owner ticks on the waves.
 *
 * Another open board's hold refuses none of them (#819): the heist is
 * handed over with this choice, and GC holds its new entry until that board
 * is chosen too (`holdPlanHandOvers`). Two of its heists it still refuses:
 * one a dashed step holds, which is never handed over, and one amended in
 * place, whose change would reach its running minion at once.
 */
export function boardPress(doc: BlueprintDocument, build: BuildPlan, view: BoardViewFacts, board: PressedBoard): BoardPress {
  const read = buildFactsOf(build, view, true);
  const dashed = dashedHeistSteps(doc);
  const holds = view.holds.flatMap((hold): readonly BuildHold[] => {
    if (hold.board !== true) return [hold];
    const heists = hold.heists.filter((key) => dashed.has(key) || (hold.key !== board.key && read.standing.get(key)?.amend === true));
    return heists.length === 0 ? [] : [{ ...hold, heists }];
  });
  const facts: BuildFacts = { ...read, held: heldHeists(holds, view.limits) };
  const cannot = blockedTicks(facts);
  const released = build.heists.map((heist) => heist.key).filter((key) => board.releases.includes(key) && notStarted(facts, key));
  const seeds = [...released, ...[...droppedMovers(facts)].filter((key) => tickKind(facts, key) !== null)];
  return {
    facts, holds,
    ticks: new Set(seeds.flatMap((key) => [...tickHeist(facts, new Set(), key)])),
    blocked: new Map(released.flatMap((key) => { const why = cannot.get(key); return why === undefined ? [] : [[key, why] as const]; })),
  };
}

/** A heist with a tick whose newest hand-over, if any, has not started. */
function notStarted(facts: BuildFacts, key: string): boolean {
  return tickKind(facts, key) !== null && handoverOf(facts, key) !== 'started';
}

/** A board's press read from the build view, while the board still waits
 * (the page, before the press; the mock): the choice changes every heist it
 * releases, so one handed over as it reads now goes again when it has not
 * started, as the route finds with the choice in its briefing. */
export function openBoardPress(doc: BlueprintDocument, build: BuildPlan, view: BoardViewFacts, board: PressedBoard): BoardPress {
  const heists = view.heists.map((heist) => (heist.handover === 'handed-over' && board.releases.includes(heist.key)
    ? { ...heist, handover: heist.entry?.state === 'waiting' || heist.entry?.state === 'ready' ? 'changed' : 'started' }
    : heist));
  return boardPress(doc, build, { ...view, heists }, board);
}

/** Whether the owner has something to approve of the newest version as the
 * page opens it: a heist the page opens ticked (`firstTicks`: never handed
 * over, changed since, or moved by a dropped heist), or a dropped heist to
 * cancel; with a repository and an agreed Blueprint. A heist that stopped
 * has its own row and asks for no approval; the Blueprint's copy alone is
 * offered quietly and calls no one. The page, "Where this stands" and FOR
 * YOU all read this one answer (`BuildSummary.approvable`). */
export function canApprove(facts: BuildFacts, options: { readonly agreed: boolean; readonly repo: boolean }): boolean {
  if (!options.agreed || !options.repo) return false;
  return firstTicks(facts).size > 0 || facts.dropped.some((heist) => !heist.started);
}

// ---------------------------------------------------------------------
// The route's words
// ---------------------------------------------------------------------

/** The page an approval must say it comes from. */
export const BUILD_SURFACE = 'plan-room';

export const APPROVE_BODY_FIELDS: readonly string[] = ['surface', 'revision', 'sha256', 'selected', 'blueprintFile', 'repository', 'profiles', 'decision'];

/** The repository an approval asks GC to create: its name, its host, and
 * where it lives there when that is not the signed-in account. */
export interface ApproveRepository {
  readonly name: string;
  readonly host: string;
  readonly owner?: string;
}

/** An approval's body, as the route takes it. */
export interface ApproveBody {
  readonly revision: number;
  readonly sha256: string;
  readonly selected: readonly string[];
  readonly blueprintFile: boolean;
  /** The repository GC creates for a plan that has none; `owner` absent
   * means the signed-in account (#805). */
  readonly repository: ApproveRepository | null;
  /** Owner profile choices for game-dev heists, by heist key; absent means
   * the caller did not choose any. */
  readonly profiles?: Readonly<Record<string, BuildHeistProfileName>>;
  /** The decision board choice this approval records and its released
   * heists tick (#745); absent for an ordinary approval. */
  readonly decision?: PlanBoardDecisionChoice;
}

/** A body the route refuses before it looks at the plan: its code, HTTP
 * status and words. */
export interface BodyRefusal {
  readonly code: 'build_owner_only' | 'plan_invalid';
  readonly status: 403 | 400;
  readonly words: string;
}

/** The approval's body, or why the route refuses it, in its words. */
export function readApproveBody(body: Readonly<Record<string, unknown>>): ApproveBody | BodyRefusal {
  const invalid = (words: string): BodyRefusal => ({ code: 'plan_invalid', status: 400, words });
  if (body['surface'] !== BUILD_SURFACE) return { code: 'build_owner_only', status: 403, words: 'Only the owner approves a build plan, on the Plan page. Tell them it is ready.' };
  const unknown = Object.keys(body).find((key) => !APPROVE_BODY_FIELDS.includes(key));
  if (unknown !== undefined) return invalid(`the body has an unknown field "${unknown}" (allowed: ${APPROVE_BODY_FIELDS.join(', ')})`);
  const { revision, sha256, selected, blueprintFile } = body;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return invalid('revision is the Blueprint version you read, a whole number from 1');
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(sha256)) return invalid('sha256 is the build plan\'s sha256 as the build view gives it: 64 lowercase hex digits');
  if (!Array.isArray(selected) || selected.some((key) => typeof key !== 'string') || new Set(selected).size !== selected.length) {
    return invalid('selected lists the heists you ticked, by key, each once');
  }
  if (typeof blueprintFile !== 'boolean') return invalid('blueprintFile says whether GC puts a copy of the plan in the repository: true or false');
  const parsedRepository = parseRepository(body['repository']);
  if (typeof parsedRepository === 'string') return invalid(parsedRepository);
  let profiles: Readonly<Record<string, BuildHeistProfileName>> | undefined;
  if (body['profiles'] !== undefined) {
    const raw = body['profiles'];
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return invalid('profiles maps each game-dev heist key to a task profile (designer, engineer or quick)');
    }
    const choices: Record<string, BuildHeistProfileName> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (key.trim() === '' || key.length > 128 || typeof value !== 'string' || !(BUILD_HEIST_PROFILES as readonly string[]).includes(value)) {
        return invalid(`profiles.${key} must be one of ${BUILD_HEIST_PROFILES.join(', ')}`);
      }
      choices[key] = value as BuildHeistProfileName;
    }
    profiles = choices;
  }
  let decision: PlanBoardDecisionChoice | undefined;
  if (body['decision'] !== undefined) {
    const read = parseBoardDecision(body['decision']);
    if ('no' in read) return invalid(read.no);
    decision = read.ok;
  }
  return {
    revision, sha256, selected: selected as string[], blueprintFile, repository: parsedRepository,
    ...(profiles === undefined ? {} : { profiles }),
    ...(decision === undefined ? {} : { decision }),
  };
}

/** The repository a plan without one asks GC to create, or why the body's
 * shape is wrong (a string), or null when the body names none. */
function parseRepository(value: unknown): ApproveRepository | null | string {
  if (value === undefined) return null;
  const shape = 'repository names the one GC creates for a plan without one: {"name": "pantry-pal", "host": "github.com"}, with "owner": "octo-org" to put it in one of your organisations';
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return shape;
  const { name, host, owner, ...rest } = value as Record<string, unknown>;
  if (typeof name !== 'string' || typeof host !== 'string' || Object.keys(rest).length > 0 || name === '' || host === '') return shape;
  if (owner !== undefined && (typeof owner !== 'string' || owner === '' || owner.length > 200)) return shape;
  return { name, host: host.toLowerCase(), ...(owner === undefined ? {} : { owner }) };
}

export function isBodyRefusal(read: ApproveBody | BodyRefusal): read is BodyRefusal {
  return 'code' in read;
}

/** The approval's proposal for a game plan's new repository that
 * `[game_dev] repos` does not list yet (owner ruling 2026-12-19): GC never
 * edits config.toml itself. */
export function gameRepoProposalWords(name: string): string {
  return `GC created ${name} for this game. To make it a game repository in config.toml too, add "${name}" to repos under [game_dev] and restart GC. Until then GC treats it as one, because you marked this plan a game.`;
}

/** The words of the route's other refusals, by code. */
export const BUILD_REFUSAL_WORDS = {
  plannerWorking: (planName: string): string => `Margo is working on ${planName} right now. Approve once she has finished, so the plan you approve is the one you read.`,
  noRepository: (planName: string): string => `${planName} has no repository yet: name it on the Plan page, and GC creates it when you approve.`,
  notManaged: (planName: string, repo: string): string => `${planName}'s repository, ${repo}, is not one GC manages now, so its build can't start: put ${repo} back in managed_repos in GC's settings file, config.toml, and restart GC, then approve again.`,
  repositoryChanged: (planName: string): string => `GC's settings for ${planName}'s repository changed a moment ago: approve again.`,
  noBlueprint: (planName: string): string => `${planName} has no Blueprint yet, so there is no build plan to approve.`,
  noVersion: (planName: string, revision: number, latest: number): string => `${planName} has no version ${revision}: its newest is version ${latest}`,
  stale: (revision: number, latest: number, changes: string): string => `Margo wrote version ${latest} after version ${revision}, the one you read: ${changes}. Read version ${latest}, then approve it.`,
  /** A newer version written while the approval was being made. */
  newVersion: (latest: number): string => `Margo wrote version ${latest} a moment ago: read it, then approve it.`,
  newerApproved: (): string => 'You approved a newer version of this plan since. Open it again.',
  draft: (planName: string, latest: number): string => `Version ${latest} of ${planName} is still a draft: agree the Blueprint first, on the Plan page or with Margo, then approve its build plan.`,
  noBuildPlan: (planName: string, latest: number): string => `Version ${latest} of ${planName} was agreed before Blueprints carried a build plan: ask Margo to write it again with one, then approve that.`,
  /** While a note the owner sent waits for Margo (`build_not_ready`, `notes`). */
  notesWaiting: (notes: readonly { readonly id: string; readonly on: string }[]): string => {
    const ids = joinNames(notes.map((note) => note.id));
    const which = notes.length === 1 ? `your note ${ids} on ${notes[0]!.on}` : `your notes ${ids}`;
    return `${PLANNER} has not closed ${which} yet: approve once she has, so the plan you approve takes ${notes.length === 1 ? 'it' : 'them'} in.`;
  },
  changed: (latest: number): string => `This is not the build plan of version ${latest} as GC keeps it: read it again, then approve what you see.`,
  unknownHeists: (latest: number, keys: readonly string[]): string => `version ${latest}'s build plan has no heist ${keys.map((key) => `"${key}"`).join(', ')}`,
  alreadyTakingOut: (titles: readonly string[]): string => `${joinNames(titles)} ${titles.length === 1 ? 'is' : 'are'} already being taken out: read the plan again, then approve what is left.`,
  /** The copy of the Blueprint is too long, after what else holds the approval. */
  copyHeld: (words: string): string => `${words} Untick the copy to approve without it.`,
  /** Heists a dashed step holds that no card's hold named (#787): what
   * each builds that waits on an answer. Never handed over as settled. */
  dashed: (heists: readonly { readonly title: string; readonly steps: readonly string[] }[]): string => {
    const one = heists.length === 1;
    const said = heists.map((heist) => `${heist.title} builds ${joinNames(heist.steps.map((step) => `“${step}”`))}, which Margo isn't sure of yet.`).join(' ');
    const steps = heists.reduce((count, heist) => count + heist.steps.length, 0);
    return `${said} Untick ${one ? 'it' : 'them'}, or ask Margo to draw ${steps === 1 ? 'that step' : 'those steps'} first.`;
  },
  overtaken: (planName: string): string => `Another approval of ${planName} went through a moment ago: read the plan again, then approve what is left.`,
  interrupted: (): string => 'GC was interrupted while handing the heists over, and nothing changed: approve again.',
  starting: (titles: readonly string[]): string => `GC is starting ${joinNames(titles)} right now: look again in a moment.`,
  /** What the approval stood on in the queue changed while it was made. */
  queueMoved: (titles: readonly string[]): string => (titles.length > 0
    ? `${joinNames(titles)} changed in the queue a moment ago: read the plan again, then approve.`
    : 'The queue changed a moment ago: read the plan again, then approve.'),
  /** Intake's preview found the plan too long to hand over in one piece. */
  planTooLarge: (planName: string): string => `${planName}'s plan is too large to hand to the minions in one piece: ask Margo to shorten the Blueprint.`,
  /** More than intake takes in one approval: the `approval` limit's words too. */
  approvalTooLarge: (): string => 'Together the heists carry more of the plan than GC hands over in one approval: approve them in parts.',
  /** GC's record of the plan's build names an entry its queue doesn't have. */
  entryMissing: (entryId: string): string => `GC's record of this plan's build names an entry its queue does not have (${entryId.slice(0, 80)}), so it hands nothing over from this plan. Tell Gru.`,
  previewTooSlow: (planName: string): string => `GC took too long to read ${planName}'s plan for the hand-over, and nothing changed: approve again.`,
} as const;

// ---------------------------------------------------------------------
// Agreeing the Blueprint on the Plan page (#808)
// ---------------------------------------------------------------------

export const AGREE_BODY_FIELDS: readonly string[] = ['surface', 'revision', 'sha256'];

/** The owner's press: the version they read, named as an approval names
 * it (its number and its build plan's sha256). */
export interface AgreeBody {
  readonly revision: number;
  readonly sha256: string;
}

/** The press's body, or why the route refuses it, in its words. */
export function readAgreeBody(body: Readonly<Record<string, unknown>>): AgreeBody | BodyRefusal {
  const invalid = (words: string): BodyRefusal => ({ code: 'plan_invalid', status: 400, words });
  if (body['surface'] !== BUILD_SURFACE) return { code: 'build_owner_only', status: 403, words: 'Only the owner agrees the Blueprint, on the Plan page. Tell them it is ready to agree.' };
  const unknown = Object.keys(body).find((key) => !AGREE_BODY_FIELDS.includes(key));
  if (unknown !== undefined) return invalid(`the body has an unknown field "${unknown}" (allowed: ${AGREE_BODY_FIELDS.join(', ')})`);
  const { revision, sha256 } = body;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return invalid('revision is the Blueprint version you read, a whole number from 1');
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(sha256)) return invalid('sha256 is the build plan\'s sha256 as the build view gives it: 64 lowercase hex digits');
  return { revision, sha256 };
}

export function isAgreeBodyRefusal(read: AgreeBody | BodyRefusal): read is BodyRefusal {
  return 'code' in read;
}

/** What keeps the owner from agreeing a version, by an agreed Blueprint's
 * rules (`agreeBlocks`, src/plans/blueprint-doc.ts), as the owner reads
 * them: each waiting card by its question, each waiting note by its id and
 * what it is on. */
export interface AgreeHolds {
  readonly cards: readonly string[];
  readonly notes: readonly { readonly id: string; readonly on: string }[];
  /** The questions of the cards answered since the version was drawn
   * (`AgreeDraft.answersSince`). */
  readonly answersSince: readonly string[];
  readonly noBuildPlan: boolean;
  /** The version no longer reads against the plan as it stands now (a step
   * dashed on a card answered since): Margo writes it again first. */
  readonly redraw: boolean;
}

export type AgreeRefusalCode = 'agree_cards_waiting' | 'agree_notes_waiting' | 'agree_answers_since' | 'agree_no_build_plan' | 'agree_redraw';

/** Where the owner's agree of the newest version stands (#808): nothing
 * to agree (no Blueprint document, or the newest version is agreed), an
 * archived plan, a draft something keeps back, or ready. */
export type AgreeStanding =
  | { readonly kind: 'nothing' }
  | { readonly kind: 'archived' }
  | { readonly kind: 'held'; readonly draft: AgreeDraft }
  | { readonly kind: 'ready'; readonly draft: AgreeDraft };

/** The one answer to "can the owner agree it on the Plan page now?": the
 * build view's `agree.ready` and the plans' `BuildSummary.agreeable` are
 * both `kind === 'ready'` of this, so FOR YOU, the counts and the box
 * never disagree (#808 A3). A planner turn is not part of it (A1): the
 * press refuses one. */
export function agreeStanding(read: AgreeRead | null): AgreeStanding {
  if (read === null || read.shape === 'agreed') return { kind: 'nothing' };
  if (read.archived) return { kind: 'archived' };
  const held = read.cards.length > 0 || read.notes.length > 0 || read.answersSince.length > 0 || read.noBuildPlan || read.redraw;
  return held ? { kind: 'held', draft: read } : { kind: 'ready', draft: read };
}

/** What `answersOnlyMargoDraws` reads of a draft: its holds, all but
 * `redraw` (#808 A6). An `AgreeRead` is one; GC's ledger makes one from
 * the plan's view without parsing the draft (`agreeWaitOf`). */
export type AgreeWait = Pick<AgreeDraft, 'shape' | 'archived' | 'cards' | 'notes' | 'noBuildPlan' | 'answersSince'>;

/** The answers owed to Margo because they alone hold the agreement (#808
 * A6): ordinary cards answered since the newest version, that version a
 * draft with its build plan, and no card or note holding it. The owner can
 * do nothing but wait for her: only a version she writes, redrawn or sent
 * again unchanged, can be agreed. A draft that must be redrawn as well
 * stays in it: the owner is told to wait for that same version. The keys,
 * in the plan's card order; none when anything else holds or nothing
 * does. GC owes her a turn for them (`plannerOwedAnswers`), and the page's
 * retry row counts them. */
export function answersOnlyMargoDraws(read: AgreeWait | Pick<AgreeRead, 'shape'> | null): readonly string[] {
  if (read === null || read.shape !== 'drafting') return [];
  const draft = read as AgreeWait;
  if (draft.archived || draft.noBuildPlan || draft.cards.length > 0 || draft.notes.length > 0) return [];
  return draft.answersSince;
}

/** Why the owner can't agree version `revision` yet: the code of the first
 * rule that holds, the one the owner can act on first, and the words of
 * every rule that holds, so no second refusal comes as a surprise. Null
 * when nothing holds. The route and the build view both say these words. */
export function agreeRefusal(planName: string, revision: number, holds: AgreeHolds): { readonly code: AgreeRefusalCode; readonly words: string } | null {
  const said: { readonly code: AgreeRefusalCode; readonly words: string }[] = [];
  if (holds.cards.length > 0) {
    const one = holds.cards.length === 1;
    const questions = joinNames(holds.cards.map((question) => `“${question}”`));
    said.push({ code: 'agree_cards_waiting', words: `${questions} ${one ? 'waits for your answer' : 'wait for your answers'}: answer ${one ? 'it' : 'them'}, then agree the Blueprint.` });
  }
  if (holds.notes.length > 0) {
    const ids = joinNames(holds.notes.map((note) => note.id));
    const one = holds.notes.length === 1;
    const which = one ? `your note ${ids} on ${holds.notes[0]!.on}` : `your notes ${ids}`;
    said.push({ code: 'agree_notes_waiting', words: `${PLANNER} has not closed ${which} yet: agree once she has, so the Blueprint you agree takes ${one ? 'it' : 'them'} in.` });
  }
  if (holds.answersSince.length > 0) {
    const one = holds.answersSince.length === 1;
    const questions = joinNames(holds.answersSince.map((question) => `“${question}”`));
    said.push({ code: 'agree_answers_since', words: `Version ${revision} of ${planName} was drawn before your ${one ? 'answer' : 'answers'} to ${questions}: agree the next version ${PLANNER} writes from ${one ? 'it' : 'them'}.` });
  }
  if (holds.noBuildPlan) {
    said.push({ code: 'agree_no_build_plan', words: `Version ${revision} of ${planName} has no build plan yet: ask ${PLANNER} to write one, then agree it.` });
  }
  // The version she writes from the answers since is the one to agree:
  // one instruction, not "ask her" beside "wait for her" (#808 A2).
  if (holds.redraw && holds.answersSince.length === 0) {
    said.push({ code: 'agree_redraw', words: `Version ${revision} of ${planName} does not fit the plan as it stands now, so it can't be agreed as it is: ask ${PLANNER} to write it again, then agree that.` });
  }
  const first = said[0];
  return first === undefined ? null : { code: first.code, words: said.map((item) => item.words).join(' ') };
}

/** The words of the press's other refusals, and of the line it writes. */
export const AGREE_WORDS = {
  plannerWorking: (planName: string): string => `${PLANNER} is working on ${planName} right now. Agree once she has finished, so the Blueprint you agree is the one you read.`,
  noBlueprint: (planName: string): string => `${planName} has no Blueprint yet, so there is nothing to agree.`,
  archived: (planName: string): string => `${planName} is archived and takes no more changes.`,
  noVersion: (planName: string, revision: number, latest: number): string => `${planName} has no version ${revision}: its newest is version ${latest}`,
  /** A newer version than the one the owner read; `agreed` when it is. */
  stale: (revision: number, latest: number, agreed: boolean): string => (agreed
    ? `${PLANNER} wrote version ${latest} after version ${revision}, the one you read, and agreed it: read it, then approve its build plan.`
    : `${PLANNER} wrote version ${latest} after version ${revision}, the one you read: read version ${latest}, then agree it.`),
  changed: (latest: number): string => `This is not the build plan of version ${latest} as GC keeps it: read it again, then agree what you see.`,
  /** The FEED row and the line in the plan's conversation: the version's
   * history says the owner agreed it, on the page, not the planner. */
  agreed: (planName: string, from: number, agreed: number): string => `You agreed version ${from} of ${planName} on the Plan page, so GC wrote it as version ${agreed}, agreed.`,
} as const;

/** What changed between the version the owner read and the newest, heist
 * by heist: in the owner's words, and as a list. */
export function versionChanges(before: BlueprintDocument, after: BlueprintDocument): { readonly words: string; readonly changes: readonly { readonly key: string; readonly title: string; readonly change: 'new' | 'changed' | 'removed' }[] } {
  const old = new Map((before.build?.heists ?? []).map((heist) => [heist.key, heist]));
  const words = (doc: BlueprintDocument, heist: BuildPlan['heists'][number]): string => stable([heist, heist.covers.map((id) => doc.requirements.find((requirement) => requirement.id === id)?.text ?? null)]);
  const changes: { key: string; title: string; change: 'new' | 'changed' | 'removed' }[] = [];
  for (const heist of after.build?.heists ?? []) {
    const was = old.get(heist.key);
    if (was === undefined) changes.push({ key: heist.key, title: heist.title, change: 'new' });
    else if (words(before, was) !== words(after, heist)) changes.push({ key: heist.key, title: heist.title, change: 'changed' });
  }
  const now = new Set((after.build?.heists ?? []).map((heist) => heist.key));
  for (const heist of before.build?.heists ?? []) if (!now.has(heist.key)) changes.push({ key: heist.key, title: heist.title, change: 'removed' });
  const said = (change: 'new' | 'changed' | 'removed', one: string, many: string): string[] => {
    const titles = changes.filter((item) => item.change === change).map((item) => item.title);
    return titles.length === 0 ? [] : [`${joinNames(titles)} ${titles.length === 1 ? one : many}`];
  };
  const parts = [...said('changed', 'changed', 'changed'), ...said('new', 'is new', 'are new'), ...said('removed', 'is gone', 'are gone')];
  const how = (before.sections.how ?? '') !== (after.sections.how ?? '');
  return {
    words: parts.length > 0
      ? `${parts.join('; ')}${how ? '; How it is built changed' : ''}`
      : how ? 'How it is built changed' : 'its build plan reads the same, but other parts of the Blueprint changed',
    changes,
  };
}

/** A limit of the plan, as the route measures it. */
export interface RuleLimit {
  readonly kind: string;
  readonly heists: readonly string[];
  readonly words: string;
}

/** The holds and limits that touch the heists that go, in the words the
 * Blueprint page shows (`holdWords`), with what to untick to approve the
 * rest; null when none does. */
export function heldRefusal(
  holds: readonly BuildHold[],
  limits: readonly RuleLimit[],
  going: ReadonlySet<string>,
  question: (key: string) => string,
  titles: ReadonlyMap<string, string>,
): { readonly words: string; readonly held: readonly string[] } | null {
  const said: string[] = [];
  const held = new Set<string>();
  for (const hold of holds) {
    const keys = hold.heists.filter((key) => going.has(key));
    if (keys.length === 0) continue;
    keys.forEach((key) => held.add(key));
    const words = holdWords(hold, question(hold.key), titles);
    said.push(`${words.lead} ${words.why}`);
  }
  for (const limit of limits) {
    const keys = limit.heists.filter((key) => going.has(key));
    if (keys.length === 0) continue;
    keys.forEach((key) => held.add(key));
    said.push(limit.words);
  }
  if (held.size === 0) return null;
  const order = [...titles.keys()].filter((key) => held.has(key));
  const rest = held.size < going.size ? ` Untick ${joinNames(order.map((key) => titles.get(key) ?? key))} to approve the rest now.` : '';
  return { words: `${said.join(' ')}${rest}`, held: order };
}

/** The approval's words, as the FEED row, the plan's conversation and the
 * approval's answer say them: "The build plan for Pantry Pal was approved.
 * GC queued 5 heists: 2 can start now, 3 wait for others." The states are
 * the pipeline's once it has looked at the new entries. */
export function queuedWords(heists: readonly { readonly state: string | null }[]): string | null {
  if (heists.length === 0) return null;
  const started = heists.filter((item) => item.state === 'admitting' || item.state === 'admitted').length;
  const ready = heists.filter((item) => item.state === 'ready').length;
  const waiting = heists.length - started - ready;
  const one = heists.length === 1;
  const parts = [
    ...(started > 0 ? [one ? 'it has started' : `${started} ${started === 1 ? 'has' : 'have'} started`] : []),
    ...(ready > 0 ? [one ? 'it can start now' : `${ready} can start now`] : []),
    ...(waiting > 0 ? [one ? 'it waits for others' : `${waiting} ${waiting === 1 ? 'waits' : 'wait'} for others`] : []),
  ];
  return `GC queued ${heists.length} ${one ? 'heist' : 'heists'}: ${parts.join(', ')}.`;
}

/** JSON with every object's keys in order, so equal values read equal. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** The approval's words: the FEED row, the line in the plan's conversation
 * and the approval's answer. `handed`: the heists it queued, with the
 * pipeline's state (the copy of the Blueprint is not one); `cancelled`:
 * the entries it cancelled, those of heists it hands over again included
 * (the copy's is not one). An approval is one transaction: none is ever
 * finished later. */
export function approvalWords(
  planName: string,
  handed: readonly { readonly key: string; readonly state: string | null }[],
  copy: boolean,
  cancelled: readonly { readonly key: string; readonly title: string; readonly change?: boolean }[],
  failedAgain: readonly string[],
): string {
  const lines = [`The build plan for ${planName} was approved.`];
  const queued = queuedWords(handed);
  if (queued !== null) lines.push(queued);
  if (copy) lines.push('A copy of the plan goes into the repository.');
  if (failedAgain.length > 0) lines.push(`${joinNames(failedAgain)} ${failedAgain.length === 1 ? 'goes' : 'go'} again: the earlier hand-over failed or was cancelled.`);
  const going = new Set(handed.map((item) => item.key));
  const changes = cancelled.filter((item) => item.change === true).map((item) => item.title);
  const replaced = cancelled.filter((item) => item.change !== true && going.has(item.key)).map((item) => item.title);
  const dropped = cancelled.filter((item) => item.change !== true && !going.has(item.key)).map((item) => item.title);
  if (replaced.length > 0) lines.push(`${joinNames(replaced)} ${replaced.length === 1 ? 'replaces the one' : 'replace the ones'} handed over before, which had not started.`);
  if (dropped.length > 0) lines.push(`${joinNames(dropped)} ${dropped.length === 1 ? 'is' : 'are'} no longer in the plan and ${dropped.length === 1 ? 'was' : 'were'} cancelled before ${dropped.length === 1 ? 'it' : 'they'} started.`);
  if (changes.length > 0) lines.push(`${joinNames(changes)} ${changes.length === 1 ? 'is' : 'are'} no longer in the plan: the change waiting for ${changes.length === 1 ? 'it' : 'them'} was cancelled before it started.`);
  return lines.join(' ');
}

/** Why GC cancelled an entry an approval replaced, on the entry. */
export function replacedWords(planName: string): string {
  return `A newer approval of the build plan for ${planName} replaced it before it started.`;
}

/** The answer to the same approval sent again once it went through. */
export function alreadyWords(planName: string): string {
  return `This approval of ${planName} went through already: nothing is handed over twice.`;
}
