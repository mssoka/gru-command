/**
 * Play on the flow diagram (#693 phase 2; docs/PLAN-ROOM.md "How it
 * works"): a walk along the usual way, one step at a time. At a decision
 * Play stops and the owner picks the way on; a way picked ahead of time (a
 * branch's words tapped on the diagram) is taken when Play gets there.
 *
 * Pure: the page animates each move and keeps the walk across reads of the
 * plan (`keepPlay`), so a new revision or the behind-the-scenes switch
 * leaves Play where it was whenever that step is still drawn.
 */

import { edgeKey, type FlowGraph } from './plan-flow-layout.js';

/** A way on that the graph does not have: a page bug. */
export class FlowPlayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FlowPlayError';
  }
}

export interface FlowPlay {
  /** The step Play is on; null before it starts. */
  readonly at: string | null;
  /** Steps reached, the start included. */
  readonly count: number;
  /** Roads walked, by key, in the order first walked. */
  readonly walked: readonly string[];
  /** Steps walked past. */
  readonly passed: readonly string[];
  /** Ways picked at decisions, waiting for Play to get there. */
  readonly picked: Readonly<Record<string, string>>;
  /** A decision Play waits at for the owner's pick. */
  readonly asking: string | null;
  /** Play reached an end. */
  readonly finished: boolean;
}

export type FlowPlayMove =
  /** Play started, on the start. */
  | { readonly kind: 'start'; readonly at: string }
  /** Play went along a road. */
  | { readonly kind: 'move'; readonly from: string; readonly to: string; readonly edge: string }
  /** Play waits at a decision for the owner's pick. */
  | { readonly kind: 'ask'; readonly at: string }
  /** Play is at an end. */
  | { readonly kind: 'finish'; readonly at: string };

export const PLAY_IDLE: FlowPlay = { at: null, count: 0, walked: [], passed: [], picked: {}, asking: null, finished: false };

/** What arriving at `at` means: wait at a decision with no pick, stop at an end. */
function arrive(play: FlowPlay, graph: FlowGraph): FlowPlay {
  const at = play.at!;
  const step = graph.steps.get(at)!;
  const ways = graph.out.get(at) ?? [];
  if (step.kind === 'end' || ways.length === 0) return { ...play, asking: null, finished: true };
  if (step.kind === 'decision' && play.picked[at] === undefined) return { ...play, asking: at };
  return { ...play, asking: null };
}

/** One step on: start, go along one road, or say why not (a decision
 * waiting for a pick, an end reached). After an end, Play starts again. */
export function playNext(play: FlowPlay, graph: FlowGraph): { readonly play: FlowPlay; readonly move: FlowPlayMove } {
  if (play.at === null || play.finished) {
    // A way picked ahead of time stays picked for the new walk.
    const started = arrive({ ...PLAY_IDLE, picked: play.picked, at: graph.start, count: 1 }, graph);
    return { play: started, move: { kind: 'start', at: graph.start } };
  }
  const at = play.at;
  if (play.asking !== null) return { play, move: { kind: 'ask', at: play.asking } };
  const ways = graph.out.get(at) ?? [];
  const step = graph.steps.get(at)!;
  let to: string;
  let picked = play.picked;
  if (step.kind === 'decision') {
    const pick = play.picked[at];
    if (pick === undefined) return { play: { ...play, asking: at }, move: { kind: 'ask', at } };
    to = pick;
    const { [at]: _used, ...rest } = play.picked;
    picked = rest;
  } else {
    const way = ways[0];
    if (way === undefined) return { play: { ...play, finished: true }, move: { kind: 'finish', at } };
    to = way.to;
  }
  const edge = edgeKey(at, to);
  const moved = arrive({
    ...play,
    at: to,
    count: play.count + 1,
    walked: play.walked.includes(edge) ? play.walked : [...play.walked, edge],
    passed: play.passed.includes(at) ? play.passed : [...play.passed, at],
    picked,
  }, graph);
  return { play: moved, move: { kind: 'move', from: at, to, edge } };
}

/** The owner picks the way on at a decision: now, if Play waits there, or
 * for when Play gets there. */
export function playPick(play: FlowPlay, graph: FlowGraph, from: string, to: string): FlowPlay {
  const step = graph.steps.get(from);
  if (step?.kind !== 'decision' || !(graph.out.get(from) ?? []).some((way) => way.to === to)) {
    throw new FlowPlayError(`"${from}" has no way on to "${to}" to pick`);
  }
  return { ...play, picked: { ...play.picked, [from]: to }, asking: play.asking === from ? null : play.asking };
}

/** The walk against a graph drawn again (a new revision, or behind the
 * scenes switched): it goes on where it was when that step is still drawn,
 * with what it walked and picked that still applies; otherwise it starts
 * over, with the picks that still apply. */
export function keepPlay(play: FlowPlay, graph: FlowGraph): FlowPlay {
  // A way picked ahead stays picked, before Play starts and when it starts over.
  const picked = Object.fromEntries(Object.entries(play.picked)
    .filter(([from, to]) => graph.steps.get(from)?.kind === 'decision' && (graph.out.get(from) ?? []).some((way) => way.to === to)));
  if (play.at === null || !graph.order.includes(play.at)) return { ...PLAY_IDLE, picked };
  const roads = new Set(graph.edges.map((edge) => edge.key));
  const kept: FlowPlay = {
    ...play,
    walked: play.walked.filter((key) => roads.has(key)),
    passed: play.passed.filter((id) => graph.order.includes(id)),
    picked,
    asking: null,
    finished: false,
  };
  return arrive(kept, graph);
}
