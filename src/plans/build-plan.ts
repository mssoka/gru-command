import type { BlueprintCardRef, BlueprintDocument, BuildHeist, BuildPlan, FlowStep } from './blueprint-doc.js';

/**
 * The build plan read for the owner (#693 phase 3, docs/PLAN-ROOM.md "The
 * build plan"). Pure, with no Node import and no runtime import of the
 * Blueprint module, so the page, the Blueprint's Markdown and the server
 * read a build plan the same way.
 *
 * - **Waves.** A heist that waits on nothing is in the first wave; any other
 *   is one wave after the latest heist it waits on. Heists in one wave may
 *   run at the same time; worker slots decide how many do.
 * - **The order in words**, the way an owner who is not technical reads it:
 *   "First: Shared list and Barcode scanning, at the same time." then
 *   "Then: Quick add, once both are merged, because …".
 * - **What holds a heist**: a question that waits for the owner, or an
 *   answer the owner changed since the version was written, when a step
 *   resting on it names a requirement the heist covers, or when nothing
 *   says what it decides.
 */

/** A build plan read as one the parser would refuse (a circle of waits, a
 * wait on a heist it lacks), or none where one is needed: a fault in the
 * caller, since a stored document never has one. */
export class BuildPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BuildPlanError';
  }
}

/** The first circle of waits, as the keys around it with the first one again
 * at the end (`a → b → a`), or null when there is none. Keys `after` names
 * that are not heists are ignored: the parser reports those on their own. */
export function buildCycle(heists: readonly Pick<BuildHeist, 'key' | 'after'>[]): readonly string[] | null {
  const byKey = new Map(heists.map((heist) => [heist.key, heist]));
  const done = new Set<string>();
  const onPath: string[] = [];
  const visit = (key: string): readonly string[] | null => {
    const at = onPath.indexOf(key);
    if (at !== -1) return [...onPath.slice(at), key];
    if (done.has(key)) return null;
    const heist = byKey.get(key);
    if (heist === undefined) return null;
    onPath.push(key);
    for (const next of heist.after) {
      const found = visit(next);
      if (found !== null) return found;
    }
    onPath.pop();
    done.add(key);
    return null;
  };
  for (const heist of heists) {
    const found = visit(heist.key);
    if (found !== null) return found;
  }
  return null;
}

/** One wave: heists that may run at the same time, in the plan's order. */
export interface BuildWave {
  /** 0 for the first wave. */
  readonly index: number;
  readonly heists: readonly BuildHeist[];
}

/** The plan's heists in waves. Throws `BuildPlanError` on a circle of waits
 * or a wait on a heist the plan lacks, which a parsed document never has. */
export function buildWaves(build: BuildPlan): readonly BuildWave[] {
  const cycle = buildCycle(build.heists);
  if (cycle !== null) throw new BuildPlanError(`the build plan's heists wait on each other in a circle (${cycle.join(' → ')})`);
  const byKey = new Map(build.heists.map((heist) => [heist.key, heist]));
  const waveOf = new Map<string, number>();
  const wave = (heist: BuildHeist): number => {
    const known = waveOf.get(heist.key);
    if (known !== undefined) return known;
    let index = 0;
    for (const key of heist.after) {
      const before = byKey.get(key);
      if (before === undefined) throw new BuildPlanError(`heist "${heist.key}" waits on "${key}", which is not a heist of this build plan`);
      index = Math.max(index, wave(before) + 1);
    }
    waveOf.set(heist.key, index);
    return index;
  };
  const waves: BuildHeist[][] = [];
  for (const heist of build.heists) (waves[wave(heist)] ??= []).push(heist);
  return waves.map((heists, index) => ({ index, heists }));
}

// ---------------------------------------------------------------------
// The order in words
// ---------------------------------------------------------------------

/** Said under the order: what "at the same time" means. */
export const BUILD_TOGETHER_NOTE = 'Heists on the same line may run at the same time; how many run at once depends on how many minions are free.';

/** One heist as its line names it. */
export interface BuildOrderItem {
  readonly key: string;
  readonly title: string;
  /** The titles of the heists it waits on, in the plan's order. */
  readonly waitsOn: readonly string[];
  /** The whole item: `Quick add, once both are merged, because …`, or the
   * bare title in the first wave. */
  readonly text: string;
}

/** One wave as a line of the order. */
export interface BuildOrderLine {
  /** `First`, `Then` or `Last` (the last of three waves or more). */
  readonly lead: 'First' | 'Then' | 'Last';
  /** More than one heist: they may run at the same time. */
  readonly together: boolean;
  readonly items: readonly BuildOrderItem[];
  /** What follows the lead for a single heist or the first wave (`A and B,
   * at the same time.`); '' for a later wave of several, whose items follow
   * one per line. */
  readonly said: string;
  /** The whole line: `First: A and B, at the same time.`, `Then: …`, or for
   * a later wave of several its lead alone (`Then, at the same time:`). */
  readonly text: string;
}

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];

/** `A`, `A and B`, `A, B and C`. */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)!}`;
}

/** Ends a phrase with a full stop unless it already ends a sentence. */
function sentence(text: string): string {
  return /[.!?…]$/u.test(text) ? text : `${text}.`;
}

/** `once Accounts is merged`, `once Accounts and Lists are merged`, or, when
 * it waits on exactly the whole wave before it, `once both are merged` and
 * `once all three are merged`: that wave is the line just above. */
function onceMerged(waitsOn: readonly BuildHeist[], previous: BuildWave | undefined): string {
  const keys = new Set(waitsOn.map((heist) => heist.key));
  const whole = previous !== undefined && previous.heists.length >= 2 && previous.heists.length === keys.size && previous.heists.every((heist) => keys.has(heist.key));
  if (whole) {
    const count = previous.heists.length;
    return count === 2 ? 'once both are merged' : `once all ${NUMBER_WORDS[count] ?? String(count)} are merged`;
  }
  return `once ${joinNames(waitsOn.map((heist) => heist.title))} ${waitsOn.length === 1 ? 'is' : 'are'} merged`;
}

/** The build plan's order, one line per wave. */
export function buildOrderLines(build: BuildPlan): readonly BuildOrderLine[] {
  const waves = buildWaves(build);
  const order = new Map(build.heists.map((heist, index) => [heist.key, index]));
  const byKey = new Map(build.heists.map((heist) => [heist.key, heist]));
  return waves.map((wave, index): BuildOrderLine => {
    const lead = index === 0 ? 'First' : index === waves.length - 1 && waves.length >= 3 ? 'Last' : 'Then';
    const items = wave.heists.map((heist): BuildOrderItem => {
      const waitsOn = [...heist.after].sort((a, b) => order.get(a)! - order.get(b)!).map((key) => byKey.get(key)!);
      const text = waitsOn.length === 0
        ? heist.title
        : sentence(`${heist.title}, ${onceMerged(waitsOn, waves[index - 1])}${heist.because === null ? '' : `, because ${heist.because}`}`);
      return { key: heist.key, title: heist.title, waitsOn: waitsOn.map((before) => before.title), text };
    });
    const together = items.length > 1;
    const said = index === 0
      ? sentence(`${joinNames(items.map((item) => item.text))}${together ? ', at the same time' : ''}`)
      : together ? '' : items[0]!.text;
    return { lead, together, items, said, text: said === '' ? `${lead}, at the same time:` : `${lead}: ${said}` };
  });
}

/** The order as plain lines: a later wave of several lists its heists
 * under its lead, one per line, each starting with "- ". */
export function buildOrderText(build: BuildPlan): string {
  return buildOrderLines(build)
    .flatMap((line) => (line.said === '' ? [line.text, ...line.items.map((item) => `- ${item.text}`)] : [line.text]))
    .join('\n');
}

// ---------------------------------------------------------------------
// What holds a heist
// ---------------------------------------------------------------------

/** A card as far as holding a heist goes: the plan view's card fits. */
export interface BuildCardRef extends BlueprintCardRef {
  /** Parked cards wait too: `status` is `open` for them. */
  readonly changedSinceBlueprint: boolean;
}

/** Why a card holds heists. */
export type BuildHoldReason =
  /** It waits for the owner's answer. */
  | 'waiting'
  /** The owner answered it after this version was written, which drew no
   * step from an answer to it (its steps are dashed on it, or none rests
   * on it). */
  | 'answered'
  /** The owner changed the answer a step of this version was drawn from. */
  | 'changed';

/** One card that holds heists, and which. */
export interface BuildHold {
  readonly key: string;
  readonly reason: BuildHoldReason;
  /** The steps resting on it (dashed on it while it waits; drawn from it
   * once answered), in the flow's order. */
  readonly steps: readonly Pick<FlowStep, 'id' | 'title'>[];
  /** True when nothing says what it decides: no step rests on it, or one
   * that does names no requirement. Then it holds every heist. */
  readonly wholePlan: boolean;
  /** The heists it holds, in the plan's order. */
  readonly heists: readonly string[];
}

/**
 * The cards that hold heists of this document's build plan, in the cards'
 * order. A card holds a heist when it waits for the owner (open or parked),
 * or when the owner answered it, or changed its answer, since this version
 * was written (`changedSinceBlueprint`), and either
 *
 * - a step resting on it (dashed on it in `unsure`, or drawn from it in
 *   `decidedBy`) names a requirement the heist covers, or
 * - nothing says what it decides: no step rests on it, or one that does
 *   names no requirement. Then it holds every heist.
 *
 * A withdrawn card, and an answered one whose answer the version was drawn
 * from, hold nothing. Empty without a build plan.
 */
export function buildHolds(doc: BlueprintDocument, cards: readonly BuildCardRef[]): readonly BuildHold[] {
  if (doc.build === null) return [];
  const heists = doc.build.heists;
  const steps = doc.flow?.steps ?? [];
  const holds: BuildHold[] = [];
  for (const card of cards) {
    const since = card.status === 'answered' && card.changedSinceBlueprint;
    if (card.status !== 'open' && !since) continue;
    const resting = steps.filter((step) => step.unsure === card.key || step.decidedBy.includes(card.key));
    const reason: BuildHoldReason = !since ? 'waiting' : resting.some((step) => step.decidedBy.includes(card.key)) ? 'changed' : 'answered';
    const wholePlan = resting.length === 0 || resting.some((step) => step.requirements.length === 0);
    const requirements = new Set(resting.flatMap((step) => step.requirements));
    const held = wholePlan ? heists : heists.filter((heist) => heist.covers.some((id) => requirements.has(id)));
    if (held.length === 0) continue;
    holds.push({ key: card.key, reason, steps: resting.map(({ id, title }) => ({ id, title })), wholePlan, heists: held.map((heist) => heist.key) });
  }
  return holds;
}
