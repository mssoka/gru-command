import { describe, expect, it } from 'vitest';
import { exampleDocument, PLAN_EXAMPLES } from '../../mock/plan-examples.js';
import { layoutFlow, type FlowGraph } from './plan-flow-layout.js';
import { FlowPlayError, PLAY_IDLE, keepPlay, playNext, playPick, type FlowPlay } from './plan-flow-play.js';

/**
 * Play on the flow diagram (#693 phase 2): it walks the usual way one step
 * at a time and waits at a decision for the owner to pick the way on.
 */

const pantry = exampleDocument(PLAN_EXAMPLES[0]!).flow!;
const graph = (behind: boolean): FlowGraph => layoutFlow(pantry, behind).graph;

/** Press Next step until Play waits or ends; the steps it stood on. */
function walk(play: FlowPlay, on: FlowGraph): { readonly play: FlowPlay; readonly path: readonly string[] } {
  let current = play;
  const path: string[] = [];
  for (let index = 0; index < 30; index += 1) {
    const { play: next, move } = playNext(current, on);
    if (move.kind === 'ask') return { play: next, path };
    current = next;
    path.push(current.at!);
    if (current.finished || current.asking !== null) return { play: current, path };
  }
  throw new Error('Play never stopped');
}

describe('Play', () => {
  it('starts on the start, walks the usual way, and waits at the decision', () => {
    const { play, path } = walk(PLAY_IDLE, graph(false));
    expect(path).toEqual(['start', 'add', 'save', 'buzz', 'see', 'tick', 'signal']);
    expect(play).toMatchObject({ at: 'signal', asking: 'signal', count: 7, finished: false });
    expect(play.walked).toEqual(['start>add', 'add>save', 'save>buzz', 'buzz>see', 'see>tick', 'tick>signal']);
    // Pressing on while it waits moves nothing.
    expect(playNext(play, graph(false))).toEqual({ play, move: { kind: 'ask', at: 'signal' } });
  });

  it('goes the way the owner picks: "No signal" takes the side trip, and Play ends at the end', () => {
    const waiting = walk(PLAY_IDLE, graph(false)).play;
    const picked = playPick(waiting, graph(false), 'signal', 'hold');
    expect(picked.asking).toBeNull();
    const { play, path } = walk(picked, graph(false));
    expect(path).toEqual(['hold', 'update', 'home', 'end']);
    expect(play.finished).toBe(true);
    expect(play.walked).toContain('signal>hold');
    expect(play.walked).not.toContain('signal>update');
    // The pick is used up: the next walk asks again.
    expect(play.picked).toEqual({});
    // After the end, Play starts over.
    expect(playNext(play, graph(false)).move).toEqual({ kind: 'start', at: 'start' });
  });

  it('a way picked ahead (a branch\'s words tapped) is taken without waiting', () => {
    const ahead = playPick(PLAY_IDLE, graph(false), 'signal', 'update');
    const { play, path } = walk(ahead, graph(false));
    expect(path).toEqual(['start', 'add', 'save', 'buzz', 'see', 'tick', 'signal', 'update', 'home', 'end']);
    expect(play.finished).toBe(true);
    expect(play.walked).toContain('signal>update');
  });

  it('refuses a pick that is not a way on from a decision', () => {
    expect(() => playPick(PLAY_IDLE, graph(false), 'signal', 'home')).toThrow(new FlowPlayError('"signal" has no way on to "home" to pick'));
    expect(() => playPick(PLAY_IDLE, graph(false), 'add', 'save')).toThrow(FlowPlayError);
  });

  it('keeps its place across a redraw, and starts over when its step is no longer drawn', () => {
    const on = walk(PLAY_IDLE, graph(true)).play;
    expect(on.at).toBe('signal');
    expect(on.walked).toContain('save>server');
    // Behind the scenes switched off: still at the decision; the roads it
    // walked through hidden steps are no longer drawn.
    const kept = keepPlay(on, graph(false));
    expect(kept).toMatchObject({ at: 'signal', asking: 'signal' });
    expect(kept.walked).not.toContain('save>server');
    expect(kept.walked).toContain('tick>signal');
    // Standing on a hidden step: it starts over.
    let atServer = PLAY_IDLE;
    for (let press = 0; press < 4; press += 1) atServer = playNext(atServer, graph(true)).play;
    expect(atServer.at).toBe('server');
    expect(keepPlay(atServer, graph(false))).toEqual(PLAY_IDLE);
  });
});
