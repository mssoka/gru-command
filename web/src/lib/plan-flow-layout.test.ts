import { describe, expect, it } from 'vitest';
import { FLOW_MAX_LANES, FLOW_MAX_STEPS, type BlueprintFlow, type FlowStep } from '../../../src/plans/blueprint-doc.js';
import { exampleDocument, PLAN_EXAMPLES, type PlanExample } from '../../mock/plan-examples.js';
import {
  BEHIND_LANE,
  FlowLayoutError,
  boundsOverlap,
  layoutFlow,
  pathLength,
  pillBounds,
  placedBounds,
  pointAlong,
  stepBoxes,
  stepText,
  wrapText,
  type FlowLayout,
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

/** Every pair of drawn things that overlap: steps (box and caption) and
 * the words on the branches. */
function collisions(layout: FlowLayout): string[] {
  const things: { readonly name: string; readonly boxes: ReturnType<typeof stepBoxes> }[] = layout.graph.order.map((id) => ({
    name: id,
    boxes: stepBoxes(layout.graph.steps.get(id)!).map((box) => placedBounds(box, layout.places.get(id)!)),
  }));
  for (const road of layout.roads) {
    if (road.edge.label === null || road.labelAt === null) continue;
    things.push({ name: `pill ${road.edge.key}`, boxes: [pillBounds(road.edge.label, pointAlong(road.path, road.labelAt))] });
  }
  const found: string[] = [];
  things.forEach((a, index) => {
    for (const b of things.slice(index + 1)) {
      if (a.boxes.some((boxA) => b.boxes.some((boxB) => boundsOverlap(boxA, boxB)))) found.push(`${a.name} × ${b.name}`);
    }
  });
  return found;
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

describe('a layout that reads cleanly', () => {
  for (const example of PLAN_EXAMPLES) {
    it(`${example.name}: nothing overlaps, behind the scenes off or on`, () => {
      expect(collisions(layoutFlow(flowOf(example), false))).toEqual([]);
      expect(collisions(layoutFlow(flowOf(example), true))).toEqual([]);
    });
  }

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

  it('fits every step inside the drawing', () => {
    for (const example of PLAN_EXAMPLES) {
      const layout = layoutFlow(flowOf(example), true);
      for (const id of layout.graph.order) {
        for (const box of stepBoxes(layout.graph.steps.get(id)!).map((bounds) => placedBounds(bounds, layout.places.get(id)!))) {
          expect(box.left >= 0 && box.top >= 0 && box.right <= layout.width && box.bottom <= layout.height, `${example.key} ${id}`).toBe(true);
        }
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
});
