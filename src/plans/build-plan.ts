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
 * - **What holds a heist**: a question that waits for the owner, or one
 *   whose answer is newer than the version, when a step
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
export const BUILD_TOGETHER_NOTE = 'Heists listed together may run at the same time; how many run at once depends on how many minions are free.';

/** A piece of a line of the order: a heist's title, which stands out (bold
 * on the page and in the Markdown) so a title such as "Search and filter"
 * reads as one name, or the words around titles. */
export interface BuildOrderPart {
  readonly text: string;
  readonly title: boolean;
}

/** One heist as its line names it. */
export interface BuildOrderItem {
  readonly key: string;
  readonly title: string;
  /** The titles of the heists it waits on, in the plan's order. */
  readonly waitsOn: readonly string[];
  /** The whole item: `Quick add, once both are merged, because …`, or the
   * bare title in the first wave. */
  readonly text: string;
  /** `text` in pieces, titles marked. */
  readonly parts: readonly BuildOrderPart[];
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
  /** `said` in pieces, titles marked; empty when `said` is. */
  readonly saidParts: readonly BuildOrderPart[];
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

const words = (text: string): BuildOrderPart => ({ text, title: false });
const titled = (text: string): BuildOrderPart => ({ text, title: true });

/** The pieces as one string. */
export function orderPartsText(parts: readonly BuildOrderPart[]): string {
  return parts.map((part) => part.text).join('');
}

/** Ends a phrase with a full stop unless it already ends a sentence, with
 * the words between two titles as one piece. */
function sentence(parts: readonly BuildOrderPart[]): readonly BuildOrderPart[] {
  const ended = /[.!?…]$/u.test(orderPartsText(parts)) ? parts : [...parts, words('.')];
  return ended.reduce<BuildOrderPart[]>((out, part) => {
    const last = out.at(-1);
    if (last !== undefined && !last.title && !part.title) out[out.length - 1] = words(`${last.text}${part.text}`);
    else out.push(part);
    return out;
  }, []);
}

/** `A`, `A and B`, `A, B and C`, as pieces with each title marked. */
function joinTitles(titles: readonly string[]): readonly BuildOrderPart[] {
  return titles.flatMap((title, index) => [
    ...(index === 0 ? [] : [words(index === titles.length - 1 ? ' and ' : ', ')]),
    titled(title),
  ]);
}

/** `once Accounts is merged`, `once Accounts and Lists are merged`, or, when
 * it waits on exactly the whole wave before it, `once both are merged` and
 * `once all three are merged`: that wave is the line just above. */
function onceMerged(waitsOn: readonly BuildHeist[], previous: BuildWave | undefined): readonly BuildOrderPart[] {
  const keys = new Set(waitsOn.map((heist) => heist.key));
  const whole = previous !== undefined && previous.heists.length >= 2 && previous.heists.length === keys.size && previous.heists.every((heist) => keys.has(heist.key));
  if (whole) {
    const count = previous.heists.length;
    return [words(count === 2 ? 'once both are merged' : `once all ${NUMBER_WORDS[count] ?? String(count)} are merged`)];
  }
  return [words('once '), ...joinTitles(waitsOn.map((heist) => heist.title)), words(` ${waitsOn.length === 1 ? 'is' : 'are'} merged`)];
}

/** Plain text inside Markdown, as GC writes it: its marks (`\`, `` ` ``,
 * `*`, `_`, `[`, `]`, `~`, `|`) and the characters HTML reads (`<`, `>`,
 * `&`) escaped, so a title or reason shows as it is written on the page, in
 * Compare and in a repository's copy alike. `markdownUnescape` reads it
 * back. */
export function markdownLiteral(text: string): string {
  return text.replace(/[\\`*_[\]~|<>&]/gu, '\\$&');
}

/** Markdown's backslash escapes read back, as CommonMark reads them: a
 * backslash before any ASCII punctuation shows that character alone. The
 * one reader for what `markdownLiteral` and `markdownWithoutHeadings`
 * write, used by the page's renderer and by Compare. */
export function markdownUnescape(text: string): string {
  return text.replace(/\\([!-/:-@[-`{-~])/gu, '$1');
}

/** The order's pieces as Markdown: each title bold, every piece escaped. */
export function orderPartsMarkdown(parts: readonly BuildOrderPart[]): string {
  return parts.map((part) => (part.title ? `**${markdownLiteral(part.text)}**` : markdownLiteral(part.text))).join('');
}

/** A heist's goal or check as Markdown that opens no heading: a line that
 * would start one (`## Decisions`, or `===` or `---` under a line) is
 * escaped, so it reads as the text it is and the Blueprint keeps its own
 * headings. */
export function markdownWithoutHeadings(markdown: string): string {
  return markdown.split('\n').map((line) => line.replace(/^( {0,3})(#{1,6}(?=[ \t]|$)|=+[ \t]*$|-+[ \t]*$)/u, '$1\\$2')).join('\n');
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
      const parts = waitsOn.length === 0
        ? [titled(heist.title)]
        : sentence([titled(heist.title), words(', '), ...onceMerged(waitsOn, waves[index - 1]), ...(heist.because === null ? [] : [words(`, because ${heist.because}`)])]);
      return { key: heist.key, title: heist.title, waitsOn: waitsOn.map((before) => before.title), text: orderPartsText(parts), parts };
    });
    const together = items.length > 1;
    const saidParts = index === 0
      ? sentence([...joinTitles(items.map((item) => item.title)), ...(together ? [words(', at the same time')] : [])])
      : together ? [] : items[0]!.parts;
    const said = orderPartsText(saidParts);
    return { lead, together, items, said, saidParts, text: said === '' ? `${lead}, at the same time:` : `${lead}: ${said}` };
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
  /** The card's own hold facts: a decision board (#745) holds only the
   * heists its choice releases. */
  readonly card?: BlueprintCardRef['card'] & {
    readonly board?: { readonly releases: readonly string[]; readonly answer?: string | null };
  };
}

/** Why a card holds heists. */
export type BuildHoldReason =
  /** It waits for the owner's answer. */
  | 'waiting'
  /** Its answer is newer than this version (`changedSinceBlueprint`): given,
   * changed or written down after it, or one its writer did not know. One
   * reason, so the words never guess which. */
  | 'newer';

/** One card that holds heists, and which. */
export interface BuildHold {
  readonly key: string;
  readonly reason: BuildHoldReason;
  /** The steps resting on it (dashed on it while it waits; drawn from it
   * once answered), in the flow's order; for a board or a conflict card,
   * and one that holds only by a dashed step, the steps dashed on it. */
  readonly steps: readonly Pick<FlowStep, 'id' | 'title'>[];
  /** True when nothing says what it decides: no step rests on it, or one
   * that does names no requirement. Then it holds every heist. */
  readonly wholePlan: boolean;
  /** The heists it holds, in the plan's order. */
  readonly heists: readonly string[];
  /** True for a heist's conflict with its plan (kind `conflict`): it holds
   * only the heists whose part it is about. */
  readonly conflict?: true;
  /** True for a decision board (#745): it waits for the owner's choice and
   * holds only the heists its choice releases (`releases`). */
  readonly board?: true;
}

/** `“A”`, `“A” and “B”`: step titles inside a sentence. */
function quotedTitles(titles: readonly string[]): string {
  return joinNames(titles.map((title) => `“${title}”`));
}

/**
 * One hold in the words the owner reads, on the Blueprint page and in the
 * approval's refusal alike: the question, why it holds, and what. A newer
 * answer reads one way whoever wrote it down and however it came, so the
 * words never guess whether the owner answered or changed it:
 *
 * "Your answer to “Where does the list live?” is newer than this version.
 * “It goes on the shared list” was drawn without it, so it holds Shared list
 * until Margo redraws it."
 */
export function holdWords(hold: BuildHold, question: string, titles: ReadonlyMap<string, string>): { readonly lead: string; readonly why: string } {
  const steps = hold.steps.map((step) => step.title);
  const held = hold.wholePlan ? 'every heist' : joinNames(hold.heists.map((key) => titles.get(key) ?? key));
  // A step dashed on a board or a conflict card: Margo draws it once the
  // owner decides (#787).
  const unsure = steps.length === 0 ? '' : ` Margo isn't sure yet how ${quotedTitles(steps)} ${steps.length === 1 ? 'works' : 'work'}, so she draws ${steps.length === 1 ? 'it' : 'them'} again once you do.`;
  if (hold.conflict === true) {
    return hold.reason === 'waiting'
      ? { lead: `“${question}” waits for your answer.`, why: `The plan and the code disagree about one part of it, so it holds ${held} until you decide it on the Plan page.${unsure}` }
      : { lead: `Your answer to “${question}” is newer than this version.`, why: `It holds ${held} until Margo redraws it with your answer.` };
  }
  if (hold.board === true) {
    return { lead: `“${question}” waits for your choice.`, why: `Choose an option on the board to release ${held}.${unsure}` };
  }
  if (hold.reason === 'waiting') {
    const why = steps.length === 0
      ? `No step of How it works says what it decides, so it holds ${held}.`
      : `Margo isn't sure yet how ${quotedTitles(steps)} ${steps.length === 1 ? 'works' : 'work'}, so it holds ${held}.`;
    return { lead: `“${question}” waits for your answer.`, why };
  }
  const why = steps.length === 0
    ? `No step of How it works says what it changes, so it holds ${held} until Margo writes the Blueprint again.`
    : `${quotedTitles(steps)} ${steps.length === 1 ? 'was' : 'were'} drawn without it, so it holds ${held} until Margo redraws ${steps.length === 1 ? 'it' : 'them'}.`;
  return { lead: `Your answer to “${question}” is newer than this version.`, why };
}

/**
 * The cards that hold heists of this document's build plan, in the cards'
 * order. A card holds a heist when it waits for the owner (open or parked),
 * or when its answer is newer than this version (`changedSinceBlueprint`:
 * given or changed after it, by the owner or written down by the planner,
 * or not known to its writer), and either
 *
 * - a step resting on it (dashed on it in `unsure`, or drawn from it in
 *   `decidedBy`) names a requirement the heist covers, or
 * - nothing says what it decides: no step rests on it, or one that does
 *   names no requirement. Then it holds every heist.
 *
 * A decision board holds the heists it releases, and a heist's conflict
 * card the heists of the part it is about, instead. A withdrawn card, an
 * answered board, and an answered one whose answer the version was drawn
 * from, hold nothing. Whatever the card, a step still dashed on it holds
 * the heists that build a requirement it names (#787): a dashed step is
 * never handed over. Empty without a build plan.
 */
/** The heists whose slice holds a part of the plan, by the part id the
 * briefing's provenance names (`requirement-R3`, `step-add-item`,
 * `decision-data-storage`, `assumption-sync-speed`, `heist-quick-add`,
 * `how`): a heist's conflict card about it holds only these (#693 phase
 * 6). A part that is about the whole plan (`how`, or a decision no step
 * names) holds every heist; a dropped requirement holds none. */
export function conflictPartHeists(doc: BlueprintDocument, part: string): readonly string[] {
  const heists = doc.build?.heists ?? [];
  const all = heists.map((heist) => heist.key);
  if (part === 'how') return all;
  const byRequirements = (ids: readonly string[]): readonly string[] => heists.filter((heist) => heist.covers.some((id) => ids.includes(id))).map((heist) => heist.key);
  if (part.startsWith('heist-')) {
    const key = part.slice('heist-'.length);
    return heists.some((heist) => heist.key === key) ? [key] : [];
  }
  if (part.startsWith('requirement-')) return byRequirements([part.slice('requirement-'.length)]);
  const steps = doc.flow?.steps ?? [];
  if (part.startsWith('step-')) {
    const id = part.slice('step-'.length);
    const step = steps.find((candidate) => candidate.id === id);
    if (step === undefined) return [];
    const held = byRequirements(step.requirements);
    return held.length > 0 || step.requirements.length > 0 ? held : all;
  }
  if (part.startsWith('decision-')) {
    const key = part.slice('decision-'.length);
    const resting = steps.filter((step) => step.decidedBy.includes(key) || step.unsure === key);
    const held = byRequirements([...new Set(resting.flatMap((step) => step.requirements))]);
    return resting.length === 0 || resting.some((step) => step.requirements.length === 0) ? all : held;
  }
  if (part.startsWith('assumption-')) {
    const key = part.slice('assumption-'.length);
    const resting = steps.filter((step) => step.decidedBy.includes(key));
    const held = byRequirements([...new Set(resting.flatMap((step) => step.requirements))]);
    return resting.length === 0 || resting.some((step) => step.requirements.length === 0) ? all : held;
  }
  return all;
}

export function buildHolds(doc: BlueprintDocument, cards: readonly BuildCardRef[]): readonly BuildHold[] {
  if (doc.build === null) return [];
  const heists = doc.build.heists;
  const steps = doc.flow?.steps ?? [];
  const holds: BuildHold[] = [];
  for (const card of cards) {
    // A step dashed on the card (`unsure`) holds the heists whose slice
    // holds it (`dashedHeistSteps`: those that build a requirement it
    // names), whatever kind of card it is and however it stands, until
    // Margo draws it: a dashed step is never handed over (#787).
    const dashedOn = steps.filter((step) => step.unsure === card.key);
    const dashedRequirements = new Set(dashedOn.flatMap((step) => step.requirements));
    const dashed = heists.filter((heist) => heist.covers.some((id) => dashedRequirements.has(id))).map((heist) => heist.key);
    const dashedSteps = dashedOn.map(({ id, title }) => ({ id, title }));
    const since = card.status === 'answered' && card.changedSinceBlueprint;
    // A decision board holds only its released heists while it waits; once
    // answered its choice is recorded in the plan's decisions, never a redraw
    // of a flow step, so `changedSinceBlueprint` does not hold heists (#745).
    // A withdrawn card, and an answer the version was drawn from, hold
    // nothing either. A step still dashed on any of them holds its heists
    // as a newer answer does, until Margo draws it.
    if ((card.card?.board !== undefined && card.status === 'answered') || (card.status !== 'open' && !since)) {
      if (dashed.length > 0) holds.push({ key: card.key, reason: 'newer', steps: dashedSteps, wholePlan: false, heists: dashed });
      continue;
    }
    const reason: BuildHoldReason = since ? 'newer' : 'waiting';
    if (card.card?.board !== undefined) {
      const keys = heists.map((heist) => heist.key);
      const released = (card.card.board.releases ?? []).filter((key) => keys.includes(key));
      const held = [...released, ...dashed.filter((key) => !released.includes(key))];
      if (held.length === 0) continue;
      holds.push({ key: card.key, reason, steps: dashedSteps, wholePlan: false, heists: held, board: true });
      continue;
    }
    if (card.card?.kind === 'conflict') {
      const part = card.card.conflict?.part;
      const about = part === undefined ? heists.map((heist) => heist.key) : conflictPartHeists(doc, part);
      const keys = heists.map((heist) => heist.key).filter((key) => about.includes(key) || dashed.includes(key));
      if (keys.length === 0) continue;
      // `wholePlan` says what the card is about: its part is the whole
      // plan's. A dashed step adds only the heists that build it.
      holds.push({ key: card.key, reason, steps: dashedSteps, wholePlan: about.length === heists.length, heists: keys, conflict: true });
      continue;
    }
    const resting = steps.filter((step) => step.unsure === card.key || step.decidedBy.includes(card.key));
    const wholePlan = resting.length === 0 || resting.some((step) => step.requirements.length === 0);
    const requirements = new Set(resting.flatMap((step) => step.requirements));
    const held = wholePlan ? heists : heists.filter((heist) => heist.covers.some((id) => requirements.has(id)));
    if (held.length === 0) continue;
    holds.push({ key: card.key, reason, steps: resting.map(({ id, title }) => ({ id, title })), wholePlan, heists: held.map((heist) => heist.key) });
  }
  return holds;
}

/** A step that waits on the owner's answer: dashed on the card `unsure`
 * names. */
export type DashedStep = Pick<FlowStep, 'id' | 'title'> & { readonly unsure: string };

/**
 * The heists whose slice of the plan would hold a dashed step (`unsure`
 * set), by key, each with those steps in the flow's order; a heist with
 * none is left out. The slice's own rule picks the steps: a step is in a
 * heist's slice when it names a requirement the heist covers.
 *
 * A draft has them while cards wait: the card each step waits on holds the
 * heist (`buildHolds`), so the build view, the limits and the status read
 * such a heist as held and make no slice for it. Only the hand-over refuses
 * one (src/plans/build-slice.ts `sliceOf`): a dashed step never reaches a
 * minion as if it were settled. An agreed version has none.
 */
export function dashedHeistSteps(doc: Pick<BlueprintDocument, 'flow' | 'build'>): ReadonlyMap<string, readonly DashedStep[]> {
  // A step is dashed when `unsure` names a card.
  const dashed = (doc.flow?.steps ?? []).flatMap((step) => (typeof step.unsure !== 'string' ? [] : [{ id: step.id, title: step.title, unsure: step.unsure, requirements: step.requirements }]));
  const out = new Map<string, readonly DashedStep[]>();
  if (dashed.length === 0) return out;
  for (const heist of doc.build?.heists ?? []) {
    const covers = new Set(heist.covers);
    const steps = dashed.filter((step) => step.requirements.some((id) => covers.has(id))).map(({ id, title, unsure }) => ({ id, title, unsure }));
    if (steps.length > 0) out.set(heist.key, steps);
  }
  return out;
}
