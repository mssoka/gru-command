/**
 * ──────────────────────────── DEV TOOLING ONLY ────────────────────────────
 * Gru's "How it works" drawings for the mock (web/mock/server.ts): one
 * worth looking at (four lanes of who takes part and GC's as the app, a
 * decision with a way back, two steps behind the scenes, a title long
 * enough to be cut on the drawing and short ones), held to
 * GC's own parser so the mock never serves a drawing GC would refuse.
 * ───────────────────────────────────────────────────────────────────────────
 */

import { explainerShownSteps, parseExplainerBody, type ExplainerDocument } from '../../src/explainers/explainer-doc.js';
import type { ExplainerFrame } from '../src/lib/protocol.js';

export const MOCK_EXPLAINER_ID = 'exp-a1b2c3d4e5f6';
/** A drawing GC does not have: its card says the picture did not load. */
export const MOCK_MISSING_EXPLAINER_ID = 'exp-0000000000ff';

const HEIST_ROAD: ExplainerDocument = {
  id: MOCK_EXPLAINER_ID,
  createdAt: '2026-12-20T14:05:00.000Z',
  ...parseExplainerBody({
    title: 'How a heist gets merged',
    asked: 'how does a heist get merged?',
    sources: ['docs/HEISTS.md', 'src/dispatch/perkins-review/policy.ts', 'the board'],
    flow: {
      lanes: [
        { id: 'you', name: 'You' },
        { id: 'gru', name: 'Gru' },
        { id: 'minions', name: 'Minions' },
        { id: 'perkins', name: 'Perkins' },
        { id: 'gc', name: 'GC', app: true },
      ],
      steps: [
        { id: 'ask', lane: 'you', kind: 'start', icon: 'flag', title: 'You ask for a change', what: 'It starts with you: you tell Gru what you want changed, in the chat or on a card.', next: 'heist' },
        { id: 'heist', lane: 'gru', kind: 'step', icon: 'list', title: 'Gru opens a heist', sub: 'one job, one branch', what: 'Gru writes down what done looks like and hands the heist to a minion.', next: 'build' },
        { id: 'build', lane: 'minions', kind: 'step', icon: 'sheet', title: 'A minion builds it in a copy of the repository', sub: 'its own worktree', what: 'The minion works in its own copy, so nothing it tries touches your main branch.', next: 'tests' },
        { id: 'tests', behind: true, kind: 'step', icon: 'check', title: 'The tests run', sub: 'every one, on that copy', what: 'GC runs the repository\'s tests on the minion\'s copy before anyone reviews it.', next: 'review' },
        { id: 'review', lane: 'perkins', kind: 'decision', icon: 'eye', title: 'Perkins passes it?', what: 'Perkins reviews the change against the heist and the review policy.', branches: [{ label: 'Passes', to: 'pr' }, { label: 'Needs work', to: 'build', side: true }] },
        { id: 'pr', lane: 'gc', kind: 'step', icon: 'message', title: 'A pull request opens', sub: 'on GitHub', what: 'GC opens a pull request on GitHub with the change, Perkins\'s review and the pictures.', next: 'ci' },
        { id: 'ci', behind: true, kind: 'step', icon: 'sync', title: 'CI checks it', sub: 'on GitHub', next: 'merge' },
        { id: 'merge', lane: 'you', kind: 'step', icon: 'check', title: 'You merge it', sub: 'on FOR YOU', what: 'The pull request waits on FOR YOU until you merge it.', next: 'done' },
        { id: 'done', lane: 'gc', kind: 'end', icon: 'done', title: 'In main', what: 'The change is in your main branch.' },
      ],
    },
  }),
};

const DRAWINGS: ReadonlyMap<string, ExplainerDocument> = new Map([[HEIST_ROAD.id, HEIST_ROAD]]);

/** The drawing GC has under `id`, or null. */
export function mockExplainer(id: string): ExplainerDocument | null {
  return DRAWINGS.get(id) ?? null;
}

/** The card's frame for `id` (seq and time are the log's): the missing
 * drawing's card names a drawing with no picture to read. */
export function mockExplainerFrame(id: string): Pick<ExplainerFrame, 'type' | 'id' | 'title' | 'steps'> {
  const drawing = mockExplainer(id);
  if (drawing === null) return { type: 'explainer', id, title: 'How the nightly backup works', steps: 5 };
  return { type: 'explainer', id, title: drawing.title, steps: explainerShownSteps(drawing.flow) };
}

/** Typed in the dev mock's chat, a question like this gets a drawing. */
export function asksHowItWorks(text: string): boolean {
  return /\bhow\b[^?]*\bworks?\b|\bhow (does|do|is)\b|\bthe flow\b|\bhow it works\b/iu.test(text);
}
