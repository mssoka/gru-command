import { describe, expect, it } from 'vitest';
import type { Heist } from '../src/intake/types.js';
import { BLUEPRINT_SECTION_MAX_CHARS, type BuildPlan } from '../src/plans/blueprint-doc.js';
import type { BuildView } from '../src/plans/build-handoff.js';
import { approvalEffect, blockedTicks, buildFactsOf, firstTicks, takeOutHeistId, tickHeist, tickKind, untickHeist, type BuildFacts } from '../src/plans/build-rules.js';
import { BLUEPRINT_FILE_HEIST } from '../src/plans/build-slice.js';
import { approvedBeforeWords } from '../web/src/lib/plan-waves.js';
import { pantryPalAgreedDocument } from '../web/mock/plan-examples.js';
import { entriesByHeist, handoffFixture, REPO, setState, type HandoffFixture } from './helpers/plans-handoff-fixture.js';

/**
 * The shared build rules (src/plans/build-rules.ts) against the approval
 * route (#693 phase 3, docs/PLAN-ROOM.md "From the plan to the build"), over
 * random build plans and the states the minions leave them in. The page
 * reads GC's build view with the rules, ticks as the owner may, and presses
 * Approve only when the rules let it; the real route, intake and pipeline
 * take it. Each comparison is with what the ledger then holds:
 *
 * - what the page lets be pressed, the route takes; what the rules refuse
 *   or hold back, the route refuses;
 * - it hands over what was ticked and what moves with it, and each new
 *   entry starts now or waits as the rules say;
 * - a heist that started gets a follow-up waiting on its base, never
 *   replacing the started entry, and at most one started entry and one
 *   waiting follow-up live at once;
 * - what moves without a tick reads as the owner approved it;
 * - it cancels what this version dropped before it started, and no more;
 * - what the route says of each entry is the pipeline's state.
 *
 * Fixed seeds, each named in a failure. The plans have holds (a newer
 * answer; one that holds the whole plan) and limits (the copy too long),
 * from a stream of their own, so a seed's plan and presses read as they
 * did when the seed was found.
 */

/** A small, fixed random stream (mulberry32). */
function stream(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface PlanHeist {
  readonly key: string;
  readonly title: string;
  readonly goal: string;
  readonly verify: string;
  readonly covers: readonly string[];
  readonly after: readonly string[];
  readonly because?: string;
}
/** GC's build view, as the route sends it. */
type View = BuildView;

const NAMES = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel'];

function randomPlan(r: () => number): PlanHeist[] {
  const n = 2 + Math.floor(r() * 5);
  const heists: PlanHeist[] = [];
  for (let i = 0; i < n; i += 1) {
    const after = heists.filter(() => r() < 0.45).map((heist) => heist.key);
    heists.push({
      key: `h${i}`, title: `${NAMES[i]} part`, goal: `It builds the ${NAMES[i]} part.`, verify: `The ${NAMES[i]} part works.`,
      covers: i === 0 ? ['R1', 'R2', 'R3', 'R4'] : [`R${1 + Math.floor(r() * 4)}`], after,
      ...(after.length > 0 ? { because: `it uses the ${after.join(' and ')} parts` } : {}),
    });
  }
  return heists;
}

/** Version 2 of a plan: some heists change, one may go (what waited on it
 * no longer does), one may come. */
function nextPlan(r: () => number, v1: readonly PlanHeist[]): PlanHeist[] {
  let v2 = v1.map((heist) => (r() < 0.3 ? { ...heist, goal: `${heist.goal} It also says hello.` } : heist));
  if (v2.length > 2 && r() < 0.4) {
    const gone = v2[1 + Math.floor(r() * (v2.length - 1))]!.key;
    v2 = v2.filter((heist) => heist.key !== gone).map((heist) => {
      if (!heist.after.includes(gone)) return heist;
      const after = heist.after.filter((key) => key !== gone);
      const { because: _because, ...rest } = heist;
      return { ...rest, after, ...(after.length > 0 ? { because: `it uses the ${after.join(' and ')} parts` } : {}) };
    });
  }
  if (r() < 0.4) {
    const after = v2.filter(() => r() < 0.4).map((heist) => heist.key);
    v2 = [...v2, { key: 'h9', title: 'India part', goal: 'It builds the India part.', verify: 'The India part works.', covers: ['R2'], after, ...(after.length > 0 ? { because: 'it needs them' } : {}) }];
  }
  return v2;
}

const WIDE = '中'.repeat(BLUEPRINT_SECTION_MAX_CHARS);
function documentOf(heists: readonly PlanHeist[], wide: boolean): Record<string, unknown> {
  const agreed = pantryPalAgreedDocument();
  return { ...agreed, ...(wide ? { sections: { ...(agreed['sections'] as Record<string, unknown>), what: WIDE, done: WIDE, how: WIDE } } : {}), build: { heists } };
}
const buildOf = (heists: readonly PlanHeist[]): BuildPlan => ({ heists: heists.map((heist) => ({ because: null, ...heist })) }) as unknown as BuildPlan;

async function viewOf(h: HandoffFixture, planId: string): Promise<View> {
  const reply = await h.call('GET', `/api/plans/${planId}/build`);
  expect(reply.status).toBe(200);
  return reply.body['build'] as View;
}

/** The page's facts and the ticks after the owner toggles a few, and on
 * some runs ticks a dropped heist's take-out. A stream of its own keeps the
 * old seeds' plans and presses as they were. */
function pageTicks(r: () => number, build: BuildPlan, view: View, takeout?: () => number): { readonly facts: BuildFacts; readonly ticks: ReadonlySet<string> } {
  const facts = buildFactsOf(build, view as never, true);
  const blocked = blockedTicks(facts);
  let ticks = firstTicks(facts);
  for (let i = 0; i < 3; i += 1) {
    const heist = build.heists[Math.floor(r() * build.heists.length)]!;
    if (tickKind(facts, heist.key) === null || blocked.has(heist.key)) continue;
    ticks = ticks.has(heist.key) ? untickHeist(facts, ticks, heist.key) : tickHeist(facts, ticks, heist.key);
  }
  const takeOuts = view.dropped.filter((heist) => tickKind(facts, takeOutHeistId(heist.key)) !== null);
  if (takeout !== undefined && takeOuts.length > 0 && takeout() < 0.95) {
    const target = takeOuts[Math.floor(takeout() * takeOuts.length)]!;
    const key = takeOutHeistId(target.key);
    ticks = ticks.has(key) ? untickHeist(facts, ticks, key) : tickHeist(facts, ticks, key);
  }
  return { facts, ticks };
}

/** What the minions did since: states a build can be in. */
function minionsWork(r: () => number, h: HandoffFixture, plan: readonly PlanHeist[], merged: Set<string>): void {
  const live = entriesByHeist(h);
  const entries = h.ledger.listPipelineEntries();
  const keyOfEntry = new Map(entries.map((entry) => [entry.id, heistOf(entry)] as const));
  for (const heist of plan) {
    const entry = live.get(heist.key);
    if (entry === undefined || (entry.state !== 'ready' && entry.state !== 'waiting')) continue;
    if (!heist.after.every((key) => merged.has(key))) continue;
    // A follow-up waits for the earlier entry of its own heist to merge.
    const row = h.pipeline.entry(entry.id);
    const waitsForOwnBase = row?.prerequisites.some((prerequisite) => prerequisite.milestone === 'merged' && keyOfEntry.get(prerequisite.id) === heist.key) === true;
    if (waitsForOwnBase && !merged.has(heist.key)) continue;
    const roll = r();
    if (roll < 0.2) continue;
    if (roll < 0.3) { setState(h, entry.id, 'failed'); continue; }
    if (roll < 0.37) { setState(h, entry.id, 'cancelled'); continue; }
    if (roll < 0.45) { setState(h, entry.id, 'admitting'); continue; }
    setState(h, entry.id, 'admitting');
    h.ledger.addJob({ id: entry.id, repo: REPO, title: heist.title, briefing: entry.briefing });
    h.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitted', job_id = id WHERE id = ?").run(entry.id);
    if (roll < 0.75) {
      h.db.handle.prepare("UPDATE jobs SET status = 'merged' WHERE id = ?").run(entry.id);
      merged.add(heist.key);
    }
  }
}

const sorted = (keys: Iterable<string>): readonly string[] => [...new Set(keys)].sort();
const heistOf = (entry: { readonly briefing: string }): string => (JSON.parse(entry.briefing) as { heist: Heist }).heist.id;

/** How a seed's last press went, for the named cases. */
interface Run {
  readonly last: 'approved' | 'refused' | 'nothing' | 'probe';
  /** What the route's view said waits on a dropped heist, by key. */
  readonly droppedMoves: Readonly<Record<string, readonly string[]>>;
  /** The dropped heists that started (their take-out is optional; a waiting change is cancelled). */
  readonly droppedStarted: readonly string[];
  readonly ticked: readonly string[];
  /** Why Approve waits, in the rules' words, when it does. */
  readonly refusal: string | null;
  /** Heists whose started work this approval changes with a follow-up. */
  readonly followUps: readonly string[];
  /** Dropped heists whose work this approval takes out. */
  readonly takeOuts: readonly string[];
}

/** One seed: a plan, one or two approvals, the minions' work, maybe a new
 * version, holds and limits (`extras`), then a press checked against the
 * ledger. */
async function runSeed(seed: number, extras: boolean): Promise<Run> {
  const r = stream(seed);
  const x = stream(seed ^ 0x5bd1e995);
  const t = stream(seed ^ 0x9e3779b9);
  const at = (what: string): string => `seed ${seed}: ${what}`;
  const v1 = randomPlan(r);
  const h = await handoffFixture();
  const colours = extras && x() < 0.1;
  const wide = extras && x() < 0.1;
  const planId = h.agreedPlan(REPO, documentOf(v1, wide), colours ? ['colours'] : []);
  const merged = new Set<string>();

  for (let round = 0; round < (r() < 0.5 ? 2 : 1); round += 1) {
    const view = await viewOf(h, planId);
    const { facts, ticks } = pageTicks(r, buildOf(v1), view, t);
    const copyLimit = view.limits.some((limit) => limit.kind === 'blueprint');
    const copy = !view.blueprintFile.current && r() < 0.7 && !copyLimit;
    const effect = approvalEffect(facts, ticks, copy);
    if (effect.refusal !== null || (effect.ticked.length === 0 && !copy)) continue;
    const first = await h.call('POST', `/api/plans/${planId}/build/approve`, { surface: 'plan-room', revision: view.revision, sha256: view.sha256, selected: effect.ticked, blueprintFile: view.blueprintFile.current || copy });
    expect(first.status, at(`the first approval, ${JSON.stringify(effect.ticked)}, was refused: ${JSON.stringify(first.body)}`)).toBe(200);
    minionsWork(r, h, v1, merged);
  }

  const v2 = r() < 0.75 ? nextPlan(r, v1) : v1;
  if (v2 !== v1) h.ledger.recordPlanBlueprint(planId, { document: documentOf(v2, wide) });
  // An answer given since holds what was drawn from it; one no step names
  // holds the whole plan.
  if (extras && x() < 0.3) h.ledger.answerPlanQuestion(planId, 'data-storage', { answer: { kind: 'text', text: 'A spreadsheet we both open' }, cardRevision: 1 });
  if (colours && x() < 0.7) h.ledger.answerPlanQuestion(planId, 'colours', { answer: { kind: 'text', text: 'Green, not blue' }, cardRevision: 1 });

  const view = await viewOf(h, planId);
  const build = buildOf(v2);
  const { facts, ticks } = pageTicks(r, build, view, t);
  const blocked = blockedTicks(facts);
  const titles = new Map(build.heists.map((heist) => [heist.key, heist.title]));
  const droppedMoves = Object.fromEntries(view.dropped.map((heist) => [heist.key, heist.moves]));
  const droppedStarted = view.dropped.filter((heist) => heist.started).map((heist) => heist.key);
  const where = `plan ${JSON.stringify(v2.map((heist) => [heist.key, heist.after]))}; heists ${JSON.stringify(view.heists.map((heist) => [heist.key, heist.handover, heist.entry?.state ?? null, heist.entry?.job ?? null, heist.moves]))}; dropped ${JSON.stringify(view.dropped)}; holds ${JSON.stringify(view.holds)}; limits ${JSON.stringify(view.limits)}`;

  // Why Approve waits never asks for a tick the page can't give.
  const asksFor = (words: string): readonly string[] => build.heists
    .filter((heist) => (tickKind(facts, heist.key) === null || blocked.has(heist.key)) && words.includes(`tick ${heist.title}`))
    .map((heist) => heist.key);
  const offered = approvalEffect(facts, firstTicks(facts), false);
  expect(asksFor(offered.refusal?.words ?? ''), at(`the first ticks are refused asking for a tick the page can't give: "${offered.refusal?.words ?? ''}". ${where}`)).toEqual([]);

  // Some runs: a heist the page holds back, ticked with all the route asks
  // for: the route refuses it too.
  const probe = build.heists.filter((heist) => blocked.has(heist.key));
  if (probe.length > 0 && r() < 0.35) {
    const target = probe[Math.floor(r() * probe.length)]!.key;
    const selected = new Set([target]);
    let taken: readonly string[] | null = null;
    for (let tries = 0; tries < 8 && taken === null; tries += 1) {
      const reply = await h.call('POST', `/api/plans/${planId}/build/approve`, { surface: 'plan-room', revision: view.revision, sha256: view.sha256, selected: build.heists.map((heist) => heist.key).filter((key) => selected.has(key)), blueprintFile: false });
      if (reply.status === 200) { taken = [...selected]; break; }
      const more = (reply.body['heists'] as string[] | undefined) ?? [];
      if (reply.body['error'] !== 'build_selection' || more.length === 0 || more.every((key) => selected.has(key))) break;
      for (const key of more) selected.add(key);
    }
    expect(taken, at(`the page holds ${target} back ("${blocked.get(target)}") but the route took ${JSON.stringify(taken)}. ${where}`)).toBeNull();
    return { last: 'probe', droppedMoves, droppedStarted, ticked: [], refusal: null, followUps: [], takeOuts: [] };
  }

  const copyCurrent = view.blueprintFile.current;
  const copyLimit = view.limits.some((limit) => limit.kind === 'blueprint');
  const copy = !copyCurrent && !copyLimit && r() < 0.7;
  const effect = approvalEffect(facts, ticks, copy);
  // What the page says the approval cancels: the rules' word for it.
  if (effect.ticked.length === 0 && !copy && effect.cancels.length === 0 && effect.takeOuts.length === 0) return { last: 'nothing', droppedMoves, droppedStarted, ticked: [], refusal: null, followUps: [], takeOuts: [] };
  const also = approvedBeforeWords(facts, effect);
  const followUps = effect.going.filter((key) => {
    const standing = facts.standing.get(key);
    return standing?.handover === 'started' || (standing?.handover === 'changed' && standing.hasBase);
  });
  const beforeEntries = h.ledger.listPipelineEntries();
  const before = new Map(beforeEntries.map((entry) => [entry.id, entry.state]));
  const selected = [...effect.ticked, ...effect.takeOuts.map(takeOutHeistId)];
  const reply = await h.call('POST', `/api/plans/${planId}/build/approve`, { surface: 'plan-room', revision: view.revision, sha256: view.sha256, selected, blueprintFile: copyCurrent || copy });
  const said = `ticks ${JSON.stringify(effect.ticked)}, take-outs ${JSON.stringify(effect.takeOuts)}, copy ${copy}; the route said ${reply.status} ${JSON.stringify(reply.body)}. ${where}`;
  if (effect.refusal !== null) {
    expect(asksFor(effect.refusal.words), at(`the words ask for a tick the page can't give: ${said}`)).toEqual([]);
    // Approve is off with the rules' words under it: the route refuses too.
    expect(reply.status, at(`the rules refuse ("${effect.refusal.words}") but the route took it: ${said}`)).toBe(409);
    if (reply.body['error'] === 'build_selection') expect(reply.body['detail'], at(`the words differ: ${said}`)).toBe(effect.refusal.words);
    return { last: 'refused', droppedMoves, droppedStarted, ticked: effect.ticked, refusal: effect.refusal.words, followUps: [], takeOuts: effect.takeOuts };
  }
  expect(reply.status, at(`the page lets it be pressed, the route refuses: ${said}`)).toBe(200);

  const after = h.ledger.listPipelineEntries();
  const fresh = after.filter((entry) => !before.has(entry.id));
  const freshHeists = fresh.filter((entry) => heistOf(entry) !== BLUEPRINT_FILE_HEIST);
  // It hands over what was ticked, what moves with it, its take-outs, and the copy.
  const takeOutIds = effect.takeOuts.map(takeOutHeistId);
  expect(sorted(freshHeists.map(heistOf)), at(`what is handed over: ${said}`)).toEqual(sorted([...effect.going, ...takeOutIds]));
  expect(fresh.some((entry) => heistOf(entry) === BLUEPRINT_FILE_HEIST), at(`the copy: ${said}`)).toBe(effect.copy);
  // Each starts now or waits as the rules say (a take-out when its base is merged).
  const starts = new Map<string, 'now' | 'waits'>(effect.going.map((key) => [key, effect.waits.get(key)!.length === 0 ? 'now' : 'waits']));
  for (const key of effect.takeOuts) {
    const dropped = view.dropped.find((heist) => heist.key === key)!;
    const base = h.pipeline.entry(dropped.entryId);
    const job = base?.jobId === null || base?.jobId === undefined ? undefined : h.ledger.getJob(base.jobId);
    starts.set(takeOutHeistId(key), job?.status === 'merged' ? 'now' : 'waits');
  }
  expect(new Map(freshHeists.map((entry) => [heistOf(entry), entry.state === 'ready' ? 'now' : 'waits'])), at(`what starts now: rules ${JSON.stringify([...effect.waits])}; ${said}`))
    .toEqual(starts);
  // At most one running entry and one waiting follow-up per heist; a
  // started heist's change waits for its base instead of replacing it.
  const live = after.filter((entry) => entry.state !== 'cancelled' && entry.state !== 'failed');
  const liveByHeist = new Map<string, typeof live>();
  for (const entry of live) liveByHeist.set(heistOf(entry), [...(liveByHeist.get(heistOf(entry)) ?? []), entry]);
  for (const [key, list] of liveByHeist) {
    expect(list.length, at(`heist ${key} has ${String(list.length)} live entries: ${said}`)).toBeLessThanOrEqual(2);
    if (list.length < 2) continue;
    const pair = after.filter((entry) => heistOf(entry) === key && entry.state !== 'cancelled' && entry.state !== 'failed');
    const follow = pair.find((entry) => pair.some((other) => other.id !== entry.id && entry.prerequisites.some((prerequisite) => prerequisite.id === other.id)));
    const base = pair.find((entry) => entry.id !== follow?.id)!;
    expect([base.state, follow?.state], at(`heist ${key}'s two live entries: ${said}`)).toEqual([
      expect.stringMatching(/^(?:admitting|admitted)$/u), expect.stringMatching(/^(?:waiting|ready)$/u),
    ]);
    expect(follow?.prerequisites, at(`heist ${key}'s follow-up waits on its base: ${said}`)).toContainEqual(expect.objectContaining({ id: base.id, milestone: 'merged' }));
  }
  for (const key of followUps) {
    const baseId = view.heists.find((heist) => heist.key === key)?.base?.id;
    const freshEntry = freshHeists.find((entry) => heistOf(entry) === key);
    expect(freshEntry, at(`a follow-up for ${key}: ${said}`)).toBeDefined();
    if (baseId !== undefined) expect(freshEntry!.prerequisites, at(`the follow-up of ${key} names its base: ${said}`)).toContainEqual(expect.objectContaining({ id: baseId, milestone: 'merged' }));
  }
  // What moves without a tick reads as the owner approved it.
  expect(effect.moved.filter((key) => facts.standing.get(key)?.handover !== 'handed-over'), at(`moves what was not approved as it reads: ${said}`)).toEqual([]);
  for (const key of effect.moved) expect(also.join(' ').split(titles.get(key)!).length - 1, at(`"over again too" names ${titles.get(key)!} once: ${JSON.stringify(also)}`)).toBe(1);
  // It cancels what this version dropped before it started, and no more.
  const going = new Set(effect.going);
  const cancelledNow = after.filter((entry) => entry.state === 'cancelled' && before.get(entry.id) !== undefined && before.get(entry.id) !== 'cancelled')
    .map(heistOf).filter((key) => !going.has(key) && key !== BLUEPRINT_FILE_HEIST);
  // A dropped heist's waiting change is cancelled too (its key is the dropped heist's).
  const droppedStartedKeys = new Set(view.dropped.filter((heist) => heist.started).map((heist) => heist.key));
  const waitingChanges = beforeEntries
    .filter((entry) => entry.state === 'waiting' && droppedStartedKeys.has(heistOf(entry)))
    .map(heistOf);
  const expectedCancels = [...effect.cancels, ...waitingChanges];
  expect(sorted(cancelledNow), at(`what is cancelled: ${said}`)).toEqual(sorted(expectedCancels));
  // What the route says of each entry is the pipeline's state.
  const stateNow = new Map(after.map((entry) => [entry.id, entry.state]));
  for (const item of reply.body['handedOver'] as { key: string; entryId: string; state: string | null }[]) {
    expect(item.state, at(`the route says ${item.key} is ${String(item.state)}: ${said}`)).toBe(stateNow.get(item.entryId));
  }
  return { last: 'approved', droppedMoves, droppedStarted, ticked: effect.ticked, refusal: null, followUps, takeOuts: effect.takeOuts };
}

/** Five fixed seeds from `first` on, each a plan of its own. */
const seeds = (first: number) => async (): Promise<void> => {
  for (let seed = first; seed < first + 5; seed += 1) await runSeed(seed, true);
};

describe('the shared build rules against the approval route (#693)', () => {
  it('lets the owner press only what the route takes, and the route does what the page said: seeds 1 to 5', seeds(1));
  it('lets the owner press only what the route takes, and the route does what the page said: seeds 6 to 10', seeds(6));
  it('lets the owner press only what the route takes, and the route does what the page said: seeds 11 to 15', seeds(11));
  it('lets the owner press only what the route takes, and the route does what the page said: seeds 16 to 20', seeds(16));
  it('lets the owner press only what the route takes, and the route does what the page said: seeds 21 to 25', seeds(21));

  // Step 6's seed: the started heist that was once the dead end gets a
  // follow-up instead, and the approval moves what waits on it.
  it('seed 104: a started heist gets a follow-up instead of the dead end, and the route takes it', async () => {
    const run = await runSeed(104, false);
    expect(run).toEqual({
      last: 'approved', droppedMoves: { h1: ['h2', 'h3'] }, droppedStarted: [], ticked: ['h0', 'h2', 'h5'], refusal: null,
      followUps: ['h0'], takeOuts: [],
    });
  });

  it('seed 1149: a changed heist the owner leaves unticked waits on one this version dropped: Approve asks for its tick, and the route refuses alike', async () => {
    const run = await runSeed(1149, false);
    expect(run).toEqual({
      last: 'refused', droppedMoves: { h2: ['h3'] }, droppedStarted: [], ticked: ['h0'], followUps: [], takeOuts: [],
      refusal: 'Delta part waits on Charlie part, which this approval cancels: tick Delta part too, so it waits on what the plan says now.',
    });
  });

  it('seed 59: a heist this version dropped after its minion started is not cancelled, and its take-out is ticked as its own change', async () => {
    const run = await runSeed(59, true);
    expect(run).toEqual({ last: 'approved', droppedMoves: { h1: [] }, droppedStarted: ['h1'], ticked: ['h0', 'h2'], refusal: null, followUps: [], takeOuts: ['h1'] });
  });
});
