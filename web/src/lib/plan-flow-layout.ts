/**
 * The flow diagram's layout ("How it works", #693 phase 2; docs/PLAN-ROOM.md
 * "How it works"). Pure and deterministic: the same flow and the same
 * "behind the scenes" switch give the same layout, with no DOM, no
 * measuring and no layout library.
 *
 * It is a port of the approved demo's journey path (look A, the 2026-12-16
 * ruling): the graph (`buildGraph` there) and look A's layout and roads,
 * with a road router the demo did not need for its three plans.
 *
 * - **The graph.** The steps shown (behind-the-scenes steps only when asked
 *   for; a way on is followed through hidden steps to the first one shown),
 *   the loops (back edges, found depth first from the start), the usual way
 *   (from the start, never taking a side branch), and the reading order: the
 *   road's order, where a side trip that comes back goes first unless it
 *   shares a lane with the usual way's next step.
 * - **The layout.** A lane per person, the app's lane, and "behind the
 *   scenes" right after the app's lane. Each step sits after the one before
 *   it along the road, never on top of a step in its own lane, with room
 *   for a start's or an end's caption and for a branch's words. Steps that
 *   follow each other in different lanes sit at least `CROSS` apart, so a
 *   road can always run straight up or down through a step's own column.
 * - **The roads.** Each road takes the first shape that keeps clear of
 *   every step it does not join, of every road already drawn, and, for a
 *   branch, has a clear spot for its words: look A's own shapes first
 *   (straight within a lane, a soft curve between lanes; a decision's other
 *   way turns off at the diamond's corner, or runs on in its lane and drops
 *   late), then up or down at once and along the target's lane, then a
 *   detour along the gap between two lanes, and last a corridor of its own
 *   above or below the lanes, which is always clear. A loop always runs
 *   round a corridor, on the side nearer its lanes; loops that overlap nest,
 *   the shorter inside.
 *
 * Titles are cut to fit their shapes here too (`stepText`), from an
 * estimate of the board font's widths: the full title is in the step's
 * panel.
 */

import { FLOW_MAX_LANES, FLOW_MAX_STEPS, type BlueprintFlow, type FlowStep, type FlowStepKind } from '../../../src/plans/blueprint-doc.js';
import { PLANNER_NAME } from './plan-deck.js';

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
const STEP_Y = 66;
const BEHIND_STEP_Y = 52;
/** The start's circle sits at least this far in. */
const LEFT = 34;
/** Anything drawn keeps this far from the drawing's left edge (the lanes start at 6). */
const EDGE = 14;
const CROSS = 108;
const GAP = 30;
const LABEL_ROOM = 64;
const MARGIN = 6;
const RIGHT = 20;
/** A decision's diamond: centre to corner. */
export const DIAMOND = 52;
/** A step's card. */
export const STEP_SIZE = { width: 146, height: 64 } as const;
export const BEHIND_STEP_SIZE = { width: 134, height: 54 } as const;
export const START_RADIUS = 18;
export const END_RADIUS = 25;
/** The "Margo isn't sure yet" tag above a dashed step. */
export const DASHED_TAG_ROOM = 12;
export const DASHED_TAG = `${PLANNER_NAME.toUpperCase()} ISN'T SURE YET`;
export const DASHED_TAG_SIZE = 10.5;
/** A branch's words, drawn as a pill on its road. */
export const PILL_HEIGHT = 22;
const PILL_PAD = 20;
/** Where along its road a branch's words go first, and then. */
const PILL_SPOTS = [0.5, 0.42, 0.58, 0.34, 0.66, 0.27, 0.73, 0.2, 0.8] as const;
/** The room a branch's words keep from every step, lane name and other branch's words. */
const PILL_CLEARANCE = 4;
/** A road, as drawn: its casing's width. */
export const ROAD_WIDTH = 24;
/** A road's centre line keeps this far from any step it does not join. */
const ROAD_CLEAR = ROAD_WIDTH / 2 + 2;
/** Two roads side by side keep their centre lines this far apart. */
const ROAD_APART = ROAD_WIDTH + 2;
/** Roads that meet at a step may run together this close to it. */
const JOIN = 30;
/** Side by side for longer than this, two roads read as one. */
const RUN_MAX = 24;
/** A road leaves or reaches a step up or down at its middle, or this far
 * either side (then into the middle along the step's own row). */
const SLOTS = [0, -26, 26, -52, 52] as const;
/** The first corridor's distance from the lanes, and the next ones'. */
const CORRIDOR_INSET = 28;
const CORRIDOR_STEP = 30;
const DETOUR_CORNER = 30;
const LOOP_CORNER = 46;
/** A lane's name, top left of its lane. */
export const LANE_NAME_X = 22;
export const LANE_NAME_SIZE = 11;
const LANE_NAME_SPACING = 0.18;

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

/** A box around a point, as offsets from it, or a box in the drawing. */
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

/** Where a detour runs: along the gap below a lane, or in a corridor above
 * or below the lanes (level 0 nearest them). */
export type FlowTrack =
  | { readonly kind: 'gap'; readonly below: string }
  | { readonly kind: 'corridor'; readonly side: 'top' | 'bottom'; readonly level: number };

/**
 * A road's shape, by its ends' places and the lanes, so a redraw can glide
 * it: `exit` and `enter` are how far from a step's middle the road leaves
 * or reaches it going up or down.
 * - `line`: straight, within a lane.
 * - `curve`: a soft curve between lanes.
 * - `turn`: out of a decision's top or bottom corner, then a curve.
 * - `run`: on along the start's lane, then down or up into the target.
 * - `early`: up or down at once, then along the target's lane.
 * - `track`: up or down to a gap or a corridor, along it, then into the target.
 */
export type FlowRoute =
  | { readonly kind: 'line' }
  | { readonly kind: 'curve' }
  | { readonly kind: 'turn' }
  | { readonly kind: 'run'; readonly enter: number }
  | { readonly kind: 'early'; readonly exit: number }
  | { readonly kind: 'track'; readonly track: FlowTrack; readonly exit: number; readonly enter: number };

/** What a road's shape is drawn against, at one moment of a glide too. */
export interface FlowGeometry {
  readonly lanes: ReadonlyMap<string, { readonly top: number; readonly height: number }>;
  /** Level 0 of the corridors above and below the lanes. */
  readonly corridorTop: number;
  readonly corridorBottom: number;
}

export interface FlowRoad {
  readonly edge: FlowEdge;
  readonly route: FlowRoute;
  readonly path: FlowPath;
  /** Where along the road its words sit (0 to 1), for a labelled branch. */
  readonly labelAt: number | null;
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
  readonly geometry: FlowGeometry;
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

  // Reachable steps and the loops, depth first from the start, the usual
  // way on first and then the side ways as listed: a round reached two ways
  // goes back where a side way returns ("Again"), whatever the ways' order.
  const state = new Map<string, 1 | 2>();
  const back = new Set<string>();
  const visit = (from: string): void => {
    state.set(from, 1);
    const ways = outOf(from);
    for (const { to } of [...ways.filter((way) => !way.side), ...ways.filter((way) => way.side)]) {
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
/** A start's caption is one line this wide at most; an end's, two lines this wide. */
const START_CAPTION_WIDTH = 150;
const END_CAPTION_WIDTH = 100;

export function stepText(step: Pick<FlowStep, 'kind' | 'behind' | 'title'>, sub: string | null, dashed: boolean): FlowStepText {
  const lines = (width: number, size: number, max: 1 | 2): ReturnType<typeof wrapText> => wrapText(step.title, width, size, max);
  if (step.kind === 'start') {
    const caption = lines(START_CAPTION_WIDTH, CAPTION_SIZE, 1);
    return { lines: caption.lines, sub: null, cut: caption.cut };
  }
  if (step.kind === 'end') {
    const caption = lines(END_CAPTION_WIDTH, CAPTION_SIZE, 2);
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

/** The dashed tag's width as drawn. */
export const DASHED_TAG_WIDTH = textWidth(DASHED_TAG, DASHED_TAG_SIZE) + DASHED_TAG.length * 0.63 + 18;

/** Where a start's and an end's caption lines sit below its middle. */
export const START_CAPTION_Y = 38;
export const END_CAPTION_Y = 44;
export const END_CAPTION_LINE = 14;

/** What a step takes up around its centre, drawn, as boxes: a start's and
 * an end's circle and then the caption below it; a card (with its shadow),
 * and the dashed tag above it (any step that names a card in `unsure`,
 * answered or not, so the layout never depends on an answer); a diamond as
 * three boxes that cover it. */
export function stepBoxes(step: FlowStep): readonly FlowBounds[] {
  if (step.kind === 'start' || step.kind === 'end') {
    const radius = step.kind === 'start' ? START_RADIUS : END_RADIUS;
    const caption = stepText(step, null, false).lines;
    const half = Math.max(...caption.map((line) => textWidth(line, CAPTION_SIZE) / 2 + 6));
    const first = step.kind === 'start' ? START_CAPTION_Y : END_CAPTION_Y;
    return [
      { left: -radius, right: radius, top: -radius, bottom: radius },
      { left: -half, right: half, top: first - 12, bottom: first + (caption.length - 1) * END_CAPTION_LINE + 4 },
    ];
  }
  if (step.kind === 'decision') {
    // |x| + |y| <= DIAMOND, and its shadow, inside three boxes.
    const d = DIAMOND + 3;
    return [
      { left: -d, right: d, top: -18, bottom: 18 },
      { left: -(d - 18), right: d - 18, top: -(d - 18), bottom: d - 18 },
      { left: -(d - 36), right: d - 36, top: -d, bottom: d },
    ];
  }
  const size = step.behind ? BEHIND_STEP_SIZE : STEP_SIZE;
  const card = { left: -size.width / 2, right: size.width / 2 + 4, top: -size.height / 2, bottom: size.height / 2 + 5 };
  if (step.unsure === null) return [card];
  const half = Math.max(size.width / 2, DASHED_TAG_WIDTH / 2);
  return [card, { left: -half, right: half, top: -size.height / 2 - DASHED_TAG_ROOM, bottom: -size.height / 2 + 8 }];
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

/** How far a step reaches either side of its middle, drawn. */
function reach(step: FlowStep): number {
  return Math.max(...stepBoxes(step).map((box) => Math.max(-box.left, box.right)));
}

/** Two boxes overlap, or come within `margin` of each other. */
const overlaps = (a: FlowBounds, b: FlowBounds, margin = 0): boolean =>
  a.left < b.right + margin && a.right > b.left - margin && a.top < b.bottom + margin && a.bottom > b.top - margin;

/** True when two placed boxes overlap. */
export function boundsOverlap(a: FlowBounds, b: FlowBounds): boolean {
  return overlaps(a, b);
}

/** A box placed at a point. */
export function placedBounds(bounds: FlowBounds, at: FlowPlace): FlowBounds {
  return { left: at.x + bounds.left, right: at.x + bounds.right, top: at.y + bounds.top, bottom: at.y + bounds.bottom };
}

/** A branch's words as a pill: its width. */
export function pillWidth(label: string): number {
  return textWidth(label, PILL_SIZE) + PILL_PAD;
}

/** A branch's words as a pill centred on a point. */
export function pillBounds(label: string, at: FlowPlace): FlowBounds {
  const half = pillWidth(label) / 2;
  return { left: at.x - half, right: at.x + half, top: at.y - PILL_HEIGHT / 2, bottom: at.y + PILL_HEIGHT / 2 };
}

/** A lane's name as drawn: upper case, spaced out. */
export function laneNameWidth(name: string): number {
  const upper = name.toUpperCase();
  return textWidth(upper, LANE_NAME_SIZE) + [...upper].length * LANE_NAME_SIZE * LANE_NAME_SPACING;
}

function laneNameBounds(band: FlowLaneBand): FlowBounds {
  return { left: LANE_NAME_X - 2, right: LANE_NAME_X + laneNameWidth(band.name) * 1.06 + 4, top: band.top + 5, bottom: band.top + 22 };
}

// ── Where the steps go ──

/** Each step after the one before along the road; never on top of a step in
 * its own lane; room for a start's caption and for a branch's words. */
function sweepX(graph: FlowGraph): ReadonlyMap<string, number> {
  const step = (id: string): FlowStep => graph.steps.get(id)!;
  const far = (id: string): number => reach(step(id));
  const labelOf = (from: string, to: string): string | null => (graph.out.get(from) ?? []).find((way) => way.to === to)?.label ?? null;
  // The room a decision keeps after it in its lane: look A's, or its widest branch's words.
  const labelRoom = (id: string): number => {
    const widest = Math.max(0, ...(graph.out.get(id) ?? []).map((way) => (way.label === null ? 0 : pillWidth(way.label))));
    return Math.max(LABEL_ROOM, widest + 2 * (PILL_CLEARANCE + 6) - GAP);
  };
  const x = new Map<string, number>();
  const lastInLane = new Map<string, string>();
  let previous: string | null = null;
  for (const id of graph.order) {
    const lane = laneOf(step(id));
    let at = Math.max(LEFT + (step(id).kind === 'start' ? START_RADIUS : 0), EDGE + far(id));
    if (previous !== null) at = Math.max(at, x.get(previous)! + (laneOf(step(previous)) === lane ? 0 : CROSS));
    for (const before of graph.preds.get(id) ?? []) {
      if (graph.back.has(edgeKey(before, id)) || !x.has(before)) continue;
      const same = laneOf(step(before)) === lane;
      const label = step(before).kind === 'decision' ? labelOf(before, id) : null;
      if (same) {
        const room = step(before).kind === 'decision'
          ? Math.max(GAP + LABEL_ROOM, label === null ? 0 : pillWidth(label) + 2 * (PILL_CLEARANCE + 6))
          : GAP;
        at = Math.max(at, x.get(before)! + far(before) + far(id) + room);
      } else {
        // A branch's words sit on the curve between the lanes, clear of the diamond.
        at = Math.max(at, x.get(before)! + (label === null ? CROSS : Math.max(CROSS, 46 + pillWidth(label) + 8)));
      }
    }
    const last = lastInLane.get(lane);
    if (last !== undefined) {
      const sibling = (graph.preds.get(id) ?? []).find((before) => step(before).kind === 'decision' && (graph.preds.get(last) ?? []).includes(before));
      const room = step(last).kind === 'decision' ? labelRoom(last) : sibling !== undefined ? labelRoom(sibling) : 0;
      at = Math.max(at, x.get(last)! + far(last) + far(id) + GAP + room);
    }
    x.set(id, at);
    lastInLane.set(lane, id);
    previous = id;
  }
  return x;
}

/** A loop runs above the lanes or below them: the side nearer the lanes it joins. */
function loopSide(flow: BlueprintFlow, graph: FlowGraph, edge: FlowEdge): 'top' | 'bottom' {
  const app = flow.lanes.findIndex((lane) => lane.app);
  const index = (lane: string): number => {
    const found = flow.lanes.findIndex((candidate) => candidate.id === lane);
    return found < 0 ? app + 0.5 : found;
  };
  const middle = (index(laneOf(graph.steps.get(edge.from)!)) + index(laneOf(graph.steps.get(edge.to)!))) / 2;
  return middle < (flow.lanes.length - 1) / 2 ? 'top' : 'bottom';
}

/** The lanes top to bottom: the plan's own people and the app, with behind
 * the scenes right after the app's lane (last when there is no app lane). */
function laneBands(flow: BlueprintFlow, behindShown: boolean, top: number): readonly FlowLaneBand[] {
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
  return bands;
}

// ── Roads ──

/** How a decision's way to another lane leaves it in look A: turning off at
 * a corner, running on in its lane and dropping late, or a plain curve. */
function exitMode(graph: FlowGraph, edge: FlowEdge, places: ReadonlyMap<string, FlowPlace>): 'curve' | 'turn' | 'run' {
  const lane = (id: string): string => laneOf(graph.steps.get(id)!);
  const siblings = (graph.out.get(edge.from) ?? []).filter((way) => !graph.back.has(edgeKey(edge.from, way.to)));
  if (siblings.some((way) => lane(way.to) === lane(edge.from))) return 'turn';
  if (siblings.length < 2) return 'curve';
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

/** The y a detour runs along. */
export function trackY(track: FlowTrack, at: FlowGeometry): number {
  if (track.kind === 'corridor') {
    return track.side === 'top' ? at.corridorTop - track.level * CORRIDOR_STEP : at.corridorBottom + track.level * CORRIDOR_STEP;
  }
  const lane = at.lanes.get(track.below);
  if (lane === undefined) throw new FlowLayoutError(`a road runs below the lane "${track.below}", which is not drawn`);
  return lane.top + lane.height + LANE_GAP / 2;
}

/** A road's shape between its steps' centres as they are placed now. */
export function routePath(route: FlowRoute, a: FlowPlace, b: FlowPlace, at: FlowGeometry): FlowPath {
  switch (route.kind) {
    case 'line':
      return { from: [a.x, a.y], segments: [{ kind: 'L', to: [b.x, b.y] }] };
    case 'curve': {
      const pull = Math.max(34, Math.abs(b.x - a.x) * 0.55);
      return { from: [a.x, a.y], segments: [{ kind: 'C', c1: [a.x + pull, a.y], c2: [b.x - pull, b.y], to: [b.x, b.y] }] };
    }
    case 'turn': {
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
    case 'run':
      return roundedPath([[a.x, a.y], [b.x + route.enter, a.y], [b.x + route.enter, b.y], [b.x, b.y]], Math.min(64, Math.abs(b.y - a.y) * 0.6));
    case 'early':
      return roundedPath([[a.x, a.y], [a.x + route.exit, a.y], [a.x + route.exit, b.y], [b.x, b.y]], Math.min(64, Math.abs(b.y - a.y) * 0.6));
    case 'track': {
      const y = trackY(route.track, at);
      const corner = route.track.kind === 'corridor' ? LOOP_CORNER : DETOUR_CORNER;
      return roundedPath([[a.x, a.y], [a.x + route.exit, a.y], [a.x + route.exit, y], [b.x + route.enter, y], [b.x + route.enter, b.y], [b.x, b.y]], corner);
    }
  }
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

// ── The router ──

/** A road as points at most `SAMPLE` apart, with how far along each is,
 * and the points by grid cell, to find the ones near a place quickly. */
interface Line {
  readonly points: readonly FlowPoint[];
  readonly along: readonly number[];
  readonly box: FlowBounds;
}

/** A road that is drawn, its points by cell. */
interface IndexedLine extends Line {
  readonly cells: ReadonlyMap<number, readonly number[]>;
}

const SAMPLE = 6;
const CELL = 26;
const cellKey = (cx: number, cy: number): number => (cx + 4096) * 8192 + (cy + 4096);

/** The indexes of `line`'s points within `radius` (at most `CELL`) of a point, give or take a cell. */
function nearPoints(line: IndexedLine, [x, y]: FlowPoint): readonly number[] {
  const [cx, cy] = [Math.floor(x / CELL), Math.floor(y / CELL)];
  const found: number[] = [];
  for (let dx = -1; dx <= 1; dx += 1) for (let dy = -1; dy <= 1; dy += 1) found.push(...(line.cells.get(cellKey(cx + dx, cy + dy)) ?? []));
  return found;
}

function lineOf(path: FlowPath): Line {
  const raw = pathPoints(path);
  const points: FlowPoint[] = [raw[0]!];
  const along = [0];
  for (let index = 1; index < raw.length; index += 1) {
    const [a, b] = [raw[index - 1]!, raw[index]!];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const parts = Math.max(1, Math.ceil(length / SAMPLE));
    for (let part = 1; part <= parts; part += 1) {
      points.push([a[0] + ((b[0] - a[0]) * part) / parts, a[1] + ((b[1] - a[1]) * part) / parts]);
      along.push(along.at(-1)! + length / parts);
    }
  }
  const xs = points.map((point) => point[0]);
  const ys = points.map((point) => point[1]);
  return { points, along, box: { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) } };
}

function indexed(line: Line): IndexedLine {
  const cells = new Map<number, number[]>();
  line.points.forEach(([px, py], index) => {
    const key = cellKey(Math.floor(px / CELL), Math.floor(py / CELL));
    const list = cells.get(key);
    if (list === undefined) cells.set(key, [index]);
    else list.push(index);
  });
  return { ...line, cells };
}

function lineAt(line: Line, t: number): FlowPlace {
  const total = line.along.at(-1)!;
  const want = Math.min(1, Math.max(0, t)) * total;
  for (let index = 1; index < line.points.length; index += 1) {
    if (line.along[index]! >= want) {
      const span = line.along[index]! - line.along[index - 1]!;
      const f = span === 0 ? 0 : (want - line.along[index - 1]!) / span;
      const [a, b] = [line.points[index - 1]!, line.points[index]!];
      return { x: a[0] + (b[0] - a[0]) * f, y: a[1] + (b[1] - a[1]) * f };
    }
  }
  const last = line.points.at(-1)!;
  return { x: last[0], y: last[1] };
}

function distanceTo(box: FlowBounds, [x, y]: FlowPoint): number {
  const dx = Math.max(box.left - x, 0, x - box.right);
  const dy = Math.max(box.top - y, 0, y - box.bottom);
  return Math.hypot(dx, dy);
}

const inside = (box: FlowBounds, [x, y]: FlowPoint, margin = 0): boolean =>
  x > box.left - margin && x < box.right + margin && y > box.top - margin && y < box.bottom + margin;

/** A part of a step a road must keep clear of: its shape, or its words (a
 * caption, the dashed tag), which its own roads may cross if nothing else fits. */
interface Obstacle {
  readonly id: string;
  readonly box: FlowBounds;
  readonly words: boolean;
}

interface Placed {
  readonly edge: FlowEdge;
  readonly line: IndexedLine;
}

/** Whether a shape fits; how many lesser faults it has (it crosses its own
 * step's words, or its words sit on another road); and, judged in full, how
 * badly one that does not fit fails. */
interface Verdict {
  readonly fits: boolean;
  readonly faults: number;
  readonly trouble: number;
  readonly labelAt: number | null;
}

/** True when `line` runs beside `other` for longer than `RUN_MAX`, away from the steps they share. */
function runsAlong(line: Line, other: IndexedLine, shared: readonly FlowBounds[]): boolean {
  if (!overlaps(line.box, other.box, ROAD_APART)) return false;
  let run = 0;
  for (let index = 1; index < line.points.length; index += 1) {
    const p = line.points[index]!;
    if (shared.some((box) => inside(box, p, JOIN)) || !inside(other.box, p, ROAD_APART)) {
      run = 0;
      continue;
    }
    let best = Infinity;
    let at = -1;
    for (const k of nearPoints(other, p)) {
      const q = other.points[k]!;
      const d = Math.hypot(q[0] - p[0], q[1] - p[1]);
      if (d < best) {
        best = d;
        at = k;
      }
    }
    if (best >= ROAD_APART) {
      run = 0;
      continue;
    }
    const prev = line.points[index - 1]!;
    const [q0, q1] = [other.points[Math.max(0, at - 1)]!, other.points[Math.min(other.points.length - 1, at + 1)]!];
    const [ux, uy] = [p[0] - prev[0], p[1] - prev[1]];
    const [vx, vy] = [q1[0] - q0[0], q1[1] - q0[1]];
    const cos = Math.abs(ux * vx + uy * vy) / (Math.hypot(ux, uy) * Math.hypot(vx, vy) || 1);
    // Side by side, or on top of each other whichever way they head.
    if (cos < 0.9 && best >= SAMPLE) {
      run = 0;
      continue;
    }
    run += Math.hypot(ux, uy);
    if (run > RUN_MAX) return true;
  }
  return false;
}

interface RouteContext {
  readonly graph: FlowGraph;
  readonly places: ReadonlyMap<string, FlowPlace>;
  readonly geometry: FlowGeometry;
  readonly obstacles: readonly Obstacle[];
  readonly laneNames: readonly FlowBounds[];
  readonly placed: Placed[];
  readonly pills: FlowBounds[];
  /** Each corridor level's taken stretches, by side. */
  readonly corridors: Record<'top' | 'bottom', { readonly left: number; readonly right: number }[][]>;
}

/** Where along `line` a branch's words sit clear of every step, lane name and
 * other words; on no other road if it can. */
function pillSpot(context: RouteContext, label: string, line: Line, self: string): { readonly t: number; readonly onRoad: boolean } | null {
  const spots: number[] = [...PILL_SPOTS];
  for (let k = 1; k <= 18; k += 1) spots.push(0.5 - k * 0.025, 0.5 + k * 0.025);
  const reach = pillWidth(label) / 2 + PILL_CLEARANCE;
  const area = { left: line.box.left - reach, right: line.box.right + reach, top: line.box.top - reach, bottom: line.box.bottom + reach };
  const obstacles = [...context.obstacles.map((obstacle) => obstacle.box), ...context.laneNames, ...context.pills].filter((box) => overlaps(box, area));
  const clear = (box: FlowBounds): boolean => !obstacles.some((obstacle) => overlaps(box, obstacle, PILL_CLEARANCE));
  const onRoad = (box: FlowBounds): boolean => context.placed.some((placed) => {
    if (placed.edge.key === self || !overlaps(placed.line.box, box, ROAD_WIDTH / 2)) return false;
    for (let x = box.left; x <= box.right + CELL; x += CELL) {
      for (let y = box.top; y <= box.bottom + CELL; y += CELL) {
        if (nearPoints(placed.line, [Math.min(x, box.right), Math.min(y, box.bottom)]).some((k) => distanceTo(box, placed.line.points[k]!) < ROAD_WIDTH / 2)) return true;
      }
    }
    return false;
  });
  let loose: number | null = null;
  for (const t of spots) {
    const box = pillBounds(label, lineAt(line, t));
    if (!clear(box)) continue;
    if (!onRoad(box)) return { t, onRoad: false };
    loose ??= t;
  }
  return loose === null ? null : { t: loose, onRoad: true };
}

/** How a road's shape does. `full`: count every way it fails (to pick the
 * least bad when none fits), not just stop at the first. */
function judge(context: RouteContext, edge: FlowEdge, line: Line, full: boolean): Verdict {
  const fail = { fits: false, faults: 0, trouble: 1, labelAt: null } as const;
  let trouble = 0;
  const near = context.obstacles.filter((obstacle) => overlaps(obstacle.box, line.box, ROAD_CLEAR));
  const ownShapes = near.filter((obstacle) => !obstacle.words && (obstacle.id === edge.from || obstacle.id === edge.to)).map((obstacle) => obstacle.box);
  const crossed = new Set<string>();
  let wordsCrossed = false;
  for (const point of line.points) {
    if (ownShapes.some((box) => inside(box, point))) continue;
    for (const obstacle of near) {
      if (distanceTo(obstacle.box, point) >= ROAD_CLEAR) continue;
      if (obstacle.id !== edge.from && obstacle.id !== edge.to) {
        if (!full) return fail;
        crossed.add(obstacle.id);
      } else if (obstacle.words && inside(obstacle.box, point)) wordsCrossed = true;
    }
  }
  trouble += crossed.size * 10;
  for (const placed of context.placed) {
    const shared = [edge.from, edge.to].filter((id) => id === placed.edge.from || id === placed.edge.to)
      .flatMap((id) => context.obstacles.filter((obstacle) => obstacle.id === id && !obstacle.words).map((obstacle) => obstacle.box));
    if (runsAlong(line, placed.line, shared)) {
      if (!full) return fail;
      trouble += 5;
    }
  }
  const faults = wordsCrossed ? 1 : 0;
  if (edge.label === null) return { fits: trouble === 0, faults, trouble, labelAt: null };
  const spot = pillSpot(context, edge.label, line, edge.key);
  if (spot === null) return { fits: false, faults, trouble: trouble + 3, labelAt: null };
  return { fits: trouble === 0, faults: faults + (spot.onRoad ? 1 : 0), trouble, labelAt: spot.t };
}

/** The corridor level a road from `left` to `right` runs in: the nearest
 * level with that stretch free. */
function corridorLevel(context: RouteContext, side: 'top' | 'bottom', left: number, right: number): number {
  const levels = context.corridors[side];
  for (let level = 0; ; level += 1) {
    const taken = levels[level] ?? [];
    if (!taken.some((span) => span.left < right + ROAD_APART && span.right > left - ROAD_APART)) return level;
  }
}

/** The shapes a road may take, best first. */
function candidates(context: RouteContext, edge: FlowEdge, bands: readonly FlowLaneBand[], loopSideOf: 'top' | 'bottom'): FlowRoute[] {
  const { graph, places } = context;
  const from = graph.steps.get(edge.from)!;
  const to = graph.steps.get(edge.to)!;
  const [a, b] = [places.get(edge.from)!, places.get(edge.to)!];
  const exits = [...SLOTS];
  const enters = [...SLOTS];
  const shown = bands.filter((band) => band.height > 0);
  const ia = shown.findIndex((band) => band.id === laneOf(from));
  const ib = shown.findIndex((band) => band.id === laneOf(to));
  const routes: FlowRoute[] = [];
  if (!edge.back) {
    if (ia === ib) routes.push({ kind: 'line' });
    else {
      const natural = from.kind === 'decision' ? exitMode(graph, edge, places) : 'curve';
      const others = (['curve', 'turn', 'run'] as const).filter((kind) => kind !== natural && (kind !== 'turn' || from.kind === 'decision'));
      for (const shape of [natural, ...others]) {
        if (shape === 'run') for (const enter of enters) routes.push({ kind: 'run', enter });
        else routes.push({ kind: shape });
      }
      for (const exit of exits) routes.push({ kind: 'early', exit });
    }
  }
  // The gaps between the two lanes, the nearer to the start first, then the gaps outside them.
  const [lo, hi] = [Math.min(ia, ib), Math.max(ia, ib)];
  const gaps: number[] = [];
  if (ia === ib) {
    for (let k = 0; k < shown.length; k += 1) {
      if (ia + k < shown.length - 1) gaps.push(ia + k);
      if (ia - 1 - k >= 0) gaps.push(ia - 1 - k);
    }
  } else {
    const between = Array.from({ length: hi - lo }, (_, k) => lo + k);
    gaps.push(...(ia < ib ? between : between.reverse()));
    for (let k = 1; k < shown.length; k += 1) {
      if (lo - k >= 0) gaps.push(lo - k);
      if (hi - 1 + k < shown.length - 1) gaps.push(hi - 1 + k);
    }
  }
  const tracks = gaps.map((index): FlowTrack => ({ kind: 'gap', below: shown[index]!.id }));
  const nearer = (ia + ib) / 2 < (shown.length - 1) / 2 ? 'top' : 'bottom';
  const first = edge.back ? loopSideOf : nearer;
  const sides = [first, first === 'top' ? 'bottom' : 'top'] as const;
  // Every detour leaving and reaching the steps' middles first, then off
  // them; a way on tries the gaps before the corridors, a loop the corridors first.
  const pairs = exits.flatMap((exit) => enters.map((enter) => [exit, enter] as const))
    .sort((p, q) => Math.abs(p[0]) + Math.abs(p[1]) - (Math.abs(q[0]) + Math.abs(q[1])));
  const ring = (pair: readonly [number, number]): number => Math.max(Math.abs(pair[0]), Math.abs(pair[1]));
  for (const size of [...new Set(pairs.map(ring))]) {
    const some = pairs.filter((pair) => ring(pair) === size);
    const inGaps = tracks.flatMap((track) => some.map(([exit, enter]): FlowRoute => ({ kind: 'track', track, exit, enter })));
    const inCorridors = sides.flatMap((side) => some.map(([exit, enter]): FlowRoute => {
      const level = corridorLevel(context, side, Math.min(a.x + exit, b.x + enter), Math.max(a.x + exit, b.x + enter));
      return { kind: 'track', track: { kind: 'corridor', side, level }, exit, enter };
    }));
    routes.push(...(edge.back ? [...inCorridors, ...inGaps] : [...inGaps, ...inCorridors]));
  }
  return routes;
}

/** Every road's shape, and where its words go. */
function routeRoads(context: RouteContext, flow: BlueprintFlow, bands: readonly FlowLaneBand[]): ReadonlyMap<string, { readonly route: FlowRoute; readonly labelAt: number | null }> {
  const { graph, places } = context;
  const mainEdges = new Set(graph.main.slice(1).map((to, index) => edgeKey(graph.main[index]!, to)));
  const span = (edge: FlowEdge): number => Math.abs(places.get(edge.from)!.x - places.get(edge.to)!.x);
  const forward = graph.edges.filter((edge) => !edge.back);
  // The usual way first, so it keeps look A's shapes; then the other ways; then
  // the loops, the shortest first so loops that overlap nest.
  const queue = [
    ...forward.filter((edge) => mainEdges.has(edge.key)),
    ...forward.filter((edge) => !mainEdges.has(edge.key)),
    ...graph.edges.filter((edge) => edge.back).map((edge, index) => ({ edge, index }))
      .sort((x, y) => span(x.edge) - span(y.edge) || x.index - y.index).map(({ edge }) => edge),
  ];
  const chosen = new Map<string, { readonly route: FlowRoute; readonly labelAt: number | null }>();
  for (const edge of queue) {
    const a = places.get(edge.from)!;
    const b = places.get(edge.to)!;
    let best: { readonly route: FlowRoute; readonly line: Line; readonly faults: number; readonly labelAt: number | null } | null = null;
    const tried = candidates(context, edge, bands, edge.back ? loopSide(flow, graph, edge) : 'top');
    for (const route of tried) {
      const line = lineOf(routePath(route, a, b, context.geometry));
      const verdict = judge(context, edge, line, false);
      if (!verdict.fits) continue;
      if (best === null || verdict.faults < best.faults) best = { route, line, faults: verdict.faults, labelAt: verdict.labelAt };
      if (verdict.faults === 0) break;
    }
    // Nothing fits (a crowd of roads into one step): the shape that fails least.
    if (best === null) {
      let least = Infinity;
      for (const route of tried) {
        const line = lineOf(routePath(route, a, b, context.geometry));
        const verdict = judge(context, edge, line, true);
        if (verdict.trouble < least) {
          least = verdict.trouble;
          best = { route, line, faults: verdict.faults, labelAt: verdict.labelAt ?? (edge.label === null ? null : 0.5) };
        }
      }
    }
    const taken = best!;
    context.placed.push({ edge, line: indexed(taken.line) });
    const pill = edge.label === null || taken.labelAt === null ? null : pillBounds(edge.label, lineAt(taken.line, taken.labelAt));
    if (pill !== null) context.pills.push(pill);
    const route = taken.route;
    if (route.kind === 'track' && route.track.kind === 'corridor') {
      const xs = [a.x + route.exit, b.x + route.enter];
      const levels = context.corridors[route.track.side];
      while (levels.length <= route.track.level) levels.push([]);
      levels[route.track.level]!.push({ left: Math.min(...xs, pill?.left ?? Infinity), right: Math.max(...xs, pill?.right ?? -Infinity) });
    }
    chosen.set(edge.key, { route, labelAt: taken.labelAt });
  }
  return chosen;
}

/** The diagram for a flow: look A, the journey path. */
export function layoutFlow(flow: BlueprintFlow, behind: boolean): FlowLayout {
  const behindShown = behind && flow.steps.some((step) => step.behind);
  const graph = buildFlowGraph(flow, behindShown);
  // Laid out from y 0 first, then moved so everything drawn sits inside the drawing.
  const rawBands = laneBands(flow, behindShown, 0);
  const x = sweepX(graph);
  const rawPlaces = new Map<string, FlowPlace>();
  for (const id of graph.order) {
    const step = graph.steps.get(id)!;
    const band = rawBands.find((candidate) => candidate.id === laneOf(step))!;
    rawPlaces.set(id, { x: x.get(id)!, y: band.top + (step.behind ? BEHIND_STEP_Y : STEP_Y) });
  }
  const shownBands = rawBands.filter((band) => band.height > 0);
  const lanesBottom = Math.max(...shownBands.map((band) => band.top + band.height));
  const geometryOf = (bands: readonly FlowLaneBand[], dy: number): FlowGeometry => ({
    lanes: new Map(bands.map((band) => [band.id, { top: band.top, height: band.height }] as const)),
    corridorTop: dy - CORRIDOR_INSET,
    corridorBottom: dy + lanesBottom + CORRIDOR_INSET,
  });
  const context: RouteContext = {
    graph,
    places: rawPlaces,
    geometry: geometryOf(rawBands, 0),
    obstacles: graph.order.flatMap((id) => {
      const step = graph.steps.get(id)!;
      return stepBoxes(step).map((box, index) => ({ id, box: placedBounds(box, rawPlaces.get(id)!), words: index > 0 && step.kind !== 'decision' }));
    }),
    laneNames: shownBands.map(laneNameBounds),
    placed: [],
    pills: [],
    corridors: { top: [], bottom: [] },
  };
  const routes = routeRoads(context, flow, rawBands);

  // Everything drawn: steps, roads, words, lane names; the drawing holds it all.
  const boxes: FlowBounds[] = [
    ...context.obstacles.map((obstacle) => obstacle.box),
    ...context.pills,
    ...context.laneNames,
    ...context.placed.map((placed) => ({
      left: placed.line.box.left - ROAD_WIDTH / 2, right: placed.line.box.right + ROAD_WIDTH / 2,
      top: placed.line.box.top - ROAD_WIDTH / 2, bottom: placed.line.box.bottom + ROAD_WIDTH / 2,
    })),
  ];
  const minX = Math.min(...boxes.map((box) => box.left));
  const minY = Math.min(...boxes.map((box) => box.top));
  const dx = minX < EDGE - 4 ? EDGE - 4 - minX : 0;
  const dy = minY < 0 ? MARGIN - minY : LANE_TOP;
  const width = round1(Math.max(...boxes.map((box) => box.right)) + dx + RIGHT);
  const height = round1(Math.max(lanesBottom + LANE_GAP + 4, Math.max(...boxes.map((box) => box.bottom)) + MARGIN) + dy);
  const lanes = rawBands.map((band) => ({ ...band, top: band.top + dy }));
  const places = new Map([...rawPlaces].map(([id, place]) => [id, { x: place.x + dx, y: place.y + dy }] as const));
  const geometry = geometryOf(lanes, dy);
  const roads = graph.edges.map((edge): FlowRoad => {
    const { route, labelAt } = routes.get(edge.key)!;
    return { edge, route, path: routePath(route, places.get(edge.from)!, places.get(edge.to)!, geometry), labelAt };
  });
  return { graph, behind: behindShown, width, height, lanes, places, geometry, roads };
}

export type { FlowStepKind };
