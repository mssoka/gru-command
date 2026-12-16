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
import {
  BUILD_HANDOVERS,
  blockedTicks,
  canApprove,
  firstTicks,
  heldHeists,
  settleTicks,
  tickKind,
  type ApprovalEffect,
  type BuildFacts,
  type BuildHandover,
  type HeistStanding,
} from '../../../src/plans/build-rules.js';
import type { HeistState } from '../../../src/plans/build-status-types.js';
import { PLANNER_NAME } from './plan-deck.js';
import { BOARD_JOB_PARAM } from './plan-stage.js';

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
// GC's facts, and the owner's ticks
// ---------------------------------------------------------------------

/** What GC's build view says that the shared rules read, as the page
 * receives it: a handover is a word GC may one day add to. */
export interface BuildViewFacts {
  readonly heists: readonly {
    readonly key: string;
    readonly handover: string;
    readonly entry: { readonly job: string | null; readonly version?: number } | null;
    readonly moves: readonly string[];
  }[];
  readonly dropped: readonly { readonly key: string; readonly title: string; readonly started: boolean; readonly moves?: readonly string[] }[];
  readonly holds: readonly Pick<BuildHold, 'reason' | 'heists'>[];
  readonly limits: readonly { readonly kind: string; readonly heists: readonly string[] }[];
  readonly approvals: readonly { readonly revision: number; readonly selected: readonly string[]; readonly moved: readonly string[] }[];
}

/** On a card, and over Approve, when GC says what this page doesn't know. */
export const UNKNOWN_WORDS = 'GC says something this page doesn\'t know: reload it.';

export function knownHandover(value: string): value is BuildHandover {
  return (BUILD_HANDOVERS as readonly string[]).includes(value);
}

/**
 * The shared rules' facts from GC's build view (`null` before it is read:
 * every heist new). Holds and limits count only on the version GC builds
 * from (`live`). A heist with a handover the page doesn't know has no tick
 * and holds back what waits on it, as one that started does.
 */
export function buildFactsOf(build: BuildPlan, view: BuildViewFacts | null, live: boolean): BuildFacts {
  if (view === null) return { build, standing: new Map(), dropped: [], held: new Map() };
  const builtAs = (key: string, version: number | undefined): number | null =>
    version ?? [...view.approvals].reverse().find((approval) => approval.selected.includes(key) || approval.moved.includes(key))?.revision ?? null;
  const standing = new Map<string, HeistStanding>(view.heists.map((heist) => [heist.key, {
    handover: knownHandover(heist.handover) ? heist.handover : 'started',
    merged: heist.entry?.job === 'merged',
    moves: heist.moves,
    builtAs: builtAs(heist.key, heist.entry?.version),
  }]));
  return {
    build,
    standing,
    dropped: view.dropped.map((heist) => ({ key: heist.key, title: heist.title, started: heist.started, moves: heist.moves ?? [] })),
    held: live ? heldHeists(view.holds, view.limits) : new Map(),
  };
}

/** Whether an approval of this version waits on the owner now, by the
 * shared rules (`canApprove`): what the plans list's `approvable` says,
 * worked out the same way. The copy of the Blueprint alone waits on no
 * one: the page offers it in one quiet line, and nothing calls the owner
 * to it. */
export function approvableNow(
  doc: { readonly shape: string; readonly build: BuildPlan | null },
  view: BuildViewFacts & { readonly repo: string | null; readonly blueprintFile: { readonly current: boolean } },
): boolean {
  if (doc.build === null || unknownHandovers(view).size > 0) return false;
  return canApprove(buildFactsOf(doc.build, view, true), {
    agreed: doc.shape === 'agreed',
    repo: view.repo !== null,
    copyOpen: false,
  });
}

/** The heists whose handover this page doesn't know. */
export function unknownHandovers(view: BuildViewFacts | null): ReadonlySet<string> {
  return new Set((view?.heists ?? []).filter((heist) => !knownHandover(heist.handover)).map((heist) => heist.key));
}

/** The handover of a heist, as the rules see it. */
export function handoverIn(facts: BuildFacts, key: string): BuildHandover {
  return facts.standing.get(key)?.handover ?? 'new';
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

/** What the owner chose: the ticks they saw, which heists had a tick, and
 * what each heist read then. */
export interface OwnerChoice {
  readonly ticks: ReadonlySet<string>;
  readonly tickable: ReadonlySet<string>;
  readonly readings: ReadonlyMap<string, string>;
}

/** A heist as the owner reads it on its card and in its panel, with how it
 * stands: their choice on it holds while this stays the same. */
export function heistReading(doc: Pick<BlueprintDocument, 'requirements' | 'flow'>, heist: BuildHeist, handover: string): string {
  const words = new Map(doc.requirements.map((requirement) => [requirement.id, requirement.text]));
  return JSON.stringify([
    heist.title, heist.goal, heist.verify, heist.covers.map((id) => [id, words.get(id) ?? null]), heist.after, heist.because,
    heistSteps(doc, heist).map((step) => step.title), handover,
  ]);
}

/** Every heist's reading, by key. */
export function readingsOf(doc: Pick<BlueprintDocument, 'requirements' | 'flow'> & { readonly build: BuildPlan }, facts: BuildFacts, unknown: ReadonlySet<string> = new Set()): ReadonlyMap<string, string> {
  return new Map(doc.build.heists.map((heist) => [heist.key, heistReading(doc, heist, unknown.has(heist.key) ? 'unknown' : handoverIn(facts, heist.key))]));
}

/** The owner's choice as made on what is drawn now. */
export function choiceOf(facts: BuildFacts, ticks: ReadonlySet<string>, readings: ReadonlyMap<string, string>): OwnerChoice {
  const blocked = blockedTicks(facts);
  return {
    ticks,
    tickable: new Set(facts.build.heists.map((heist) => heist.key).filter((key) => tickKind(facts, key) !== null && !blocked.has(key))),
    readings,
  };
}

/**
 * The ticks shown: the owner's choice on each heist that reads as it did
 * when they chose, the first ticks on the rest, less what can't go now.
 * GC never ticks a heist without a word: each heist ticked now that the
 * owner did not see ticked gets a line beside Approve. "Margo changed Live
 * updates: it is ticked again, look before you approve."
 */
export function keptChoice(facts: BuildFacts, choice: OwnerChoice | null, readings: ReadonlyMap<string, string>): { readonly ticks: ReadonlySet<string>; readonly lines: readonly string[] } {
  const first = firstTicks(facts);
  if (choice === null) return { ticks: first, lines: [] };
  const wanted = new Set<string>();
  for (const heist of facts.build.heists) {
    const holds = choice.readings.get(heist.key) === readings.get(heist.key);
    if (holds ? choice.ticks.has(heist.key) : first.has(heist.key)) wanted.add(heist.key);
  }
  const ticks = settleTicks(facts, wanted);
  const lines = facts.build.heists
    .filter((heist) => ticks.has(heist.key) && !choice.ticks.has(heist.key))
    .map((heist) => {
      // Only a heist whose choice can't hold is ticked anew: Margo added
      // it, or changed it.
      if (!choice.readings.has(heist.key)) return `${PLANNER_NAME} added ${heist.title}: it is ticked, look before you approve.`;
      return `${PLANNER_NAME} changed ${heist.title}: it is ${choice.tickable.has(heist.key) ? 'ticked again' : 'ticked'}, look before you approve.`;
    });
  return { ticks, lines };
}

/** What is left for later, said before the owner presses: one sentence per
 * heist never approved and left out, naming what waits on it and goes with
 * it. `skip`: heists said elsewhere (approved before, or held back, which
 * their cards say). "Shared list waits for a later approval, and so do
 * Quick add and Live updates: they wait for it." One left out because it
 * waits for a heist approved before that is not ticked (it stopped, or
 * changed) says so, and what to tick: "Quick add waits for Shared list,
 * which stopped: tick Shared list to approve Quick add too." */
export function leftOutWords(facts: BuildFacts, ticked: ReadonlySet<string>, skip: ReadonlySet<string>): readonly string[] {
  const build = facts.build;
  const titles = new Map(build.heists.map((heist) => [heist.key, heist.title]));
  const open = build.heists.filter((heist) => !skip.has(heist.key));
  const out = new Set(open.filter((heist) => !ticked.has(heist.key)).map((heist) => heist.key));
  const blocked = blockedTicks(facts);
  // Approved before, not ticked, and tickable: what the owner can tick.
  const behind = (key: string): boolean => {
    const kind = tickKind(facts, key);
    return skip.has(key) && !ticked.has(key) && !blocked.has(key) && (kind === 'new-version' || kind === 'again');
  };
  const whyBehind = (key: string): string => (tickKind(facts, key) === 'again' ? 'which stopped' : 'which changed since you approved it');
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
    const first = heist.after.find(behind);
    const lead = first === undefined
      ? `${heist.title} waits for a later approval`
      : `${heist.title} waits for ${titles.get(first)!}, ${whyBehind(first)}: tick ${titles.get(first)!} to approve ${heist.title} too`;
    if (along.length === 0) lines.push(`${lead}.`);
    else {
      const names = along.map((other) => other.title);
      lines.push(`${lead}, and so ${along.length === 1 ? 'does' : 'do'} ${joinNames(names)}: ${along.length === 1 ? 'it waits' : 'they wait'} for it.`);
    }
  }
  return lines;
}

/** Its job on the BUILD page: the board opens it there. */
export function jobHref(jobId: string): string {
  return `/?${BOARD_JOB_PARAM}=${encodeURIComponent(jobId)}`;
}

/**
 * What else an approval means for heists approved before, said before the
 * owner presses:
 *  - a changed heist left unticked is built as approved before;
 *  - a heist that moves (its queued work waits on work that goes again, or
 *    that this approval cancels) is handed over again too.
 */
export function approvedBeforeWords(facts: BuildFacts, effect: ApprovalEffect): readonly string[] {
  const build = facts.build;
  const titles = new Map(build.heists.map((heist) => [heist.key, heist.title]));
  const ticked = new Set(effect.ticked);
  const moved = new Set(effect.moved);
  const blocked = blockedTicks(facts);
  const lines: string[] = [];
  const said = new Set<string>();
  for (const heist of build.heists) {
    if (handoverIn(facts, heist.key) === 'changed' && !ticked.has(heist.key) && !moved.has(heist.key) && !blocked.has(heist.key)) {
      lines.push(`${heist.title} changed since you approved it: left unticked, it is built as you approved it.`);
    }
    if (!ticked.has(heist.key) || tickKind(facts, heist.key) === 'build') continue;
    const along = (facts.standing.get(heist.key)?.moves ?? []).filter((key) => moved.has(key) && !said.has(key));
    if (along.length === 0) continue;
    along.forEach((key) => said.add(key));
    const names = joinNames(build.heists.filter((other) => along.includes(other.key)).map((other) => other.title));
    lines.push(`GC hands ${names} over again too: ${along.length === 1 ? 'it waits' : 'they wait'} on ${heist.title}.`);
  }
  for (const dropped of facts.dropped.filter((heist) => !heist.started)) {
    const along = dropped.moves.filter((key) => moved.has(key) && !said.has(key) && titles.has(key));
    if (along.length === 0) continue;
    along.forEach((key) => said.add(key));
    const names = joinNames(build.heists.filter((other) => along.includes(other.key)).map((other) => other.title));
    lines.push(`GC hands ${names} over again too: ${along.length === 1 ? 'it waited' : 'they waited'} on ${dropped.title}, which this version no longer has.`);
  }
  return lines;
}

// ---------------------------------------------------------------------
// The sentence over Approve
// ---------------------------------------------------------------------

/** A title inside a sentence: "The whole app" reads "the whole app" after
 * its first word; any other title keeps its own letters. */
export function inSentence(title: string): string {
  return /^(The|A|An) /u.test(title) ? `${title[0]!.toLowerCase()}${title.slice(1)}` : title;
}

/** Two names joined, or the first and how many more: "Quick add and 2 more". */
function fewNames(titles: readonly string[]): string {
  if (titles.length <= 2) return joinNames(titles.map(inSentence));
  return `${inSentence(titles[0]!)} and ${titles.length - 1} more`;
}

/** What one approval does, for the sentence over Approve. */
export interface ApproveWhat {
  readonly build: BuildPlan;
  readonly effect: ApprovalEffect;
  readonly repo: string;
  /** Who merges the pull requests: the owner, or GC once Perkins passed
   * one (the repository is set to merge by itself). */
  readonly mergedBy: 'owner' | 'gc';
  /** Titles of the heists this version dropped that the approval cancels. */
  readonly cancels: readonly string[];
}

/**
 * What GC does when the owner approves, in the order it happens: what goes
 * to the minions now, that each comes back as a pull request and who merges
 * it, and what goes once what it waits for is merged. "GC hands Shared list
 * and Barcode scanning to the minions now. Each comes back as a pull
 * request for you to merge. Quick add and 2 more go to the minions once
 * what they wait for is merged." Then the copy and what it cancels. Empty
 * when it does nothing. Nothing is said to start: a heist the minions can
 * take may still wait for a free one.
 */
export function approveSentence(what: ApproveWhat): string {
  const titles = new Map(what.build.heists.map((heist) => [heist.key, heist.title]));
  const now = what.effect.ticked.filter((key) => (what.effect.waits.get(key) ?? []).length === 0).map((key) => titles.get(key)!);
  const later = what.effect.ticked.filter((key) => (what.effect.waits.get(key) ?? []).length > 0).map((key) => titles.get(key)!);
  const all = now.length + later.length;
  const parts: string[] = [];
  const back = all === 0 ? null : `${all === 1 ? 'It' : 'Each'} comes back as a pull request${what.mergedBy === 'gc' ? ', and GC merges it once Perkins has passed it' : ' for you to merge'}.`;
  const once = (titles: readonly string[]): string => `${titles.length === 1 ? 'goes' : 'go'} to the minions once what ${titles.length === 1 ? 'it waits' : 'they wait'} for is merged`;
  if (now.length > 0) {
    parts.push(`GC hands ${fewNames(now)} to the minions now.`, back!);
    if (later.length > 0) parts.push(`${fewNames(later).replace(/^./u, (first) => first.toUpperCase())} ${once(later)}.`);
  } else if (later.length > 0) {
    parts.push(`GC hands ${fewNames(later)} over: ${later.length === 1 ? 'it' : 'they'} ${once(later)}.`, back!);
  }
  const also = parts.length > 0 ? 'also ' : '';
  if (what.effect.copy) parts.push(`GC ${also}puts this version of the Blueprint in ${what.repo}.`);
  if (what.cancels.length > 0) parts.push(`GC ${parts.length > 0 ? 'also ' : ''}cancels ${joinNames(what.cancels.map(inSentence))}, which this version no longer has.`);
  return parts.join(' ');
}

/** GC's clause as a sentence of its own: "Merged as version 1 read it;
 * version 2's change is being built." Null for none. */
export function sentenceOf(clause: string | null): string | null {
  const text = clause?.trim() ?? '';
  if (text === '') return null;
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/u.test(text) ? '' : '.'}`;
}

/** The quiet line under the sentence. */
export const ACCOUNT_NOTE = 'Building uses your own Claude or Pi account, as every heist does.';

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
 * What GC said of the approval is for the moment after the press, and
 * never says what is no longer true. It holds while each heist it handed
 * over waits or is queued (or the status has not heard of the approval
 * yet: it still reads as at the press) and no other heist has stopped
 * since. With no status at all (`now` null: GC can't read the build), it
 * holds only until GC's build view is read again (`sameRead` false). The
 * press, with what has settled, while it holds; null once it does not.
 */
export function approvedStill(press: ApprovedPress, now: ReadonlyMap<string, HeistState> | null, sameRead: boolean): ApprovedPress | null {
  if (now === null) return sameRead ? press : null;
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
// Why Approve waits
// ---------------------------------------------------------------------

/** Under the waves, what a column means. */
export const WAVES_TOGETHER_NOTE = 'Heists in one column may run at the same time; how many run at once depends on how many minions are free.';

/** What the page knows before the owner presses Approve. */
export interface ApproveFacts {
  readonly planName: string;
  /** Margo's turn of this plan. */
  readonly turn: 'idle' | 'queued' | 'thinking';
  readonly agreed: boolean;
  readonly repo: string | null;
  /** The build view GC sent is of the version on screen. */
  readonly sameVersion: boolean;
  /** GC said something this page doesn't know. */
  readonly unknown: boolean;
  readonly ticked: number;
  /** Heists that can be ticked now. */
  readonly tickable: number;
  /** The approval does something with no heist ticked: puts the copy in,
   * or cancels a heist this version no longer has. */
  readonly alsoDoes: boolean;
  /** Why the route would refuse these ticks (the shared rules), or null. */
  readonly refusal: string | null;
}

/**
 * Why Approve waits, in the owner's words, or null when it can be pressed.
 * The first that applies, in the order GC checks them.
 */
export function approveWait(facts: ApproveFacts): string | null {
  if (facts.unknown) return UNKNOWN_WORDS;
  if (facts.turn === 'thinking') return `${PLANNER_NAME} is working on the plan. Approve once she has finished, so what you approve is what you read.`;
  if (facts.turn === 'queued') return `${PLANNER_NAME} is about to work on the plan. Approve once she has finished, so what you approve is what you read.`;
  if (facts.repo === null) return `${facts.planName} has no repository yet, so its build can't start.`;
  if (!facts.sameVersion) return 'Reading the newest version…';
  if (!facts.agreed) return `This is a draft: agree the Blueprint with ${PLANNER_NAME} first, then approve its build plan.`;
  if (facts.ticked === 0 && !facts.alsoDoes) return facts.tickable === 0 ? 'Nothing can be approved yet: what holds it back is said above.' : 'Tick at least one heist to approve it.';
  return facts.refusal;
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
 * (GC merging it too) in the board's yellow, Perkins's purple, merged
 * green, the rest quiet. */
export type WaveTone = 'quiet' | 'work' | 'perkins' | 'you' | 'done' | 'stopped';

export const WAVE_TONES: Readonly<Record<HeistState, WaveTone>> = {
  planned: 'quiet',
  waiting: 'quiet',
  queued: 'quiet',
  working: 'work',
  'with-perkins': 'perkins',
  'ready-to-merge': 'you',
  merging: 'work',
  merged: 'done',
  failed: 'stopped',
  held: 'stopped',
};

export function knownState(state: string): state is HeistState {
  return Object.hasOwn(WAVE_TONES, state);
}

/** What a heist's row says and in which colour: GC's words, or, for a
 * state this page doesn't know or no words at all, that GC said something
 * it can't show (quiet, never green). */
export function statusLook(status: { readonly state: string; readonly words: string }): { readonly words: string; readonly tone: WaveTone; readonly known: boolean } {
  if (!knownState(status.state) || status.words.trim() === '') return { words: UNKNOWN_WORDS, tone: 'quiet', known: false };
  return { words: status.words, tone: WAVE_TONES[status.state], known: true };
}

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
