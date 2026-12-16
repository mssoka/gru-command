/**
 * The flow diagram's layout ("How it works", #693 phase 2; docs/PLAN-ROOM.md
 * "How it works"). Pure and deterministic: the same flow and the same
 * "behind the scenes" switch give the same layout, with no DOM, no
 * measuring and no layout library.
 *
 * It is a port of the approved demo's journey path (look A, the 2026-12-16
 * ruling): the graph (`buildGraph` there) and look A's layout and roads.
 *
 * - **The graph.** The steps shown (behind-the-scenes steps only when asked
 *   for; a way on is followed through hidden steps to the first one shown),
 *   the loops (back edges, found depth first from the start), the usual way
 *   (from the start, never taking a side branch), and the reading order: the
 *   road's order, where a side trip that comes back goes first unless it
 *   shares a lane with the usual way's next step.
 * - **The layout.** A lane per person, the app's lane, and "behind the
 *   scenes" right after the app's lane. Each step sits after the one before
 *   it along the road, never on top of a step in its own lane; a loop runs
 *   round a corridor above or below the lanes, on the side nearer its lanes.
 * - **The roads.** Straight within a lane, a soft curve between lanes; a
 *   decision's other way turns off at the diamond's corner, or runs on in
 *   its lane and drops late into the target's lane.
 *
 * Titles are cut to fit their shapes here too (`stepText`), from an
 * estimate of the board font's widths: the full title is in the step's
 * panel.
 */

import { FLOW_MAX_LANES, FLOW_MAX_STEPS, type BlueprintFlow, type FlowStep, type FlowStepKind } from '../../../src/plans/blueprint-doc.js';

/** A layout asked of something GC would never send: a page bug. */
export class FlowLayoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FlowLayoutError';
  }
}

/** The lane behind-the-scenes steps sit in: not a slug, so never a lane id. */
export const BEHIND_LANE = '~behind';

// Look A's measures, in the diagram's own units (one unit is one CSS pixel
// at full size).
const LANE_TOP = 10;
const LANE_HEIGHT = 122;
const BEHIND_HEIGHT = 92;
const LANE_GAP = 6;
const LOOP_ROOM = 44;
const LEFT = 34;
const CROSS = 108;
const GAP = 30;
const LABEL_ROOM = 64;
const RIGHT = 26;
/** A decision's diamond: centre to corner. */
export const DIAMOND = 52;
/** A step's card. */
export const STEP_SIZE = { width: 146, height: 64 } as const;
export const BEHIND_STEP_SIZE = { width: 134, height: 54 } as const;
export const START_RADIUS = 18;
export const END_RADIUS = 25;
/** The "Margo isn't sure yet" tag above a dashed step. */
export const DASHED_TAG_ROOM = 12;
/** A branch's words, drawn as a pill on its road. */
export const PILL_HEIGHT = 22;
const PILL_PAD = 20;
/** Where along its road a branch's words go first, and then. */
const PILL_SPOTS = [0.5, 0.42, 0.58, 0.34, 0.66, 0.27, 0.73, 0.2, 0.8] as const;
/** The room a branch's words keep from every step. */
const PILL_CLEARANCE = 4;

export type FlowPoint = readonly [number, number];

/** One way on from a step, as shown: through hidden steps to the first one shown. */
export interface FlowOut {
  readonly to: string;
  readonly label: string | null;
  readonly side: boolean;
}

export interface FlowEdge {
  /** `from>to`. */
  readonly key: string;
  readonly from: string;
  readonly to: string;
  /** A decision's branch label. */
  readonly label: string | null;
  /** Off the usual way. */
  readonly side: boolean;
  /** Back to an earlier step: a loop. */
  readonly back: boolean;
  /** Either end is behind the scenes: drawn dashed. */
  readonly behind: boolean;
}

export interface FlowGraph {
  readonly start: string;
  /** Every step of the flow, by id. */
  readonly steps: ReadonlyMap<string, FlowStep>;
  /** The steps shown, in reading order (the road's order). */
  readonly order: readonly string[];
  /** The usual way, from the start. */
  readonly main: readonly string[];
  /** Each shown step's ways on, in the document's order. */
  readonly out: ReadonlyMap<string, readonly FlowOut[]>;
  /** The roads, by the reading order of where they start. */
  readonly edges: readonly FlowEdge[];
  /** Keys of the edges that go back (loops). */
  readonly back: ReadonlySet<string>;
  /** Each shown step's steps before it, loops included. */
  readonly preds: ReadonlyMap<string, readonly string[]>;
  /** Steps along the longest way from the start, loops left out. */
  readonly rank: ReadonlyMap<string, number>;
}

export interface FlowLaneBand {
  /** A lane's id, or `BEHIND_LANE`. */
  readonly id: string;
  readonly name: string;
  readonly kind: 'person' | 'app' | 'behind';
  readonly top: number;
  /** 0 for behind the scenes while it is not shown. */
  readonly height: number;
}

/** A box around a point, as offsets from it. */
export interface FlowBounds {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

export interface FlowPlace {
  readonly x: number;
  readonly y: number;
}

export type FlowSegment =
  | { readonly kind: 'L'; readonly to: FlowPoint }
  | { readonly kind: 'Q'; readonly c: FlowPoint; readonly to: FlowPoint }
  | { readonly kind: 'C'; readonly c1: FlowPoint; readonly c2: FlowPoint; readonly to: FlowPoint };

export interface FlowPath {
  readonly from: FlowPoint;
  readonly segments: readonly FlowSegment[];
}

export interface FlowRoad {
  readonly edge: FlowEdge;
  readonly path: FlowPath;
  /** Where along the road its words sit (0 to 1), for a labelled branch. */
  readonly labelAt: number | null;
}

export interface FlowFrame {
  /** Loops by edge key: run above the lanes or below them. */
  readonly loops: ReadonlyMap<string, 'top' | 'bottom'>;
  readonly corridorTop: number;
  readonly corridorBottom: number;
}

export interface FlowLayout {
  readonly graph: FlowGraph;
  readonly behind: boolean;
  readonly width: number;
  readonly height: number;
  /** Every lane in drawing order, behind the scenes after the app's. */
  readonly lanes: readonly FlowLaneBand[];
  /** Each shown step's centre. */
  readonly places: ReadonlyMap<string, FlowPlace>;
  readonly frame: FlowFrame;
  readonly roads: readonly FlowRoad[];
}

export const edgeKey = (from: string, to: string): string => `${from}>${to}`;

export function laneOf(step: FlowStep): string {
  if (step.behind) return BEHIND_LANE;
  if (step.lane === null) throw new FlowLayoutError(`step "${step.id}" has no lane and is not behind the scenes`);
  return step.lane;
}

function checkFlow(flow: BlueprintFlow): void {
  if (flow.lanes.length === 0 || flow.lanes.length > FLOW_MAX_LANES) {
    throw new FlowLayoutError(`a flow is drawn with 1 to ${FLOW_MAX_LANES} lanes; this one has ${flow.lanes.length}`);
  }
  if (flow.steps.length < 2 || flow.steps.length > FLOW_MAX_STEPS) {
    throw new FlowLayoutError(`a flow is drawn with 2 to ${FLOW_MAX_STEPS} steps; this one has ${flow.steps.length}`);
  }
  const lanes = new Set(flow.lanes.map((lane) => lane.id));
  const ids = new Set<string>();
  for (const step of flow.steps) {
    if (ids.has(step.id)) throw new FlowLayoutError(`step "${step.id}" is in the flow twice`);
    ids.add(step.id);
    if (!step.behind && (step.lane === null || !lanes.has(step.lane))) {
      throw new FlowLayoutError(`step "${step.id}" is in lane "${String(step.lane)}", which the flow does not have`);
    }
  }
  for (const step of flow.steps) {
    for (const to of [step.next, ...step.branches.map((branch) => branch.to)]) {
      if (to !== null && !ids.has(to)) throw new FlowLayoutError(`step "${step.id}" leads to "${to}", which the flow does not have`);
    }
  }
}

/** Margo's steps, resolved for what is shown (`behind`: behind-the-scenes
 * steps too). */
export function buildFlowGraph(flow: BlueprintFlow, behind: boolean): FlowGraph {
  checkFlow(flow);
  const steps = new Map(flow.steps.map((step) => [step.id, step] as const));
  const step = (id: string): FlowStep => steps.get(id)!;
  const starts = flow.steps.filter((candidate) => candidate.kind === 'start');
  if (starts.length !== 1) throw new FlowLayoutError(`a flow is drawn from one start; this one has ${starts.length}`);
  const start = starts[0]!.id;
  const shown = (id: string): boolean => behind || !step(id).behind;
  if (!shown(start)) throw new FlowLayoutError(`the start "${start}" is behind the scenes`);
  // A hidden step has one way on: follow it to the first step shown.
  const resolve = (to: string): string => {
    let at = to;
    for (let hops = 0; !shown(at); hops += 1) {
      const next = step(at).next;
      if (next === null || hops > flow.steps.length) throw new FlowLayoutError(`the hidden steps after "${to}" never come out to a step that is shown`);
      at = next;
    }
    return at;
  };
  const out = new Map<string, readonly FlowOut[]>();
  for (const candidate of flow.steps) {
    if (!shown(candidate.id)) continue;
    const raw: FlowOut[] = candidate.branches.length > 0
      ? candidate.branches.map((branch) => ({ to: branch.to, label: branch.label, side: branch.side }))
      : candidate.next !== null ? [{ to: candidate.next, label: null, side: false }] : [];
    out.set(candidate.id, raw.map((way) => ({ ...way, to: resolve(way.to) })));
  }
  const outOf = (id: string): readonly FlowOut[] => out.get(id) ?? [];

  // Reachable steps and the loops, depth first from the start, the last
  // way on first (as the demo does, so the same edge is the loop).
  const state = new Map<string, 1 | 2>();
  const back = new Set<string>();
  const visit = (from: string): void => {
    state.set(from, 1);
    const ways = outOf(from);
    for (let index = ways.length - 1; index >= 0; index -= 1) {
      const to = ways[index]!.to;
      if (state.get(to) === 1) back.add(edgeKey(from, to));
      else if (!state.has(to)) visit(to);
    }
    state.set(from, 2);
  };
  visit(start);
  const nodes = flow.steps.map((candidate) => candidate.id).filter((id) => out.has(id) && state.has(id));
  const forward = (from: string): readonly FlowOut[] => outOf(from).filter((way) => !back.has(edgeKey(from, way.to)));

  // The usual way: from the start, never taking a side branch.
  const main: string[] = [];
  const mainSet = new Set<string>();
  for (let at: string | null = start; at !== null && !mainSet.has(at);) {
    main.push(at);
    mainSet.add(at);
    const ways = forward(at);
    at = (ways.find((way) => !way.side) ?? ways[0])?.to ?? null;
  }
  const mainEdges = new Set(main.slice(1).map((to, index) => edgeKey(main[index]!, to)));

  // A side way that ends somewhere of its own, not back on the usual way.
  const terminalSide = (from: string): boolean => {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length > 0) {
      const at = stack.pop()!;
      if (seen.has(at) || mainSet.has(at)) continue;
      seen.add(at);
      if (step(at).kind === 'end') return true;
      for (const way of forward(at)) stack.push(way.to);
    }
    return false;
  };
  const tripLanes = (from: string): ReadonlySet<string> => {
    const lanes = new Set<string>();
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length > 0) {
      const at = stack.pop()!;
      if (seen.has(at) || mainSet.has(at)) continue;
      seen.add(at);
      lanes.add(laneOf(step(at)));
      for (const way of forward(at)) stack.push(way.to);
    }
    return lanes;
  };

  // The road's order: depth first, a side trip that comes back placed
  // first, unless it shares a lane with the usual way's next step (then the
  // usual way goes first, so its road never runs through the trip's steps).
  const indegree = new Map<string, number>(nodes.map((id) => [id, 0]));
  for (const from of nodes) for (const way of forward(from)) indegree.set(way.to, indegree.get(way.to)! + 1);
  const order: string[] = [];
  const pending = [start];
  while (pending.length > 0) {
    const at = pending.pop()!;
    order.push(at);
    const ways = forward(at);
    const mainLanes = new Set(ways.filter((way) => !way.side).map((way) => laneOf(step(way.to))));
    const returning = ways.filter((way) => way.side && !terminalSide(way.to));
    const ending = ways.filter((way) => way.side && terminalSide(way.to));
    const usual = ways.filter((way) => !way.side);
    const clash = returning.some((way) => [...tripLanes(way.to)].some((lane) => mainLanes.has(lane)));
    const priority = clash ? [...usual, ...returning, ...ending] : [...returning, ...usual, ...ending];
    for (let index = priority.length - 1; index >= 0; index -= 1) {
      const to = priority[index]!.to;
      const left = indegree.get(to)! - 1;
      indegree.set(to, left);
      if (left === 0) pending.push(to);
    }
  }

  const rank = new Map<string, number>();
  for (const at of order) {
    if (!rank.has(at)) rank.set(at, 0);
    for (const way of forward(at)) rank.set(way.to, Math.max(rank.get(way.to) ?? 0, rank.get(at)! + 1));
  }

  const edges: FlowEdge[] = [];
  const preds = new Map<string, string[]>(nodes.map((id) => [id, []]));
  for (const from of order) {
    for (const way of outOf(from)) {
      const key = edgeKey(from, way.to);
      edges.push({
        key, from, to: way.to, label: way.label, side: !mainEdges.has(key), back: back.has(key),
        behind: step(from).behind || step(way.to).behind,
      });
      preds.get(way.to)!.push(from);
    }
  }
  const shownOut = new Map(order.map((id) => [id, outOf(id)] as const));
  return { start, steps, order, main, out: shownOut, edges, back, preds, rank };
}

/** Half a step's width along the road. */
function halfWidth(step: FlowStep): number {
  if (step.kind === 'start') return START_RADIUS;
  if (step.kind === 'end') return END_RADIUS + 1;
  if (step.kind === 'decision') return DIAMOND;
  return (step.behind ? BEHIND_STEP_SIZE.width : STEP_SIZE.width) / 2;
}

/** Each step after the one before along the road; never on top of a step in its own lane. */
function sweepX(graph: FlowGraph): ReadonlyMap<string, number> {
  const step = (id: string): FlowStep => graph.steps.get(id)!;
  const hw = (id: string): number => halfWidth(step(id));
  const x = new Map<string, number>();
  const lastInLane = new Map<string, string>();
  let previous: string | null = null;
  for (const id of graph.order) {
    const lane = laneOf(step(id));
    let at = LEFT + hw(id);
    if (previous !== null) at = Math.max(at, x.get(previous)! + (laneOf(step(previous)) === lane ? 0 : CROSS));
    for (const before of graph.preds.get(id) ?? []) {
      if (graph.back.has(edgeKey(before, id)) || !x.has(before)) continue;
      const same = laneOf(step(before)) === lane;
      at = Math.max(at, x.get(before)! + (same ? hw(before) + hw(id) + GAP + (step(before).kind === 'decision' ? LABEL_ROOM : 0) : CROSS));
    }
    const last = lastInLane.get(lane);
    if (last !== undefined) {
      const sibling = (graph.preds.get(id) ?? []).some((before) => step(before).kind === 'decision' && (graph.preds.get(last) ?? []).includes(before));
      at = Math.max(at, x.get(last)! + hw(last) + hw(id) + GAP + (step(last).kind === 'decision' || sibling ? LABEL_ROOM : 0));
    }
    x.set(id, at);
    lastInLane.set(lane, id);
    previous = id;
  }
  return x;
}

/** A loop runs above the lanes or below them: the side nearer the lanes it joins. */
function loopSides(flow: BlueprintFlow, graph: FlowGraph): ReadonlyMap<string, 'top' | 'bottom'> {
  const app = flow.lanes.findIndex((lane) => lane.app);
  const index = (lane: string): number => {
    const found = flow.lanes.findIndex((candidate) => candidate.id === lane);
    return found < 0 ? app + 0.5 : found;
  };
  const sides = new Map<string, 'top' | 'bottom'>();
  for (const edge of graph.edges) {
    if (!edge.back) continue;
    const middle = (index(laneOf(graph.steps.get(edge.from)!)) + index(laneOf(graph.steps.get(edge.to)!))) / 2;
    sides.set(edge.key, middle < (flow.lanes.length - 1) / 2 ? 'top' : 'bottom');
  }
  return sides;
}

/** The lanes top to bottom: the plan's own people and the app, with behind
 * the scenes right after the app's lane (last when there is no app lane). */
function laneBands(flow: BlueprintFlow, behindShown: boolean, top: number): { readonly bands: readonly FlowLaneBand[]; readonly bottom: number } {
  const ids: string[] = [];
  for (const lane of flow.lanes) {
    ids.push(lane.id);
    if (lane.app) ids.push(BEHIND_LANE);
  }
  if (!ids.includes(BEHIND_LANE)) ids.push(BEHIND_LANE);
  const bands: FlowLaneBand[] = [];
  let at = top;
  for (const id of ids) {
    const lane = flow.lanes.find((candidate) => candidate.id === id);
    const height = lane === undefined ? (behindShown ? BEHIND_HEIGHT : 0) : LANE_HEIGHT;
    bands.push({
      id,
      name: lane?.name ?? 'Behind the scenes',
      kind: lane === undefined ? 'behind' : lane.app ? 'app' : 'person',
      top: at,
      height,
    });
    at += height + (height > 0 ? LANE_GAP : 0);
  }
  return { bands, bottom: at };
}

/** How a road leaves a decision for another lane: turning off at a corner,
 * or running on in the decision's lane and dropping late into the target's. */
function exitMode(graph: FlowGraph, edge: FlowEdge, places: ReadonlyMap<string, FlowPlace>): 'same' | 'turn' | 'run' {
  const lane = (id: string): string => laneOf(graph.steps.get(id)!);
  if (lane(edge.to) === lane(edge.from)) return 'same';
  const siblings = (graph.out.get(edge.from) ?? []).filter((way) => !graph.back.has(edgeKey(edge.from, way.to)));
  if (siblings.some((way) => lane(way.to) === lane(edge.from))) return 'turn';
  if (siblings.length < 2) return 'run';
  // Two ways out to other lanes: the nearer one leaves by the corner, the further one runs on first.
  const xOf = (id: string): number => places.get(id)?.x ?? 0;
  const nearest = siblings.reduce((best, way) => (xOf(way.to) < xOf(best.to) ? way : best), siblings[0]!);
  return nearest.to === edge.to ? 'turn' : 'run';
}

const round1 = (value: number): number => Math.round(value * 10) / 10;

/** A polyline with its corners rounded. */
function roundedPath(points: readonly FlowPoint[], radius: number): FlowPath {
  const kept = points.filter((point, index) => index === 0 || Math.hypot(point[0] - points[index - 1]![0], point[1] - points[index - 1]![1]) > 0.5);
  if (kept.length < 2) return { from: points[0]!, segments: [] };
  const segments: FlowSegment[] = [];
  for (let index = 1; index < kept.length - 1; index += 1) {
    const [a, b, c] = [kept[index - 1]!, kept[index]!, kept[index + 1]!];
    const l1 = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const l2 = Math.hypot(c[0] - b[0], c[1] - b[1]);
    const r = Math.min(radius, l1 / 2, l2 / 2);
    segments.push(
      { kind: 'L', to: [b[0] + ((a[0] - b[0]) / l1) * r, b[1] + ((a[1] - b[1]) / l1) * r] },
      { kind: 'Q', c: b, to: [b[0] + ((c[0] - b[0]) / l2) * r, b[1] + ((c[1] - b[1]) / l2) * r] },
    );
  }
  segments.push({ kind: 'L', to: kept[kept.length - 1]! });
  return { from: kept[0]!, segments };
}

/** One road's shape, between its steps' centres as they are placed now. */
export function roadPath(graph: FlowGraph, edge: FlowEdge, places: ReadonlyMap<string, FlowPlace>, frame: FlowFrame): FlowPath {
  const a = places.get(edge.from);
  const b = places.get(edge.to);
  if (a === undefined || b === undefined) throw new FlowLayoutError(`the road "${edge.key}" joins a step that is not placed`);
  if (edge.back) {
    const y = frame.loops.get(edge.key) === 'top' ? frame.corridorTop : frame.corridorBottom;
    return roundedPath([[a.x, a.y], [a.x, y], [b.x, y], [b.x, b.y]], 46);
  }
  if (Math.abs(a.y - b.y) < 1) return { from: [a.x, a.y], segments: [{ kind: 'L', to: [b.x, b.y] }] };
  const mode = graph.steps.get(edge.from)!.kind === 'decision' ? exitMode(graph, edge, places) : null;
  if (mode === 'run') return roundedPath([[a.x, a.y], [b.x, a.y], [b.x, b.y]], Math.min(64, Math.abs(b.y - a.y) * 0.6));
  if (mode === 'turn') {
    // A fork: the other way leaves from the diamond's top or bottom corner.
    const sy = a.y + (b.y > a.y ? DIAMOND : -DIAMOND);
    return {
      from: [a.x, a.y],
      segments: [
        { kind: 'L', to: [a.x, sy] },
        { kind: 'C', c1: [a.x, sy + (b.y - sy) * 0.75], c2: [a.x + (b.x - a.x) * 0.35, b.y], to: [b.x, b.y] },
      ],
    };
  }
  const pull = Math.max(34, Math.abs(b.x - a.x) * 0.55);
  return { from: [a.x, a.y], segments: [{ kind: 'C', c1: [a.x + pull, a.y], c2: [b.x - pull, b.y], to: [b.x, b.y] }] };
}

/** The path as SVG path data, to a tenth of a unit. */
export function pathData(path: FlowPath): string {
  const point = ([x, y]: FlowPoint): string => `${round1(x)} ${round1(y)}`;
  return [`M${point(path.from)}`, ...path.segments.map((segment) => {
    if (segment.kind === 'L') return `L${point(segment.to)}`;
    if (segment.kind === 'Q') return `Q${point(segment.c)} ${point(segment.to)}`;
    return `C${point(segment.c1)} ${point(segment.c2)} ${point(segment.to)}`;
  })].join(' ');
}

/** The path as a polyline fine enough to measure and walk along. */
export function pathPoints(path: FlowPath): readonly FlowPoint[] {
  const points: FlowPoint[] = [path.from];
  let from = path.from;
  for (const segment of path.segments) {
    if (segment.kind === 'L') points.push(segment.to);
    else {
      for (let step = 1; step <= 16; step += 1) {
        const t = step / 16;
        const u = 1 - t;
        points.push(segment.kind === 'Q'
          ? [u * u * from[0] + 2 * u * t * segment.c[0] + t * t * segment.to[0], u * u * from[1] + 2 * u * t * segment.c[1] + t * t * segment.to[1]]
          : [
            u * u * u * from[0] + 3 * u * u * t * segment.c1[0] + 3 * u * t * t * segment.c2[0] + t * t * t * segment.to[0],
            u * u * u * from[1] + 3 * u * u * t * segment.c1[1] + 3 * u * t * t * segment.c2[1] + t * t * t * segment.to[1],
          ]);
      }
    }
    from = segment.to;
  }
  return points;
}

export function pathLength(path: FlowPath): number {
  const points = pathPoints(path);
  let length = 0;
  for (let index = 1; index < points.length; index += 1) length += Math.hypot(points[index]![0] - points[index - 1]![0], points[index]![1] - points[index - 1]![1]);
  return length;
}

/** The point `t` of the way along the path (0 its start, 1 its end), with
 * the road's heading there in degrees. */
export function pointAlong(path: FlowPath, t: number): { readonly x: number; readonly y: number; readonly angle: number } {
  const points = pathPoints(path);
  const total = pathLength(path);
  let left = Math.min(1, Math.max(0, t)) * total;
  for (let index = 1; index < points.length; index += 1) {
    const [a, b] = [points[index - 1]!, points[index]!];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (length === 0) continue;
    if (left <= length || index === points.length - 1) {
      const f = Math.min(1, left / length);
      return { x: a[0] + (b[0] - a[0]) * f, y: a[1] + (b[1] - a[1]) * f, angle: (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI };
    }
    left -= length;
  }
  return { x: path.from[0], y: path.from[1], angle: 0 };
}

// ── Words ──

/** An estimate of a run of text's width in the board's bold system font,
 * in px at `size`: wide enough that what fits by it fits on screen. */
export function textWidth(text: string, size: number): number {
  let ems = 0;
  for (const character of text) {
    if (character === ' ') ems += 0.28;
    else if ('ijl|.,:;!\'’`'.includes(character)) ems += 0.3;
    else if ('ftrI()[]-'.includes(character)) ems += 0.42;
    else if ('mwMW'.includes(character)) ems += 0.92;
    else if (/[A-Z]/u.test(character)) ems += 0.72;
    else if (/[a-z0-9]/u.test(character)) ems += 0.6;
    else if (character.codePointAt(0)! > 0x2fff) ems += 1.05;
    else ems += 0.68;
  }
  return ems * size;
}

/** `text` cut to `width` with "…", whole words first. */
function cutTo(text: string, width: number, size: number): string {
  if (textWidth(text, size) <= width) return text;
  const words = text.split(' ');
  let kept = '';
  for (const word of words) {
    const next = kept === '' ? word : `${kept} ${word}`;
    if (textWidth(`${next}…`, size) > width) break;
    kept = next;
  }
  if (kept === '') {
    for (const character of text) {
      if (textWidth(`${kept}${character}…`, size) > width) break;
      kept += character;
    }
  }
  return `${kept.trimEnd()}…`;
}

/** Text in at most `maxLines` lines of `width`: balanced over two lines
 * where it fits, the rest cut with "…". */
export function wrapText(text: string, width: number, size: number, maxLines: 1 | 2): { readonly lines: readonly string[]; readonly cut: boolean } {
  const words = text.trim().split(/\s+/u);
  const whole = words.join(' ');
  if (textWidth(whole, size) <= width) return { lines: [whole], cut: false };
  if (maxLines === 1) return { lines: [cutTo(whole, width, size)], cut: true };
  let best: readonly [string, string] | null = null;
  let bestWidth = Infinity;
  for (let split = 1; split < words.length; split += 1) {
    const first = words.slice(0, split).join(' ');
    const second = words.slice(split).join(' ');
    const widest = Math.max(textWidth(first, size), textWidth(second, size));
    if (widest <= width && widest < bestWidth) {
      best = [first, second];
      bestWidth = widest;
    }
  }
  if (best !== null) return { lines: best, cut: false };
  // It does not fit in two lines: fill the first, cut the second.
  let first = '';
  let used = 0;
  for (; used < words.length; used += 1) {
    const next = first === '' ? words[used]! : `${first} ${words[used]!}`;
    if (textWidth(next, size) > width) break;
    first = next;
  }
  if (first === '') return { lines: [cutTo(whole, width, size)], cut: true };
  return { lines: [first, cutTo(words.slice(used).join(' '), width, size)], cut: true };
}

/** A step's words as drawn: its title in lines that fit its shape, and its
 * sub line. `dashed`: drawn as an open question, its words set right of
 * the coral edge, with no sub line. */
export interface FlowStepText {
  readonly lines: readonly string[];
  readonly sub: string | null;
  /** Something was cut: the full words are in the panel. */
  readonly cut: boolean;
}

export const TITLE_SIZE = 13.5;
export const DECISION_TITLE_SIZE = 12.5;
export const CAPTION_SIZE = 12;
export const SUB_SIZE = 11.5;
export const PILL_SIZE = 11;

export function stepText(step: Pick<FlowStep, 'kind' | 'behind' | 'title'>, sub: string | null, dashed: boolean): FlowStepText {
  const lines = (width: number, size: number, max: 1 | 2): ReturnType<typeof wrapText> => wrapText(step.title, width, size, max);
  if (step.kind === 'start') {
    const caption = lines(150, CAPTION_SIZE, 1);
    return { lines: caption.lines, sub: null, cut: caption.cut };
  }
  if (step.kind === 'end') {
    const caption = lines(100, CAPTION_SIZE, 2);
    return { lines: caption.lines, sub: null, cut: caption.cut };
  }
  if (step.kind === 'decision') {
    const title = lines(68, DECISION_TITLE_SIZE, 2);
    return { lines: title.lines, sub: null, cut: title.cut };
  }
  const box = (step.behind ? BEHIND_STEP_SIZE : STEP_SIZE).width;
  const title = lines(box - (dashed ? 40 : 24), TITLE_SIZE, 2);
  if (dashed || sub === null || sub.trim() === '') return { lines: title.lines, sub: null, cut: title.cut || (dashed && sub !== null && sub.trim() !== '') };
  const shown = wrapText(sub, box - 24, SUB_SIZE, 1);
  return { lines: title.lines, sub: shown.lines[0]!, cut: title.cut || shown.cut };
}

/** What a step takes up around its centre, drawn, as boxes: a start's and
 * an end's circle and the caption below it; a step's card with room for
 * the dashed tag above it (any step that names a card in `unsure`, answered
 * or not, so the layout never depends on an answer). */
export function stepBoxes(step: FlowStep): readonly FlowBounds[] {
  if (step.kind === 'start' || step.kind === 'end') {
    const radius = step.kind === 'start' ? START_RADIUS : END_RADIUS;
    const caption = stepText(step, null, false).lines;
    const half = Math.max(...caption.map((line) => textWidth(line, CAPTION_SIZE) / 2 + 3));
    const first = step.kind === 'start' ? 38 : 44;
    return [
      { left: -radius, right: radius, top: -radius, bottom: radius },
      { left: -half, right: half, top: first - 12, bottom: first + (caption.length - 1) * 14 + 4 },
    ];
  }
  if (step.kind === 'decision') return [{ left: -DIAMOND, right: DIAMOND, top: -DIAMOND, bottom: DIAMOND }];
  const size = step.behind ? BEHIND_STEP_SIZE : STEP_SIZE;
  return [{ left: -size.width / 2, right: size.width / 2, top: -size.height / 2 - (step.unsure !== null ? DASHED_TAG_ROOM : 0), bottom: size.height / 2 }];
}

/** The one box around all of a step's (its button's area). */
export function stepBounds(step: FlowStep): FlowBounds {
  const boxes = stepBoxes(step);
  return {
    left: Math.min(...boxes.map((box) => box.left)),
    right: Math.max(...boxes.map((box) => box.right)),
    top: Math.min(...boxes.map((box) => box.top)),
    bottom: Math.max(...boxes.map((box) => box.bottom)),
  };
}

/** Two boxes overlap, or come within `margin` of each other. */
const overlaps = (a: FlowBounds, b: FlowBounds, margin = 0): boolean =>
  a.left < b.right + margin && a.right > b.left - margin && a.top < b.bottom + margin && a.bottom > b.top - margin;

/** A box placed at a point. */
export function placedBounds(bounds: FlowBounds, at: FlowPlace): FlowBounds {
  return { left: at.x + bounds.left, right: at.x + bounds.right, top: at.y + bounds.top, bottom: at.y + bounds.bottom };
}

/** A branch's words as a pill centred on a point. */
export function pillBounds(label: string, at: FlowPlace): FlowBounds {
  const half = (textWidth(label, PILL_SIZE) + PILL_PAD) / 2;
  return { left: at.x - half, right: at.x + half, top: at.y - PILL_HEIGHT / 2, bottom: at.y + PILL_HEIGHT / 2 };
}

/** The diagram for a flow: look A, the journey path. */
export function layoutFlow(flow: BlueprintFlow, behind: boolean): FlowLayout {
  const behindShown = behind && flow.steps.some((step) => step.behind);
  const graph = buildFlowGraph(flow, behindShown);
  const loops = loopSides(flow, graph);
  const above = [...loops.values()].includes('top');
  const below = [...loops.values()].includes('bottom');
  const { bands, bottom } = laneBands(flow, behindShown, LANE_TOP + (above ? LOOP_ROOM : 0));
  const x = sweepX(graph);
  const places = new Map<string, FlowPlace>();
  let right = 0;
  for (const id of graph.order) {
    const step = graph.steps.get(id)!;
    const band = bands.find((candidate) => candidate.id === laneOf(step))!;
    places.set(id, { x: x.get(id)!, y: band.top + (step.behind ? 52 : 66) });
    right = Math.max(right, x.get(id)! + halfWidth(step) + (step.kind === 'end' ? END_RADIUS + 1 : 0));
  }
  const width = round1(right + RIGHT);
  const height = round1(bottom + 4 + (below ? LOOP_ROOM : 0));
  const frame: FlowFrame = { loops, corridorTop: 26, corridorBottom: height - 24 };
  const boxes = graph.order.flatMap((id) => stepBoxes(graph.steps.get(id)!).map((box) => placedBounds(box, places.get(id)!)));
  const roads = graph.edges.map((edge): FlowRoad => {
    const path = roadPath(graph, edge, places, frame);
    if (edge.label === null) return { edge, path, labelAt: null };
    // Slide the words along their road until they sit clear of every step.
    const clear = PILL_SPOTS.find((t) => {
      const pill = pillBounds(edge.label!, pointAlong(path, t));
      return !boxes.some((box) => overlaps(pill, box, PILL_CLEARANCE));
    });
    return { edge, path, labelAt: clear ?? PILL_SPOTS[0] };
  });
  return { graph, behind: behindShown, width, height, lanes: bands, places, frame, roads };
}

/** True when two placed boxes overlap (for the layout's own checks and tests). */
export function boundsOverlap(a: FlowBounds, b: FlowBounds): boolean {
  return overlaps(a, b);
}

export type { FlowStepKind };
