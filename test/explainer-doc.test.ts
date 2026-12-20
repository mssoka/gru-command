import { describe, expect, it } from 'vitest';
import { EXPLAINER_BLOCK_HEADER, EXPLAINER_BLOCK_RULE, resolveChatAbout, type AboutExplainer, type ChatAboutSources } from '../src/chat/about.js';
import {
  ExplainerDocumentError,
  explainerShownSteps,
  parseExplainerBody,
  type ExplainerProblem,
} from '../src/explainers/explainer-doc.js';
import { BlueprintDocumentError, parseBlueprintDocument } from '../src/plans/blueprint-doc.js';

/**
 * Gru's "How it works" drawings (2026-12-20): the drawing's parser, its
 * flow held to the Blueprint's rules word for word with no plan around it,
 * and the resolver for "Ask Gru about this step".
 */

type Raw = Record<string, unknown>;

const LANES: readonly Raw[] = [
  { id: 'you', name: 'You' },
  { id: 'gru', name: 'Gru' },
  { id: 'app', name: 'Gru Command', app: true },
];

/** A heist from ask to merge: a decision with a side trip, and one step
 * behind the scenes. */
function goodSteps(): Raw[] {
  return [
    { id: 'ask', lane: 'you', kind: 'start', title: 'You ask for a change', icon: 'message', next: 'brief' },
    { id: 'brief', lane: 'gru', kind: 'step', title: 'Gru briefs a minion', sub: 'one lane per job', what: 'Gru writes what to build\nand how it is checked.', next: 'stamp' },
    { id: 'stamp', kind: 'step', behind: true, title: 'GC stamps the lane', next: 'review' },
    { id: 'review', lane: 'app', kind: 'decision', title: 'Perkins reviews it', icon: 'eye', branches: [{ label: 'Passes', to: 'merge' }, { label: 'Finds a bug', to: 'brief', side: true }] },
    { id: 'merge', lane: 'you', kind: 'end', title: 'You merge it', icon: 'done' },
  ];
}

function body(more: Raw = {}): Raw {
  return { title: 'How a heist gets merged', asked: 'how does a change get merged?', sources: ['docs/HEISTS.md', 'the board'], flow: { lanes: LANES, steps: goodSteps() }, ...more };
}

function refusal(run: () => unknown): { readonly problems: readonly ExplainerProblem[]; readonly more: number } {
  try {
    run();
  } catch (error) {
    if (error instanceof ExplainerDocumentError) return { problems: error.problems, more: error.more };
    throw error;
  }
  throw new Error('expected the drawing to be refused');
}

/** The Blueprint's verdict on a flow, its paths moved from `document.flow`
 * to the drawing's `flow`. */
function blueprintVerdict(flow: unknown): { readonly problems: readonly ExplainerProblem[]; readonly more: number } | { readonly flow: unknown } {
  const document = { sections: { what: 'A list.', who: 'Two people.', done: 'No doubles.', scope: 'The list.' }, flow };
  try {
    return { flow: parseBlueprintDocument(document, { previous: null, cards: [] }).flow };
  } catch (error) {
    if (!(error instanceof BlueprintDocumentError)) throw error;
    return {
      problems: error.problems.map((problem) => ({ at: problem.path.replace(/^document\.flow/u, 'flow'), message: problem.detail })),
      more: error.more,
    };
  }
}

function drawingVerdict(flow: unknown): { readonly problems: readonly ExplainerProblem[]; readonly more: number } | { readonly flow: unknown } {
  try {
    return { flow: parseExplainerBody(body({ flow })).flow };
  } catch (error) {
    if (!(error instanceof ExplainerDocumentError)) throw error;
    return { problems: error.problems, more: error.more };
  }
}

describe('a How it works drawing', () => {
  it('parses as GC stores it: every field filled in, the plan fields empty, the steps drawn by default counted', () => {
    const drawing = parseExplainerBody(body({ asked: '  how does a change\r\nget merged?  ' }));
    expect(drawing.title).toBe('How a heist gets merged');
    expect(drawing.asked).toBe('how does a change\nget merged?');
    expect(drawing.sources).toEqual(['docs/HEISTS.md', 'the board']);
    expect(drawing.flow.lanes).toEqual([
      { id: 'you', name: 'You', app: false },
      { id: 'gru', name: 'Gru', app: false },
      { id: 'app', name: 'Gru Command', app: true },
    ]);
    expect(drawing.flow.steps[0]).toEqual({
      id: 'ask', lane: 'you', kind: 'start', title: 'You ask for a change', sub: null, what: null, icon: 'message', next: 'brief',
      branches: [], behind: false, unsure: null, decidedBy: [], requirements: [],
    });
    expect(drawing.flow.steps[2]).toMatchObject({ id: 'stamp', lane: null, behind: true });
    expect(drawing.flow.steps[3]?.branches).toEqual([{ label: 'Passes', to: 'merge', side: false }, { label: 'Finds a bug', to: 'brief', side: true }]);
    // Four of the five are drawn by default; the stamp waits behind the scenes.
    expect(explainerShownSteps(drawing.flow)).toBe(4);
    // No question is fine; a plan's fields left empty are fine too.
    const plain = parseExplainerBody({
      title: 'x', sources: ['src/main.ts'],
      flow: { lanes: LANES, steps: goodSteps().map((step) => ({ ...step, unsure: null, decidedBy: [], requirements: [] })) },
    });
    expect(plain.asked).toBeNull();
  });

  it('names every problem by its path at once: its own fields and its flow, never stopping at the first', () => {
    const refused = refusal(() => parseExplainerBody({
      title: '   ',
      asked: 7,
      sources: [],
      extra: true,
      flow: {
        lanes: [{ id: 'you', name: 'You' }],
        steps: [
          { id: 'a', lane: 'you', kind: 'start', title: 'Start', next: 'gone' },
          { id: 'b', lane: 'nobody', kind: 'end', title: 'End' },
        ],
      },
    }));
    expect(refused).toEqual({
      more: 0,
      problems: [
        { at: 'extra', message: 'is not a field here (allowed: title, asked, sources, flow)' },
        { at: 'title', message: 'must not be blank' },
        { at: 'asked', message: 'must be a string' },
        { at: 'sources', message: 'has 0; it needs at least 1' },
        { at: 'flow.steps[0].next', message: '"gone" is not a step (steps: a, b)' },
        { at: 'flow.steps[1].lane', message: '"nobody" is not a lane (lanes: you)' },
        { at: 'flow.steps[0]', message: 'step "a" never reaches an end' },
        { at: 'flow.steps[1]', message: 'step "b" cannot be reached from the start "a"' },
      ],
    });
    expect(refusal(() => parseExplainerBody(body({ title: 't'.repeat(121), sources: ['a', 'a', 's'.repeat(201), 'x\ny'] })))).toEqual({
      more: 0,
      problems: [
        { at: 'title', message: 'must be at most 120 characters (it has 121)' },
        { at: 'sources[1]', message: '"a" is named twice' },
        { at: 'sources[2]', message: 'must be at most 200 characters (it has 201)' },
        { at: 'sources[3]', message: 'must be a single line' },
      ],
    });
    expect(refusal(() => parseExplainerBody({ title: 'x', sources: Array.from({ length: 13 }, (_, index) => `s${index}`) }))).toEqual({
      more: 0,
      problems: [
        { at: 'sources', message: 'has 13; at most 12 are allowed' },
        { at: 'flow', message: 'is missing: a drawing is its flow, {"lanes": [...], "steps": [...]}' },
      ],
    });
    expect(refusal(() => parseExplainerBody([]))).toEqual({ more: 0, problems: [{ at: 'body', message: 'must be an object with title, asked, sources, flow' }] });
    // The refusal reads as the Blueprint's does, every problem on its line.
    let message = '';
    try { parseExplainerBody(body({ title: '' })); } catch (error) { message = (error as Error).message; }
    expect(message).toBe('the drawing has a problem; fix it and send the whole drawing again:\n- title: must not be blank');
  });

  it("refuses a plan's fields on a step by name: a drawing of what exists has no cards, assumptions or requirements", () => {
    const steps = goodSteps().map((step) => (step['id'] === 'brief' ? { ...step, unsure: 'card-1', decidedBy: ['quiet'], requirements: ['R1'] } : step));
    expect(refusal(() => parseExplainerBody(body({ flow: { lanes: LANES, steps } })))).toEqual({
      more: 0,
      problems: [
        { at: 'flow.steps[1].unsure', message: 'is a plan\'s field (a step that waits on the owner\'s card); a drawing of what exists has no cards, so leave it out' },
        { at: 'flow.steps[1].decidedBy', message: 'is a plan\'s field (the cards and assumptions a step comes from); a drawing of what exists has neither, so leave it out' },
        { at: 'flow.steps[1].requirements', message: 'is a plan\'s field (the requirements a step builds); a drawing of what exists has none, so leave it out' },
      ],
    });
    // Each alone, and a wrong type, is refused the same way.
    const one = goodSteps().map((step) => (step['id'] === 'merge' ? { ...step, decidedBy: 'quiet' } : step));
    expect(refusal(() => parseExplainerBody(body({ flow: { lanes: LANES, steps: one } }))).problems.map((problem) => problem.at)).toEqual(['flow.steps[4].decidedBy']);
  });

  it("holds its flow to the Blueprint's lane, step, branch and road rules word for word", () => {
    const lane = (id: string, more: Raw = {}): Raw => ({ id, name: id.toUpperCase(), ...more });
    const flows: readonly (readonly [string, unknown])[] = [
      ['a good flow', { lanes: LANES, steps: goodSteps() }],
      ['not an object', 7],
      ['no lanes or steps', {}],
      ['shapes', {
        lanes: [lane('you'), lane('you'), lane('app', { app: true }), lane('web', { app: true }), 'oops', lane('Bad Id')],
        steps: [
          { id: 'a', kind: 'middle', title: 'x', behind: 'yes', icon: 'rocket', extra: 1 },
          { id: 'a', lane: 'you', kind: 'end', title: 'y'.repeat(61), sub: '', what: 'z'.repeat(601) },
          { id: 'c', lane: 'you', kind: 'decision', title: 'c', branches: [{ label: 'l'.repeat(31), to: 'a' }, { to: 'BAD' }, 'x', { label: 'd', to: 'a' }] },
        ],
      }],
      ['two starts and no end', { lanes: [lane('you')], steps: [
        { id: 'a', lane: 'you', kind: 'start', title: 'A', next: 'b' },
        { id: 'b', lane: 'you', kind: 'start', title: 'B', next: 'a' },
      ] }],
      ['bad roads', { lanes: [lane('you'), lane('app', { app: true })], steps: [
        { id: 'start', lane: 'you', kind: 'start', title: 'Start', next: 'add' },
        { id: 'add', lane: 'app', kind: 'step', title: 'Add', next: 'nowhere' },
        { id: 'end', lane: 'you', kind: 'end', title: 'End' },
        { id: 'odd', lane: 'you', kind: 'step', title: 'Odd', next: 'odd' },
      ] }],
      ['decisions, ends and plain steps', { lanes: [lane('you')], steps: [
        { id: 'start', lane: 'you', kind: 'start', title: 'Start', next: 'end' },
        { id: 'end', lane: 'you', kind: 'end', title: 'End' },
        { id: 'one', lane: 'you', kind: 'decision', title: 'One', next: 'end', branches: [{ label: 'Yes', to: 'end' }] },
        { id: 'twice', lane: 'you', kind: 'decision', title: 'Twice', branches: [{ label: 'Yes', to: 'end' }, { label: 'Yes', to: 'end' }] },
        { id: 'stop', lane: 'you', kind: 'end', title: 'Stop', next: 'end', branches: [{ label: 'x', to: 'end' }] },
        { id: 'plain', lane: 'you', kind: 'step', title: 'Plain', branches: [{ label: 'x', to: 'end' }] },
      ] }],
      ['lanes and the behind-the-scenes rules', { lanes: [lane('you'), lane('app', { app: true })], steps: [
        { id: 'start', lane: 'you', kind: 'start', title: 'Start', next: 'pick' },
        { id: 'pick', lane: 'app', kind: 'decision', title: 'Pick', branches: [{ label: 'Here', to: 'end' }, { label: 'Hidden', to: 'quiet' }] },
        { id: 'quiet', kind: 'step', behind: true, title: 'Quiet', next: 'end' },
        { id: 'nolane', kind: 'step', title: 'No lane', next: 'end' },
        { id: 'stranger', lane: 'them', kind: 'step', title: 'Stranger', next: 'end' },
        { id: 'hidden', lane: 'you', kind: 'end', behind: true, title: 'Hidden end' },
        { id: 'loop', lane: 'you', kind: 'step', title: 'Loop', next: 'back' },
        { id: 'back', kind: 'step', behind: true, title: 'Back', next: 'loop' },
        { id: 'end', lane: 'you', kind: 'end', title: 'End' },
      ] }],
      ['too many', {
        lanes: Array.from({ length: 7 }, (_, index) => lane(`l${index}`)),
        steps: Array.from({ length: 41 }, (_, index) => ({ id: `s${index}`, lane: 'l0', kind: index === 0 ? 'start' : 'end', title: `S${index}`, ...(index === 0 ? { next: 's1' } : {}) })),
      }],
      ['more problems than a refusal lists', { lanes: [lane('you')], steps: Array.from({ length: 30 }, (_, index) => ({ id: `s${index}`, lane: 'you', kind: 'step', title: `S${index}` })) }],
    ];
    for (const [what, flow] of flows) {
      const blueprint = blueprintVerdict(flow);
      expect(drawingVerdict(flow), what).toEqual(blueprint);
      // Each case is a real verdict: only the good flow passes.
      expect('flow' in blueprint, what).toBe(what === 'a good flow');
    }
    // The cap and its count are the Blueprint's too.
    expect(drawingVerdict(flows.at(-1)![1])).toMatchObject({ more: expect.any(Number) });
    expect((drawingVerdict(flows.at(-1)![1]) as { more: number }).more).toBeGreaterThan(0);
  });
});

describe('Ask Gru about this step: resolveChatAbout for a drawing', () => {
  const drawing: AboutExplainer = { id: 'exp-0123456789ab', ...parseExplainerBody(body()) };
  const sources = (explainer: ChatAboutSources['explainer']): ChatAboutSources => ({
    notification: () => null,
    ownerPrs: () => [],
    ...(explainer === undefined ? {} : { explainer }),
  });

  it("resolves the drawing and its step from their ids: the chip's title, and the step's facts by step title before the rule", () => {
    const found = resolveChatAbout({ kind: 'explainer', id: drawing.id, step: 'review' }, sources((id) => (id === drawing.id ? drawing : null)));
    expect(found).toMatchObject({ ok: true, about: { kind: 'explainer', id: drawing.id, step: 'review', title: 'How a heist gets merged · Perkins reviews it' } });
    const facts = found.ok ? found.facts : '';
    expect(facts.split('\n')).toEqual([
      EXPLAINER_BLOCK_HEADER,
      'drawing: [exp-0123456789ab] title="How a heist gets merged"',
      'the owner asked: "how does a change get merged?"',
      'what you read to draw it: "docs/HEISTS.md"; "the board"',
      'step: ["review"] title="Perkins reviews it" (kind "decision")',
      'who does it: "Gru Command" (the app)',
      'where it leads: "Passes" → "You merge it"; "Finds a bug" (a side trip) → "Gru briefs a minion"',
      EXPLAINER_BLOCK_RULE,
    ]);
    const brief = resolveChatAbout({ kind: 'explainer', id: drawing.id, step: 'brief' }, sources(() => drawing));
    expect(brief.ok && brief.facts).toContain('under the title: "one lane per job"');
    expect(brief.ok && brief.facts).toContain('what happens: "Gru writes what to build\\nand how it is checked."');
    expect(brief.ok && brief.facts).toContain('where it leads: "GC stamps the lane"');
    const stamp = resolveChatAbout({ kind: 'explainer', id: drawing.id, step: 'stamp' }, sources(() => drawing));
    expect(stamp.ok && stamp.facts).toContain('who does it: behind the scenes (drawn only when the owner opens that part)');
    const merge = resolveChatAbout({ kind: 'explainer', id: drawing.id, step: 'merge' }, sources(() => drawing));
    expect(merge.ok && merge.facts).toContain('where it leads: nowhere, it is an end');
    // Text that reaches Gru is redacted like every other fact block.
    const leaky = { ...drawing, sources: ['https://owner:hunter2@example.com/repo.git'] };
    const redacted = resolveChatAbout({ kind: 'explainer', id: drawing.id, step: 'ask' }, sources(() => leaky));
    expect(redacted.ok && redacted.facts).not.toContain('hunter2');
    // The rule: answer from what was read; a wrong drawing gets a new one.
    expect(EXPLAINER_BLOCK_RULE).toContain('Answer from what you read to draw it');
    expect(EXPLAINER_BLOCK_RULE).toContain('post a corrected drawing: a new one, because a posted drawing is never edited');
  });

  it('refuses an unknown drawing or step, a read that throws, and a chat that cannot look drawings up, by name', () => {
    expect(resolveChatAbout({ kind: 'explainer', id: 'exp-ffffffffffff', step: 'review' }, sources(() => null)))
      .toEqual({ ok: false, code: 'about_not_found', message: 'GC has no such drawing, so nothing was sent' });
    expect(resolveChatAbout({ kind: 'explainer', id: drawing.id, step: 'nope' }, sources(() => drawing)))
      .toEqual({ ok: false, code: 'about_not_found', message: 'This drawing has no such step, so nothing was sent' });
    expect(resolveChatAbout({ kind: 'explainer', id: drawing.id }, sources(() => drawing)))
      .toEqual({ ok: false, code: 'about_not_found', message: 'No step of the drawing was named, so nothing was sent' });
    expect(resolveChatAbout({ kind: 'explainer', id: drawing.id, step: 'review' }, sources(() => { throw new Error('database is locked'); })))
      .toMatchObject({ ok: false, code: 'about_unreadable', message: expect.stringContaining('database is locked') });
    expect(resolveChatAbout({ kind: 'explainer', id: drawing.id, step: 'review' }, sources(undefined)))
      .toEqual({ ok: false, code: 'about_unreadable', message: 'This chat cannot look up drawings, so nothing was sent' });
  });
});
