import { describe, expect, it } from 'vitest';
import { parseBlueprintDocument } from '../../../src/plans/blueprint-doc.js';
import type { PlanResearchRun } from '../../../src/plans/research.js';
import type { PlanFilmRun } from '../../../src/plans/film.js';
import { PlanClientError, type PlanViewQuestionJson } from './plan-client.js';
import {
  arrivedWords,
  assumptionResearchQuestion,
  cleanLimitDetail,
  cardResearchQuestion,
  foundWords,
  queriesWords,
  questionProblem,
  researchCostWords,
  researchHintsFor,
  filmAddressProblem,
  filmOpensLine,
  filmStepsWords,
  filmTroubleWords,
  filmWorkingWords,
  researchRefusal,
  researchToSort,
  unreadableFilmsWords,
  selectionResearchQuestion,
  troubleWords,
  unreadableResearchWords,
  workingWords,
} from './plan-research.js';

const document2 = parseBlueprintDocument({
  sections: { what: 'A shared list.', who: 'Priya and Sam share a kitchen.', done: 'No doubles.', scope: 'The list.' },
  requirements: [{ id: 'R1', text: 'Both phones show the same list.' }],
  assumptions: [{ key: 'one-store', says: 'You shop at one store.' }],
  ideas: [],
  flow: { lanes: [{ id: 'priya', name: 'Priya' }, { id: 'app', name: 'Pantry Pal', app: true }], steps: [
    { id: 'start', lane: 'priya', kind: 'start', title: 'Open', next: 'end' },
    { id: 'end', lane: 'priya', kind: 'end', title: 'Done' },
  ] },
}, { previous: null, cards: [] });

const baseRun = (more: Partial<PlanResearchRun> = {}): PlanResearchRun => ({
  id: 'Q1', revision: 2, startedAt: 't', question: 'What do shared list apps cost?',
  about: { kind: 'card', key: 'where', question: 'Where does the list live?' }, search: true,
  state: 'waiting', detail: null, endedAt: null, pages: [], queries: [], result: null, sorted: null, running: true, ...more,
});

describe('plan research: the ask words', () => {
  it('fills the question from a card, an assumption or selected words, and keeps it within the limit', () => {
    expect(cardResearchQuestion('  Where does the list live?  ')).toBe('Where does the list live?');
    expect(assumptionResearchQuestion('You shop at one store.')).toBe('Is this true: You shop at one store.');
    expect(assumptionResearchQuestion('You shop at one store')).toBe('Is this true: You shop at one store?');
    expect(selectionResearchQuestion('within a minute')).toBe('What does the web say about “within a minute”?');
    expect(cardResearchQuestion('a'.repeat(600)).length).toBe(500);
  });

  it('says what the question may hold, and what a run costs on each runtime', () => {
    expect([questionProblem(''), questionProblem('   '), questionProblem('Two\nlines'), questionProblem('a'.repeat(501)), questionProblem('What do shared list apps cost?')]).toEqual([
      'Say what to find out first.', 'Say what to find out first.', 'The question must be words of one line.', 'The question is 501 characters; keep it to 500.', null,
    ]);
    expect(researchCostWords(true)).toBe('It uses the same account as Margo, about as much as one review of a pull request, and takes a few minutes (it stops at 10 and reads 12 pages). It can search the web and read pages.');
    expect(researchCostWords(false)).toContain('reads pages you or it can name');
    expect(researchCostWords(false)).toContain('It uses the same account as Margo');
  });

  it('hints at the plan name, a name from the plan or an address, never blocking', () => {
    const questions = [{ card: { question: 'Where does the list live?', context: 'Both of you need it.', options: [], keep: null, recommendation: null } }] as unknown as readonly PlanViewQuestionJson[];
    const hints = researchHintsFor('What does Pantry Pal cost, and what does Priya want?', 'Pantry Pal', document2, questions);
    expect(hints.map((hint) => hint.kind)).toEqual(['plan-name', 'person']);
    expect(hints[0]!.words).toContain('Pantry Pal');
    expect(hints[1]!.words).toContain('Priya');
    expect(researchHintsFor('Email priya@example.com about the list', 'Pantry Pal', document2, questions).some((hint) => hint.kind === 'address')).toBe(true);
    expect(researchHintsFor('What do shared list apps charge?', 'Pantry Pal', document2, questions)).toEqual([]);
  });

  it('keeps ordinary plan words quiet and hints at names in any script or case and a one-character plan name', () => {
    const doc = parseBlueprintDocument({
      sections: {
        what: 'Shops charge for a shared list. Nobody buys a double. Within a minute is fast enough.',
        who: '田中さん and priya share a kitchen.',
        done: 'Ticking off works with no signal.',
        scope: 'The list.',
      },
      requirements: [{ id: 'R1', text: 'Ticking off works with no signal.' }],
      assumptions: [], ideas: [],
    }, { previous: null, cards: [] });
    const questions: readonly PlanViewQuestionJson[] = [];
    expect(researchHintsFor('Do Shops charge for a shared list?', 'Pantry Pal', doc, questions)).toEqual([]);
    expect(researchHintsFor('What does Ticking off need?', 'Pantry Pal', doc, questions)).toEqual([]);
    expect(researchHintsFor('What happens when Nobody buys a double?', 'Pantry Pal', doc, questions)).toEqual([]);
    expect(researchHintsFor('Is this true: Within a minute is fast enough?', 'Pantry Pal', doc, questions)).toEqual([]);
    expect(researchHintsFor('田中さんは何を必要としていますか？', 'Pantry Pal', doc, questions).map((hint) => [hint.kind, hint.found])).toEqual([['person', '田中さん']]);
    expect(researchHintsFor('What does priya need?', 'Pantry Pal', doc, questions).map((hint) => [hint.kind, hint.found])).toEqual([['person', 'priya']]);
    expect(researchHintsFor('What does X cost?', 'X', doc, questions).map((hint) => [hint.kind, hint.found])).toEqual([['plan-name', 'X']]);
  });
});

describe('plan research: a run, a result and a refusal in words', () => {
  it('says what a run is doing, what it found and how much it found', () => {
    expect([
      workingWords(baseRun()),
      workingWords(baseRun({ state: 'reading', pages: [{ url: 'u', site: 's', title: null }] })),
      workingWords(baseRun({ state: 'reading', pages: [{ url: 'u', site: 's', title: null }, { url: 'u2', site: 's', title: null }] })),
      foundWords('enough'), foundWords('little'), foundWords('nothing'),
    ]).toEqual([
      'Research waits for its turn behind Perkins\'s reviews', 'Researching… 1 page read', 'Researching… 2 pages read',
      'Enough to go on', 'Too little to go on', 'Nothing found',
    ]);
    const result = {
      found: 'enough' as const, answer: 'It costs five dollars.',
      facts: [{ says: 'Five dollars.', quote: 'five dollars', source: { url: 'https://site.test/', site: 'site.test', title: 'Pricing' } }],
      options: [{ label: 'Charge', why: 'Matches.' }],
    };
    const done = baseRun({ state: 'done', running: false, endedAt: 't', pages: [{ url: 'https://site.test/', site: 'site.test', title: 'Pricing' }], result, queries: ['shared list pricing'] });
    expect([arrivedWords(done), arrivedWords({ ...done, result: { ...result, found: 'nothing', facts: [], answer: 'Nothing.' } }), arrivedWords({ ...done, result: { ...result, found: 'little', facts: [result.facts[0]!], answer: 'Little.' } })]).toEqual([
      'Research finished: 1 fact from 1 page.', 'Research found nothing.', 'Research found too little to go on.',
    ]);
    expect(queriesWords(['a', 'b'])).toBe('Searched the web for: “a”, “b”.');
    expect(queriesWords([])).toBeNull();
    expect([unreadableResearchWords(0), unreadableResearchWords(1), unreadableResearchWords(2)]).toEqual([
      null, 'One Research can\'t be read by this version of Gru Command.', '2 Research results can\'t be read by this version of Gru Command.',
    ]);
  });

  it('says plainly what a run that did not finish ran into, with what to do', () => {
    const run = (state: PlanResearchRun['state'], detail: string | null): PlanResearchRun => baseRun({ state, detail, running: false, endedAt: 't' });
    expect(cleanLimitDetail('resets Dec 22 at 7pm (Europe/Dublin) (HTTP 429, rate_limit)')).toBe('resets Dec 22 at 7pm (Europe/Dublin)');
    expect(cleanLimitDetail('rate_limit')).toBeNull();
    expect(troubleWords(run('limit', 'resets Dec 22 at 7pm (Europe/Dublin) (HTTP 429, rate_limit)'), true))
      .toBe('Research stopped at a usage limit (resets Dec 22 at 7pm (Europe/Dublin)). Research it again once the limit resets.');
    expect([
      troubleWords(run('limit', 'resets 4pm'), true), troubleWords(run('limit', null), false),
      troubleWords(run('timeout', 'they read for 10 minutes without sending their answer'), true),
      troubleWords(run('failed', 'Error: socket hang up'), true), troubleWords(run('failed', null), false),
      troubleWords(run('stopped', 'the plan was archived'), true), troubleWords(run('stopped', null), true),
      arrivedWords(run('stopped', null)), arrivedWords(run('stopped', 'GC restarted while it was reading')),
    ]).toEqual([
      'Research stopped at a usage limit (resets 4pm). Research it again once the limit resets.',
      'Research stopped at a usage limit.',
      'Research ran out of time: they read for 10 minutes without sending their answer. Research it again when you are ready.',
      'Research could not finish. Research it again; if it fails again, GC\'s log says why.',
      'Research could not finish.',
      'Research stopped: the plan was archived. Research it again when you are ready.',
      null,
      'Research stopped when you pressed Stop.',
      'Research stopped: GC restarted while it was reading. Research it again when you are ready.',
    ]);
  });

  it('words each refusal in the page\'s own words, never an id', () => {
    const said = (code: string, message = 'plan "plan-0123456789ab" said no'): string => researchRefusal(new PlanClientError(code, message, 409));
    expect([
      said('research_sorted'), said('research_not_found'), said('research_part_gone'), said('research_busy'),
      said('helper_ended'), said('helper_not_found'), said('question_answered'), said('question_withdrawn'),
      said('question_changed'), said('blueprint_changed'),
    ]).toEqual([
      'This result was sorted already, in another window.',
      'This Research is not there any more.',
      'The latest version no longer has that part: say it in the conversation, or drop it.',
      'Two Research runs are reading already: stop one, or wait for its result.',
      'That Research has ended already: what it found is kept.',
      'That Research is not there any more.',
      'That card is answered already: change the answer on the card instead of researching it.',
      'That card was taken back: there is nothing left to research on it.',
      'That card changed since you read it: read the plan and ask Research again.',
      'Margo wrote a new version: read it and ask Research again.',
    ]);
    expect(said('plan_unreachable', 'offline')).toBe('GC did not answer. Check the connection and try again.');
  });

  it('words the film confirm and each named failure in plain owner words', () => {
    expect(filmOpensLine('http://localhost:3000/')).toBe('This opens http://localhost:3000/ in GC\'s own browser, with no sign-in.');
    expect(filmAddressProblem('http://localhost:3000/')).toBeNull();
    expect(filmAddressProblem('')).toBe('The address is empty: give the whole address, with http:// or https://.');
    expect(filmAddressProblem('ftp://x.test/')).toBe('GC films http and https pages only, not ftp.');
    expect(filmStepsWords([{ action: 'open' }, { action: 'press', name: 'Pricing' }])).toEqual(['Open the address', 'Press the link “Pricing”']);
    expect(filmWorkingWords()).toBe('Filming…');
    const base: PlanFilmRun = {
      id: 'F1', run: 'Q1', url: 'http://localhost:3000/', site: 'localhost', kind: 'stills', steps: [{ action: 'open' }], local: true,
      state: 'filming', detail: null, startedAt: 't', endedAt: null, pictures: [], running: true,
    };
    expect(filmTroubleWords(base)).toBeNull();
    expect(filmTroubleWords({ ...base, state: 'done', running: false })).toBeNull();
    expect(filmTroubleWords({ ...base, state: 'stopped', detail: null, running: false })).toBe('Filming stopped when you pressed Stop. Nothing was kept.');
    expect(filmTroubleWords({ ...base, state: 'stopped', detail: 'the plan was archived', running: false }, false)).toBe('Filming stopped: the plan was archived. Nothing was kept.');
    expect(filmTroubleWords({ ...base, state: 'time', running: false })).toContain('after 2 minutes. Nothing was kept.');
    expect(filmTroubleWords({ ...base, state: 'size', running: false })).toContain('50 MB cap');
    const perFile = filmTroubleWords({ ...base, state: 'size', detail: 'the clip is 10,000,001 bytes; one picture or clip is at most 10 MB', running: false });
    expect(perFile).toBe('Filming stopped at the size cap: the clip is 10,000,001 bytes; one picture or clip is at most 10 MB. Nothing was kept. Try again when you are ready.');
    expect(perFile).not.toContain('50 MB cap');
    expect(filmTroubleWords({ ...base, state: 'pages', running: false })).toContain('12-page cap');
    expect(filmTroubleWords({ ...base, state: 'step', detail: 'shot "F1" step 2 failed', running: false })).toContain('Filming stopped at a step: shot "F1" step 2 failed. Nothing was kept.');
    expect(filmTroubleWords({ ...base, state: 'tool', detail: 'agent-browser is not installed', running: false })).toContain('GC could not film this page: agent-browser is not installed. Nothing was kept.');
    expect(filmTroubleWords({ ...base, state: 'failed', detail: 'disk full', running: false })).toContain('GC could not keep the pictures: disk full. Nothing was kept.');
    expect([unreadableFilmsWords(0), unreadableFilmsWords(1), unreadableFilmsWords(2)]).toEqual([
      null, "One filming can't be read by this version of Gru Command.", "2 filmings can't be read by this version of Gru Command.",
    ]);
  });

  it('lists what waits to be sorted, oldest first', () => {
    const result = { found: 'nothing' as const, answer: 'Nothing.', facts: [], options: [] };
    const first = baseRun({ id: 'Q1', state: 'done', running: false, endedAt: 't', result });
    const second = baseRun({ id: 'Q2', state: 'done', running: false, endedAt: 't', result, sorted: { how: 'dropped', note: null, at: 't' } });
    expect(researchToSort([first, second]).map((run) => run.id)).toEqual(['Q1']);
  });
});
