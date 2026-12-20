/**
 * "How it works": the flow diagram at the top of the Blueprint (#693 phase
 * 2, the 2026-12-16 ruling; docs/PLAN-ROOM.md "How it works"). Look A, the
 * journey path: a lane for each of the plan's people, the app's lane, and
 * behind the scenes (off by default); the steps along one road, with
 * icons. It is the one diagram, in two places. In the Blueprint's column
 * it is a picture with a "⤢ Expand" button (a tap anywhere on it opens it
 * too): fitted to the column's width, and in a chapter that fits the window
 * as large as the chapter's free height allows, keeping its shape, so its
 * words read there (wider than the column it moves sideways by ‹ and ›;
 * MAX_SCALE). The large
 * view is the same diagram moved into a layer over the whole window: a
 * modal dialog with Play, the switch and the step's panel, 340 px beside
 * the road (on a phone it fills the screen and swipes sideways). The
 * deck's end screen ("See how … works") opens the large view straight away.
 *
 * - **Tap a step** (one Tab stop for them all, the arrows between) to open its panel: what
 *   happens, and what decided it. An answer shows "Your answer to …" with
 *   **Change my answer**, which opens the deck at that card; an assumption
 *   says Margo assumed it, with **Open it in What Margo assumed**, which
 *   puts the large view away and opens its panel there. A dashed step
 *   reads "Margo isn't sure" with **Answer it** (the deck again), and is
 *   drawn solid, "You chose: …", as soon as its card is answered. Changing
 *   an answer wakes Margo like any other card answer. **Change this step** and **Ask Margo about
 *   this step** write to her about the step (`about: {kind: 'step'}`),
 *   which does.
 * - **Your answer is newer.** A step whose `decidedBy` card has an answer
 *   newer than the revision (GC decides it: `changedSinceBlueprint`) says
 *   so in the build plan's one sentence: "Your answer to “…” is newer than
 *   this version. “…” was drawn without it, so Margo redraws it." (the last clause only while the plan is open). A change that only behind-the-scenes steps rest
 *   on marks the switch while those steps are hidden.
 * - **Play** walks the usual way; at a decision it waits for the owner to
 *   pick the way on.
 * - **An earlier version.** While the Blueprint shows one, the diagram
 *   draws that version's flow (`view.latest` set), to read only: it says
 *   which version it is, and nothing on it changes the plan. What the owner
 *   typed on the latest is kept for it.
 * - **Motion.** A redraw glides from the old layout to the new one: steps
 *   move by transform and grow or shrink in place, and the roads follow
 *   them; nothing fades. Play's marker moves by transform. With reduced
 *   motion asked for, everything is simply there.
 *
 * The part keeps its elements from one read of the plan to the next, in
 * either place: the open panel, typed words, the Play position and the
 * switch survive a read. Words typed on a step Margo then takes out stay on
 * show under the heading, with the step's name, until the owner puts them away.
 * The layout is ../lib/plan-flow-layout.ts; Play is ../lib/plan-flow-play.ts.
 *
 * Two layers. `FlowDiagram` is the diagram with only a flow: the drawing,
 * the large view, Play, the step's panel as a frame, the keys and the
 * screen reader's words. It asks its layer what a step looks like, the
 * heading, what the panel says and what goes round the road. `BlueprintFlow`
 * is the Blueprint's layer: the plan's cards and assumptions, its versions,
 * Margo's words and the deck. Gru's drawings (./gru-flow.ts) are the other.
 */

import '../styles/plan-flow.css';
import type { BlueprintDocument, BlueprintFlow as Flow, FlowLane, FlowStep, FlowStepIcon } from '../../../src/plans/blueprint-doc.js';
import { joinNames } from '../../../src/plans/build-plan.js';
import { PLANNER_NAME, PLAN_MESSAGE_MAX_CHARS, describeAnswer } from '../lib/plan-deck.js';
import {
  BEHIND_STEP_SIZE,
  DASHED_TAG,
  DASHED_TAG_WIDTH,
  DIAMOND,
  END_CAPTION_LINE,
  END_CAPTION_Y,
  END_RADIUS,
  LANE_NAME_X,
  laneNameBox,
  PILL_HEIGHT,
  START_CAPTION_Y,
  START_RADIUS,
  STEP_SIZE,
  edgeKey,
  layoutFlow,
  pathData,
  pathLength,
  pillWidth,
  pointAlong,
  routePath,
  stepBounds,
  stepText,
  type FlowGeometry,
  type FlowGraph,
  type FlowLayout,
  type FlowPath,
  type FlowRoad,
} from '../lib/plan-flow-layout.js';
import { PLAY_IDLE, keepPlay, playNext, playPick, type FlowPlay } from '../lib/plan-flow-play.js';
import type { PlanViewQuestionJson } from '../lib/plan-client.js';
import type { BlueprintLeftovers, BlueprintPart, BlueprintPartHandle, BlueprintView } from './plan-blueprint.js';
import { el } from './dom.js';

/** A redraw's glide, and Play's pause on each step. */
export const FLOW_GLIDE_MS = 560;
export const FLOW_DWELL_MS = 1250;
/** How big the diagram is drawn. In the Blueprint's column: fitted to its
 * width, however small (the demo's desktop rule), and in a chapter that fits
 * the window as large as its free height allows, keeping its shape, so its
 * words read without Expand (owner 2026-12-19); wider than the chapter it
 * scrolls sideways there too, and one that fits the chapter whole at full
 * size fills its width. In the large view: fitted to the window's
 * width, down to a floor below which it scrolls sideways (a swipe on a
 * phone: the demo's phone rule). Never above 1.1. */
const MAX_SCALE = 1.1;
/** Where the chapter fits the window (plan-room.css: 1100px wide and 720px
 * tall or more); elsewhere the page scrolls and the chapter has no height of
 * its own to fill. */
const ROOM_FITS = '(min-width: 1100px) and (min-height: 720px)';
/** The largest a road that fits a wide chapter whole is drawn there, so its
 * words stay the page's size, not a poster's. */
const CHAPTER_MAX = 1.5;
/** The smallest a road is drawn whole across a chapter's column: its words
 * still read (a step's title near 13px). A road that would be smaller there
 * is drawn larger, wider than the column, and scrolls sideways. */
const CHAPTER_WHOLE = 0.85;
/** The smallest a road too tall for its chapter is drawn (lead ruling
 * 2026-12-19): where FOR YOU above the room leaves the chapter short, the
 * road keeps a size whose every step title reads at 11px (a decision's
 * title is the smallest, 12.5 in the drawing: plan-flow.css), and the
 * chapter scrolls inside itself for the rest, ‹ and › as before. */
const CHAPTER_FLOOR = 11 / 12.5;
/** What a road wider than its view adds under the drawing for ‹ and ›
 * (plan-flow.css: `.plan-flow__view.is-wide` 34px under it, against 6px). */
const WIDE_STRIP = 28;
/** ‹ and › move the road by this much of the view. */
const MORE_STEP = 0.8;
const LARGE_FLOOR = 0.75;
const PHONE_FLOOR = 0.8;
/** The least a step's panel beside the road may be given in the large view
 * on a desktop (see windowRoom): in a window shorter than the road's top
 * and this, the view scrolls rather than squeeze the panel to a sliver. */
const PANEL_LEAST = 200;
const PHONE = '(max-width: 640px)';
/** A branch's words take taps on more than the words: at the large view's
 * smallest (LARGE_FLOOR) the target is still 24 px tall. */
const PILL_HIT_HEIGHT = 34;
const PILL_HIT_PAD = 6;

const SVG = 'http://www.w3.org/2000/svg';

/** The drawing's pictures, on a 24-unit grid, stroked: one per name of
 * `FLOW_STEP_ICONS`. */
export const FLOW_ICON_PATHS: Readonly<Record<FlowStepIcon, string>> = {
  flag: 'M6 21V4M6 4h11l-2.5 4L17 12H6',
  barcode: 'M4 6v12M7.5 6v12M10.5 6v9M13.5 6v12M16.5 6v9M20 6v12',
  list: 'M9 7h11M9 12h11M9 17h11M4.5 7h.01M4.5 12h.01M4.5 17h.01',
  server: 'M5 6c0-1.66 3.13-3 7-3s7 1.34 7 3-3.13 3-7 3-7-1.34-7-3zM5 6v12c0 1.66 3.13 3 7 3s7-1.34 7-3V6M5 12c0 1.66 3.13 3 7 3s7-1.34 7-3',
  eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12zM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z',
  check: 'M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM8 12.5l3 3 5-6',
  signal: 'M5 19v-3M10 19v-6M15 19v-9M20 19V5',
  sync: 'M20 8a8 8 0 0 0-14.5-2.5M4 4v4h4M4 16a8 8 0 0 0 14.5 2.5M20 20v-4h-4',
  phone: 'M8 2.5h8a1.5 1.5 0 0 1 1.5 1.5v16a1.5 1.5 0 0 1-1.5 1.5H8A1.5 1.5 0 0 1 6.5 20V4A1.5 1.5 0 0 1 8 2.5zM11 18h2',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3.5 2',
  listcheck: 'M4 6h10M4 11h7M4 16h5M13 16l3 3 5-6.5',
  home: 'M3.5 11 12 4l8.5 7M6 9.5V20h12V9.5M10 20v-5.5h4V20',
  done: 'M5 12.5l4.5 4.5L19 7.5',
  bell: 'M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0',
  basket: 'M3 9h18l-2 11H5zM8 9l4-6 4 6',
  sheet: 'M6 3h9l4 4v14H6zM9 11h7M9 15h7M9 7h3',
  oven: 'M4 4h16v16H4zM4 9h16M8 6.5h.01M11 6.5h.01M8 13h8v4H8z',
  map: 'M3 6l6-2 6 2 6-2v14l-6 2-6-2-6 2zM9 4v14M15 6v14',
  van: 'M2.5 6h11v10h-11zM13.5 9h4l3 3.5V16h-7M6.5 18.5a1.5 1.5 0 1 0 0-.01M17 18.5a1.5 1.5 0 1 0 0-.01',
  message: 'M4 5h16v11H9l-5 4z',
  calendar: 'M4 6h16v14H4zM4 10h16M8 3.5v4M16 3.5v4M9 14h2',
  question: 'M9.2 9a3 3 0 1 1 4.3 2.7c-.9.4-1.5 1.2-1.5 2.2M12 18h.01',
};

/** The flow part was handed a view it cannot draw: a page bug. */
export class FlowPartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FlowPartError';
  }
}

// ── What the panel says about a step ──

/** What decided a step, as its panel says it. */
export type StepReason =
  | { readonly kind: 'answer'; readonly key: string; readonly question: string; readonly answer: string; readonly by: 'owner' | 'planner'; readonly changed: boolean }
  | { readonly kind: 'waiting'; readonly key: string; readonly question: string }
  | { readonly kind: 'assumption'; readonly key: string; readonly says: string };

/** Everything a step's panel shows, from the plan's view. */
export interface StepFacts {
  readonly id: string;
  readonly lane: string;
  readonly kind: FlowStep['kind'];
  readonly behind: boolean;
  readonly title: string;
  readonly sub: string | null;
  readonly what: string | null;
  /** A dashed step: its card waits. */
  readonly waiting: { readonly key: string; readonly question: string; readonly pick: string | null } | null;
  /** A dashed step whose card is answered: drawn solid from the card. */
  readonly chosen: { readonly key: string; readonly question: string; readonly answer: string } | null;
  readonly decided: readonly StepReason[];
  /** A card it rests on was answered differently since it was drawn. */
  readonly changed: boolean;
  /** The plan takes no more changes. */
  readonly archived: boolean;
  /** An earlier version, shown to read only: which, and the latest's number. */
  readonly version: { readonly shown: number; readonly latest: number } | null;
  readonly requirements: readonly { readonly id: string; readonly text: string; readonly dropped: boolean }[];
}

/** Who does a step, as its panel and its button say it. */
export function laneName(lanes: readonly FlowLane[] | undefined, step: FlowStep): string {
  if (step.behind) return 'Behind the scenes';
  return lanes?.find((lane) => lane.id === step.lane)?.name ?? String(step.lane);
}

function pickOf(question: PlanViewQuestionJson): string | null {
  const { card } = question;
  return card.options.find((option) => option.id === card.recommendedOption)?.label ?? card.keep;
}

/** What the panel of `step` says, from the plan's view. On an earlier
 * version (`version`) no answer reads as changed since: GC says that of the
 * latest. */
export function stepFacts(
  view: Pick<BlueprintView, 'plan' | 'questions'> & { readonly document: BlueprintDocument; readonly version?: StepFacts['version'] },
  step: FlowStep,
): StepFacts {
  const doc = view.document;
  const version = view.version ?? null;
  const card = (key: string): PlanViewQuestionJson | undefined => view.questions.find((question) => question.key === key);
  const unsure = step.unsure === null ? undefined : card(step.unsure);
  const answered = unsure !== undefined && unsure.status === 'answered' && unsure.answer !== null;
  const waiting = step.unsure !== null && !answered
    ? { key: step.unsure, question: unsure?.card.question ?? step.unsure, pick: unsure === undefined ? null : pickOf(unsure) }
    : null;
  const chosen = answered ? { key: unsure.key, question: unsure.card.question, answer: describeAnswer(unsure.card, unsure.answer!) } : null;
  const decided: StepReason[] = [];
  for (const key of step.decidedBy) {
    const found = card(key);
    if (found !== undefined) {
      if (found.status === 'answered' && found.answer !== null) {
        decided.push({
          kind: 'answer', key, question: found.card.question, answer: describeAnswer(found.card, found.answer),
          by: found.answeredBy ?? 'owner', changed: version === null && found.changedSinceBlueprint,
        });
      } else if (found.status === 'open') decided.push({ kind: 'waiting', key, question: found.card.question });
      continue;
    }
    const assumption = doc.assumptions.find((candidate) => candidate.key === key);
    if (assumption !== undefined) decided.push({ kind: 'assumption', key, says: assumption.says });
  }
  return {
    id: step.id,
    lane: laneName(doc.flow?.lanes, step),
    kind: step.kind,
    behind: step.behind,
    title: step.title,
    // The answer alone: the green chip already says the owner chose it.
    sub: chosen === null ? step.sub : chosen.answer,
    what: step.what,
    waiting,
    chosen,
    decided,
    changed: decided.some((reason) => reason.kind === 'answer' && reason.changed),
    archived: view.plan.status === 'archived',
    version,
    requirements: step.requirements.flatMap((id) => {
      const requirement = doc.requirements.find((candidate) => candidate.id === id);
      return requirement === undefined ? [] : [{ id, text: requirement.text, dropped: requirement.dropped }];
    }),
  };
}

/** Changed answers that only behind-the-scenes steps rest on: hidden while
 * the switch is off, so the switch says how many. */
export function changesBehind(doc: BlueprintDocument, questions: readonly PlanViewQuestionJson[]): number {
  const steps = doc.flow?.steps ?? [];
  return questions.filter((question) => {
    if (!question.changedSinceBlueprint) return false;
    const resting = steps.filter((step) => step.decidedBy.includes(question.key));
    return resting.length > 0 && resting.every((step) => step.behind);
  }).length;
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** "Version 1 of 3. It can't be changed.", as the Blueprint says it. */
function versionWords(version: NonNullable<StepFacts['version']>, capital = true): string {
  return `${capital ? 'V' : 'v'}ersion ${version.shown} of ${version.latest}. It can't be changed.`;
}

const NUMBER_WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six'] as const;
const countWord = (count: number): string => NUMBER_WORDS[count] ?? String(count);

/** "A", "A and B", "A, B and C" (`last`: the word before the last). */
function listed(items: readonly string[], last: 'and' | 'or'): string {
  if (items.length < 2) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} ${last} ${items.at(-1)!}`;
}

/** "It goes one of two ways: Yes, or No signal." Counted from the flow. */
export function waysSentence(labels: readonly string[]): string {
  return `It goes one of ${countWord(labels.length)} ways: ${labels.slice(0, -1).join(', ')}, or ${labels.at(-1) ?? ''}.`;
}

/** The diagram in words, for a screen reader: the lanes, where it starts
 * and ends, its decisions, and what waits on the owner. `large`: the steps
 * follow as buttons (the large view); otherwise the button opens it. */
export function flowSummary(planName: string, doc: BlueprintDocument, graph: FlowGraph, waiting: number, behindShown: boolean, large: boolean): string {
  return roadSummary(`How ${planName} works`, doc.flow!, graph, waiting, behindShown,
    large ? 'Each step follows as a button that opens what decided it.' : 'Expand to play it through and open each step.');
}

/** Any flow in words: `what` it shows ("How Pantry Pal works"), and `last`,
 * what the steps' buttons open. */
export function roadSummary(what: string, flow: Flow, graph: FlowGraph, waiting: number, behindShown: boolean, last: string): string {
  const steps = graph.order.map((id) => graph.steps.get(id)!);
  const ends = steps.filter((step) => step.kind === 'end').map((step) => `“${step.title}”`);
  const start = graph.steps.get(graph.start)!;
  const lanes = flow.lanes.map((lane) => lane.name);
  const people = flow.lanes.filter((lane) => !lane.app).length;
  const who = [people > 0 ? `one for each person` : '', flow.lanes.some((lane) => lane.app) ? 'one for the app' : ''].filter((part) => part !== '');
  const parts = [
    lanes.length === 1
      ? `${what}, drawn as a road in one lane, ${lanes[0]!}.`
      : `${what}, drawn as a road through ${countWord(lanes.length)} lanes, ${listed(who, 'and')}: ${listed(lanes, 'and')}.`,
    `It starts at “${start.title}” and ends at ${ends.length > 0 ? listed(ends, 'or') : 'no end'}, in ${plural(steps.length, 'step', 'steps')}.`,
    ...steps.filter((step) => step.kind === 'decision').map((step) => {
      const ways = (graph.out.get(step.id) ?? []).map((way) => `“${way.label ?? ''}” goes to “${graph.steps.get(way.to)!.title}”`);
      return `At “${step.title}” it goes one of ${countWord(ways.length)} ways: ${ways.join('; ')}.`;
    }),
    waiting > 0 ? `${plural(waiting, 'step waits', 'steps wait')} on your answer.` : '',
    flow.steps.some((step) => step.behind) ? (behindShown ? 'What happens behind the scenes is shown.' : 'What happens behind the scenes is hidden.') : '',
    last,
  ];
  return parts.filter((part) => part !== '').join(' ');
}

// ── Drawing helpers ──

type Attrs = Readonly<Record<string, string | number | null>>;

function sv<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Attrs | null, parent: Element | null): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG, tag);
  if (attrs !== null) for (const [name, value] of Object.entries(attrs)) if (value !== null) node.setAttribute(name, String(value));
  parent?.append(node);
  return node;
}

const r1 = (value: number): number => Math.round(value * 10) / 10;

function roundPoly(points: readonly (readonly [number, number])[], radius: number): string {
  let d = '';
  points.forEach((b, index) => {
    const a = points[(index - 1 + points.length) % points.length]!;
    const c = points[(index + 1) % points.length]!;
    const l1 = Math.hypot(a[0] - b[0], a[1] - b[1]);
    const l2 = Math.hypot(c[0] - b[0], c[1] - b[1]);
    const p1 = [b[0] + ((a[0] - b[0]) / l1) * radius, b[1] + ((a[1] - b[1]) / l1) * radius];
    const p2 = [b[0] + ((c[0] - b[0]) / l2) * radius, b[1] + ((c[1] - b[1]) / l2) * radius];
    d += `${index === 0 ? 'M' : 'L'}${r1(p1[0]!)} ${r1(p1[1]!)} Q${r1(b[0])} ${r1(b[1])} ${r1(p2[0]!)} ${r1(p2[1]!)} `;
  });
  return `${d}Z`;
}

function icon(parent: Element, name: FlowStepIcon | null, cx: number, cy: number, scale: number, className = 'plan-flow__ic'): void {
  sv('path', { d: FLOW_ICON_PATHS[name ?? 'question'], class: className, transform: `translate(${cx} ${cy}) scale(${scale}) translate(-12 -12)` }, parent);
}

function textBlock(parent: Element, lines: readonly string[], sub: string | null, at: { readonly x?: number; readonly y: number; readonly lh?: number; readonly className?: string }): void {
  const lh = at.lh ?? 15.5;
  const count = lines.length + (sub === null ? 0 : 1);
  const top = at.y - ((count - 1) * lh) / 2 + 4.5;
  const text = sv('text', { class: at.className ?? 'plan-flow__title', 'text-anchor': 'middle' }, parent);
  lines.forEach((line, index) => {
    sv('tspan', { x: at.x ?? 0, y: r1(top + index * lh) }, text).textContent = line;
  });
  if (sub !== null) sv('text', { class: 'plan-flow__sub', 'text-anchor': 'middle', x: at.x ?? 0, y: r1(top + lines.length * lh) }, parent).textContent = sub;
}

function badge(parent: Element, kind: 'check' | 'pen', x: number, y: number): void {
  const group = sv('g', { class: `plan-flow__badge plan-flow__badge--${kind}`, transform: `translate(${x} ${y})` }, parent);
  sv('circle', { r: 10.5 }, group);
  sv('path', { d: kind === 'check' ? 'M-4.6 0.4l3 3L4.8 -3.8' : 'M-4 4l1-3.5 5.5-5.5 2.5 2.5-5.5 5.5zM1.5 -3.5l2.5 2.5' }, group);
}

interface NodeState {
  readonly dashed: boolean;
  readonly chosen: boolean;
  readonly sub: string | null;
  readonly laneKind: 'person' | 'app' | 'behind';
}

/** How a step is drawn, as its layer says: dashed (its card waits), chosen
 * (drawn from its answered card), the line under its title, its lane's
 * colour, and whether an answer it rests on is newer than the drawing. */
export interface StepState extends NodeState {
  readonly changed: boolean;
}

/** What a step's panel shows, as its layer says. `key`: the panel is drawn
 * again only when it changes (or another step opens); `body`: the facts,
 * with one `.plan-flow__p-title` that takes the focus; `talk`: the box under
 * them, made once per step, or null for none. */
export interface PanelContent {
  readonly key: unknown;
  readonly lane: string;
  readonly body: () => HTMLElement[];
  readonly talk: (() => Talk) | null;
}

/** `badges`: the check a walked step shows and the pen of a changed one (a plan's). */
function drawStep(parent: SVGGElement, step: FlowStep, state: NodeState, badges: boolean): void {
  const text = stepText(step, state.sub, state.dashed);
  if (step.kind === 'start') {
    sv('circle', { class: 'plan-flow__shadow', r: START_RADIUS, cx: 3, cy: 4 }, parent);
    sv('circle', { class: 'plan-flow__body plan-flow__body--start', r: START_RADIUS }, parent);
    icon(parent, 'flag', 0, 0, 0.8);
    sv('circle', { class: 'plan-flow__ring', r: START_RADIUS + 7 }, parent);
    sv('text', { class: 'plan-flow__cap', 'text-anchor': 'middle', y: START_CAPTION_Y }, parent).textContent = text.lines[0]!;
    if (badges) badge(parent, 'check', 14, -15);
    return;
  }
  if (step.kind === 'end') {
    sv('circle', { class: 'plan-flow__shadow', r: END_RADIUS, cx: 3, cy: 4 }, parent);
    sv('circle', { class: 'plan-flow__body plan-flow__body--end', r: END_RADIUS }, parent);
    icon(parent, 'done', 0, 0, 1.1, 'plan-flow__ic plan-flow__ic--on');
    sv('circle', { class: 'plan-flow__ring', r: END_RADIUS + 7 }, parent);
    const caption = sv('text', { class: 'plan-flow__cap', 'text-anchor': 'middle' }, parent);
    text.lines.forEach((line, index) => {
      sv('tspan', { x: 0, y: END_CAPTION_Y + index * END_CAPTION_LINE }, caption).textContent = line;
    });
    return;
  }
  if (step.kind === 'decision') {
    const corners = [[0, -DIAMOND], [DIAMOND, 0], [0, DIAMOND], [-DIAMOND, 0]] as const;
    sv('path', { class: 'plan-flow__shadow', d: roundPoly(corners.map(([x, y]) => [x + 3, y + 4] as const), 11) }, parent);
    sv('path', { class: 'plan-flow__body', d: roundPoly(corners, 11) }, parent);
    sv('path', { class: 'plan-flow__ring', d: roundPoly([[0, -DIAMOND - 9], [DIAMOND + 9, 0], [0, DIAMOND + 9], [-DIAMOND - 9, 0]], 13) }, parent);
    icon(parent, step.icon, 0, -24, 0.62);
    textBlock(parent, text.lines, null, { y: 7, lh: 14.5, className: 'plan-flow__title plan-flow__title--sm' });
    if (badges) {
      badge(parent, 'check', 30, -30);
      badge(parent, 'pen', -30, -30);
    }
    return;
  }
  const size = step.behind ? BEHIND_STEP_SIZE : STEP_SIZE;
  const [w, h] = [size.width, size.height];
  sv('rect', { class: 'plan-flow__shadow', x: -w / 2 + 4, y: -h / 2 + 5, width: w, height: h, rx: 16 }, parent);
  sv('rect', { class: 'plan-flow__body', x: -w / 2, y: -h / 2, width: w, height: h, rx: 16 }, parent);
  sv('rect', { class: 'plan-flow__ring', x: -w / 2 - 6, y: -h / 2 - 6, width: w + 12, height: h + 12, rx: 21 }, parent);
  if (state.dashed) {
    sv('path', { class: 'plan-flow__unsure-edge', d: `M${-w / 2 + 1.5} ${-h / 2 + 14} a14 14 0 0 1 14 -14 v${h} a14 14 0 0 1 -14 -14 z` }, parent);
    const tag = sv('g', { class: 'plan-flow__tag', transform: `translate(0 ${-h / 2 - 2})` }, parent);
    sv('rect', { x: r1(-DASHED_TAG_WIDTH / 2), y: -10, width: r1(DASHED_TAG_WIDTH), height: 20, rx: 10 }, tag);
    sv('text', { 'text-anchor': 'middle', y: 3.8 }, tag).textContent = DASHED_TAG;
    textBlock(parent, text.lines, null, { y: 4, x: 7 });
  } else {
    const bx = -w / 2 + 15;
    const by = -h / 2;
    sv('circle', { class: `plan-flow__chip plan-flow__chip--${state.chosen ? 'chosen' : state.laneKind}`, cx: bx, cy: by, r: 11.5 }, parent);
    icon(parent, state.chosen ? 'done' : step.icon, bx, by, 0.6, 'plan-flow__ic plan-flow__ic--chip');
    textBlock(parent, text.lines, text.sub, { y: 2 });
  }
  // A dashed step's tag fills the top edge, so its badges sit on the bottom edge.
  if (!badges) return;
  const badgeY = state.dashed ? h / 2 : -h / 2;
  badge(parent, 'check', w / 2 - 12, badgeY);
  badge(parent, 'pen', w / 2 - 36, badgeY);
}

// ── Frames: where everything is drawn at one moment ──

interface Shown {
  readonly x: number;
  readonly y: number;
  /** Its size, 0 to 1: a step grows in or shrinks away in place. */
  readonly s: number;
}

interface Frame {
  readonly width: number;
  readonly height: number;
  readonly places: ReadonlyMap<string, Shown>;
  readonly lanes: ReadonlyMap<string, { readonly top: number; readonly height: number }>;
  readonly corridorTop: number;
  readonly corridorBottom: number;
}

function frameOf(layout: FlowLayout): Frame {
  return {
    width: layout.width,
    height: layout.height,
    places: new Map([...layout.places].map(([id, place]) => [id, { ...place, s: 1 }] as const)),
    lanes: new Map(layout.lanes.map((lane) => [lane.id, { top: lane.top, height: lane.height }] as const)),
    corridorTop: layout.geometry.corridorTop,
    corridorBottom: layout.geometry.corridorBottom,
  };
}

/** A road's shape in a frame: its route between its steps where they are drawn now. */
function roadAt(road: FlowRoad, frame: Frame): FlowPath | null {
  const a = frame.places.get(road.edge.from);
  const b = frame.places.get(road.edge.to);
  if (a === undefined || b === undefined) return null;
  const geometry: FlowGeometry = { lanes: frame.lanes, corridorTop: frame.corridorTop, corridorBottom: frame.corridorBottom };
  return routePath(road.route, a, b, geometry);
}

const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
const ease = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

/** Part way from one frame to the next: a step in both moves, a new one
 * grows where it will be, a step that goes shrinks where it was. */
function between(from: Frame, to: Frame, t: number): Frame {
  const places = new Map<string, Shown>();
  for (const [id, end] of to.places) {
    const start = from.places.get(id);
    places.set(id, start === undefined ? { ...end, s: t } : { x: mix(start.x, end.x, t), y: mix(start.y, end.y, t), s: mix(start.s, 1, t) });
  }
  for (const [id, start] of from.places) if (!to.places.has(id)) places.set(id, { ...start, s: start.s * (1 - t) });
  const lanes = new Map<string, { top: number; height: number }>();
  for (const [id, end] of to.lanes) {
    const start = from.lanes.get(id) ?? end;
    lanes.set(id, { top: mix(start.top, end.top, t), height: mix(start.height, end.height, t) });
  }
  return {
    width: mix(from.width, to.width, t),
    height: mix(from.height, to.height, t),
    places,
    lanes,
    corridorTop: mix(from.corridorTop, to.corridorTop, t),
    corridorBottom: mix(from.corridorBottom, to.corridorBottom, t),
  };
}

interface NodeEls {
  readonly g: SVGGElement;
  readonly inner: SVGGElement;
  readonly button: HTMLButtonElement;
  paint: string;
}

interface RoadEls {
  readonly paths: readonly SVGPathElement[];
  readonly pill: { readonly g: SVGGElement; readonly inner: SVGGElement } | null;
}

/** The box under a step's facts: the words the owner writes about it. */
export interface Talk {
  readonly stepId: string;
  readonly wrap: HTMLElement;
  readonly box: HTMLTextAreaElement;
  readonly buttons: readonly HTMLButtonElement[];
  readonly status: HTMLElement;
}

/** A line under the heading that stays until the owner puts it away: words
 * typed on a step Margo then took out, or a write that could not be shown
 * in its panel any more. `words`: what the owner typed, kept to copy. */
export interface Note {
  readonly lead: string;
  readonly words: string | null;
}

/** How a step's panel was opened: from the keyboard (the focus goes in), a
 * pointer (on a phone the sheet covers the road, so the focus goes in too),
 * or Play walking on (the focus stays where it is). */
type OpenedBy = 'key' | 'pointer' | 'play';

/** What takes the focus inside the large view, for holding it there. */
const FOCUSABLE = 'button, textarea, input, select, a[href], [tabindex]';

let uid = 0;

/** The diagram with only a flow: its layer (BlueprintFlow, or Gru's in
 * ./gru-flow.ts) gives it the flow (`drawFlow`) and says what is on it. */
export abstract class FlowDiagram {
  protected readonly id = `plan-flow-${(uid += 1)}`;
  protected readonly root = el('div', 'plan-flow');
  protected readonly heading = el('h3', 'plan-flow__heading', 'How it works');
  protected readonly headNote = el('div', 'plan-flow__head-note');
  private readonly closeLargeButton = el('button', 'plan-flow__btn plan-flow__btn--2 plan-flow__close-large');
  protected readonly notesBox = el('div', 'plan-flow__notes');
  private readonly bar = el('div', 'plan-flow__bar');
  protected readonly playButton = el('button', 'plan-flow__btn plan-flow__play');
  private readonly playLabel = el('span', '', 'Play');
  private readonly playIcon: SVGPathElement;
  private readonly nextButton = el('button', 'plan-flow__btn plan-flow__btn--2', 'Next step');
  private readonly resetButton = el('button', 'plan-flow__btn plan-flow__btn--2', 'Start again');
  protected readonly switchWrap = el('label', 'plan-flow__switch');
  protected readonly behindInput = el('input', 'plan-flow__switch-input');
  protected readonly behindNote = el('span', 'pp-chip pp-chip--rev plan-flow__behind-note');
  private readonly frameBox = el('div', 'plan-flow__frame');
  private readonly view = el('div', 'plan-flow__view');
  private readonly moreLeft = el('button', 'plan-flow__more plan-flow__more--left');
  private readonly moreRight = el('button', 'plan-flow__more plan-flow__more--right');
  protected readonly largeButton = el('button', 'plan-flow__btn plan-flow__large');
  protected readonly alt = el('p', 'plan-flow__alt');
  private readonly canvas = el('div', 'plan-flow__canvas');
  private readonly svg: SVGSVGElement;
  private readonly layers: Readonly<Record<'bg' | 'casing' | 'base' | 'prog' | 'dots' | 'names' | 'token' | 'labels' | 'nodes', SVGGElement>>;
  private readonly stepsGroup = el('div', 'plan-flow__steps');
  protected readonly foot = el('div', 'plan-flow__foot');
  private readonly caption = el('p', 'plan-flow__caption');
  private readonly branchBox = el('div', 'plan-flow__branch');
  private readonly key = el('div', 'plan-flow__key');
  protected readonly panel = el('aside', 'plan-flow__panel');
  private readonly panelIn = el('div', 'plan-flow__panel-in');
  private readonly panelHead = el('div', 'plan-flow__p-head');
  private readonly panelLane = el('span', 'lbl');
  private readonly panelFacts = el('div', 'plan-flow__p-facts');
  private readonly panelBody = el('div', 'plan-flow__p-body');
  private readonly panelNav = el('div', 'plan-flow__p-nav');
  private readonly backButton = el('button', 'plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', '← Step before');
  private readonly onButton = el('button', 'plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', 'Step after →');
  /** Holds the diagram's place in the Blueprint while it is in the large view. */
  private readonly away = el('div', 'plan-flow__away');
  private readonly token: SVGGElement;
  private readonly lanes = new Map<string, {
    readonly g: SVGGElement;
    readonly rect: SVGRectElement;
    /** The lane's name and its backing, over the roads. */
    readonly name: SVGGElement;
    readonly back: SVGRectElement;
    readonly label: SVGTextElement;
  }>();
  private readonly nodes = new Map<string, NodeEls>();
  private readonly roads = new Map<string, RoadEls>();
  protected readonly drafts = new Map<string, string>();
  private readonly resize: ResizeObserver | null;
  /** The chapter the diagram is in, watched for its height (chapterRoom). */
  private watchedPanel: HTMLElement | null = null;

  /** The flow drawn, as its layer last gave it. */
  protected flow: Flow | null = null;
  private signature = '';
  protected layout: FlowLayout | null = null;
  private frame: Frame | null = null;
  private scale = 1;
  protected behind = false;
  private selected: string | null = null;
  private factsSig = '';
  protected talk: Talk | null = null;
  private stepBefore: string | null = null;
  private stepAfter: string | null = null;
  /** The step button that takes the Tab stop. */
  private roving: string | null = null;
  /** A step is being pressed: the focus the press gives it does not move
   * the road, or the press would end on another element and be no tap. A
   * touch sends its pointerup before that focus, so the flag holds until the
   * focus comes, the click, or a key. */
  private pressing = false;
  protected notes: Note[] = [];
  protected large = false;
  private layer: HTMLElement | null = null;
  /** The large view's layer, watched for the window's size while it is
   * open on a desktop (see windowRoom). */
  private watchedLayer: HTMLElement | null = null;
  private opener: HTMLElement | null = null;
  private inertBehind: HTMLElement[] = [];
  private play: FlowPlay = PLAY_IDLE;
  private playing = false;
  private moving: { readonly raf: number; readonly finish: () => void } | null = null;
  private glideRaf: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  protected disposed = false;

  /** `badges`: whether steps carry the check Play leaves and the pen of a
   * newer answer (the Blueprint's). */
  constructor(private readonly mount: HTMLElement, private readonly badges = true) {
    const head = el('div', 'plan-flow__head');
    this.heading.id = `${this.id}-heading`;
    this.closeLargeButton.type = 'button';
    this.closeLargeButton.setAttribute('aria-label', 'Close the expanded view');
    this.closeLargeButton.append(hidden('✕'), ' Close');
    this.closeLargeButton.addEventListener('click', () => this.closeLarge(true));
    head.append(this.heading, this.headNote, this.closeLargeButton);

    const playSvg = sv('svg', { viewBox: '0 0 14 14', 'aria-hidden': 'true' }, null);
    this.playIcon = sv('path', { d: 'M3 1.8v10.4L12 7z', fill: 'currentColor' }, playSvg);
    this.playButton.type = 'button';
    this.playButton.append(playSvg, this.playLabel);
    this.nextButton.type = 'button';
    this.resetButton.type = 'button';
    this.playButton.addEventListener('click', () => (this.playing ? this.pause() : this.startPlaying()));
    this.nextButton.addEventListener('click', () => this.stepOnce());
    this.resetButton.addEventListener('click', () => this.resetPlay(true));
    this.behindInput.type = 'checkbox';
    this.behindInput.setAttribute('role', 'switch');
    this.behindInput.id = `${this.id}-behind`;
    const ui = el('span', 'plan-flow__switch-ui');
    ui.setAttribute('aria-hidden', 'true');
    this.switchWrap.htmlFor = this.behindInput.id;
    this.switchWrap.append(this.behindInput, ui, el('span', '', 'Show what happens behind the scenes'));
    this.behindInput.addEventListener('change', () => this.setBehind(this.behindInput.checked));
    this.behindNote.hidden = true;
    this.behindNote.id = `${this.id}-behind-note`;
    this.bar.append(this.playButton, this.nextButton, this.resetButton, el('span', 'plan-flow__spacer'), this.switchWrap, this.behindNote);

    this.notesBox.setAttribute('aria-live', 'polite');
    this.notesBox.hidden = true;

    this.alt.id = `${this.id}-alt`;
    this.svg = sv('svg', { class: 'plan-flow__svg', 'aria-hidden': 'true', focusable: 'false' }, null);
    const layer = (name: string): SVGGElement => sv('g', { class: `plan-flow__ly-${name}` }, this.svg);
    this.layers = {
      bg: layer('bg'), casing: layer('casing'), base: layer('base'), prog: layer('prog'), dots: layer('dots'),
      // Lane names over the roads, each on a backing of its lane's colour.
      names: layer('names'), token: layer('token'), labels: layer('labels'), nodes: layer('nodes'),
    };
    this.token = sv('g', { class: 'plan-flow__token', visibility: 'hidden' }, this.layers.token);
    const tokenIn = sv('g', { class: 'plan-flow__token-in' }, this.token);
    sv('circle', { class: 'plan-flow__token-halo', r: 16 }, tokenIn);
    sv('circle', { class: 'plan-flow__token-dot', r: 10.5 }, tokenIn);
    sv('circle', { class: 'plan-flow__token-shine', r: 3.2, cx: -3, cy: -3.4 }, tokenIn);
    this.stepsGroup.setAttribute('role', 'group');
    this.stepsGroup.setAttribute('aria-describedby', this.alt.id);
    this.stepsGroup.addEventListener('keydown', (event) => this.onStepKey(event));
    this.root.addEventListener('pointercancel', () => { this.pressing = false; }, true);
    this.canvas.append(this.svg, this.stepsGroup);
    this.view.append(this.alt, this.canvas);
    // More of the road is a swipe away, or a press of ‹ or ›: they move it
    // by most of a view. They sit under the drawing, never over a step's
    // words, and are off at their ends.
    for (const [more, name, way] of [[this.moreLeft, 'Back along the road', -1], [this.moreRight, 'On along the road', 1]] as const) {
      more.type = 'button';
      more.setAttribute('aria-label', name);
      more.hidden = true;
      more.addEventListener('click', (event) => {
        // In the chapter they move the road; the rest of the picture opens it large.
        event.stopPropagation();
        this.view.scrollBy({ left: way * Math.round(this.view.clientWidth * MORE_STEP), behavior: reducedMotion() ? 'auto' : 'smooth' });
      });
    }
    this.largeButton.type = 'button';
    this.largeButton.setAttribute('aria-haspopup', 'dialog');
    this.largeButton.append(hidden('⤢'), ' Expand');
    this.largeButton.addEventListener('click', (event) => {
      event.stopPropagation();
      this.openLarge(this.largeButton);
    });
    this.frameBox.append(this.view, this.moreLeft, this.moreRight);
    // In the Blueprint the whole picture opens the large view; the button is its keyboard way in.
    this.frameBox.addEventListener('click', () => {
      if (!this.large) this.openLarge(this.largeButton);
    });
    this.view.addEventListener('scroll', () => this.paintMore(), { passive: true });

    this.caption.setAttribute('aria-live', 'polite');
    this.branchBox.hidden = true;
    this.key.setAttribute('aria-hidden', 'true');
    this.foot.append(this.caption, this.branchBox, this.key);

    this.panel.id = `${this.id}-panel`;
    this.panel.setAttribute('aria-label', 'Step details');
    this.panel.hidden = true;
    this.panel.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault();
        this.close(true);
      }
    });
    const close = el('button', 'plan-flow__btn plan-flow__btn--2 plan-flow__close', '✕');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close step details');
    close.addEventListener('click', () => this.close(true));
    this.panelHead.append(this.panelLane, close);
    this.panelFacts.append(this.panelBody);
    for (const button of [this.backButton, this.onButton]) button.type = 'button';
    this.backButton.addEventListener('click', () => {
      if (this.stepBefore !== null) this.select(this.stepBefore, 'key');
    });
    this.onButton.addEventListener('click', () => {
      if (this.stepAfter !== null) this.select(this.stepAfter, 'key');
    });
    this.panelNav.append(this.backButton, this.onButton);
    this.panelIn.append(this.panelHead, this.panelFacts, this.panelNav);
    this.panel.append(this.panelIn);
    this.away.setAttribute('aria-hidden', 'true');

    // Expand on the heading's line (under the picture on a phone), never on the drawing.
    this.root.append(head, this.largeButton, this.notesBox, this.bar, this.frameBox, this.foot, this.panel);
    this.mount.replaceChildren(this.root);
    this.resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.onResize());
    this.resize?.observe(this.view);
    this.resize?.observe(this.root);
    this.resetPlay(false);
    this.paintMode();
  }

  // ── What the layer says ──

  /** How `step` is drawn. */
  protected abstract stateOf(step: FlowStep): StepState;
  /** The heading, in the column and in the large view. */
  protected abstract headingText(): string;
  /** Everything round the road, once the steps are painted: the chips under
   * the heading, the key (`paintKey`) and the words for a screen reader
   * (`alt`). `waiting`: dashed steps on the road; `changed`: any step drawn
   * from an answer newer than it. */
  protected abstract paintAround(waiting: number, changed: boolean): void;
  /** Sentences a step's button adds after its lane and title, before what
   * Play did there. */
  protected abstract stepNotes(step: FlowStep, state: StepState): readonly string[];
  /** What a step's panel shows. */
  protected abstract panelContent(step: FlowStep): PanelContent;
  /** The caption when Play reaches a step (not a decision, not an end). */
  protected abstract playWords(step: FlowStep, state: StepState): string;

  /** Where the focus goes when the large view closes and what opened it is
   * gone or out of reach. */
  protected homeFocus(): HTMLElement {
    return this.largeButton;
  }

  /** A step's lane colour: a person's, the app's, or behind the scenes. */
  protected laneKind(step: FlowStep): StepState['laneKind'] {
    return step.behind ? 'behind' : this.flow?.lanes.find((lane) => lane.id === step.lane)?.app === true ? 'app' : 'person';
  }

  /** Draw `flow`: laid out again only when it is not the one drawn. */
  protected drawFlow(flow: Flow): void {
    this.flow = flow;
    const hasBehind = flow.steps.some((step) => step.behind);
    if (!hasBehind) this.behind = false;
    this.switchWrap.hidden = !hasBehind;
    this.behindInput.checked = this.behind;
    const signature = JSON.stringify(flow);
    if (signature !== this.signature || this.layout === null) {
      this.signature = signature;
      this.relayout();
    }
    this.paintAll();
  }

  /** The deck's "See how … works": the large view, with the focus in it. */
  show(): void {
    this.openLarge(null);
  }

  /** The waves view's way to a step a heist builds: the large view, the
   * step's panel open with the focus in it. Closing it gives the focus back
   * to what opened it. */
  showStep(id: string): boolean {
    if (this.disposed || this.layout === null || !this.layout.graph.order.includes(id)) return false;
    if (!this.large) this.openLarge(document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null);
    this.select(id, 'key');
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopMotion();
    this.resize?.disconnect();
    // The large view is outside the mount: put it away, and the page back in reach.
    this.releaseBehind();
    this.layer?.remove();
    this.layer = null;
    this.large = false;
  }

  // ── The large view ──

  protected openLarge(opener: HTMLElement | null): void {
    if (this.large || this.disposed || this.layout === null) return;
    this.opener = opener;
    const layer = el('div', 'plan-flow-layer');
    layer.setAttribute('role', 'dialog');
    layer.setAttribute('aria-modal', 'true');
    layer.setAttribute('aria-labelledby', this.heading.id);
    layer.addEventListener('keydown', (event) => this.onLayerKey(event));
    const box = el('div', 'plan-flow-layer__box');
    layer.append(box);
    // The Blueprint keeps the diagram's height while it is away, so nothing below it jumps.
    this.away.style.height = `${this.root.offsetHeight}px`;
    this.mount.replaceChildren(this.away);
    box.append(this.root);
    document.body.append(layer);
    this.layer = layer;
    this.large = true;
    // Everything else on the page is out of reach while the large view is up.
    for (const node of document.body.children) {
      if (node === layer || !(node instanceof HTMLElement) || node.hasAttribute('inert')) continue;
      node.setAttribute('inert', '');
      this.inertBehind.push(node);
    }
    document.body.classList.add('plan-flow-open');
    this.paintMode();
    this.paintAll();
    this.refit();
    if (this.selected !== null) this.ensureVisible(this.selected);
    this.playButton.focus({ preventScroll: true });
  }

  /** Put the large view away; `returnFocus`: back to what opened it (the
   * "Expand" button when that is gone, as after the deck). */
  protected closeLarge(returnFocus: boolean): void {
    if (!this.large) return;
    this.pause();
    this.moving?.finish();
    this.large = false;
    this.releaseBehind();
    this.mount.replaceChildren(this.root);
    this.layer?.remove();
    this.layer = null;
    if (this.watchedLayer !== null) {
      this.resize?.unobserve(this.watchedLayer);
      this.watchedLayer = null;
    }
    this.paintMode();
    this.paintAll();
    this.refit();
    const opener = this.opener;
    this.opener = null;
    if (!returnFocus) return;
    const back = opener !== null && opener.isConnected && opener.closest('[inert]') === null ? opener : this.homeFocus();
    back.focus({ preventScroll: true });
    // After the deck the page may be far from it: the focus is brought into sight.
    const { top, bottom } = back.getBoundingClientRect();
    if (top < 0 || bottom > window.innerHeight) back.scrollIntoView({ block: 'center' });
  }

  private releaseBehind(): void {
    for (const node of this.inertBehind) node.removeAttribute('inert');
    this.inertBehind = [];
    document.body.classList.remove('plan-flow-open');
  }

  /** Escape puts the large view away (a step's panel takes it first); Tab
   * goes round inside it. */
  private onLayerKey(event: KeyboardEvent): void {
    const layer = this.layer;
    if (layer === null) return;
    if (event.key === 'Escape') {
      if (event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      this.closeLarge(true);
      return;
    }
    if (event.key !== 'Tab') return;
    const stops = [...layer.querySelectorAll<HTMLElement>(FOCUSABLE)]
      .filter((node) => node.tabIndex >= 0 && !(node as HTMLButtonElement).disabled && node.closest('[hidden]') === null);
    if (stops.length === 0) return;
    const [first, last] = [stops[0]!, stops.at(-1)!];
    const active = document.activeElement;
    const inside = active instanceof Node && layer.contains(active);
    if (event.shiftKey && (active === first || !inside)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !inside)) {
      event.preventDefault();
      first.focus();
    }
  }

  /** What shows where: the picture and its button in the Blueprint; Play,
   * the switch, the steps and the panel in the large view. */
  private paintMode(): void {
    const large = this.large;
    this.root.classList.toggle('is-large', large);
    this.root.classList.toggle('is-open', large && this.selected !== null);
    this.bar.hidden = !large;
    this.foot.hidden = !large;
    this.stepsGroup.hidden = !large;
    this.closeLargeButton.hidden = !large;
    this.largeButton.hidden = large;
    this.panel.hidden = !(large && this.selected !== null);
    if (this.panel.hidden) delete this.panel.dataset['open'];
    else if (this.panel.dataset['open'] === undefined) {
      // On a phone the panel slides up from the bottom: when a step opens,
      // and when the large view opens again on the step left open.
      requestAnimationFrame(() => {
        if (this.selected !== null && !this.panel.hidden) this.panel.dataset['open'] = 'true';
      });
    }
    this.heading.textContent = this.headingText();
  }

  protected addNote(note: Note): void {
    this.notes = [...this.notes, note];
    this.paintNotes();
  }

  protected paintNotes(): void {
    this.notesBox.replaceChildren(...this.notes.map((note) => {
      const item = el('div', 'plan-flow__note');
      item.tabIndex = -1;
      item.append(el('p', 'plan-flow__note-lead', note.lead));
      if (note.words !== null) item.append(el('blockquote', 'plan-flow__note-words', note.words));
      const away = el('button', 'plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', 'Put away');
      away.type = 'button';
      away.addEventListener('click', () => {
        this.notes = this.notes.filter((other) => other !== note);
        this.paintNotes();
        (this.large ? this.playButton : this.largeButton).focus({ preventScroll: true });
      });
      item.append(away);
      return item;
    }));
    this.notesBox.hidden = this.notes.length === 0;
  }

  // ── Layout and drawing ──

  private relayout(): void {
    const flow = this.flow!;
    // A move in flight lands first, so Play keeps where it got to.
    this.moving?.finish();
    const layout = layoutFlow(flow, this.behind);
    const from = this.frame;
    this.layout = layout;
    const focusedStep = [...this.nodes].find(([, node]) => node.button === document.activeElement)?.[0] ?? null;
    const steps = new Map(flow.steps.map((step) => [step.id, step] as const));
    for (const [id, node] of this.nodes) {
      if (!steps.has(id)) {
        node.button.remove();
        if (from === null || !from.places.has(id)) {
          node.g.remove();
          this.nodes.delete(id);
        }
      }
    }
    for (const step of flow.steps) if (!this.nodes.has(step.id)) this.makeNode(step);
    // The buttons in reading order; a step not shown has none in the page.
    const order = layout.graph.order;
    this.stepsGroup.replaceChildren(...order.map((id) => this.nodes.get(id)!.button));
    this.stepsGroup.setAttribute('aria-label', `The steps, in order (${order.length})`);
    if (this.roving === null || !order.includes(this.roving)) this.roving = order[0] ?? null;
    this.paintRoving();
    // A step's button with the focus is gone (taken out, or behind the
    // scenes put away): the steps' Tab stop takes it, never the page.
    if (focusedStep !== null && !order.includes(focusedStep)) {
      (this.roving === null ? this.homeInView() : this.nodes.get(this.roving)!.button).focus({ preventScroll: true });
    }
    this.makeLanes();
    this.makeRoads(layout);
    this.play = keepPlay(this.play, layout.graph);
    if (this.selected !== null && !order.includes(this.selected)) this.close(false);
    this.glide(from, frameOf(layout));
  }

  private makeNode(step: FlowStep): void {
    const g = sv('g', { class: 'plan-flow__node', 'data-step': step.id }, this.layers.nodes);
    const inner = sv('g', { class: 'plan-flow__in' }, g);
    const button = el('button', 'plan-flow__step');
    button.type = 'button';
    button.tabIndex = -1;
    button.dataset['step'] = step.id;
    button.setAttribute('aria-controls', this.panel.id);
    button.addEventListener('click', (event) => {
      this.pressing = false;
      this.select(step.id, event.detail === 0 ? 'key' : 'pointer');
    });
    button.addEventListener('pointerdown', () => { this.pressing = true; });
    button.addEventListener('focus', () => {
      g.classList.add('is-focus');
      this.roving = step.id;
      this.paintRoving();
      // From the keyboard it comes into view now; pressed, once its panel opens.
      if (this.pressing) this.pressing = false;
      else this.ensureVisible(step.id);
    });
    button.addEventListener('blur', () => g.classList.remove('is-focus'));
    this.nodes.set(step.id, { g, inner, button, paint: '' });
  }

  /** One Tab stop for the steps: the one last focused, or the first. */
  private paintRoving(): void {
    for (const [id, node] of this.nodes) node.button.tabIndex = id === this.roving ? 0 : -1;
  }

  private makeLanes(): void {
    const layout = this.layout!;
    const wanted = new Set(layout.lanes.map((lane) => lane.id));
    for (const [id, lane] of this.lanes) {
      if (!wanted.has(id)) {
        lane.g.remove();
        lane.name.remove();
        this.lanes.delete(id);
      }
    }
    for (const band of layout.lanes) {
      let lane = this.lanes.get(band.id);
      if (lane === undefined) {
        const g = sv('g', { class: `plan-flow__lane plan-flow__lane--${band.kind}`, 'data-lane': band.id }, this.layers.bg);
        const name = sv('g', { class: `plan-flow__lane-tag plan-flow__lane--${band.kind}`, 'data-lane': band.id }, this.layers.names);
        lane = {
          g, rect: sv('rect', { class: 'plan-flow__lane-bg', x: 6, rx: 18 }, g),
          name, back: sv('rect', { class: 'plan-flow__lane-name-back', rx: 7 }, name), label: sv('text', { class: 'plan-flow__lane-name', x: LANE_NAME_X }, name),
        };
        this.lanes.set(band.id, lane);
      }
      lane.label.textContent = band.name.toUpperCase();
      const box = laneNameBox(band.name, 0);
      lane.back.setAttribute('x', String(r1(box.left)));
      lane.back.setAttribute('width', String(r1(box.right - box.left)));
      lane.back.setAttribute('height', String(r1(box.bottom - box.top)));
    }
    // Drawing order follows the lanes' order.
    for (const band of layout.lanes) {
      this.layers.bg.append(this.lanes.get(band.id)!.g);
      this.layers.names.append(this.lanes.get(band.id)!.name);
    }
  }

  private makeRoads(layout: FlowLayout): void {
    const wanted = new Set(layout.roads.map((road) => road.edge.key));
    for (const [key, road] of this.roads) {
      if (!wanted.has(key)) {
        for (const path of road.paths) path.remove();
        road.pill?.g.remove();
        this.roads.delete(key);
      }
    }
    for (const road of layout.roads) {
      const key = road.edge.key;
      const soft = road.edge.behind ? ' is-soft' : '';
      const existing = this.roads.get(key);
      if (existing !== undefined && (existing.pill?.g.dataset['label'] ?? null) === road.edge.label) {
        for (const path of existing.paths) path.classList.toggle('is-soft', road.edge.behind);
        continue;
      }
      if (existing !== undefined) {
        for (const path of existing.paths) path.remove();
        existing.pill?.g.remove();
      }
      const paths = (['casing', 'base', 'prog', 'dots'] as const).map((role) => sv('path', { class: `plan-flow__road plan-flow__road--${role}${soft}`, 'data-edge': key }, this.layers[role]));
      let pill: RoadEls['pill'] = null;
      if (road.edge.label !== null) {
        const g = sv('g', { class: 'plan-flow__pill', 'data-edge': key, 'data-label': road.edge.label }, this.layers.labels);
        const inner = sv('g', { class: 'plan-flow__pill-in' }, g);
        const width = pillWidth(road.edge.label);
        sv('rect', { class: 'plan-flow__pill-face', x: r1(-width / 2), y: -PILL_HEIGHT / 2, width: r1(width), height: PILL_HEIGHT, rx: 11 }, inner);
        sv('text', { 'text-anchor': 'middle', y: 4 }, inner).textContent = road.edge.label;
        // A tap target bigger than the words: 24 px at the smallest the large view draws.
        sv('rect', { class: 'plan-flow__pill-hit', x: r1(-width / 2 - PILL_HIT_PAD), y: -PILL_HIT_HEIGHT / 2, width: r1(width + 2 * PILL_HIT_PAD), height: PILL_HIT_HEIGHT, rx: PILL_HIT_HEIGHT / 2 }, g);
        const { from, to } = road.edge;
        g.addEventListener('click', () => this.pick(from, to));
        pill = { g, inner };
      }
      this.roads.set(key, { paths, pill });
    }
  }

  private glide(from: Frame | null, to: Frame): void {
    if (this.glideRaf !== null) cancelAnimationFrame(this.glideRaf);
    this.glideRaf = null;
    this.size(to.width, to.height);
    if (from === null || reducedMotion()) {
      this.draw(to);
      this.settle();
      return;
    }
    const started = performance.now();
    const tick = (now: number): void => {
      if (this.disposed) return;
      const t = Math.min(1, (now - started) / FLOW_GLIDE_MS);
      this.draw(t < 1 ? between(from, to, ease(t)) : to);
      if (t < 1) this.glideRaf = requestAnimationFrame(tick);
      else {
        this.glideRaf = null;
        this.settle();
      }
    };
    this.glideRaf = requestAnimationFrame(tick);
  }

  /** A glide ended: steps that left the flow go. */
  private settle(): void {
    const flow = this.flow;
    if (flow === null) return;
    const ids = new Set(flow.steps.map((step) => step.id));
    for (const [id, node] of this.nodes) {
      if (!ids.has(id)) {
        node.g.remove();
        this.nodes.delete(id);
      }
    }
  }

  /** How big the diagram is drawn (see MAX_SCALE). The large view fits the
   * window's width, not the column left beside an open panel: opening a
   * step does not shrink the road to that column, it scrolls to the step;
   * on a desktop it also fits the window's height when it can (windowRoom),
   * so a road the panel's column leaves wider than it, with ‹ and › under
   * it, is drawn as much smaller as that strip takes. */
  private size(width: number, height: number): void {
    const phone = isPhone();
    if (!this.large) {
      const room = this.view.clientWidth - 16;
      const fit = room > 0 ? room / width : 1;
      const tall = room > 0 ? this.chapterRoom(height, fit) : null;
      if (tall === null) this.scale = Math.min(MAX_SCALE, fit);
      // In a chapter that fits the window, a road that fits the column at
      // full size grows to fill its width (as far as the free height and
      // CHAPTER_MAX allow); one that fits it whole at a size whose words
      // still read is drawn whole across it; one that does not is drawn as
      // tall as the free height up to full size, wider than the column (it
      // scrolls sideways), never smaller than the column's width allows
      // nor than CHAPTER_FLOOR (the chapter scrolls when that is taller).
      else if (fit >= MAX_SCALE) this.scale = Math.max(MAX_SCALE, Math.min(fit, tall, CHAPTER_MAX));
      else if (fit >= CHAPTER_WHOLE) this.scale = fit;
      else this.scale = Math.min(MAX_SCALE, Math.max(fit, tall, CHAPTER_FLOOR));
      return;
    }
    // On a desktop the whole width inside the view's borders: a road just
    // over the floor's width still shows whole.
    const room = phone ? this.view.clientWidth - 16 : this.root.clientWidth - (this.view.offsetWidth - this.view.clientWidth) - 2;
    const fit = room > 0 ? room / width : 1;
    const whole = phone ? null : this.windowRoom(width, height);
    this.scale = Math.min(MAX_SCALE, Math.max(phone ? PHONE_FLOOR : LARGE_FLOOR, whole === null ? fit : Math.min(fit, whole)));
  }

  /** The large view on a desktop shows a whole drawing in the window when
   * it can, the Blueprint's and Gru's alike (owner 2026-12-20: "we don't
   * want users to learn 2 layouts"): the scale at which it fits the
   * window's height, the layer's room less its padding, the box's border
   * and padding, all above the road (heading, notes, bar), the frame round
   * it (the strip for ‹ and › when the road is wider than its column, as
   * beside an open step) and the foot under it (caption, a decision's
   * ways, the key, what the layer adds there). The layer's own size is
   * watched, so a window made shorter or taller draws the road again; a
   * foot that grows (a decision's ways on a second row) or notes that come
   * are the root's size, watched already.
   *
   * It also says how tall a step's panel beside the road may be: from the
   * road's top to the window's foot (`--pf-panel-room`, plan-flow.css), so
   * a longer panel scrolls inside itself and never makes the view scroll. */
  private windowRoom(width: number, height: number): number | null {
    const layer = this.layer;
    if (layer === null) return null;
    if (this.watchedLayer !== layer) {
      if (this.watchedLayer !== null) this.resize?.unobserve(this.watchedLayer);
      this.watchedLayer = layer;
      this.resize?.observe(layer);
    }
    const box = layer.firstElementChild;
    if (!(box instanceof HTMLElement)) return null;
    const px = (value: string): number => parseFloat(value) || 0;
    const layerStyle = getComputedStyle(layer);
    const boxStyle = getComputedStyle(box);
    const bottomEdges = px(layerStyle.paddingBottom) + px(boxStyle.borderBottomWidth) + px(boxStyle.paddingBottom);
    const edges = px(layerStyle.paddingTop) + px(boxStyle.borderTopWidth) + px(boxStyle.paddingTop) + bottomEdges;
    const root = this.root.getBoundingClientRect();
    const frame = this.frameBox.getBoundingClientRect();
    const foot = this.foot.getBoundingClientRect();
    // Where the road's top is with the view scrolled to its top.
    const frameTop = frame.top - layer.getBoundingClientRect().top + layer.scrollTop;
    this.root.style.setProperty('--pf-panel-room', `${Math.max(PANEL_LEAST, Math.floor(layer.clientHeight - bottomEdges - frameTop))}px`);
    if (!(height > 0)) return null;
    const besides = frame.top - root.top + (this.frameBox.offsetHeight - this.canvas.offsetHeight) + (foot.bottom - frame.bottom);
    const free = layer.clientHeight - edges - besides;
    if (!(free > 0)) return null;
    const wideNow = this.view.classList.contains('is-wide');
    const at = (wide: boolean): number => (free - (wide === wideNow ? 0 : wide ? WIDE_STRIP : -WIDE_STRIP)) / height;
    // Wider than its column at that size (an open step's panel takes room
    // beside it): the strip for ‹ and › comes under it.
    const viewStyle = getComputedStyle(this.view);
    const sides = px(viewStyle.paddingLeft) + px(viewStyle.paddingRight);
    const plain = at(false);
    const scale = width * plain + sides > this.view.clientWidth + 2 ? at(true) : plain;
    return scale > 0 ? scale : null;
  }

  /** The scale that fills the chapter's free height with the drawing, or
   * null outside a chapter that fits the window (a phone, a short or zoomed
   * window: the page scrolls there). The free height is the chapter card's
   * less all else above the drawing and in the diagram's part (the
   * heading, its notes, the caption and key under it, the strip for ‹ and
   * › when it is wider than the column); what follows the diagram (Your
   * notes) comes into view as the chapter scrolls. The chapter's own size
   * is watched, so a window made taller grows the drawing. */
  private chapterRoom(height: number, fit: number): number | null {
    if (typeof matchMedia !== 'function' || !matchMedia(ROOM_FITS).matches) return null;
    const panel = this.root.closest<HTMLElement>('.plan-chapter__panel');
    if (panel === null) return null;
    if (this.watchedPanel !== panel) {
      if (this.watchedPanel !== null) this.resize?.unobserve(this.watchedPanel);
      this.watchedPanel = panel;
      this.resize?.observe(panel);
    }
    const style = getComputedStyle(panel);
    const padTop = parseFloat(style.paddingTop) || 0;
    const inner = panel.clientHeight - padTop - (parseFloat(style.paddingBottom) || 0);
    const above = this.root.getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop - padTop;
    const besides = this.root.offsetHeight - this.canvas.offsetHeight;
    const wideNow = this.view.classList.contains('is-wide');
    const strip = (wide: boolean): number => (wide === wideNow ? 0 : wide ? WIDE_STRIP : -WIDE_STRIP);
    // Taller than the width allows makes it wider than the column: the
    // strip for ‹ and › comes under it.
    const free = inner - above - besides;
    if (!(free > 0) || !(height > 0)) return null;
    const scale = (free - strip(free / height > fit + 0.001)) / height;
    return scale > 0 ? scale : null;
  }

  /** Size and draw again where everything is now (a move between places, a resize). */
  private refit(): void {
    if (this.layout === null || this.frame === null) return;
    this.size(this.layout.width, this.layout.height);
    this.draw(this.frame);
  }

  private onResize(): void {
    if (this.layout === null || this.frame === null) return;
    const before = this.scale;
    this.size(this.layout.width, this.layout.height);
    if (before !== this.scale) this.draw(this.frame);
    else this.paintMore();
  }

  private draw(frame: Frame): void {
    const layout = this.layout!;
    this.frame = frame;
    const scale = this.scale;
    this.svg.setAttribute('viewBox', `0 0 ${r1(frame.width)} ${r1(frame.height)}`);
    this.canvas.style.width = `${r1(frame.width * scale)}px`;
    this.canvas.style.height = `${r1(frame.height * scale)}px`;
    for (const [id, lane] of this.lanes) {
      const band = frame.lanes.get(id);
      const shown = band !== undefined && band.height >= 34;
      lane.g.style.display = shown ? '' : 'none';
      lane.name.style.display = shown ? '' : 'none';
      if (band === undefined) continue;
      lane.back.setAttribute('y', String(r1(laneNameBox('', band.top).top)));
      lane.rect.setAttribute('y', String(r1(band.top)));
      lane.rect.setAttribute('height', String(r1(Math.max(0, band.height))));
      lane.rect.setAttribute('width', String(r1(frame.width - 12)));
      lane.label.setAttribute('y', String(r1(band.top + 17)));
    }
    for (const [id, node] of this.nodes) {
      const place = frame.places.get(id);
      if (place === undefined || place.s < 0.03) {
        node.g.style.display = 'none';
        continue;
      }
      node.g.style.display = '';
      node.g.setAttribute('transform', `translate(${r1(place.x)} ${r1(place.y)})${place.s < 0.999 ? ` scale(${r1(place.s * 100) / 100})` : ''}`);
      if (layout.places.has(id)) {
        const bounds = stepBounds(layout.graph.steps.get(id)!);
        const button = node.button;
        button.style.width = `${r1((bounds.right - bounds.left) * scale)}px`;
        button.style.height = `${r1((bounds.bottom - bounds.top) * scale)}px`;
        button.style.transform = `translate(${r1((place.x + bounds.left) * scale)}px, ${r1((place.y + bounds.top) * scale)}px)`;
      }
    }
    for (const road of layout.roads) {
      const els = this.roads.get(road.edge.key);
      const path = roadAt(road, frame);
      if (els === undefined || path === null) continue;
      const d = pathData(path);
      for (const element of els.paths) element.setAttribute('d', d);
      if (els.pill !== null && road.labelAt !== null) {
        const at = pointAlong(path, road.labelAt);
        els.pill.g.setAttribute('transform', `translate(${r1(at.x)} ${r1(at.y)})`);
      }
    }
    if (this.moving === null) this.placeToken();
    this.paintMore();
  }

  private paintMore(): void {
    const { scrollLeft, scrollWidth, clientWidth } = this.view;
    const scrolls = scrollWidth > clientWidth + 2;
    const focused = document.activeElement;
    this.moreLeft.hidden = !scrolls;
    this.moreRight.hidden = !scrolls;
    this.moreLeft.disabled = scrollLeft <= 2;
    this.moreRight.disabled = scrollLeft + clientWidth >= scrollWidth - 2;
    this.view.classList.toggle('is-wide', scrolls);
    // ‹ or › turned off at its end (or gone, the road whole) with the focus
    // on it would drop the focus to the page: the other way takes it, or
    // with the road whole, Play (Expand in the Blueprint).
    for (const [more, other] of [[this.moreLeft, this.moreRight], [this.moreRight, this.moreLeft]] as const) {
      if (focused !== more || !(more.hidden || more.disabled)) continue;
      (other.hidden || other.disabled ? this.homeInView() : other).focus({ preventScroll: true });
    }
  }

  // ── States ──

  protected paintAll(): void {
    const flow = this.flow;
    const layout = this.layout;
    if (flow === null || layout === null) return;
    let waiting = 0;
    let anyChanged = false;
    const position = new Map(layout.graph.order.map((id, index) => [id, index + 1] as const));
    for (const step of flow.steps) {
      const node = this.nodes.get(step.id);
      if (node === undefined) continue;
      const state = this.stateOf(step);
      if (state.dashed && position.has(step.id)) waiting += 1;
      if (state.changed) anyChanged = true;
      const paint = JSON.stringify([step, state.dashed, state.chosen, state.sub, state.laneKind]);
      if (paint !== node.paint) {
        node.inner.replaceChildren();
        drawStep(node.inner, step, state, this.badges);
        node.paint = paint;
      }
      node.g.classList.toggle('is-behind', step.behind);
      node.g.classList.toggle('is-dashed', state.dashed);
      node.g.classList.toggle('is-chosen', state.chosen);
      node.g.classList.toggle('is-changed', state.changed);
      node.g.classList.toggle('is-sel', this.selected === step.id);
      node.button.classList.toggle('plan-flow__step--round', step.kind === 'start' || step.kind === 'end');
      node.button.setAttribute('aria-expanded', String(this.selected === step.id));
    }
    // Roads out of a dashed step are drawn soft too.
    for (const road of layout.roads) {
      const source = layout.graph.steps.get(road.edge.from)!;
      const soft = road.edge.behind || this.stateOf(source).dashed;
      for (const path of this.roads.get(road.edge.key)?.paths ?? []) path.classList.toggle('is-soft', soft);
    }
    this.paintAround(waiting, anyChanged);
    this.heading.textContent = this.headingText();
    this.paintPlay();
    if (this.selected !== null) this.fillPanel(this.selected, false);
  }

  /** Each step button's name: where it is, what it says, and what Play and
   * the owner did there. */
  private paintNames(): void {
    const layout = this.layout;
    if (layout === null || this.flow === null) return;
    layout.graph.order.forEach((id, index) => {
      const step = layout.graph.steps.get(id)!;
      this.nodes.get(id)?.button.setAttribute('aria-label', this.stepName(step, this.stateOf(step), index + 1));
    });
  }

  private stepName(step: FlowStep, state: StepState, place: number): string {
    const graph = this.layout!.graph;
    const ends = graph.order.filter((id) => graph.steps.get(id)!.kind === 'end').length;
    const what = step.kind === 'start' ? 'The start, ' : step.kind === 'end' ? (ends > 1 ? 'One of the ends, ' : 'The end, ') : '';
    const sentences = [`${place}. ${what}${laneName(this.flow!.lanes, step)}: ${step.title}${state.sub === null || state.dashed ? '' : `, ${state.sub}`}`, ...this.stepNotes(step, state)];
    const play = this.play;
    if (play.at === step.id) sentences.push(play.asking === step.id ? 'Play waits here for your pick' : 'Play is here');
    else if (play.passed.includes(step.id)) sentences.push('Play walked past it');
    if (step.kind === 'decision') {
      const ways = graph.out.get(step.id) ?? [];
      sentences.push(waysSentence(ways.map((way) => way.label ?? '')));
      const picked = ways.find((way) => way.to === play.picked[step.id]);
      if (picked !== undefined) sentences.push(`You picked: ${picked.label ?? ''}`);
    }
    return sentences.map(sentence).join(' ');
  }

  /** The key under the road: Play's marks, `extra` ([swatch class, words]),
   * and behind the scenes when the flow has any. */
  protected paintKey(extra: readonly (readonly [string, string])[], behind: boolean): void {
    const swatch = (className: string, words: string): HTMLElement => {
      const item = el('span', 'plan-flow__key-item');
      item.append(el('i', `plan-flow__sw ${className}`), words);
      return item;
    };
    this.key.replaceChildren(
      swatch('plan-flow__sw--here', 'Play is here'),
      swatch('plan-flow__sw--walked', 'walked'),
      ...extra.map(([className, words]) => swatch(className, words)),
      ...(behind ? [swatch('plan-flow__sw--behind', 'behind the scenes')] : []),
    );
  }

  private setBehind(on: boolean): void {
    if (on === this.behind || this.flow === null) return;
    this.behind = on;
    this.relayout();
    this.paintAll();
    this.caption.textContent = on
      ? 'Behind the scenes is showing, with dashed roads. Press Play to walk through it.'
      : 'Press Play to walk through it, or tap any step.';
  }

  // ── Steps: focus, keys, the panel ──

  private onStepKey(event: KeyboardEvent): void {
    // A press that ended off its step leaves no flag behind for the keys.
    this.pressing = false;
    const target = event.target;
    if (!(target instanceof HTMLButtonElement) || this.layout === null) return;
    // A panel opened with the mouse leaves the focus on its step: Escape still closes it.
    if (event.key === 'Escape') {
      if (this.selected === null || event.isComposing) return;
      event.preventDefault();
      this.close(true);
      return;
    }
    const order = this.layout.graph.order;
    const index = order.indexOf(target.dataset['step'] ?? '');
    if (index < 0) return;
    let next: string | undefined;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = order[index + 1];
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = order[index - 1];
    else if (event.key === 'Home') next = order[0];
    else if (event.key === 'End') next = order.at(-1);
    else return;
    event.preventDefault();
    if (next !== undefined) this.nodes.get(next)?.button.focus();
  }

  private ensureVisible(id: string): void {
    const place = this.frame?.places.get(id);
    if (place === undefined) return;
    const x = place.x * this.scale + this.canvas.offsetLeft;
    const width = this.view.clientWidth;
    const left = this.view.scrollLeft;
    if (width <= 0 || (x >= left + 90 && x <= left + width - 90)) return;
    if (typeof this.view.scrollTo === 'function') this.view.scrollTo({ left: Math.max(0, x - width / 2), behavior: reducedMotion() ? 'auto' : 'smooth' });
  }

  /** Open a step's panel. From the keyboard the focus goes into it; from a
   * tap too on a phone, where the sheet covers the road. */
  private select(id: string, by: OpenedBy): void {
    if (this.layout === null || !this.layout.graph.order.includes(id)) return;
    const was = this.selected;
    const anew = was !== id || this.panel.hidden;
    this.selected = id;
    for (const [stepId, node] of this.nodes) {
      node.g.classList.toggle('is-sel', stepId === id);
      node.button.setAttribute('aria-expanded', String(stepId === id));
    }
    this.fillPanel(id, was !== id);
    this.paintMode();
    // A panel longer than its room scrolls inside itself: a step opened
    // anew shows its own from the top, however far the last was scrolled.
    if (anew) this.panel.scrollTop = 0;
    if (by === 'key' || (by === 'pointer' && isPhone())) this.panelBody.querySelector<HTMLElement>('.plan-flow__p-title')?.focus({ preventScroll: true });
    this.ensureVisible(id);
  }

  private close(returnFocus: boolean): void {
    const was = this.selected;
    const active = document.activeElement;
    const hadFocus = active instanceof Node && this.panel.contains(active);
    this.selected = null;
    this.factsSig = '';
    this.talk?.wrap.remove();
    this.talk = null;
    for (const node of this.nodes.values()) {
      node.g.classList.remove('is-sel');
      node.button.setAttribute('aria-expanded', 'false');
    }
    this.paintMode();
    if (returnFocus && was !== null) this.nodes.get(was)?.button.focus();
    // Closed by a read (a new version took its step out) with the focus
    // in it: the focus would fall to the page, where no key reaches the
    // view.
    else if (hadFocus) this.homeInView().focus({ preventScroll: true });
  }

  private fillPanel(id: string, newStep: boolean): void {
    const step = this.flow?.steps.find((candidate) => candidate.id === id);
    if (step === undefined) {
      this.close(false);
      return;
    }
    const content = this.panelContent(step);
    const graph = this.layout!.graph;
    const before = (graph.preds.get(id) ?? []).find((pred) => !graph.back.has(edgeKey(pred, id))) ?? null;
    const ways = graph.out.get(id) ?? [];
    const after = (ways.find((way) => !way.side) ?? ways[0])?.to ?? null;
    const sig = JSON.stringify([content.key, before, after]);
    if (sig === this.factsSig && !newStep) return;
    this.factsSig = sig;
    this.panelLane.textContent = content.lane;
    const kids = content.body();
    // Only the facts are drawn again: the box below them, and the focus and
    // words in it, stay where they are through a read.
    const focused = document.activeElement;
    const hadFocus = focused instanceof Node && this.panelBody.contains(focused);
    this.panelBody.replaceChildren(...kids);
    if (content.talk === null) {
      // No box: a read-only panel (an archived plan, an earlier version).
      this.talk?.wrap.remove();
      this.talk = null;
    } else if (this.talk === null || this.talk.stepId !== id) {
      this.talk?.wrap.remove();
      this.talk = content.talk();
      this.panelFacts.append(this.talk.wrap);
    }
    if (hadFocus) this.panelBody.querySelector<HTMLElement>('.plan-flow__p-title')?.focus({ preventScroll: true });

    this.stepBefore = before;
    this.stepAfter = after;
    const navFocus = [this.backButton, this.onButton].find((button) => button === document.activeElement);
    this.backButton.disabled = before === null;
    this.onButton.disabled = after === null;
    // Turned off under the focus (Play took the panel to an end): the
    // step's title takes it, as when Step before or after is pressed.
    if (navFocus?.disabled === true) {
      this.panelBody.querySelector<HTMLElement>('.plan-flow__p-title')?.focus({ preventScroll: true });
    }
  }

  /** Where the focus goes when what held it in the diagram goes: Play in
   * the large view, Expand in the Blueprint. */
  private homeInView(): HTMLElement {
    return this.large ? this.playButton : this.largeButton;
  }

  /** Say how a write went: in its panel while that is shown; a failure
   * whose panel is gone says so under the heading, with the words. */
  protected tell(talk: Talk, words: string, elsewhere: Note | null): void {
    talk.status.textContent = words;
    if (elsewhere !== null && !(talk.wrap.isConnected && !this.panel.hidden)) this.addNote(elsewhere);
  }

  /** A write about a step is on its way (`held`) or done. Its buttons rest
   * meanwhile: they say so (aria-disabled, drawn as off) and a press does
   * nothing ({@link talkHeld}), but they are never disabled, so the one
   * pressed keeps the focus. A disabled button drops the focus to the page
   * in Chromium, where Escape reaches neither the step's panel nor the
   * large view; on the button, a screen reader hears it rest and the
   * status line under it say how the write went. */
  protected holdTalk(talk: Talk, held: boolean): void {
    for (const button of talk.buttons) {
      if (held) button.setAttribute('aria-disabled', 'true');
      else button.removeAttribute('aria-disabled');
    }
  }

  /** Whether a write about the step is on its way: a second press waits. */
  protected talkHeld(talk: Talk): boolean {
    return talk.buttons.some((button) => button.getAttribute('aria-disabled') === 'true');
  }

  // ── Play ──

  protected startPlaying(): void {
    if (this.layout === null) return;
    this.playing = true;
    this.paintPlay();
    if (this.moving !== null || this.play.asking !== null) return;
    this.advance();
  }

  private pause(): void {
    this.playing = false;
    this.clearTimer();
    this.paintPlay();
  }

  private stepOnce(): void {
    this.clearTimer();
    if (this.moving !== null) return;
    if (this.play.asking !== null) {
      this.branchBox.querySelector('button')?.focus();
      return;
    }
    this.advance();
  }

  private resetPlay(announce: boolean): void {
    this.stopMove();
    this.clearTimer();
    this.playing = false;
    this.play = PLAY_IDLE;
    this.paintPlay();
    if (announce || this.caption.textContent === '') this.caption.textContent = 'Press Play to walk through it, or tap any step.';
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** One step on. After an end Play starts again, and a way picked ahead of
   * time stays picked (playNext). A way picked while the marker moves, at
   * the decision it is leaving too, is still picked when it lands. */
  private advance(): void {
    const layout = this.layout;
    if (layout === null) return;
    const { play, move } = playNext(this.play, layout.graph);
    if (move.kind === 'move') {
      const before = this.play.picked;
      this.moveAlong(this.currentPath(move.edge), () => {
        let landed = play;
        for (const [from, to] of Object.entries(this.play.picked)) {
          if (before[from] !== to) landed = playPick(landed, layout.graph, from, to);
        }
        this.arrived(landed);
      });
      return;
    }
    this.arrived(play);
  }

  private currentPath(key: string): FlowPath | null {
    const road = this.layout!.roads.find((candidate) => candidate.edge.key === key);
    return road === undefined || this.frame === null ? null : roadAt(road, this.frame);
  }

  private moveAlong(path: FlowPath | null, land: () => void): void {
    if (path === null || reducedMotion()) {
      land();
      return;
    }
    const length = pathLength(path);
    const duration = Math.max(650, Math.min(1500, 420 + length * 2.1));
    const started = performance.now();
    this.token.setAttribute('visibility', 'visible');
    this.token.classList.remove('is-wait');
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      if (this.moving !== null) cancelAnimationFrame(this.moving.raf);
      this.moving = null;
      land();
    };
    const tick = (now: number): void => {
      if (done || this.disposed) return;
      const t = Math.min(1, (now - started) / duration);
      const at = pointAlong(path, ease(t));
      this.token.setAttribute('transform', `translate(${r1(at.x)} ${r1(at.y)})`);
      if (t < 1) this.moving = { raf: requestAnimationFrame(tick), finish };
      else finish();
    };
    this.moving = { raf: requestAnimationFrame(tick), finish };
  }

  private stopMove(): void {
    if (this.moving === null) return;
    cancelAnimationFrame(this.moving.raf);
    this.moving = null;
  }

  private arrived(play: FlowPlay): void {
    if (this.disposed) return;
    this.play = play;
    this.paintPlay();
    const at = play.at;
    const step = at === null ? undefined : this.layout?.graph.steps.get(at);
    if (step === undefined) return;
    this.ensureVisible(step.id);
    if (this.selected !== null && this.selected !== step.id) this.select(step.id, 'play');
    if (play.finished) {
      this.playing = false;
      this.paintPlay();
      this.captionWith('✓', `${sentence(step.title)} Press Play again, or choose the other way at a decision.`);
      return;
    }
    if (play.asking !== null) {
      this.captionWith(String(play.count), `${sentence(step.title)} Pick a way to go on:`);
      return;
    }
    const state = this.stateOf(step);
    this.captionWith(String(play.count), this.playWords(step, state));
    if (this.playing) this.timer = setTimeout(() => {
      this.timer = null;
      if (this.playing) this.advance();
    }, state.dashed ? FLOW_DWELL_MS * 1.8 : FLOW_DWELL_MS);
  }

  /** The owner picks the way on at a decision. */
  private pick(from: string, to: string): void {
    const layout = this.layout;
    if (layout === null || !this.large) return;
    const waited = this.play.asking === from;
    this.play = playPick(this.play, layout.graph, from, to);
    const label = (layout.graph.out.get(from) ?? []).find((way) => way.to === to)?.label ?? '';
    this.paintPlay();
    if (waited) {
      if (this.playing) this.advance();
      else this.caption.textContent = `“${label}” it is. Press Next step or ${this.playLabel.textContent}.`;
    } else {
      this.caption.textContent = `When Play reaches “${layout.graph.steps.get(from)!.title}”, it goes “${label}”.`;
    }
  }

  private captionWith(badgeText: string, words: string): void {
    this.caption.replaceChildren(el('span', 'plan-flow__n', badgeText), words);
  }

  private paintPlay(): void {
    const layout = this.layout;
    const play = this.play;
    // The label says what a press does; a toggle's pressed state would say it twice.
    this.playLabel.textContent = this.playing ? 'Pause' : play.finished ? 'Play again' : play.at !== null ? 'Play on' : 'Play';
    this.playIcon.setAttribute('d', this.playing ? 'M3 2h3v10H3zM8 2h3v10H8z' : 'M3 1.8v10.4L12 7z');
    for (const [id, node] of this.nodes) {
      node.g.classList.toggle('is-lit', play.at === id);
      node.g.classList.toggle('is-walked', play.passed.includes(id) && play.at !== id);
    }
    for (const [key, road] of this.roads) for (const path of road.paths) path.classList.toggle('is-walked', play.walked.includes(key));
    for (const [key, road] of this.roads) {
      if (road.pill === null) continue;
      const [from, to] = key.split('>') as [string, string];
      road.pill.g.classList.toggle('is-ask', play.asking === from);
      road.pill.g.classList.toggle('is-pick', play.picked[from] === to);
    }
    // At a decision: the ways on, as buttons.
    const asking = play.asking;
    const focused = document.activeElement;
    const heldWay = focused instanceof HTMLElement && this.branchBox.contains(focused) ? focused.textContent : null;
    if (asking !== null && layout !== null) {
      this.branchBox.replaceChildren(...(layout.graph.out.get(asking) ?? []).map((way) => {
        const button = el('button', 'plan-flow__btn plan-flow__btn--way', way.label ?? '');
        button.type = 'button';
        button.addEventListener('click', () => this.pick(asking, way.to));
        return button;
      }));
      this.branchBox.hidden = false;
    } else {
      this.branchBox.replaceChildren();
      this.branchBox.hidden = true;
    }
    // A way's button held the focus: the same way keeps it when the ways
    // are drawn again; once picked (the ways go), what goes on from here
    // takes it, Pause while Play walks, else Next step, as the caption
    // says. Never the page, where no key reaches the view.
    if (heldWay !== null) {
      const same = [...this.branchBox.querySelectorAll('button')].find((button) => button.textContent === heldWay);
      (same ?? (this.playing ? this.playButton : this.nextButton)).focus({ preventScroll: true });
    }
    this.paintNames();
    if (this.moving === null) this.placeToken();
  }

  /** The marker waits on a decision until the owner picks; otherwise the
   * step Play is on is lit and the marker is away. */
  private placeToken(): void {
    const at = this.play.asking;
    const place = at === null ? undefined : this.frame?.places.get(at);
    if (place === undefined) {
      this.token.setAttribute('visibility', 'hidden');
      this.token.classList.remove('is-wait');
      return;
    }
    this.token.setAttribute('transform', `translate(${r1(place.x)} ${r1(place.y)})`);
    this.token.setAttribute('visibility', 'visible');
    this.token.classList.add('is-wait');
  }

  private stopMotion(): void {
    this.stopMove();
    this.clearTimer();
    if (this.glideRaf !== null) cancelAnimationFrame(this.glideRaf);
    this.glideRaf = null;
  }
}

/** The Blueprint's "How it works": the plan's flow, what decided each step
 * (its cards and assumptions), its versions, and Margo. */
class BlueprintFlow extends FlowDiagram implements BlueprintPartHandle {
  private current: BlueprintView | null = null;
  private doc: BlueprintDocument | null = null;
  /** The latest version's document last drawn: words typed on a step are
   * kept against it, not against an earlier version read meanwhile. */
  private latestDoc: BlueprintDocument | null = null;

  // ── Reads of the plan ──

  update(view: BlueprintView): void {
    if (this.disposed) return;
    if (view.blueprint.format !== 2 || view.blueprint.document.flow === null) {
      throw new FlowPartError(`the flow part was given revision ${view.blueprint.revision}, which has no flow to draw`);
    }
    this.current = view;
    const doc = view.blueprint.document;
    this.doc = doc;
    // An earlier version takes nothing out: it is only read.
    if (view.latest === undefined) {
      this.keepWordsOfStepsTakenOut(this.latestDoc, doc);
      this.latestDoc = doc;
    }
    if (view.plan.status === 'archived') this.keepWordsOfArchivedPlan();
    this.drawFlow(doc.flow!);
  }

  /** An earlier version shown, to read only: which, and the latest's number. */
  private version(): StepFacts['version'] {
    const view = this.current;
    return view?.latest === undefined ? null : { shown: view.blueprint.revision, latest: view.latest };
  }

  protected headingText(): string {
    const view = this.current;
    if (!this.large || view === null) return 'How it works';
    const version = this.version();
    return `How ${view.plan.name} works${version === null ? '' : ` · version ${version.shown} of ${version.latest}`}`;
  }

  // ── Words on steps Margo took out ──

  /** A step Margo took out takes its typed words with it: they stay on
   * show, with its name, so they can still be copied. */
  private keepWordsOfStepsTakenOut(before: BlueprintDocument | null, doc: BlueprintDocument): void {
    const steps = new Set(doc.flow!.steps.map((step) => step.id));
    const hadFocus = this.talk !== null && this.talk.wrap.contains(document.activeElement);
    let added = false;
    for (const [id, words] of [...this.drafts]) {
      if (steps.has(id)) continue;
      this.drafts.delete(id);
      // Its box goes with it, so no later panel holds it.
      if (this.talk?.stepId === id) {
        this.talk.wrap.remove();
        this.talk = null;
      }
      if (words.trim() === '') continue;
      const title = before?.flow?.steps.find((step) => step.id === id)?.title ?? id;
      this.notes = [...this.notes, { lead: `${PLANNER_NAME} took the step “${title}” out. What you typed there:`, words }];
      added = true;
    }
    if (!added) return;
    this.paintNotes();
    if (hadFocus) this.notesBox.querySelector<HTMLElement>('.plan-flow__note')?.focus({ preventScroll: true });
  }

  /** An archived plan takes no more changes: words typed on its steps and
   * not sent stay on show, each with its step's name, as for a step taken
   * out; a box closed meanwhile is no exception. */
  private keepWordsOfArchivedPlan(): void {
    if (this.drafts.size === 0) return;
    const talk = this.talk;
    const hadFocus = talk !== null && talk.wrap.contains(document.activeElement);
    talk?.wrap.remove();
    this.talk = null;
    const doc = this.latestDoc ?? this.doc;
    let added = false;
    for (const [id, words] of [...this.drafts]) {
      this.drafts.delete(id);
      if (words.trim() === '') continue;
      const title = doc?.flow?.steps.find((step) => step.id === id)?.title ?? id;
      this.notes = [...this.notes, { lead: `The plan was archived. What you typed about “${title}”:`, words }];
      added = true;
    }
    if (!added) return;
    this.paintNotes();
    if (hadFocus) this.notesBox.querySelector<HTMLElement>('.plan-flow__note:last-child')?.focus({ preventScroll: true });
  }

  /** The part goes (the latest version has no flow): the notes on show and
   * the words typed on its steps and not sent, for the page to keep on
   * show, and whether the focus was in it. */
  letGo(): BlueprintLeftovers {
    const active = document.activeElement;
    const hadFocus = active instanceof Node && this.root.contains(active);
    const doc = this.latestDoc ?? this.doc;
    const typed = [...this.drafts]
      .filter(([, words]) => words.trim() !== '')
      .map(([id, words]) => ({ lead: `What you typed about “${doc?.flow?.steps.find((step) => step.id === id)?.title ?? id}”:`, words }));
    return { notes: [...this.notes, ...typed], hadFocus };
  }

  // ── States ──

  protected stateOf(step: FlowStep): StepState {
    const view = this.current!;
    const card = step.unsure === null ? undefined : view.questions.find((question) => question.key === step.unsure);
    const chosen = card !== undefined && card.status === 'answered' && card.answer !== null;
    return {
      dashed: step.unsure !== null && !chosen,
      chosen,
      // The answer alone: the green chip says the owner chose it.
      sub: chosen ? describeAnswer(card.card, card.answer!) : step.sub,
      laneKind: this.laneKind(step),
      changed: view.latest === undefined && step.decidedBy.some((key) => view.questions.some((question) => question.key === key && question.changedSinceBlueprint)),
    };
  }

  protected stepNotes(_step: FlowStep, state: StepState): readonly string[] {
    return [...(state.dashed ? [`${PLANNER_NAME} isn't sure yet`] : []), ...(state.changed ? ['Your answer is newer than this version'] : [])];
  }

  protected playWords(step: FlowStep, state: StepState): string {
    return state.dashed
      ? `${PLANNER_NAME} isn't sure what happens here yet. It waits on your answer: tap the step to answer it.`
      : sentence(`${step.title}${state.sub === null ? '' : ` (${state.sub})`}`);
  }

  protected paintAround(waiting: number, changed: boolean): void {
    const view = this.current!;
    const doc = this.doc!;
    const flow = doc.flow!;
    const layout = this.layout!;
    this.paintHead(flow, waiting);
    this.paintBehindNote(doc, view.questions);
    this.paintKey([
      ...(waiting > 0 ? [['plan-flow__sw--ask', `${PLANNER_NAME} isn't sure yet`] as const] : []),
      ...(changed ? [['plan-flow__sw--changed', 'your answer is newer than this version'] as const] : []),
    ], flow.steps.some((step) => step.behind));
    const version = this.version();
    this.alt.textContent = `${version === null ? '' : `${versionWords(version)} `}${flowSummary(view.plan.name, doc, layout.graph, waiting, layout.behind, this.large)}`;
  }

  private paintHead(flow: NonNullable<BlueprintDocument['flow']>, waiting: number): void {
    // In the column a chip says which version it is; the large view's heading does.
    const version = this.version();
    const shown = version === null || this.large ? [] : [el('span', 'pp-chip plan-flow__version', `Version ${version.shown} of ${version.latest} · can't be changed`)];
    const chips = flow.lanes.map((lane) => el('span', lane.app ? 'pp-chip pp-chip--rev' : 'pp-chip', lane.name));
    // "no open questions" only when none waits, on the road or off it.
    const anyWaits = this.current?.questions.some((question) => question.status === 'open') ?? false;
    const open = waiting > 0 ? [el('span', 'pp-chip pp-chip--alert', `${plural(waiting, 'open question', 'open questions')}`)]
      : anyWaits ? [] : [el('span', 'pp-chip pp-chip--done', 'no open questions')];
    this.headNote.replaceChildren(...shown, ...chips, ...open);
  }

  private paintBehindNote(doc: BlueprintDocument, questions: readonly PlanViewQuestionJson[]): void {
    // An earlier version says nothing of answers changed since: GC says that of the latest.
    const count = this.version() === null ? changesBehind(doc, questions) : 0;
    const show = count > 0 && !this.behind;
    this.behindNote.hidden = !show;
    this.behindNote.textContent = show ? `${plural(count, 'newer answer', 'newer answers')} behind the scenes` : '';
    if (show) this.behindInput.setAttribute('aria-describedby', this.behindNote.id);
    else this.behindInput.removeAttribute('aria-describedby');
  }

  // ── The step's panel ──

  protected panelContent(step: FlowStep): PanelContent {
    const view = this.current!;
    const facts = stepFacts({ plan: view.plan, questions: view.questions, document: this.doc!, version: this.version() }, step);
    const readOnly = facts.archived || facts.version !== null;
    return {
      key: facts,
      lane: facts.lane,
      body: () => this.factsOf(facts, readOnly),
      // No box: an archived plan's words are notes by now (`keepWordsOfArchivedPlan`);
      // an earlier version's stay in `drafts` for the latest, and show above.
      talk: readOnly ? null : () => this.talkBox(facts),
    };
  }

  /** The facts in a step's panel: what decided it, and the ways to the deck,
   * to What Margo assumed and to her. */
  private factsOf(facts: StepFacts, readOnly: boolean): HTMLElement[] {
    const kids: HTMLElement[] = [];
    const chips = el('div', 'plan-flow__p-chips');
    if (facts.waiting !== null) chips.append(el('span', 'pp-chip pp-chip--alert', `${PLANNER_NAME} isn't sure yet`));
    if (facts.changed) chips.append(el('span', 'pp-chip pp-chip--rev', 'Your answer is newer'));
    if (facts.behind) chips.append(el('span', 'pp-chip pp-chip--park', 'Behind the scenes'));
    if (chips.childElementCount > 0) kids.push(chips);
    const title = el('h4', 'plan-flow__p-title', facts.title);
    title.tabIndex = -1;
    kids.push(title);
    if (facts.sub !== null && facts.chosen === null) kids.push(el('p', 'plan-flow__p-sub', facts.sub));
    if (facts.what !== null) kids.push(el('p', 'plan-flow__p-what', facts.what));
    if (facts.changed) {
      // The build plan's one sentence for an answer newer than the drawing.
      const newer = facts.decided.flatMap((reason) => (reason.kind === 'answer' && reason.changed ? [`“${reason.question}”`] : []));
      const yours = newer.length === 1 ? `Your answer to ${newer[0]!} is` : `Your answers to ${joinNames(newer)} are`;
      kids.push(el('p', 'plan-flow__p-note plan-flow__p-note--changed', facts.archived
        ? `${yours} newer than this version. “${facts.title}” was drawn without ${newer.length === 1 ? 'it' : 'them'}.`
        : `${yours} newer than this version. “${facts.title}” was drawn without ${newer.length === 1 ? 'it' : 'them'}, so ${PLANNER_NAME} redraws it.`));
    }
    if (facts.behind) kids.push(el('p', 'plan-flow__p-note', 'Behind the scenes: you only see this step when you ask to.'));
    if (facts.waiting !== null) kids.push(this.waitingCard(facts.waiting, facts));
    if (facts.chosen !== null) {
      kids.push(el('span', 'lbl', 'Decided by'));
      kids.push(this.answerRow(facts.chosen.key, facts.chosen.question, facts.chosen.answer, 'owner', readOnly));
      if (!readOnly) kids.push(el('p', 'plan-flow__p-hint', `You answered ${PLANNER_NAME}'s open question here. She draws it into the plan on her next turn.`));
    }
    if (facts.decided.length > 0) {
      if (facts.chosen === null) kids.push(el('span', 'lbl', 'Decided by'));
      for (const reason of facts.decided) {
        if (reason.kind === 'answer') kids.push(this.answerRow(reason.key, reason.question, reason.answer, reason.by, readOnly));
        else if (reason.kind === 'waiting') kids.push(this.waitingCard({ key: reason.key, question: reason.question, pick: null }, facts));
        else kids.push(this.assumptionRow(reason, readOnly));
      }
    }
    if (facts.requirements.length > 0) {
      kids.push(el('span', 'lbl', 'Requirements'));
      const list = el('div', 'plan-flow__reqs');
      for (const requirement of facts.requirements) {
        const row = el('p', requirement.dropped ? 'plan-flow__req plan-flow__req--dropped' : 'plan-flow__req');
        row.append(el('b', '', requirement.id), ` ${requirement.text}${requirement.dropped ? ' (dropped)' : ''}`);
        list.append(row);
      }
      kids.push(list);
    }
    if (facts.archived) kids.push(el('p', 'plan-flow__p-hint', 'This plan is archived: it takes no more changes.'));
    else if (facts.version !== null) {
      kids.push(el('p', 'plan-flow__p-hint', `You're reading ${versionWords(facts.version, false)}`));
      // The box is the latest's: what was typed in it shows here, kept for it.
      const typed = this.drafts.get(facts.id) ?? '';
      if (typed.trim() !== '') kids.push(el('p', 'plan-flow__p-note', 'What you typed here on the latest version, kept there for you:'), el('blockquote', 'plan-flow__note-words', typed));
    }
    return kids;
  }

  private answerRow(key: string, question: string, answer: string, by: 'owner' | 'planner', archived: boolean): HTMLElement {
    const row = el('div', 'plan-flow__reason');
    const chip = el('span', 'pp-chip pp-chip--done plan-flow__reason-chip');
    chip.append(by === 'planner' ? `${PLANNER_NAME} noted: ` : '✓ You chose: ', el('b', '', answer));
    row.append(chip, el('span', 'plan-flow__reason-why', by === 'planner' ? `${PLANNER_NAME} recorded your answer to “${question}” from what you said` : `Your answer to “${question}”`));
    if (!archived) {
      const change = el('button', 'plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', 'Change my answer');
      change.type = 'button';
      change.setAttribute('aria-label', `Change my answer to: ${question}`);
      change.addEventListener('click', () => this.toDeck(key));
      row.append(change);
    }
    return row;
  }

  /** Margo's call: what she assumed, and the way to it under What Margo
   * assumed, where it is kept or changed. */
  private assumptionRow(reason: Extract<StepReason, { kind: 'assumption' }>, readOnly: boolean): HTMLElement {
    const row = el('div', 'plan-flow__reason');
    const chip = el('span', 'pp-chip pp-chip--work plan-flow__reason-chip');
    chip.append(`${PLANNER_NAME}'s call: `, el('b', '', reason.says));
    const leads = this.current?.showAssumption !== undefined;
    row.append(chip, el('span', 'plan-flow__reason-why', `${PLANNER_NAME} assumed this without asking you. ${readOnly
      ? 'It is under What Margo assumed in the Blueprint.'
      : leads ? 'Keep it or change it under What Margo assumed in the Blueprint.'
      : 'It is under What Margo assumed in the Blueprint: close this view to keep it or change it.'}`));
    if (leads) {
      const open = el('button', 'plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm plan-flow__to-assumed', 'Open it in What Margo assumed');
      open.type = 'button';
      open.setAttribute('aria-label', `Open it in What Margo assumed: ${reason.says}`);
      open.addEventListener('click', () => this.toAssumption(reason.key));
      row.append(open);
    }
    return row;
  }

  /** What Margo assumed, in the Blueprint: the large view makes way, and the
   * assumption's panel opens there with the focus. */
  private toAssumption(key: string): void {
    const show = this.current?.showAssumption;
    if (show === undefined) return;
    this.closeLarge(false);
    if (!show(key)) this.largeButton.focus({ preventScroll: true });
  }

  private waitingCard(waiting: NonNullable<StepFacts['waiting']>, facts: StepFacts): HTMLElement {
    const archived = facts.archived;
    const card = el('div', 'plan-flow__q-card');
    card.append(el('p', 'plan-flow__q-lead', `${PLANNER_NAME} isn't sure. This step waits on your answer to:`), el('b', 'plan-flow__q', waiting.question));
    if (waiting.pick !== null && waiting.pick !== '') {
      const says = el('p', 'plan-flow__says');
      says.append(el('b', '', `${PLANNER_NAME}'s pick: `), waiting.pick);
      card.append(says);
    }
    if (archived) card.append(el('p', 'plan-flow__p-hint', 'This plan is archived, so the question stays open.'));
    else if (facts.version !== null) card.append(el('p', 'plan-flow__p-hint', 'It still waits in your deck: answer it there, or from the latest version.'));
    else {
      const answer = el('button', 'plan-flow__btn', 'Answer it');
      answer.type = 'button';
      answer.setAttribute('aria-label', `Answer it: ${waiting.question}`);
      answer.addEventListener('click', () => this.toDeck(waiting.key));
      const row = el('div', 'plan-flow__acts');
      row.append(answer);
      card.append(row, el('p', 'plan-flow__p-hint', 'It is the same card that waits in your deck. Once you answer, the step is drawn solid.'));
    }
    return card;
  }

  /** The deck at a card: the large view makes way for it first (the deck's
   * end screen leads back). */
  private toDeck(key: string): void {
    const view = this.current;
    if (view === null) return;
    this.closeLarge(false);
    view.actions.openDeckAt(key);
  }

  private talkBox(facts: StepFacts): Talk {
    const wrap = el('div', 'plan-flow__talk');
    const label = el('span', 'lbl', 'Not quite right?');
    const box = el('textarea', 'plan-flow__talk-box');
    box.id = `${this.id}-talk-${facts.id}`;
    box.rows = 3;
    box.maxLength = PLAN_MESSAGE_MAX_CHARS;
    box.placeholder = `Say what should happen here, or ask ${PLANNER_NAME} about it`;
    box.setAttribute('aria-label', `Change or ask about: ${facts.title}`);
    box.value = this.drafts.get(facts.id) ?? '';
    box.addEventListener('input', () => this.drafts.set(facts.id, box.value));
    const change = el('button', 'plan-flow__btn', 'Change this step');
    change.type = 'button';
    const ask = el('button', 'plan-flow__btn plan-flow__btn--2', `Ask ${PLANNER_NAME} about this step`);
    ask.type = 'button';
    const status = el('p', 'plan-flow__talk-status');
    status.setAttribute('role', 'status');
    const acts = el('div', 'plan-flow__acts');
    acts.append(change, ask);
    wrap.append(label, box, acts, status);
    const talk: Talk = { stepId: facts.id, wrap, box, buttons: [change, ask], status };
    change.addEventListener('click', () => void this.send(talk, 'change', facts.title));
    ask.addEventListener('click', () => void this.send(talk, 'ask', facts.title));
    return talk;
  }

  /** Write to Margo about the step: her turn follows. The words are put
   * away only when they are still what the box holds. */
  private async send(talk: Talk, intent: 'change' | 'ask', title: string): Promise<void> {
    const view = this.current;
    const text = talk.box.value.trim();
    if (view === null || this.talkHeld(talk)) return;
    if (text === '') {
      talk.status.textContent = intent === 'change' ? 'Say what should happen here first.' : 'Write your question first.';
      talk.box.focus();
      return;
    }
    this.holdTalk(talk, true);
    talk.status.textContent = 'Sending…';
    try {
      await view.actions.say(text, { kind: 'step', key: talk.stepId, intent, revision: view.blueprint.revision });
      if ((this.drafts.get(talk.stepId) ?? '').trim() === text) this.drafts.delete(talk.stepId);
      if (talk.box.value.trim() === text) talk.box.value = '';
      this.tell(talk, intent === 'change'
        ? `Sent. ${PLANNER_NAME} changes the step and redraws it, and answers in the conversation: close this view to read it.`
        : `Sent. ${PLANNER_NAME} answers in the conversation: close this view to read it.`, null);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      this.tell(talk, `Not sent: ${why}`, { lead: `Your words about “${title}” were not sent: ${why}`, words: text });
    } finally {
      this.holdTalk(talk, false);
    }
  }
}

/** A sentence ends once: "Signal in the shop?" keeps its question mark. */
function sentence(text: string): string {
  return /[.?!…]$/.test(text) ? text : `${text}.`;
}

/** Words a screen reader skips: a picture made of a character. */
function hidden(text: string): HTMLElement {
  const span = el('span', 'plan-flow__glyph', text);
  span.setAttribute('aria-hidden', 'true');
  return span;
}

function isPhone(): boolean {
  return typeof matchMedia === 'function' && matchMedia(PHONE).matches;
}

function reducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** "How it works": the flow diagram, as the Blueprint's `flow` part. */
export const flowPart: BlueprintPart = (mount) => new BlueprintFlow(mount);

