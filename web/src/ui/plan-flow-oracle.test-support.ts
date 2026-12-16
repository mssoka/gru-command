/**
 * Test support for "How it works" (#693): an oracle that reads the diagram
 * as drawn (the SVG the part puts in the page, measured on its own, never
 * through the layout's boxes), a seeded generator of flows built from the
 * parser's rules, and the review's probe flows.
 */

import { parseBlueprintDocument, type BlueprintCardRef, type BlueprintDocument } from '../../../src/plans/blueprint-doc.js';

/** The oracle met a drawing, or was asked for a flow, it does not know. */
export class FlowOracleError extends Error {
  override readonly name = 'FlowOracleError';
}

// ── The oracle ──

type Point = readonly [number, number];

interface Box {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

/** A part of a step as drawn: a box, or a diamond (centre and half its width). */
type Region = { readonly kind: 'box'; readonly box: Box } | { readonly kind: 'diamond'; readonly cx: number; readonly cy: number; readonly half: number };

interface DrawnStep {
  readonly id: string;
  readonly regions: readonly Region[];
  /** Its body and shadow only: what sits in its lane. */
  readonly body: readonly Region[];
  /** A card's body, and where its words may go: right of a dashed step's coral edge. */
  readonly card: { readonly box: Box; readonly wordsFrom: number } | null;
  /** The words written on a card. */
  readonly words: readonly Box[];
}

interface DrawnRoad {
  readonly key: string;
  readonly from: string;
  readonly to: string;
  readonly points: readonly Point[];
  readonly box: Box;
  /** Its points by 4-unit cell. */
  readonly cells: ReadonlyMap<string, readonly Point[]>;
}

function drawnRoad(key: string, points: readonly Point[]): DrawnRoad {
  const [from, to] = key.split('>') as [string, string];
  const cells = new Map<string, Point[]>();
  for (const point of points) {
    const cell = `${Math.floor(point[0] / 4)},${Math.floor(point[1] / 4)}`;
    cells.set(cell, [...(cells.get(cell) ?? []), point]);
  }
  const xs = points.map((point) => point[0]);
  const ys = points.map((point) => point[1]);
  return { key, from, to, points, cells, box: { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) } };
}

/** Is a point of `road` within `within` (at most 4) of `point`? */
function nearRoad(road: DrawnRoad, point: Point, within: number): boolean {
  const [cx, cy] = [Math.floor(point[0] / 4), Math.floor(point[1] / 4)];
  for (let dx = -1; dx <= 1; dx += 1) {
    for (let dy = -1; dy <= 1; dy += 1) {
      if ((road.cells.get(`${cx + dx},${cy + dy}`) ?? []).some((other) => Math.hypot(other[0] - point[0], other[1] - point[1]) < within)) return true;
    }
  }
  return false;
}

interface DrawnPill {
  readonly key: string;
  readonly box: Box;
  readonly centre: Point;
}

/** This test's own estimate of the board's bold font, a little wider than the page's. */
export function measure(text: string, size: number, spacing = 0): number {
  let ems = 0;
  for (const character of text) {
    if (character === ' ') ems += 0.3;
    else if ('ijl|.,:;!\'’`'.includes(character)) ems += 0.32;
    else if ('ftrI()[]-'.includes(character)) ems += 0.44;
    else if ('mwMW'.includes(character)) ems += 0.94;
    else if (/[A-Z]/u.test(character)) ems += 0.74;
    else if (/[a-z0-9]/u.test(character)) ems += 0.61;
    else ems += 0.7;
    ems += spacing;
  }
  return ems * size;
}

const numbers = (text: string | null): number[] => (text ?? '').match(/-?\d+(?:\.\d+)?/gu)?.map(Number) ?? [];

function translateOf(element: Element): Point {
  const match = /translate\(\s*(-?[\d.]+)[ ,]+(-?[\d.]+)\s*\)/u.exec(element.getAttribute('transform') ?? '');
  return match === null ? [0, 0] : [Number(match[1]), Number(match[2])];
}

const num = (element: Element, name: string): number => Number(element.getAttribute(name) ?? '0');

/** A road's `d` as points at most 3 apart. */
export function pathPointsOf(d: string): Point[] {
  const tokens = d.match(/[MLQC]|-?\d+(?:\.\d+)?/gu) ?? [];
  const points: Point[] = [];
  let at: Point = [0, 0];
  let index = 0;
  const take = (): Point => {
    const point: Point = [Number(tokens[index]), Number(tokens[index + 1])];
    index += 2;
    return point;
  };
  const line = (to: Point): void => {
    const steps = Math.max(1, Math.ceil(Math.hypot(to[0] - at[0], to[1] - at[1]) / 3));
    for (let k = 1; k <= steps; k += 1) points.push([at[0] + ((to[0] - at[0]) * k) / steps, at[1] + ((to[1] - at[1]) * k) / steps]);
    at = to;
  };
  while (index < tokens.length) {
    const command = tokens[index]!;
    index += 1;
    if (command === 'M') {
      at = take();
      points.push(at);
    } else if (command === 'L') line(take());
    else if (command === 'Q' || command === 'C') {
      const controls = command === 'Q' ? [take()] : [take(), take()];
      const to = take();
      const from = at;
      const curve = (t: number): Point => {
        const u = 1 - t;
        if (controls.length === 1) {
          const [c] = controls as [Point];
          return [u * u * from[0] + 2 * u * t * c[0] + t * t * to[0], u * u * from[1] + 2 * u * t * c[1] + t * t * to[1]];
        }
        const [c1, c2] = controls as [Point, Point];
        return [
          u * u * u * from[0] + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t * t * t * to[0],
          u * u * u * from[1] + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t * t * t * to[1],
        ];
      };
      for (let k = 1; k <= 48; k += 1) line(curve(k / 48));
    } else throw new FlowOracleError(`a road's path has "${command}", which the oracle does not read`);
  }
  return points;
}

function textBoxes(text: Element, origin: Point, size: number): Box[] {
  const anchor = text.getAttribute('text-anchor');
  const lines = text.querySelectorAll('tspan').length > 0 ? [...text.querySelectorAll('tspan')] : [text];
  return lines.map((line) => {
    const width = measure(line.textContent ?? '', size);
    const x = origin[0] + num(line, 'x');
    const y = origin[1] + (line === text ? num(text, 'y') : num(line, 'y'));
    const left = anchor === 'middle' ? x - width / 2 : x;
    return { left: left - 2, right: left + width + 2, top: y - size * 0.82, bottom: y + size * 0.24 };
  });
}

function stepsDrawn(svg: Element): DrawnStep[] {
  return [...svg.querySelectorAll<SVGGElement>('.plan-flow__node[data-step]')].filter((node) => node.style.display !== 'none').map((node) => {
    const at = translateOf(node);
    const regions: Region[] = [];
    let card: DrawnStep['card'] = null;
    for (const shape of node.querySelectorAll('.plan-flow__body, .plan-flow__shadow')) {
      if (shape.tagName.toLowerCase() === 'rect') {
        const [x, y] = [at[0] + num(shape, 'x'), at[1] + num(shape, 'y')];
        const box = { left: x, right: x + num(shape, 'width'), top: y, bottom: y + num(shape, 'height') };
        regions.push({ kind: 'box', box });
        if (shape.classList.contains('plan-flow__body')) {
          // A dashed step's coral edge: its path starts at the card's left and is 14 wide.
          const edge = node.querySelector('.plan-flow__unsure-edge');
          card = { box, wordsFrom: edge === null ? box.left : at[0] + numbers(edge.getAttribute('d'))[0]! + 14 };
        }
      } else if (shape.tagName.toLowerCase() === 'circle') {
        const [cx, cy, r] = [at[0] + num(shape, 'cx'), at[1] + num(shape, 'cy'), num(shape, 'r')];
        regions.push({ kind: 'box', box: { left: cx - r, right: cx + r, top: cy - r, bottom: cy + r } });
      } else {
        const values = numbers(shape.getAttribute('d'));
        const xs = values.filter((_, k) => k % 2 === 0);
        const ys = values.filter((_, k) => k % 2 === 1);
        const [cx, cy] = [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
        regions.push({ kind: 'diamond', cx: at[0] + cx, cy: at[1] + cy, half: Math.max(...xs) - cx });
      }
    }
    const body = [...regions];
    const words = card === null ? [] : [
      ...[...node.querySelectorAll('.plan-flow__title')].flatMap((title) => textBoxes(title, at, 13.5)),
      ...[...node.querySelectorAll('.plan-flow__sub')].flatMap((sub) => textBoxes(sub, at, 11.5)),
    ];
    const tag = node.querySelector('.plan-flow__tag');
    if (tag !== null) {
      const [tx, ty] = translateOf(tag);
      const rect = tag.querySelector('rect')!;
      const [x, y] = [at[0] + tx + num(rect, 'x'), at[1] + ty + num(rect, 'y')];
      regions.push({ kind: 'box', box: { left: x, right: x + num(rect, 'width'), top: y, bottom: y + num(rect, 'height') } });
    }
    for (const caption of node.querySelectorAll('.plan-flow__cap')) for (const box of textBoxes(caption, at, 12)) regions.push({ kind: 'box', box });
    return { id: node.dataset['step']!, regions, body, card, words };
  });
}

function boxDistance(box: Box, [x, y]: Point): number {
  return Math.hypot(Math.max(box.left - x, 0, x - box.right), Math.max(box.top - y, 0, y - box.bottom));
}

function regionDistance(region: Region, point: Point): number {
  if (region.kind === 'box') return boxDistance(region.box, point);
  return Math.max(0, (Math.abs(point[0] - region.cx) + Math.abs(point[1] - region.cy) - region.half) / Math.SQRT2);
}

const boxOf = (region: Region): Box => region.kind === 'box'
  ? region.box
  : { left: region.cx - region.half, right: region.cx + region.half, top: region.cy - region.half, bottom: region.cy + region.half };

const boxesOverlap = (a: Box, b: Box): boolean => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/** A box against a region: a diamond is met only where its corners reach. */
function regionMeets(region: Region, box: Box): boolean {
  if (region.kind === 'box') return boxesOverlap(region.box, box);
  const x = Math.max(box.left, Math.min(region.cx, box.right));
  const y = Math.max(box.top, Math.min(region.cy, box.bottom));
  return Math.abs(x - region.cx) + Math.abs(y - region.cy) < region.half;
}

/** A road keeps this far from a step it does not join: half its width, less a little. */
export const ORACLE_ROAD_CLEAR = 10;
/** Two roads closer than this run on top of each other. */
const ORACLE_SAME = 3;
/** Two steps closer than this read as one. */
export const ORACLE_STEPS_APART = 12;
/** A road shows at least this much of itself between its two steps. */
export const ORACLE_ROAD_SEEN = 14;
/** A card's words keep this far inside it. */
export const ORACLE_WORDS_IN = 5;
/** ... for longer than this, away from a step they both join. */
const ORACLE_RUN = 30;

/**
 * What is wrong with the diagram as drawn in `root`: steps on steps or too
 * close to read apart, a step out of its lane, a card's words past its edge
 * (or a dashed step's coral edge), a road through a step it does not join
 * or hidden between its two, two roads on top of each other, a branch's
 * words hidden or off their road, anything off the drawing.
 */
export function drawnProblems(root: Element): string[] {
  const svg = root.querySelector<SVGSVGElement>('.plan-flow__svg');
  if (svg === null) return ['no diagram drawn'];
  const [, , width, height] = numbers(svg.getAttribute('viewBox'));
  const steps = stepsDrawn(svg);
  const roads: DrawnRoad[] = [...svg.querySelectorAll<SVGPathElement>('.plan-flow__road--base[data-edge]')]
    .map((path) => drawnRoad(path.dataset['edge']!, pathPointsOf(path.getAttribute('d') ?? '')));
  const pills: DrawnPill[] = [...svg.querySelectorAll<SVGGElement>('.plan-flow__pill[data-edge]')].map((pill) => {
    const centre = translateOf(pill);
    const rect = pill.querySelector('rect.plan-flow__pill-face')!;
    const [x, y] = [centre[0] + num(rect, 'x'), centre[1] + num(rect, 'y')];
    return { key: pill.dataset['edge']!, centre, box: { left: x, right: x + num(rect, 'width'), top: y, bottom: y + num(rect, 'height') } };
  });
  const names: { readonly name: string; readonly box: Box }[] = [...svg.querySelectorAll<SVGTextElement>('.plan-flow__lane-name')]
    .filter((name) => (name.parentElement as unknown as SVGGElement).style.display !== 'none')
    .map((name) => {
      const [x, y] = [num(name, 'x'), num(name, 'y')];
      return { name: name.textContent ?? '', box: { left: x, right: x + measure(name.textContent ?? '', 11, 0.18), top: y - 9, bottom: y + 3 } };
    });
  const found: string[] = [];
  const stepOf = new Map(steps.map((step) => [step.id, step] as const));

  const grown = (box: Box, by: number): Box => ({ left: box.left - by, right: box.right + by, top: box.top - by, bottom: box.bottom + by });
  steps.forEach((a, index) => {
    for (const b of steps.slice(index + 1)) {
      if (a.regions.some((ra) => b.regions.some((rb) => regionMeets(ra, boxOf(rb)) && regionMeets(rb, boxOf(ra))))) found.push(`step ${a.id} is on step ${b.id}`);
      else if (a.regions.some((ra) => b.regions.some((rb) => regionMeets(ra, grown(boxOf(rb), ORACLE_STEPS_APART)) && regionMeets(rb, grown(boxOf(ra), ORACLE_STEPS_APART))))) {
        found.push(`step ${a.id} is within ${ORACLE_STEPS_APART} of step ${b.id}`);
      }
    }
  });

  // Each step sits inside one lane, shadow and all.
  const bands = [...svg.querySelectorAll<SVGRectElement>('.plan-flow__lane-bg')]
    .filter((rect) => (rect.parentElement as unknown as SVGGElement).style.display !== 'none')
    .map((rect) => ({ top: num(rect, 'y'), bottom: num(rect, 'y') + num(rect, 'height') }));
  for (const step of steps) {
    const box = step.body.map(boxOf).reduce((all, one) => ({ left: Math.min(all.left, one.left), right: Math.max(all.right, one.right), top: Math.min(all.top, one.top), bottom: Math.max(all.bottom, one.bottom) }));
    if (!bands.some((band) => box.top >= band.top && box.bottom <= band.bottom)) found.push(`step ${step.id} is not inside a lane`);
  }

  // A card's words stay inside it.
  for (const step of steps) {
    if (step.card === null) continue;
    const { box, wordsFrom } = step.card;
    if (step.words.some((words) => words.left < wordsFrom + ORACLE_WORDS_IN || words.right > box.right - ORACLE_WORDS_IN || words.top < box.top || words.bottom > box.bottom)) {
      found.push(`the words on step ${step.id} run past its edge`);
    }
  }

  // A road shows between its two steps.
  for (const road of roads) {
    const ends = [road.from, road.to].flatMap((id) => stepOf.get(id)?.regions ?? []);
    const clear = (point: Point): boolean => ends.every((region) => regionDistance(region, point) > 1);
    let seen = 0;
    for (let k = 1; k < road.points.length; k += 1) {
      const [a, b] = [road.points[k - 1]!, road.points[k]!];
      if (clear(a) && clear(b)) seen += Math.hypot(b[0] - a[0], b[1] - a[1]);
    }
    if (seen < ORACLE_ROAD_SEEN) found.push(`road ${road.key} shows only ${Math.round(seen)} between its steps`);
  }
  for (const road of roads) {
    for (const step of steps) {
      if (step.id === road.from || step.id === road.to) continue;
      const regions = step.regions.filter((region) => boxesOverlap(grown(boxOf(region), ORACLE_ROAD_CLEAR), road.box));
      if (regions.length > 0 && road.points.some((point) => regions.some((region) => regionDistance(region, point) < ORACLE_ROAD_CLEAR))) {
        found.push(`road ${road.key} runs through step ${step.id}`);
      }
    }
  }

  roads.forEach((a, index) => {
    for (const b of roads.slice(index + 1)) {
      if (!boxesOverlap(grown(a.box, ORACLE_SAME), b.box)) continue;
      const shared = [a.from, a.to].filter((id) => id === b.from || id === b.to).flatMap((id) => stepOf.get(id)?.regions ?? []);
      let run = 0;
      for (let k = 1; k < a.points.length; k += 1) {
        const point = a.points[k]!;
        const near = nearRoad(b, point, ORACLE_SAME) && !shared.some((region) => regionDistance(region, point) < 30);
        run = near ? run + Math.hypot(point[0] - a.points[k - 1]![0], point[1] - a.points[k - 1]![1]) : 0;
        if (run > ORACLE_RUN) {
          found.push(`road ${a.key} runs on road ${b.key}`);
          break;
        }
      }
    }
  });

  // Every way out of a decision carries its words.
  const decisions = new Set(steps.filter((step) => step.regions.some((region) => region.kind === 'diamond')).map((step) => step.id));
  for (const road of roads) {
    const pill = pills.find((candidate) => candidate.key === road.key);
    if (decisions.has(road.from) && (pill === undefined || (svg.querySelector(`.plan-flow__pill[data-edge="${road.key}"] text`)?.textContent ?? '') === '')) {
      found.push(`road ${road.key} lost its words`);
    }
  }
  pills.forEach((pill, index) => {
    for (const step of steps) if (step.regions.some((region) => regionMeets(region, pill.box))) found.push(`the words on ${pill.key} are under step ${step.id}`);
    for (const name of names) if (boxesOverlap(pill.box, name.box)) found.push(`the words on ${pill.key} are on the lane name ${name.name}`);
    for (const other of pills.slice(index + 1)) if (boxesOverlap(pill.box, other.box)) found.push(`the words on ${pill.key} are on the words on ${other.key}`);
    const road = roads.find((candidate) => candidate.key === pill.key);
    if (road === undefined || !road.points.some((point) => Math.hypot(point[0] - pill.centre[0], point[1] - pill.centre[1]) < 2.5)) found.push(`the words on ${pill.key} are off their road`);
  });

  const off = (box: Box): boolean => box.left < 0 || box.top < 0 || box.right > width! || box.bottom > height!;
  for (const step of steps) if (step.regions.some((region) => off(boxOf(region)))) found.push(`step ${step.id} is off the drawing`);
  for (const pill of pills) if (off(pill.box)) found.push(`the words on ${pill.key} are off the drawing`);
  for (const name of names) if (off(name.box)) found.push(`the lane name ${name.name} is off the drawing`);
  for (const road of roads) {
    if (road.points.some(([x, y]) => off({ left: x - 12, right: x + 12, top: y - 12, bottom: y + 12 }))) found.push(`road ${road.key} is off the drawing`);
  }
  return found;
}

// ── Flows to draw ──

/** A seeded source of numbers in [0, 1) (mulberry32): the same seed, the same flow. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = [
  'the', 'app', 'sends', 'a', 'reminder', 'you', 'tick', 'it', 'off', 'your', 'partner', 'gets', 'nudge', 'list', 'syncs', 'shop',
  'signal', 'order', 'van', 'books', 'packs', 'calls', 'customer', 'checks', 'stock', 'oat', 'milk', 'bread', 'rises', 'oven',
  'Saturday', 'Monday', 'exercises', 'physio', 'weekly', 'W', 'mmm',
] as const;
const ICONS = ['flag', 'list', 'check', 'phone', 'clock', 'bell', 'basket', 'van', 'message', null] as const;

type RawStep = Record<string, unknown>;

/** The shapes the generator builds, so a test can see each one came up. */
export const FLOW_SHAPES = ['ways-2', 'ways-3', 'nested', 'skip-ahead', 'side-end', 'loop', 'behind', 'dashed', 'six-lanes', 'usual-listed-later'] as const;
export type FlowShape = (typeof FLOW_SHAPES)[number];

export interface GeneratedFlow {
  readonly seed: number;
  readonly shapes: ReadonlySet<FlowShape>;
  readonly document: BlueprintDocument;
  readonly cards: readonly BlueprintCardRef[];
}

/** A document's raw shape around a flow, as Margo sends it. */
export function documentWith(flow: unknown): Record<string, unknown> {
  return { shape: 'drafting', sections: { what: 'w', who: 'w', done: 'd', scope: 's' }, requirements: [], assumptions: [], ideas: [], flow };
}

/**
 * A flow GC accepts, built from the parser's rules from one seed: 1 to 6
 * lanes (an app lane or none); decisions of 2 or 3 ways that meet again,
 * nested; a decision whose side way skips ahead in its own lane; side
 * trips to an end of their own; loops back; behind-the-scenes and dashed
 * steps; titles, lane names and branch words short and long.
 */
export function generateFlow(seed: number): GeneratedFlow {
  const random = seeded(seed);
  const chance = (p: number): boolean => random() < p;
  const int = (lo: number, hi: number): number => lo + Math.floor(random() * (hi - lo + 1));
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const words = (min: number, max: number, cap: number): string => {
    const count = int(min, max);
    const text = Array.from({ length: count }, () => pick(WORDS)).join(' ');
    return `${text[0]!.toUpperCase()}${text.slice(1)}`.slice(0, cap).trim();
  };
  const shapes = new Set<FlowShape>();
  const laneCount = int(1, 6);
  if (laneCount === 6) shapes.add('six-lanes');
  const appAt = chance(0.75) ? int(0, laneCount - 1) : -1;
  const lanes = Array.from({ length: laneCount }, (_, k) => ({ id: `l${k}`, name: chance(0.15) ? words(5, 9, 40) : words(1, 3, 40), ...(k === appAt ? { app: true } : {}) }));
  const laneIds = lanes.map((lane) => lane.id);
  const steps: RawStep[] = [];
  const cards: BlueprintCardRef[] = [];
  let count = 0;
  const newId = (): string => `s${(count += 1)}`;
  const title = (): string => (chance(0.12) ? words(8, 14, 60) : words(1, 5, 60));
  const laneOf = (target: string): string | null => (steps.find((step) => step.id === target)?.['lane'] as string | undefined) ?? null;
  const full = (): boolean => steps.length >= 30;

  const plain = (next: string, lane: string = pick(laneIds)): string => {
    const id = newId();
    const extra: RawStep = {};
    if (chance(0.15)) {
      const key = `card-${id}`;
      cards.push({ key, status: 'open' });
      extra['unsure'] = key;
      shapes.add('dashed');
    } else if (chance(0.3)) extra['sub'] = words(1, 6, 60);
    steps.push({ id, lane, kind: 'step', title: title(), icon: pick(ICONS), next, ...extra });
    return id;
  };
  const behind = (next: string): string => {
    const id = newId();
    steps.push({ id, kind: 'step', behind: true, title: title(), next });
    shapes.add('behind');
    return id;
  };
  const labels = (howMany: number): string[] => {
    const found: string[] = [];
    while (found.length < howMany) {
      const label = chance(0.15) ? words(4, 7, 30) : words(1, 2, 30);
      if (!found.includes(label)) found.push(label);
    }
    return found;
  };
  /** Is every step from `entry` up to `until` behind the scenes? */
  const allBehind = (entry: string, until: string): boolean => {
    for (let at = entry; at !== until;) {
      const step = steps.find((candidate) => candidate.id === at)!;
      if (step['behind'] !== true) return false;
      at = step['next'] as string;
    }
    return true;
  };
  const decision = (lane: string, ways: readonly string[], usual: number): string => {
    const id = newId();
    const said = labels(ways.length);
    if (usual > 0) shapes.add('usual-listed-later');
    steps.push({ id, lane, kind: 'decision', title: title(), icon: pick(ICONS), branches: ways.map((to, k) => ({ label: said[k]!, to, side: k !== usual })) });
    return id;
  };

  const block = (next: string, depth: number): string => {
    if (full()) return plain(next);
    const roll = random();
    if (roll < 0.25) return chance(0.25) ? behind(next) : plain(next);
    if (roll < 0.5) {
      // A decision of 2 or 3 ways that meet again at `next`.
      const ways: string[] = [];
      const many = chance(0.3) ? 3 : 2;
      shapes.add(many === 3 ? 'ways-3' : 'ways-2');
      let direct = false;
      for (let k = 0; k < many; k += 1) {
        if (!direct && chance(0.3)) {
          direct = true;
          ways.push(next);
          continue;
        }
        let entry = next;
        for (let j = int(1, 2); j > 0; j -= 1) {
          if (depth < 2 && chance(0.25)) {
            shapes.add('nested');
            entry = block(entry, depth + 1);
          } else entry = chance(0.2) ? behind(entry) : plain(entry);
        }
        if (allBehind(entry, next)) entry = plain(entry);
        ways.push(entry);
      }
      return decision(pick(laneIds), ways, int(0, many - 1));
    }
    if (roll < 0.65) {
      // A decision whose side way skips ahead in its own lane.
      const lane = laneOf(next) ?? pick(laneIds);
      let usual = next;
      for (let j = int(1, 2); j > 0; j -= 1) usual = plain(usual, lane);
      shapes.add('skip-ahead');
      return chance(0.5) ? decision(lane, [usual, next], 0) : decision(lane, [next, usual], 1);
    }
    if (roll < 0.8) {
      // A side trip to an end of its own.
      const end = newId();
      steps.push({ id: end, lane: pick(laneIds), kind: 'end', title: title() });
      let side = end;
      for (let j = int(1, 2); j > 0; j -= 1) side = plain(side);
      shapes.add('side-end');
      return decision(pick(laneIds), [next, side], 0);
    }
    // A loop: a step, maybe more, then a decision that can go back to it.
    const target = newId();
    shapes.add('loop');
    const asks = decision(pick(laneIds), [next, target], 0);
    let entry = asks;
    for (let j = int(0, 2); j > 0; j -= 1) entry = chance(0.25) ? behind(entry) : plain(entry);
    steps.push({ id: target, lane: pick(laneIds), kind: 'step', title: title(), icon: pick(ICONS), next: entry });
    return target;
  };

  const end = newId();
  steps.push({ id: end, lane: pick(laneIds), kind: 'end', title: title() });
  let entry = end;
  for (let k = int(1, 8); k > 0 && !full(); k -= 1) entry = block(entry, 0);
  steps.push({ id: newId(), lane: pick(laneIds), kind: 'start', title: chance(0.25) ? words(6, 12, 60) : words(1, 3, 60), next: entry });
  const document = parseBlueprintDocument(documentWith({ lanes, steps: steps.reverse() }), { previous: null, cards });
  return { seed, shapes, document, cards };
}

/** The flows the first review drew by hand (round 1 of #701), each a case the layout got wrong. */
export const PROBE_FLOWS: Readonly<Record<string, unknown>> = {
  'a': { lanes: [{ id: 'you', name: 'You' }, { id: 'partner', name: 'Your partner' }, { id: 'app', name: 'The app', app: true }], steps: [{ id: 'start', lane: 'app', kind: 'start', title: 'A new order arrives', next: 'd' }, { id: 'd', lane: 'app', kind: 'decision', title: 'In stock?', icon: 'basket', branches: [{ label: 'Yes', to: 'm', side: false }, { label: 'No', to: 'b', side: true }]}, { id: 'm', lane: 'partner', kind: 'step', title: 'Your partner packs it', icon: 'basket', next: 'n' }, { id: 'n', lane: 'app', kind: 'step', title: 'The app books a van', icon: 'van', next: 'e1' }, { id: 'e1', lane: 'app', kind: 'end', title: 'On its way' }, { id: 'b', lane: 'you', kind: 'step', title: 'You call the customer', icon: 'phone', next: 'e2' }, { id: 'e2', lane: 'you', kind: 'end', title: 'Order cancelled' }]},
  'd': { lanes: [{ id: 'you', name: 'You' }, { id: 'partner', name: 'Your partner' }, { id: 'app', name: 'The app', app: true }], steps: [{ id: 'start', lane: 'you', kind: 'start', title: 'You place an order', next: 'd1' }, { id: 'd1', lane: 'you', kind: 'decision', title: 'Paid online?', icon: 'check', branches: [{ label: 'Online', to: 'd2', side: false }, { label: 'Cash', to: 'b1', side: true }]}, { id: 'd2', lane: 'app', kind: 'decision', title: 'Card OK?', icon: 'server', branches: [{ label: 'OK', to: 'c1', side: false }, { label: 'Retry', to: 'dd', side: true }, { label: 'Refused', to: 'e1', side: true }]}, { id: 'c1', lane: 'app', kind: 'step', title: 'The app confirms', icon: 'done', next: 'end' }, { id: 'dd', lane: 'partner', kind: 'step', title: 'Your partner calls them', icon: 'phone', next: 'end' }, { id: 'e1', lane: 'you', kind: 'step', title: 'You get an email', icon: 'message', next: 'end2' }, { id: 'b1', lane: 'partner', kind: 'step', title: 'Your partner takes cash', icon: 'basket', next: 'end' }, { id: 'end', lane: 'app', kind: 'end', title: 'Order placed' }, { id: 'end2', lane: 'you', kind: 'end', title: 'No order' }]},
  'e2': { lanes: [{ id: 'you', name: 'You' }, { id: 'app', name: 'The app', app: true }], steps: [{ id: 'start', lane: 'you', kind: 'start', title: 'Dough is mixed', next: 'a' }, { id: 'a', lane: 'you', kind: 'step', title: 'You knead it', icon: 'oven', next: 'b' }, { id: 'b', lane: 'you', kind: 'step', title: 'It rises', icon: 'clock', next: 'd1' }, { id: 'd1', lane: 'you', kind: 'decision', title: 'Risen?', icon: 'eye', branches: [{ label: 'Yes', to: 'c', side: false }, { label: 'Knead again', to: 'a', side: true }]}, { id: 'c', lane: 'you', kind: 'step', title: 'You bake it', icon: 'oven', next: 'd2' }, { id: 'd2', lane: 'you', kind: 'decision', title: 'Done?', icon: 'check', branches: [{ label: 'Yes', to: 'end', side: false }, { label: 'Let it rise', to: 'b', side: true }]}, { id: 'end', lane: 'you', kind: 'end', title: 'Bread' }]},
  'h': { lanes: [{ id: 'you', name: 'You' }, { id: 'partner', name: 'Your partner' }, { id: 'app', name: 'The app', app: true }], steps: [{ id: 'start', lane: 'you', kind: 'start', title: 'You open the app', next: 'd' }, { id: 'd', lane: 'you', kind: 'decision', title: 'Signal?', icon: 'signal', branches: [{ label: 'Yes, there is a signal now', to: 'a', side: false }, { label: 'No signal for a long while', to: 'b', side: true }]}, { id: 'a', lane: 'you', kind: 'step', title: 'You tick it off', icon: 'check', next: 'end' }, { id: 'b', lane: 'app', kind: 'step', title: 'The app holds it', icon: 'clock', next: 'end' }, { id: 'end', lane: 'you', kind: 'end', title: 'Done' }]},
  'h2': { lanes: [{ id: 'you', name: 'You' }, { id: 'partner', name: 'Your partner' }, { id: 'app', name: 'The app', app: true }], steps: [{ id: 'start', lane: 'you', kind: 'start', title: 'Your partner opens the shared pantry list', next: 'd' }, { id: 'd', lane: 'you', kind: 'decision', title: 'Signal?', icon: 'signal', branches: [{ label: 'Yes, there is a signal now', to: 'a', side: false }, { label: 'No signal for a long while', to: 'b', side: true }]}, { id: 'a', lane: 'you', kind: 'step', title: 'You tick it off', icon: 'check', next: 'end' }, { id: 'b', lane: 'app', kind: 'step', title: 'The app holds it', icon: 'clock', next: 'end' }, { id: 'end', lane: 'you', kind: 'end', title: 'Done' }]},
  'j1-orig': { lanes: [{ id: 'you', name: 'You' }, { id: 'partner', name: 'Your partner' }, { id: 'app', name: 'The app', app: true }], steps: [{ id: 'start', lane: 'you', kind: 'start', title: 'You open the app', next: 'd' }, { id: 'd', lane: 'you', kind: 'decision', title: 'Is it a weekday?', icon: 'calendar', branches: [{ label: 'Weekday', to: 'a', side: false }, { label: 'Weekend', to: 'b', side: true }]}, { id: 'a', lane: 'app', kind: 'step', title: 'The app sends a reminder', icon: 'bell', next: 'end' }, { id: 'b', lane: 'partner', kind: 'step', title: 'Your partner gets a nudge', icon: 'message', next: 'end' }, { id: 'end', lane: 'you', kind: 'end', title: 'Done for the day' }]},
  'j1': { lanes: [{ id: 'you', name: 'You' }, { id: 'partner', name: 'Your partner' }, { id: 'app', name: 'The app', app: true }], steps: [{ id: 'start', lane: 'you', kind: 'start', title: 'You open the app', next: 'd' }, { id: 'd', lane: 'you', kind: 'decision', title: 'Is it a weekday?', icon: 'calendar', branches: [{ label: 'Weekday', to: 'a', side: false }, { label: 'Weekend', to: 'b', side: true }]}, { id: 'a', lane: 'app', kind: 'step', title: 'The app sends a reminder', icon: 'bell', next: 'end' }, { id: 'b', lane: 'partner', kind: 'step', title: 'Your partner gets a nudge', icon: 'message', next: 'end' }, { id: 'end', lane: 'you', kind: 'end', title: 'Done for the day' }]},
  'j1b': { lanes: [{ id: 'you', name: 'You' }, { id: 'partner', name: 'Your partner' }, { id: 'app', name: 'The app', app: true }], steps: [{ id: 'start', lane: 'you', kind: 'start', title: 'You open the app', next: 'd' }, { id: 'd', lane: 'you', kind: 'decision', title: 'Is it a weekday?', icon: 'calendar', branches: [{ label: 'Weekday', to: 'a', side: true }, { label: 'Weekend', to: 'b', side: true }]}, { id: 'a', lane: 'app', kind: 'step', title: 'The app sends a reminder', icon: 'bell', next: 'end' }, { id: 'b', lane: 'partner', kind: 'step', title: 'Your partner gets a nudge', icon: 'message', next: 'end' }, { id: 'end', lane: 'you', kind: 'end', title: 'Done for the day' }]},
};

export function probeDocument(name: string): BlueprintDocument {
  const flow = PROBE_FLOWS[name];
  if (flow === undefined) throw new FlowOracleError(`no probe flow "${name}"`);
  return parseBlueprintDocument(documentWith(flow), { previous: null, cards: [] });
}
