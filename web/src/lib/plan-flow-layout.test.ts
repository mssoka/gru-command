import { describe, expect, it } from 'vitest';
import { FLOW_MAX_LANES, FLOW_MAX_STEPS, parseBlueprintDocument, type BlueprintFlow, type FlowStep } from '../../../src/plans/blueprint-doc.js';
import { exampleDocument, PLAN_EXAMPLES, type PlanExample } from '../../mock/plan-examples.js';
import { documentWith, measure } from '../ui/plan-flow-oracle.test-support.js';
import {
  BEHIND_LANE,
  DIAMOND,
  FlowLayoutError,
  STEP_SIZE,
  START_RADIUS,
  layoutFlow,
  pathLength,
  pathPoints,
  pointAlong,
  stepText,
  wrapText,
  type FlowLayout,
  type FlowRoad,
} from './plan-flow-layout.js';

/**
 * The flow diagram's layout (#693 phase 2, look A): the demo's three plans,
 * laid out the way .lavish/plan-flow.html lays them out. The usual way runs
 * left to right, side trips sit beside it, a loop goes back, and behind the
 * scenes is a lane of its own after the app's, drawn only when asked for.
 */

const [pantry, bakery, physio] = PLAN_EXAMPLES as readonly [PlanExample, PlanExample, PlanExample];
const flowOf = (example: PlanExample): BlueprintFlow => exampleDocument(example).flow!;

function ranks(layout: FlowLayout): Record<string, number> {
  return Object.fromEntries(layout.graph.order.map((id) => [id, layout.graph.rank.get(id)!]));
}

/** A flow as Margo writes it, through GC's own parser: only flows GC accepts. */
function parsed(flow: unknown): BlueprintFlow {
  return parseBlueprintDocument(documentWith(flow), { previous: null, cards: [] }).flow!;
}

const road = (layout: FlowLayout, key: string): FlowRoad => {
  const found = layout.roads.find((candidate) => candidate.edge.key === key);
  if (found === undefined) throw new Error(`no road ${key}`);
  return found;
};

/** The highest and lowest a road goes. */
function reach(one: FlowRoad): { readonly top: number; readonly bottom: number } {
  const ys = pathPoints(one.path).map((point) => point[1]);
  return { top: Math.min(...ys), bottom: Math.max(...ys) };
}

/** The lanes' outer edges: what is drawn above or below every lane. */
function lanesSpan(layout: FlowLayout): { readonly top: number; readonly bottom: number } {
  const shown = layout.lanes.filter((lane) => lane.height > 0);
  return { top: Math.min(...shown.map((lane) => lane.top)), bottom: Math.max(...shown.map((lane) => lane.top + lane.height)) };
}

/** Whether two plain steps' cards overlap, from the card's size alone. */
function cardsOverlap(layout: FlowLayout, a: string, b: string): boolean {
  const [p, q] = [layout.places.get(a)!, layout.places.get(b)!];
  return Math.abs(p.x - q.x) < STEP_SIZE.width && Math.abs(p.y - q.y) < STEP_SIZE.height;
}

describe('the usual way, side trips and ranks', () => {
  it('Pantry Pal: the usual way left to right, "No signal" a side trip at its own rank', () => {
    const layout = layoutFlow(flowOf(pantry), false);
    expect(layout.graph.main).toEqual(['start', 'add', 'save', 'buzz', 'see', 'tick', 'signal', 'update', 'home', 'end']);
    expect(ranks(layout)).toEqual({ start: 0, add: 1, save: 2, buzz: 3, see: 4, tick: 5, signal: 6, hold: 7, update: 8, home: 9, end: 10 });
    expect(layout.graph.edges.map((edge) => `${edge.key}${edge.side ? ' (side)' : ''}`)).toEqual([
      'start>add', 'add>save', 'save>buzz', 'buzz>see', 'see>tick', 'tick>signal',
      'signal>update', 'signal>hold (side)', 'hold>update (side)', 'update>home', 'home>end',
    ]);
    // Reading order: the usual way, a side trip where it leaves it.
    expect(layout.graph.order).toEqual(['start', 'add', 'save', 'buzz', 'see', 'tick', 'signal', 'hold', 'update', 'home', 'end']);
    // Each rank to the right of the one before.
    const xs = layout.graph.order.map((id) => layout.places.get(id)!.x);
    expect(xs.filter((x, index) => index > 0 && x <= xs[index - 1]!)).toEqual([]);
  });

  it('Saturday bread: four lanes, a late order as a side trip back to the totals', () => {
    const layout = layoutFlow(flowOf(bakery), false);
    expect(layout.lanes.filter((lane) => lane.height > 0).map((lane) => `${lane.id}:${lane.kind}`)).toEqual(['cafes:person', 'app:app', 'baker:person', 'driver:person']);
    expect(ranks(layout)).toEqual({ start: 0, order: 1, list: 2, cutoff: 3, late: 4, totals: 5, bake: 6, route: 7, deliver: 8, end: 9 });
    expect(layout.graph.main).toEqual(['start', 'order', 'list', 'cutoff', 'totals', 'bake', 'route', 'deliver', 'end']);
  });

  it('Physio reminders: "Move it" loops back to the reminder, drawn as a road going back', () => {
    const layout = layoutFlow(flowOf(physio), false);
    expect([...layout.graph.back]).toEqual(['move>remind']);
    expect(ranks(layout)).toEqual({ start: 0, remind: 1, reply: 2, confirmed: 3, move: 3, came: 4, seen: 5, follow: 5, charge: 6, rebook: 7 });
    const loop = layout.roads.find((road) => road.edge.key === 'move>remind')!;
    expect(loop.edge.back).toBe(true);
    // It leaves "move" and comes back to "remind", to its left.
    const from = layout.places.get('move')!;
    const to = layout.places.get('remind')!;
    expect(to.x).toBeLessThan(from.x);
    const start = pointAlong(loop.path, 0);
    const end = pointAlong(loop.path, 1);
    expect(Math.abs(start.x - from.x)).toBeLessThan(80);
    expect(Math.abs(end.x - to.x)).toBeLessThan(80);
    expect(pathLength(loop.path)).toBeGreaterThan(from.x - to.x);
  });

  it('a loop runs in its own corridor, on the side nearer the lanes it joins, outside every lane', () => {
    const flow = flowOf(physio);
    const layout = layoutFlow(flow, false);
    const loop = road(layout, 'move>remind');
    const lanes = flow.lanes.map((lane) => lane.id);
    const laneIndex = (id: string): number => lanes.indexOf(layout.graph.steps.get(id)!.lane!);
    const nearTop = (laneIndex('move') + laneIndex('remind')) / 2 < (lanes.length - 1) / 2;
    expect(loop.route).toMatchObject({ kind: 'track', track: { kind: 'corridor', side: nearTop ? 'top' : 'bottom', level: 0 } });
    const span = lanesSpan(layout);
    const at = reach(loop);
    if (nearTop) expect(at.top).toBeLessThan(span.top);
    else expect(at.bottom).toBeGreaterThan(span.bottom);
    // The other side was free too: the loop took the nearer one.
    const flipped = parsed({
      lanes: [{ id: 'you', name: 'You' }, { id: 'app', name: 'The app', app: true }, { id: 'coach', name: 'Your coach' }],
      steps: [
        { id: 'start', lane: 'coach', kind: 'start', title: 'A session ends', next: 'a' },
        { id: 'a', lane: 'coach', kind: 'step', title: 'Your coach writes it up', icon: 'sheet', next: 'd' },
        { id: 'd', lane: 'coach', kind: 'decision', title: 'Done?', icon: 'check', branches: [{ label: 'Yes', to: 'end', side: false }, { label: 'Again', to: 'a', side: true }] },
        { id: 'end', lane: 'coach', kind: 'end', title: 'Filed' },
      ],
    });
    expect(road(layoutFlow(flipped, false), 'd>a').route).toMatchObject({ kind: 'track', track: { kind: 'corridor', side: 'bottom', level: 0 } });
  });

  it('two loops over the same stretch each get a corridor of their own, the shorter nearer the lanes', () => {
    const flow = parsed({
      lanes: [{ id: 'you', name: 'You' }, { id: 'app', name: 'The app', app: true }],
      steps: [
        { id: 'start', lane: 'you', kind: 'start', title: 'Dough is mixed', next: 'a' },
        { id: 'a', lane: 'you', kind: 'step', title: 'You knead it', icon: 'oven', next: 'b' },
        { id: 'b', lane: 'you', kind: 'step', title: 'It rises', icon: 'clock', next: 'd1' },
        { id: 'd1', lane: 'you', kind: 'decision', title: 'Risen?', icon: 'eye', branches: [{ label: 'Yes', to: 'c', side: false }, { label: 'Knead again', to: 'a', side: true }] },
        { id: 'c', lane: 'you', kind: 'step', title: 'You shape it', icon: 'oven', next: 'd2' },
        { id: 'd2', lane: 'you', kind: 'decision', title: 'Proved?', icon: 'clock', branches: [{ label: 'Yes', to: 'end', side: false }, { label: 'Wait', to: 'b', side: true }] },
        { id: 'end', lane: 'you', kind: 'end', title: 'Ready to bake' },
      ],
    });
    const layout = layoutFlow(flow, false);
    const [inner, outer] = [road(layout, 'd1>a'), road(layout, 'd2>b')];
    expect(inner.route).toMatchObject({ kind: 'track', track: { kind: 'corridor', side: 'top', level: 0 } });
    expect(outer.route).toMatchObject({ kind: 'track', track: { kind: 'corridor', side: 'top', level: 1 } });
    // A road's width apart, at least.
    expect(reach(inner).top - reach(outer).top).toBeGreaterThanOrEqual(26);
  });

  it('the usual way is the way that is not a side trip, even when Margo lists it second', () => {
    const flow = parsed({
      lanes: [{ id: 'you', name: 'You' }, { id: 'app', name: 'The app', app: true }],
      steps: [
        { id: 'start', lane: 'you', kind: 'start', title: 'You open the app', next: 'd' },
        { id: 'd', lane: 'app', kind: 'decision', title: 'Signed in?', icon: 'phone', branches: [{ label: 'No', to: 'sign', side: true }, { label: 'Yes', to: 'list', side: false }] },
        { id: 'sign', lane: 'you', kind: 'step', title: 'You sign in', icon: 'phone', next: 'list' },
        { id: 'list', lane: 'app', kind: 'step', title: 'The list shows', icon: 'list', next: 'end' },
        { id: 'end', lane: 'you', kind: 'end', title: 'Ready' },
      ],
    });
    const layout = layoutFlow(flow, false);
    expect(layout.graph.main).toEqual(['start', 'd', 'list', 'end']);
    expect(layout.graph.edges.find((edge) => edge.key === 'd>sign')!.side).toBe(true);
    expect(layout.graph.order).toEqual(['start', 'd', 'sign', 'list', 'end']);
  });

  it('a round reached two ways goes back where a side way returns ("Again"), whichever order Margo lists the ways in', () => {
    // Pack, then label, then check; "Again" goes back to packing. "Skip" leaves out the packing.
    const round = (ways: readonly { readonly label: string; readonly to: string; readonly side: boolean }[]): BlueprintFlow => parsed({
      lanes: [{ id: 'you', name: 'You' }, { id: 'app', name: 'The app', app: true }],
      steps: [
        { id: 'start', lane: 'you', kind: 'start', title: 'An order comes in', next: 'd' },
        { id: 'd', lane: 'you', kind: 'decision', title: 'Pack it?', icon: 'basket', branches: ways },
        { id: 'pack', lane: 'you', kind: 'step', title: 'You pack it', icon: 'basket', next: 'label' },
        { id: 'label', lane: 'app', kind: 'step', title: 'The app prints a label', icon: 'list', next: 'check' },
        { id: 'check', lane: 'you', kind: 'decision', title: 'All in?', icon: 'check', branches: [{ label: 'Again', to: 'pack', side: true }, { label: 'Done', to: 'end', side: false }] },
        { id: 'end', lane: 'you', kind: 'end', title: 'Sent' },
      ],
    });
    const pack = { label: 'Pack', to: 'pack', side: false };
    const skip = { label: 'Skip', to: 'label', side: true };
    for (const ways of [[pack, skip], [skip, pack]]) {
      const layout = layoutFlow(round(ways), false);
      expect([...layout.graph.back], ways[0]!.label).toEqual(['check>pack']);
      expect(layout.graph.order, ways[0]!.label).toEqual(['start', 'd', 'pack', 'label', 'check', 'end']);
    }
  });

  it('two ways into the same lane never put their steps on top of each other', () => {
    const flow = parsed({
      lanes: [{ id: 'you', name: 'You' }, { id: 'app', name: 'The app', app: true }],
      steps: [
        { id: 'start', lane: 'you', kind: 'start', title: 'You add something', next: 'd' },
        { id: 'd', lane: 'you', kind: 'decision', title: 'Scan or type?', icon: 'barcode', branches: [{ label: 'Scan', to: 'scan', side: false }, { label: 'Type', to: 'find', side: true }] },
        { id: 'scan', lane: 'app', kind: 'step', title: 'It reads the barcode', icon: 'barcode', next: 'list' },
        { id: 'find', lane: 'app', kind: 'step', title: 'It finds the name', icon: 'list', next: 'list' },
        { id: 'list', lane: 'app', kind: 'step', title: 'It goes on the list', icon: 'list', next: 'end' },
        { id: 'end', lane: 'you', kind: 'end', title: 'On the list' },
      ],
    });
    const layout = layoutFlow(flow, false);
    expect(cardsOverlap(layout, 'scan', 'find')).toBe(false);
    expect(cardsOverlap(layout, 'find', 'list')).toBe(false);
  });
});

describe('room for words', () => {
  it('a long start caption keeps clear of the step after it', () => {
    const title = 'Your partner opens the shared pantry list';
    const flow = parsed({
      lanes: [{ id: 'you', name: 'You' }],
      steps: [
        { id: 'start', lane: 'you', kind: 'start', title, next: 'a' },
        { id: 'a', lane: 'you', kind: 'step', title: 'You tick it off', icon: 'check', next: 'end' },
        { id: 'end', lane: 'you', kind: 'end', title: 'Done' },
      ],
    });
    const layout = layoutFlow(flow, false);
    const [start, next] = [layout.places.get('start')!, layout.places.get('a')!];
    const caption = stepText(layout.graph.steps.get('start')!, null, false).lines[0]!;
    // The caption, measured apart from the layout, ends before the card starts.
    expect(start.x + measure(caption, 12) / 2).toBeLessThan(next.x - STEP_SIZE.width / 2);
    expect(start.x - measure(caption, 12) / 2).toBeGreaterThanOrEqual(0);
    expect(start.x - START_RADIUS).toBeGreaterThan(0);
  });

  it('a branch\'s words get the room they are as wide as, between a decision and the step after it', () => {
    const label = 'Not yet: ask me again tomorrow';
    const flow = parsed({
      lanes: [{ id: 'you', name: 'You' }],
      steps: [
        { id: 'start', lane: 'you', kind: 'start', title: 'Morning', next: 'd' },
        { id: 'd', lane: 'you', kind: 'decision', title: 'Ready?', icon: 'clock', branches: [{ label, to: 'go', side: false }, { label: 'Yes', to: 'end', side: true }] },
        { id: 'go', lane: 'you', kind: 'step', title: 'You wait', icon: 'clock', next: 'end' },
        { id: 'end', lane: 'you', kind: 'end', title: 'Done' },
      ],
    });
    const layout = layoutFlow(flow, false);
    const [d, go] = [layout.places.get('d')!, layout.places.get('go')!];
    expect((go.x - STEP_SIZE.width / 2) - (d.x + DIAMOND)).toBeGreaterThan(measure(label, 11));
  });
});

describe('behind the scenes', () => {
  it('is left out by default: no lane height, no steps, no roads of its own', () => {
    const layout = layoutFlow(flowOf(pantry), false);
    expect(layout.behind).toBe(false);
    expect(layout.lanes.find((lane) => lane.id === BEHIND_LANE)!.height).toBe(0);
    expect(['server', 'sync', 'retry'].filter((id) => layout.places.has(id))).toEqual([]);
    expect(layout.roads.filter((road) => road.edge.behind)).toEqual([]);
  });

  it('shown, it is a lane after the app\'s, its steps join the walk, and the roads around them reroute', () => {
    const off = layoutFlow(flowOf(pantry), false);
    const on = layoutFlow(flowOf(pantry), true);
    expect(on.behind).toBe(true);
    expect(on.lanes.map((lane) => lane.id)).toEqual(['you', 'app', BEHIND_LANE, 'partner']);
    const band = on.lanes.find((lane) => lane.id === BEHIND_LANE)!;
    expect(band.height).toBeGreaterThan(0);
    for (const id of ['server', 'sync', 'retry']) {
      const y = on.places.get(id)!.y;
      expect(y > band.top && y < band.top + band.height, id).toBe(true);
    }
    expect(on.graph.main).toEqual(['start', 'add', 'save', 'server', 'buzz', 'see', 'tick', 'signal', 'sync', 'update', 'home', 'end']);
    expect(on.width).toBeGreaterThan(off.width);
    expect(on.height).toBeGreaterThan(off.height);
    // A road that skipped a hidden step goes through it when it shows.
    expect(off.roads.some((road) => road.edge.key === 'save>buzz')).toBe(true);
    expect(on.roads.some((road) => road.edge.key === 'save>buzz')).toBe(false);
    expect(on.roads.filter((road) => road.edge.behind).map((road) => road.edge.key)).toEqual(['save>server', 'server>buzz', 'signal>sync', 'sync>update', 'hold>retry', 'retry>update']);
  });
});

// That nothing overlaps or runs off the drawing is checked on what is
// drawn, apart from this module: ../ui/plan-flow-drawn.test.ts.
describe('a layout that reads cleanly', () => {
  it('is the same layout every time for the same flow', () => {
    for (const example of PLAN_EXAMPLES) {
      for (const behind of [false, true]) {
        const a = layoutFlow(flowOf(example), behind);
        const b = layoutFlow(flowOf(example), behind);
        expect(JSON.stringify([...b.places]), example.key).toBe(JSON.stringify([...a.places]));
        expect(b.roads.map((road) => [road.edge.key, road.labelAt, road.path]), example.key).toEqual(a.roads.map((road) => [road.edge.key, road.labelAt, road.path]));
        expect([b.width, b.height]).toEqual([a.width, a.height]);
      }
    }
  });
});

describe('titles in the drawing', () => {
  const step = (over: Partial<FlowStep>): FlowStep => ({
    id: 's', lane: 'you', kind: 'step', title: 'A step', sub: null, what: null, icon: null, next: null,
    branches: [], behind: false, unsure: null, decidedBy: [], requirements: [], ...over,
  });

  it('wraps a title onto two balanced lines and keeps it whole when it fits', () => {
    expect(stepText(step({ title: 'Your partner sees it' }), 'within a minute', false)).toEqual({ lines: ['Your partner', 'sees it'], sub: 'within a minute', cut: false });
  });

  it('cuts a long title with "…" (the panel shows it whole), and drops the sub of a dashed step', () => {
    const long = 'The list is checked against every receipt in the household folder before anything is bought';
    const text = stepText(step({ title: long }), 'a long sub that also does not fit on the one line it has', true);
    expect(text.lines).toHaveLength(2);
    expect(text.lines[1]!.endsWith('…')).toBe(true);
    expect(text.cut).toBe(true);
    expect(text.sub).toBeNull();
    expect(wrapText('Short', 100, 13.5, 1)).toEqual({ lines: ['Short'], cut: false });
  });
});

describe('flows it refuses to draw', () => {
  const base = flowOf(pantry);

  it('more steps or lanes than a flow holds, or a road to a step it does not have', () => {
    const many = Array.from({ length: FLOW_MAX_STEPS + 1 }, (_, index): FlowStep => ({
      ...base.steps[1]!, id: `s${index}`, next: index === FLOW_MAX_STEPS ? null : `s${index + 1}`, kind: index === 0 ? 'start' : index === FLOW_MAX_STEPS ? 'end' : 'step', unsure: null, decidedBy: [],
    }));
    expect(() => layoutFlow({ ...base, steps: many }, false)).toThrow(new FlowLayoutError(`a flow is drawn with 2 to ${FLOW_MAX_STEPS} steps; this one has ${FLOW_MAX_STEPS + 1}`));
    const lanes = Array.from({ length: FLOW_MAX_LANES + 1 }, (_, index) => ({ id: `l${index}`, name: `L${index}`, app: false }));
    expect(() => layoutFlow({ ...base, lanes }, false)).toThrow(FlowLayoutError);
    const astray = base.steps.map((one) => (one.id === 'add' ? { ...one, next: 'nowhere' } : one));
    expect(() => layoutFlow({ ...base, steps: astray }, false)).toThrow('step "add" leads to "nowhere", which the flow does not have');
  });

  it('draws the most a flow holds: exactly 6 lanes and exactly 40 steps, as GC accepts them', () => {
    const lanes = Array.from({ length: FLOW_MAX_LANES }, (_, index) => ({ id: `l${index}`, name: `Lane ${index}`, ...(index === 2 ? { app: true } : {}) }));
    const steps = Array.from({ length: FLOW_MAX_STEPS }, (_, index) => ({
      id: `s${index}`,
      lane: `l${index % FLOW_MAX_LANES}`,
      kind: index === 0 ? 'start' : index === FLOW_MAX_STEPS - 1 ? 'end' : 'step',
      title: `Step ${index}`,
      ...(index === 0 || index === FLOW_MAX_STEPS - 1 ? {} : { icon: 'list' }),
      ...(index === FLOW_MAX_STEPS - 1 ? {} : { next: `s${index + 1}` }),
    }));
    const flow = parsed({ lanes, steps });
    expect([flow.lanes.length, flow.steps.length]).toEqual([FLOW_MAX_LANES, FLOW_MAX_STEPS]);
    const layout = layoutFlow(flow, false);
    expect(layout.graph.order).toHaveLength(FLOW_MAX_STEPS);
    expect(layout.lanes.filter((lane) => lane.height > 0)).toHaveLength(FLOW_MAX_LANES);
  });
});
