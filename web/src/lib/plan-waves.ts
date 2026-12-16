/**
 * The waves view's rules (#693 phase 3, docs/PLAN-ROOM.md "The waves"):
 * pure, so each is tested on its own. The drawing is
 * ../ui/plan-waves.ts.
 *
 * - **Columns**: the build plan's waves, "First", "Then" and "Last", as the
 *   order in words names them (`buildOrderLines`), each heist a card in the
 *   plan's order.
 * - **Ticks**: which heists the owner approves now, by how each stands
 *   against what was handed over before (its handover). Leaving one out
 *   leaves out what waits on it; ticking one ticks what it waits on,
 *   unless that is handed over as it reads now. Both are said before the
 *   owner presses Approve.
 * - **The sentence** over Approve: what GC will do.
 * - **The lines** between a heist and what it waits for, routed through the
 *   gaps between columns and under the columns they pass, so no line
 *   crosses a card.
 */

import type { BlueprintDocument, BuildHeist, BuildPlan } from '../../../src/plans/blueprint-doc.js';
import { buildOrderLines, joinNames, type BuildHold } from '../../../src/plans/build-plan.js';
import type { HeistState } from '../../../src/plans/build-status-types.js';
import { PLANNER_NAME } from './plan-deck.js';

/** A page bug: a rule was given something a parsed build plan never has. */
export class WavesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WavesError';
  }
}

// ---------------------------------------------------------------------
// Columns and cards
// ---------------------------------------------------------------------

export interface WaveCard {
  readonly key: string;
  readonly title: string;
  /** The column it stands in, 0 for the first. */
  readonly column: number;
  /** What it builds, in the requirements' own words, ids beside them. */
  readonly builds: readonly { readonly id: string; readonly text: string }[];
  /** The heists it waits for, in the plan's order. */
  readonly after: readonly { readonly key: string; readonly title: string }[];
  /** Why it waits, as a whole sentence; null when it waits for nothing. */
  readonly why: string | null;
}

export interface WaveColumn {
  /** "First", "Then" or "Last", as the order in words says it. */
  readonly lead: 'First' | 'Then' | 'Last';
  /** "2 at the same time" under the lead; null for a column of one. */
  readonly together: string | null;
  readonly cards: readonly WaveCard[];
}

/** Why a heist waits, as a sentence of its own: "After Shared list is
 * merged, because it puts what you scan on the shared list." */
export function whyItWaits(after: readonly string[], because: string | null): string | null {
  if (after.length === 0) return null;
  const once = `After ${joinNames(after)} ${after.length === 1 ? 'is' : 'are'} merged`;
  if (because === null) return `${once}.`;
  const end = /[.!?…]$/u.test(because) ? '' : '.';
  return `${once}, because ${because}${end}`;
}

/** The build plan as columns of cards. */
export function waveColumns(doc: Pick<BlueprintDocument, 'requirements'> & { readonly build: BuildPlan | null }): readonly WaveColumn[] {
  const build = doc.build;
  if (build === null) throw new WavesError('waveColumns was given a document with no build plan');
  const byKey = new Map(build.heists.map((heist) => [heist.key, heist]));
  const words = new Map(doc.requirements.map((requirement) => [requirement.id, requirement.text]));
  return buildOrderLines(build).map((line, column): WaveColumn => ({
    lead: line.lead,
    together: line.items.length > 1 ? `${line.items.length} at the same time` : null,
    cards: line.items.map((item): WaveCard => {
      const heist = byKey.get(item.key)!;
      const after = heist.after.map((key) => ({ key, title: byKey.get(key)?.title ?? key }));
      const order = new Map(build.heists.map((entry, index) => [entry.key, index]));
      const sorted = [...after].sort((a, b) => order.get(a.key)! - order.get(b.key)!);
      return {
        key: heist.key,
        title: heist.title,
        column,
        builds: heist.covers.map((id) => {
          const text = words.get(id);
          if (text === undefined) throw new WavesError(`heist "${heist.key}" builds ${id}, which is not a requirement of this version`);
          return { id, text };
        }),
        after: sorted,
        why: whyItWaits(sorted.map((entry) => entry.title), heist.because),
      };
    }),
  }));
}

/** The heists that wait for this one, in the plan's order. */
export function waitingFor(build: BuildPlan, key: string): readonly BuildHeist[] {
  return build.heists.filter((heist) => heist.after.includes(key));
}

// ---------------------------------------------------------------------
// Ticks
// ---------------------------------------------------------------------

/** How a heist stands against what was handed over, as GC's build view
 * says it (`new`, `handed-over`, `changed`, `started`, `failed`). */
export type Handover = 'new' | 'handed-over' | 'changed' | 'started' | 'failed';

/** Each heist's handover, by key; a heist GC names none for is new. */
export type Handovers = ReadonlyMap<string, Handover>;

const handoverOf = (handovers: Handovers, key: string): Handover => handovers.get(key) ?? 'new';

/** A heist the owner can tick: any but one handed over as it reads now. */
export function canTick(handovers: Handovers, key: string): boolean {
  return handoverOf(handovers, key) !== 'handed-over';
}

/** A heist another can wait on unticked: one handed over as it reads now.
 * Any other has to be ticked with it, or the heist ticked would wait on
 * what the plan no longer says. */
export function standsApproved(handovers: Handovers, key: string): boolean {
  return handoverOf(handovers, key) === 'handed-over';
}

/** The ticks GC takes: each ticked heist's prerequisites are ticked or
 * stand approved. Any that are not are dropped, near or far. */
function settle(build: BuildPlan, ticked: Set<string>, handovers: Handovers): ReadonlySet<string> {
  let dropped = true;
  while (dropped) {
    dropped = false;
    for (const heist of build.heists) {
      if (!ticked.has(heist.key)) continue;
      if (heist.after.every((key) => ticked.has(key) || standsApproved(handovers, key))) continue;
      ticked.delete(heist.key);
      dropped = true;
    }
  }
  return ticked;
}

/** The owner's ticks, kept where they still can be: one that can't be
 * ticked now goes, and so does what can no longer go without it. */
export function keptTicks(build: BuildPlan, ticked: ReadonlySet<string>, handovers: Handovers, blocked: ReadonlyMap<string, string>): ReadonlySet<string> {
  return settle(build, new Set([...ticked].filter((key) => canTick(handovers, key) && !blocked.has(key))), handovers);
}

/** Every heist that waits for one of `keys`, near or far. */
function dependentsOf(build: BuildPlan, keys: ReadonlySet<string>): ReadonlySet<string> {
  const found = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const heist of build.heists) {
      if (found.has(heist.key)) continue;
      if (heist.after.some((key) => keys.has(key) || found.has(key))) {
        found.add(heist.key);
        grew = true;
      }
    }
  }
  return found;
}

/** The ticks after the owner leaves `key` out: what waits on it and can't
 * wait on what was approved before goes too. */
export function untick(build: BuildPlan, ticked: ReadonlySet<string>, key: string, handovers: Handovers): ReadonlySet<string> {
  const next = new Set(ticked);
  next.delete(key);
  return settle(build, next, handovers);
}

/** The ticks after the owner ticks `key`: what it waits for comes too, near
 * or far, unless it stands approved. A prerequisite that can't be ticked
 * (`blocked`) leaves `key` out. */
export function tick(build: BuildPlan, ticked: ReadonlySet<string>, key: string, handovers: Handovers, blocked: ReadonlyMap<string, string>): ReadonlySet<string> {
  const byKey = new Map(build.heists.map((heist) => [heist.key, heist]));
  const next = new Set(ticked);
  const stack = [key];
  while (stack.length > 0) {
    const at = stack.pop()!;
    if (next.has(at) && at !== key) continue;
    if (!canTick(handovers, at) || blocked.has(at)) continue;
    next.add(at);
    for (const before of byKey.get(at)?.after ?? []) if (!standsApproved(handovers, before) && !next.has(before)) stack.push(before);
  }
  return settle(build, next, handovers);
}

/** What is left for later, said before the owner presses: one sentence per
 * heist never approved and left out on its own, naming what waits on it
 * and goes with it. `skip`: heists said elsewhere (approved before, or
 * held back, which their cards say). "Shared list waits for a later
 * approval, and so do Quick add and Live updates: they wait for it." */
export function leftOutWords(build: BuildPlan, ticked: ReadonlySet<string>, skip: ReadonlySet<string>): readonly string[] {
  const open = build.heists.filter((heist) => !skip.has(heist.key));
  const out = new Set(open.filter((heist) => !ticked.has(heist.key)).map((heist) => heist.key));
  // A heist left out because something it waits for is left out is said
  // with that one; the others are each a sentence of their own.
  const said = new Set<string>();
  const lines: string[] = [];
  for (const heist of open) {
    if (!out.has(heist.key) || said.has(heist.key)) continue;
    if (heist.after.some((key) => out.has(key))) continue;
    said.add(heist.key);
    const along = build.heists.filter((other) => out.has(other.key) && !said.has(other.key) && dependentsOf(build, new Set([heist.key])).has(other.key));
    along.forEach((other) => said.add(other.key));
    if (along.length === 0) lines.push(`${heist.title} waits for a later approval.`);
    else {
      const names = along.map((other) => other.title);
      lines.push(`${heist.title} waits for a later approval, and so ${along.length === 1 ? 'does' : 'do'} ${joinNames(names)}: ${along.length === 1 ? 'it waits' : 'they wait'} for it.`);
    }
  }
  return lines;
}

/**
 * What else an approval of `ticked` means for heists approved before, said
 * before the owner presses:
 *  - a changed heist left unticked is built as approved before;
 *  - a heist ticked again takes along, onto its new version, the heists
 *    whose waiting entries wait on its old one (`moves`), and GC hands
 *    those over again too.
 */
export function approvedBeforeWords(build: BuildPlan, ticked: ReadonlySet<string>, handovers: Handovers, moves: ReadonlyMap<string, readonly string[]>, blocked: ReadonlyMap<string, string>): readonly string[] {
  const titles = new Map(build.heists.map((heist) => [heist.key, heist.title]));
  const again = (key: string): boolean => ticked.has(key) && (handoverOf(handovers, key) === 'changed' || handoverOf(handovers, key) === 'failed');
  // What moves along with a heist handed over again goes over again too.
  const moved = new Set(build.heists.filter((heist) => again(heist.key)).flatMap((heist) => moves.get(heist.key) ?? []));
  const lines: string[] = [];
  for (const heist of build.heists) {
    const handover = handoverOf(handovers, heist.key);
    if (handover === 'changed' && !ticked.has(heist.key) && !moved.has(heist.key) && !blocked.has(heist.key)) {
      lines.push(`${heist.title} changed since you approved it: left unticked, it is built as you approved it.`);
    }
    if (again(heist.key)) {
      const along = (moves.get(heist.key) ?? []).filter((key) => !ticked.has(key) && titles.has(key));
      if (along.length === 0) continue;
      const names = joinNames(along.map((key) => titles.get(key)!));
      lines.push(`GC hands ${names} over again too: ${along.length === 1 ? 'it waits' : 'they wait'} on ${heist.title}.`);
    }
  }
  return lines;
}

// ---------------------------------------------------------------------
// The sentence over Approve
// ---------------------------------------------------------------------

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** What one approval does, for the sentence over Approve. */
export interface ApproveWhat {
  readonly build: BuildPlan;
  readonly ticked: ReadonlySet<string>;
  readonly handovers: Handovers;
  /** Heists merged: one that waits only on these starts now. */
  readonly merged: ReadonlySet<string>;
  readonly repo: string;
  /** The Blueprint's copy goes into the repository with this approval
   * (where is said by its tick). */
  readonly copy: boolean;
  /** Heists this version no longer has, not started: this approval cancels them. */
  readonly cancels: readonly string[];
}

/** The start of the sentence: "starts 2 heists now and the other 3 as they
 * become free to start, in pantry-pal". */
/** A lone heist by its name, several by their number. */
function startsWords(now: readonly string[], later: readonly string[], repo: string): string {
  const many = (titles: readonly string[]): string => (titles.length === 1 ? titles[0]! : count(titles.length, 'heist', 'heists'));
  const whenFree = (titles: readonly string[]): string => `${titles.length === 1 ? 'as it becomes' : 'as they become'} free to start`;
  if (later.length === 0) return `starts ${many(now)} now, in ${repo}`;
  if (now.length === 0) return `starts ${many(later)} ${whenFree(later)}, in ${repo}`;
  const rest = later.length === 1 ? later[0]! : `the other ${later.length}`;
  return `starts ${many(now)} now and ${rest} ${whenFree(later)}, in ${repo}`;
}

/**
 * What GC does when the owner approves, in one sentence, or a few when the
 * approval does more than start heists: "GC starts 2 heists now and the
 * other 3 as they become free to start, in pantry-pal. GC also puts this
 * version of the Blueprint in pantry-pal.""
 * Empty when it would do nothing. A heist starts now when everything it
 * waits for is merged; one being built is built again after it finishes.
 */
export function approveSentence(what: ApproveWhat): string {
  const chosen = what.build.heists.filter((heist) => what.ticked.has(heist.key));
  const fresh = chosen.filter((heist) => handoverOf(what.handovers, heist.key) !== 'started');
  const again = chosen.filter((heist) => handoverOf(what.handovers, heist.key) === 'started');
  const ready = (heist: { readonly after: readonly string[] }): boolean => heist.after.every((key) => what.merged.has(key));
  const parts: string[] = [];
  if (fresh.length > 0) parts.push(startsWords(fresh.filter(ready).map((heist) => heist.title), fresh.filter((heist) => !ready(heist)).map((heist) => heist.title), what.repo));
  if (again.length > 0) {
    const one = again.length === 1;
    parts.push(`builds ${joinNames(again.map((heist) => heist.title))} again as ${one ? 'it reads' : 'they read'} now, once the ${one ? 'version' : 'versions'} being built ${one ? 'finishes' : 'finish'}`);
  }
  if (what.copy) parts.push(`puts this version of the Blueprint in ${what.repo}`);
  if (what.cancels.length > 0) parts.push(`cancels ${joinNames(what.cancels)}, which this version no longer has`);
  return parts.map((part, index) => `GC ${index === 0 ? '' : 'also '}${part}.`).join(' ');
}

// ---------------------------------------------------------------------
// How long "Approved: …" stays
// ---------------------------------------------------------------------

/** What the owner pressed: the heists it handed over, how every heist stood
 * then, and which handed-over heists the status has since shown waiting or
 * queued. */
export interface ApprovedPress {
  readonly handed: ReadonlySet<string>;
  readonly before: ReadonlyMap<string, HeistState>;
  readonly settled: ReadonlySet<string>;
}

export function pressOf(handed: readonly string[], before: ReadonlyMap<string, HeistState>): ApprovedPress {
  return { handed: new Set(handed), before, settled: new Set() };
}

/**
 * "Approved: 5 heists are with the minions now" is for the moment after the
 * press, and never says what is no longer true. It holds while each heist it
 * handed over waits or is queued (or the status has not heard of the
 * approval yet: it still reads as at the press) and no other heist has
 * stopped since. The press, with what has settled, while it holds; null
 * once it does not, and then the box says only what can be done.
 */
export function approvedStill(press: ApprovedPress, now: ReadonlyMap<string, HeistState>): ApprovedPress | null {
  const settled = new Set(press.settled);
  for (const [key, state] of now) {
    if (press.handed.has(key)) {
      if (state === 'queued' || state === 'waiting') settled.add(key);
      else if (settled.has(key) || state !== press.before.get(key)) return null;
    } else if ((state === 'failed' || state === 'held') && press.before.get(key) !== state) return null;
  }
  return { ...press, settled };
}

// ---------------------------------------------------------------------
// What can be ticked, and why Approve waits
// ---------------------------------------------------------------------

/** Under the waves, what a column means. */
export const WAVES_TOGETHER_NOTE = 'Heists in one column may run at the same time; how many run at once depends on how many minions are free.';

/** What holds a heist back: an answer the owner owes, Margo redrawing it
 * with one, the answers too long for a minion, the heist too large, or the
 * whole plan too long to hand over in one piece. */
export type HeldBy = 'answer' | 'redraw' | 'answers' | 'too-large' | 'plan';

/** On its own card, and after "which" on a card that waits for it. */
const HELD_WORDS: Readonly<Record<HeldBy, { readonly own: string; readonly which: string }>> = {
  answer: { own: 'Waits on your answer.', which: 'waits on your answer' },
  redraw: { own: `Waits for ${PLANNER_NAME} to redraw it with your answer.`, which: `waits for ${PLANNER_NAME} to redraw it with your answer` },
  answers: { own: 'Waits until the answers are folded into the Blueprint.', which: 'waits until the answers are folded into the Blueprint' },
  'too-large': { own: `Too much for one minion: ask ${PLANNER_NAME} to split it.`, which: 'is too much for one minion' },
  plan: { own: 'Waits until the Blueprint is shorter.', which: 'waits until the Blueprint is shorter' },
};

/**
 * The heists that can't be ticked now, each with why, on its card: held
 * back itself ("Waits on your answer."), or waiting, near or far, on one
 * that is held back and doesn't stand approved ("Waits for Shared list,
 * which waits on your answer."). GC refuses either (`build_held`,
 * `build_selection`).
 */
export function blockedTicks(build: BuildPlan, held: ReadonlyMap<string, HeldBy>, handovers: Handovers): ReadonlyMap<string, string> {
  const byKey = new Map(build.heists.map((heist) => [heist.key, heist]));
  const out = new Map<string, string>();
  for (const heist of build.heists) {
    if (!canTick(handovers, heist.key)) continue;
    const by = held.get(heist.key);
    if (by !== undefined) {
      out.set(heist.key, HELD_WORDS[by].own);
      continue;
    }
    // What it waits for, near or far, through heists that have to be ticked with it.
    const needs = new Set<string>();
    const stack = [...heist.after];
    while (stack.length > 0) {
      const key = stack.pop()!;
      if (needs.has(key) || standsApproved(handovers, key)) continue;
      needs.add(key);
      stack.push(...(byKey.get(key)?.after ?? []));
    }
    const blocker = build.heists.find((other) => needs.has(other.key) && held.has(other.key));
    if (blocker !== undefined) out.set(heist.key, `Waits for ${blocker.title}, which ${HELD_WORDS[held.get(blocker.key)!].which}.`);
  }
  return out;
}

const HELD_RANK: Readonly<Record<HeldBy, number>> = { answer: 0, 'too-large': 1, answers: 2, plan: 3, redraw: 4 };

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
  }
  return out;
}

/** The ticks the page starts with: every heist never approved, or changed
 * since, that can be ticked. One that stopped, or is being built as it
 * read before, waits for the owner to tick it. */
export function firstTicks(build: BuildPlan, blocked: ReadonlyMap<string, string>, handovers: Handovers): ReadonlySet<string> {
  const start = build.heists
    .map((heist) => heist.key)
    .filter((key) => !blocked.has(key) && (handoverOf(handovers, key) === 'new' || handoverOf(handovers, key) === 'changed'));
  return settle(build, new Set(start), handovers);
}

/** What the page knows before the owner presses Approve. */
export interface ApproveFacts {
  readonly planName: string;
  /** Margo's turn of this plan. */
  readonly turn: 'idle' | 'queued' | 'thinking';
  readonly agreed: boolean;
  readonly repo: string | null;
  /** The build view GC sent is of the version on screen. */
  readonly sameVersion: boolean;
  readonly ticked: number;
  /** Heists that can be ticked now. */
  readonly tickable: number;
  /** The approval does something with no heist ticked: puts the copy in,
   * or cancels a heist this version no longer has. */
  readonly alsoDoes: boolean;
}

/**
 * Why Approve waits, in the owner's words, or null when it can be pressed.
 * The first that applies, in the order GC checks them.
 */
export function approveWait(facts: ApproveFacts): string | null {
  if (facts.turn === 'thinking') return `${PLANNER_NAME} is working on the plan. Approve once she has finished, so what you approve is what you read.`;
  if (facts.turn === 'queued') return `${PLANNER_NAME} is about to work on the plan. Approve once she has finished, so what you approve is what you read.`;
  if (facts.repo === null) return `${facts.planName} has no repository yet, so its build can't start.`;
  if (!facts.sameVersion) return 'Reading the newest version…';
  if (!facts.agreed) return `This is a draft: agree the Blueprint with ${PLANNER_NAME} first, then approve its build plan.`;
  if (facts.ticked === 0 && !facts.alsoDoes) return facts.tickable === 0 ? 'Nothing can be approved yet: what holds it back is said above.' : 'Tick at least one heist to approve it.';
  return null;
}

/** The steps of How it works that build what a heist covers, in the flow's order. */
export function heistSteps(doc: Pick<BlueprintDocument, 'flow'>, heist: Pick<BuildHeist, 'covers'>): readonly { readonly id: string; readonly title: string }[] {
  return (doc.flow?.steps ?? [])
    .filter((step) => step.requirements.some((id) => heist.covers.includes(id)))
    .map((step) => ({ id: step.id, title: step.title }));
}

// ---------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------

/** A state's colour on the card: ready for the owner to merge green with a
 * chip to the pull request (`you`), stopped or held coral, work under way
 * in the board's yellow, Perkins's purple, merged green, the rest quiet. */
export type WaveTone = 'quiet' | 'work' | 'perkins' | 'you' | 'done' | 'stopped';

export const WAVE_TONES: Readonly<Record<HeistState, WaveTone>> = {
  planned: 'quiet',
  waiting: 'quiet',
  queued: 'quiet',
  working: 'work',
  'with-perkins': 'perkins',
  'ready-to-merge': 'you',
  merging: 'done',
  merged: 'done',
  failed: 'stopped',
  held: 'stopped',
};

// ---------------------------------------------------------------------
// The lines
// ---------------------------------------------------------------------

/** A card where it was drawn, in the drawing's coordinates. */
export interface CardBox {
  readonly key: string;
  readonly column: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

/** A line from a heist to one that waits for it: its points, each turn a
 * right angle (`roundedPath` rounds them). */
export interface WaitLine {
  readonly from: string;
  readonly to: string;
  readonly points: readonly { readonly x: number; readonly y: number }[];
}

/** How far under a column a line passes, and how far apart lines that
 * share a gap or a passage run. */
export const UNDER_GAP = 14;
export const LINE_SPACING = 7;

/**
 * The lines between each heist and the heists that wait for it. A line
 * leaves the right side of the heist waited for and comes into the left
 * side of the one that waits; it turns only in the gap between two
 * columns, at a place of its own there. A line that passes a column runs
 * under that column's lowest card. So no line ever crosses a card.
 */
export function waitLines(build: BuildPlan, boxes: readonly CardBox[]): readonly WaitLine[] {
  const box = new Map(boxes.map((entry) => [entry.key, entry]));
  const columns = Math.max(0, ...boxes.map((entry) => entry.column + 1));
  const span = (column: number): { readonly left: number; readonly right: number; readonly bottom: number } => {
    const inside = boxes.filter((entry) => entry.column === column);
    if (inside.length === 0) throw new WavesError(`column ${column} has no card`);
    return {
      left: Math.min(...inside.map((entry) => entry.left)),
      right: Math.max(...inside.map((entry) => entry.right)),
      bottom: Math.max(...inside.map((entry) => entry.bottom)),
    };
  };
  const spans = Array.from({ length: columns }, (_, column) => span(column));
  const edges = build.heists.flatMap((heist) => heist.after.map((key) => ({ from: key, to: heist.key })));
  for (const edge of edges) {
    const a = box.get(edge.from);
    const b = box.get(edge.to);
    if (a === undefined || b === undefined) throw new WavesError(`no card was drawn for ${a === undefined ? edge.from : edge.to}`);
    if (a.column >= b.column) throw new WavesError(`${edge.to} waits for ${edge.from} but stands in an earlier column`);
  }
  // Where each line leaves and enters its cards: spread over the side, in
  // the order of where the other end stands, so lines from one card do not
  // cross each other. A line that runs under columns goes lowest.
  const middleOf = (key: string): number => (box.get(key)!.top + box.get(key)!.bottom) / 2;
  const skips = (edge: { readonly from: string; readonly to: string }): boolean => box.get(edge.to)!.column - box.get(edge.from)!.column > 1;
  const ends = (key: string, side: 'out' | 'in'): readonly string[] =>
    edges
      .filter((edge) => (side === 'out' ? edge.from : edge.to) === key)
      .map((edge) => ({ id: `${edge.from}>${edge.to}`, y: skips(edge) ? Number.POSITIVE_INFINITY : middleOf(side === 'out' ? edge.to : edge.from) }))
      .sort((a, b) => a.y - b.y)
      .map((entry) => entry.id);
  const at = (key: string, id: string, side: 'out' | 'in'): number => {
    const card = box.get(key)!;
    const all = ends(key, side);
    // Lines leave a little above the middle and arrive a little below it,
    // so a line leaving one card never runs along one arriving at the card
    // beside it.
    const middle = card.top + (card.bottom - card.top) * (side === 'out' ? 0.42 : 0.58);
    const room = Math.min(card.bottom - card.top - 16, (all.length - 1) * 10);
    return all.length === 1 ? middle : middle - room / 2 + (room * all.indexOf(id)) / (all.length - 1);
  };
  // Each gap between two columns gives every line that turns in it a place
  // of its own.
  const gapUsers = new Map<number, string[]>();
  const use = (gap: number, id: string): void => {
    const users = gapUsers.get(gap) ?? [];
    users.push(id);
    gapUsers.set(gap, users);
  };
  for (const edge of edges) {
    const id = `${edge.from}>${edge.to}`;
    const from = box.get(edge.from)!.column;
    const to = box.get(edge.to)!.column;
    use(from, id);
    if (to - from > 1) use(to - 1, id);
  }
  // Where a line goes down or up in a gap: from y1 to y2 there.
  const yIn = new Map<string, { readonly y1: number; readonly y2: number }>();
  const laneX = (gap: number, id: string): number => {
    const users = gapUsers.get(gap)!;
    const left = spans[gap]!.right;
    const right = spans[gap + 1]!.left;
    return left + ((right - left) * (users.indexOf(id) + 1)) / (users.length + 1);
  };
  // A line that passes columns runs under them at a depth no other line
  // passing any of the same columns has, so no two run along each other.
  const depth = new Map<string, number>();
  const taken: { readonly first: number; readonly last: number; readonly depth: number }[] = [];
  for (const edge of edges) {
    const first = box.get(edge.from)!.column + 1;
    const last = box.get(edge.to)!.column - 1;
    if (last < first) continue;
    const used = new Set(taken.filter((entry) => entry.first <= last && first <= entry.last).map((entry) => entry.depth));
    let free = 0;
    while (used.has(free)) free += 1;
    taken.push({ first, last, depth: free });
    depth.set(`${edge.from}>${edge.to}`, free);
  }
  // Where each line turns in each gap: those going down first, the one
  // that starts lowest nearest the cards it leaves, then those going up,
  // the one that starts highest first. Two lines going the same way then
  // never cross.
  const under = (edge: { readonly from: string; readonly to: string }): number => {
    const passed = spans.slice(box.get(edge.from)!.column + 1, box.get(edge.to)!.column);
    return Math.max(...passed.map((entry) => entry.bottom)) + UNDER_GAP + depth.get(`${edge.from}>${edge.to}`)! * LINE_SPACING;
  };
  for (const edge of edges) {
    const id = `${edge.from}>${edge.to}`;
    const y1 = at(edge.from, id, 'out');
    const y2 = at(edge.to, id, 'in');
    if (!skips(edge)) yIn.set(`${box.get(edge.from)!.column}:${id}`, { y1, y2 });
    else {
      yIn.set(`${box.get(edge.from)!.column}:${id}`, { y1, y2: under(edge) });
      yIn.set(`${box.get(edge.to)!.column - 1}:${id}`, { y1: under(edge), y2 });
    }
  }
  for (const [gap, users] of gapUsers) {
    const ys = (id: string): { readonly y1: number; readonly y2: number } => yIn.get(`${gap}:${id}`)!;
    users.sort((a, b) => {
      const downA = ys(a).y2 >= ys(a).y1;
      const downB = ys(b).y2 >= ys(b).y1;
      if (downA !== downB) return downA ? -1 : 1;
      return downA ? ys(b).y1 - ys(a).y1 : ys(a).y1 - ys(b).y1;
    });
  }
  return edges.map((edge): WaitLine => {
    const id = `${edge.from}>${edge.to}`;
    const a = box.get(edge.from)!;
    const b = box.get(edge.to)!;
    const y1 = at(edge.from, id, 'out');
    const y2 = at(edge.to, id, 'in');
    if (b.column - a.column === 1) {
      const x = laneX(a.column, id);
      return { from: edge.from, to: edge.to, points: [{ x: a.right, y: y1 }, { x, y: y1 }, { x, y: y2 }, { x: b.left, y: y2 }] };
    }
    // Under every column it passes, below the lowest of them.
    const low = under(edge);
    const x1 = laneX(a.column, id);
    const x2 = laneX(b.column - 1, id);
    return {
      from: edge.from,
      to: edge.to,
      points: [{ x: a.right, y: y1 }, { x: x1, y: y1 }, { x: x1, y: low }, { x: x2, y: low }, { x: x2, y: y2 }, { x: b.left, y: y2 }],
    };
  });
}

/** How low the lines reach, so the drawing is tall enough for them. */
export function linesBottom(lines: readonly WaitLine[]): number {
  return Math.max(0, ...lines.flatMap((line) => line.points.map((point) => point.y)));
}

/** A line's SVG path, each right angle rounded (at most `radius`). */
export function roundedPath(points: readonly { readonly x: number; readonly y: number }[], radius = 8): string {
  if (points.length < 2) throw new WavesError('a line needs two points');
  const parts = [`M${points[0]!.x} ${points[0]!.y}`];
  for (let index = 1; index < points.length - 1; index += 1) {
    const before = points[index - 1]!;
    const corner = points[index]!;
    const after = points[index + 1]!;
    const inLength = Math.hypot(corner.x - before.x, corner.y - before.y);
    const outLength = Math.hypot(after.x - corner.x, after.y - corner.y);
    const r = Math.min(radius, inLength / 2, outLength / 2);
    if (r <= 0) {
      parts.push(`L${corner.x} ${corner.y}`);
      continue;
    }
    const startX = corner.x - ((corner.x - before.x) / inLength) * r;
    const startY = corner.y - ((corner.y - before.y) / inLength) * r;
    const endX = corner.x + ((after.x - corner.x) / outLength) * r;
    const endY = corner.y + ((after.y - corner.y) / outLength) * r;
    parts.push(`L${round(startX)} ${round(startY)}`, `Q${corner.x} ${corner.y} ${round(endX)} ${round(endY)}`);
  }
  const last = points[points.length - 1]!;
  parts.push(`L${last.x} ${last.y}`);
  return parts.join(' ');
}

const round = (value: number): number => Math.round(value * 100) / 100;
